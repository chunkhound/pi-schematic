import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { HostAdapter } from "../conformance/resumable-spawn/adapters/host.js";

describe("real host adapter smoke (pi RPC subprocess + separate fake LLM process)", () => {
	test("prompt via fake LLM, SIGKILL crash, restart for every reason yields the intended session_start", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-schematic-e2e-host-smoke-"));
		const a = new HostAdapter({ dir });
		try {
			await a.start({ given: { parent: { persisted: true, model: "fake/fake-a" } } });
			await a.fake.setDefault([{ reply: "hello" }]);
			await a.prompt("hi");
			expect((await a.fake.requests()).length).toBe(1);
			const file = a.parentSessionHandle() ?? "";
			expect(file).toMatch(/\.jsonl$/);
			// the fake runs in its own process: it keeps its state across a pi SIGKILL
			await a.crash();
			expect((await a.fake.state()).requestCount).toBe(1);
			const reasons: (string | undefined)[] = [];
			for (const reason of ["startup", "resume", "reload", "fork"] as const) {
				await a.restart(reason);
				reasons.push(a.sessionStarts().at(-1)?.reason);
				if (reason !== "fork") {
					await a.crash();
				}
			}
			expect(reasons).toEqual(["startup", "resume", "reload", "fork"]);
			expect({ first: a.sessionStarts()[0]?.reason, stdout: a.stdio().stdout }).toEqual({ first: "startup", stdout: "" });
		} finally {
			await a.stop();
			await rm(dir, { recursive: true, force: true });
		}
	}, 90_000);
	// Positive controls: the observations behind I3/I5/I7/K6 must SEE a misbehaving extension, not pass vacuously.
	test("stdio capture sees a stray write from an extension at load (K6 would fail)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-schematic-e2e-host-stray-"));
		const a = new HostAdapter({ dir, probe: { stray: true } });
		try {
			await a.start({ given: {} });
			const s = a.stdio();
			expect(s.stdout + s.stderr).toMatch(/harness-stray-load/);
		} finally {
			await a.stop();
			await rm(dir, { recursive: true, force: true });
		}
	}, 60_000);
	test("restart: startup notifications are captured; resume/reload/fork drop the intermediate startup's", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-schematic-e2e-host-notify-"));
		const a = new HostAdapter({ dir, probe: { notifyOnStart: true } });
		try {
			await a.start({ given: {} });
			await a.fake.setDefault([{ reply: "hello" }]);
			await a.prompt("hi");
			for (const reason of ["startup", "resume", "reload", "fork"] as const) {
				await a.crash();
				const before = a.notifications().length;
				await a.restart(reason);
				// I5/I7 `notifications none` would catch this report; reload/fork must not be satisfied by a startup report.
				// (pi's RPC switch_session/clone re-binds extensions, so session_start may fire twice with the same reason.)
				const got = a
					.notifications()
					.slice(before)
					.map((n) => n.text);
				expect(got.length).toBeGreaterThanOrEqual(1);
				expect([...new Set(got)]).toEqual([`harness-start:${reason}`]);
			}
		} finally {
			await a.stop();
			await rm(dir, { recursive: true, force: true });
		}
	}, 90_000);
	test("restart refuses a parent file that is not on disk (pi would silently start a fresh session)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-schematic-e2e-host-nofile-"));
		const a = new HostAdapter({ dir });
		try {
			await a.start({ given: {} }); // no conversation yet → pi has not flushed the file
			await a.crash();
			await expect(a.restart("startup")).rejects.toThrow(/not on disk/);
		} finally {
			await a.stop();
			await rm(dir, { recursive: true, force: true });
		}
	}, 60_000);
	test("navigateBranch moves the ledger off the active branch, idle and mid-turn, in pi's own view after restart", async () => {
		const leafLedger = async (a: HostAdapter) => {
			const { tree, leafId } = await a.rpcClient().getTree();
			const flat: SessionEntry[] = [];
			const walk = (ns: SessionTreeNode[]) => {
				for (const n of ns) {
					flat.push(n.entry);
					walk(n.children);
				}
			};
			walk(tree);
			const byId = new Map(flat.map((e) => [e.id, e]));
			const out: string[] = [];
			let e = leafId === null ? undefined : byId.get(leafId);
			while (e !== undefined) {
				if (
					e.type === "custom" &&
					e.customType === "pi-schematic-spawn" &&
					typeof e.data === "object" &&
					e.data !== null &&
					"childId" in e.data &&
					typeof e.data.childId === "string"
				) {
					out.push(e.data.childId);
				}
				e = e.parentId === null ? undefined : byId.get(e.parentId);
			}
			return out;
		};
		for (const midTurn of [false, true, undefined]) {
			const dir = await mkdtemp(join(tmpdir(), "pi-schematic-e2e-host-branch-"));
			const a = new HostAdapter({ dir });
			try {
				await a.start({ given: {} });
				await a.fake.setDefault([{ reply: "hello" }]);
				await a.prompt("hi");
				let bg: Promise<void> | undefined;
				if (midTurn === true) {
					await a.fake.setDefault(["hang"]);
					bg = a.prompt("hang");
					bg.catch(() => undefined);
					for (let i = 0; (await a.fake.state()).openStreams !== 1; i++) {
						if (i > 500) {
							throw new Error("no open stream");
						}
						await new Promise((r) => setTimeout(r, 10));
					}
				}
				await a.command("h-ledger", "c1 started"); // stands in for the feature's `started` entry
				expect((await a.ledger()).map((e) => e.childId)).toEqual(["c1"]);
				if (midTurn !== undefined) {
					await a.navigateBranch("other");
				}
				await a.crash();
				await a.restart("startup");
				const expected = midTurn === undefined ? ["c1"] : []; // undefined = control: no navigation keeps c1 active
				expect((await a.ledger()).map((e) => e.childId)).toEqual(expected);
				expect(await leafLedger(a)).toEqual(expected);
			} finally {
				await a.stop();
				await rm(dir, { recursive: true, force: true });
			}
		}
	}, 120_000);
});
