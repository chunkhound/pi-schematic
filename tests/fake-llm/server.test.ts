import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import OpenAI from "openai";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createAgentSession, defineTool, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { startFakeLlm, type FakeLlm, type FakeLlmState, type RequestRecord, type StepInput } from "./server.js";

type Chunk = OpenAI.Chat.Completions.ChatCompletionChunk;
type Completion = OpenAI.Chat.Completions.ChatCompletion;
type MessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;

let fake: FakeLlm;
let client: OpenAI;

/** Typed boundary for the fake server's admin JSON API. */
const admin = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<unknown> => {
	const r = await fetch(`${fake.url}/__admin/${path}`, {
		method,
		...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
	});
	return r.json();
};
const isState = (v: unknown): v is FakeLlmState => isRecord(v) && typeof v.openStreams === "number" && isRecord(v.cursors);
const isRequestLog = (v: unknown): v is RequestRecord[] => Array.isArray(v);
const adminState = async (): Promise<FakeLlmState> => {
	const v = await admin("state");
	if (!isState(v)) {
		throw new Error("unexpected /state payload");
	}
	return v;
};
const adminRequests = async (script: string): Promise<RequestRecord[]> => {
	const v = await admin(`requests?script=${script}`);
	if (!isRequestLog(v)) {
		throw new Error("unexpected /requests payload");
	}
	return v;
};
const arm = (name: string, steps: StepInput[]) => admin("scripts", { name, steps });
const mark = (n: string, t = "go") => `⟦script:${n}⟧ ${t}`;
const userMsg = (name: string): MessageParam[] => [{ role: "user", content: mark(name) }];
const ask = (name: string) => client.chat.completions.create({ model: "fake-a", messages: userMsg(name) });
const streamOf = (name: string, usage = true) =>
	client.chat.completions.create({
		model: "fake-a",
		stream: true,
		...(usage ? { stream_options: { include_usage: true } } : {}),
		messages: userMsg(name),
	});
const streamAll = async (name: string, usage = true): Promise<Chunk[]> => {
	const chunks: Chunk[] = [];
	for await (const c of await streamOf(name, usage)) {
		chunks.push(c);
	}
	return chunks;
};
const fails = async (name: string): Promise<unknown> => {
	try {
		await ask(name);
	} catch (e: unknown) {
		return e;
	}
	throw new Error(`${name}: expected the request to fail`);
};
const apiError = async (name: string): Promise<InstanceType<typeof OpenAI.APIError>> => {
	const e = await fails(name);
	if (!(e instanceof OpenAI.APIError)) {
		throw new Error("expected an OpenAI.APIError");
	}
	return e;
};
const deltaText = (c: Chunk): string => c.choices[0]?.delta.content ?? "";
const finishOf = (cs: Chunk[]): string | null | undefined => cs.map((c) => c.choices[0]?.finish_reason ?? null).find((f) => f !== null);
const toolDeltas = (cs: Chunk[]) => cs.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
const firstChoice = (r: Completion): Completion["choices"][number] => {
	const c = r.choices.at(0);
	if (c === undefined) {
		throw new Error("no choices");
	}
	return c;
};
const replyText = (r: Completion): string | null => firstChoice(r).message.content;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(async () => {
	fake = await startFakeLlm({ port: 0 });
	client = new OpenAI({ baseURL: fake.baseUrl, apiKey: "k", maxRetries: 0 });
});
afterAll(() => fake.close());
beforeEach(async () => {
	await admin("reset", {});
});

describe("fake-llm via the openai SDK", () => {
	test("models", async () => {
		const ids: string[] = [];
		for await (const m of client.models.list()) {
			ids.push(m.id);
		}
		expect(ids).toEqual(["fake-a", "fake-b"]);
	});

	test("reply streams deltas, finish stop, usage chunk, deterministic ids", async () => {
		await arm("s", [{ reply: "hello big world" }]);
		const chunks = await streamAll("s");
		expect(chunks.map((c) => c.id)).toEqual(chunks.map(() => "chatcmpl-1"));
		expect(chunks.map(deltaText).join("")).toBe("hello big world");
		expect(finishOf(chunks)).toBe("stop");
		expect(chunks.at(-1)?.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
		expect(chunks[0]?.created).toBe(1_700_000_001);
	});

	test("usage chunk only with include_usage", async () => {
		await arm("s", [{ reply: "x" }]);
		const chunks = await streamAll("s", false);
		expect(chunks.some((c) => c.usage !== undefined && c.usage !== null)).toBe(false);
	});

	test("non-stream reply", async () => {
		await arm("s", [{ reply: "plain" }, { toolCall: { name: "t", args: { a: 1 } } }]);
		const r = await ask("s");
		expect(replyText(r)).toBe("plain");
		expect(firstChoice(r).finish_reason).toBe("stop");
		const r2 = await ask("s");
		const call = firstChoice(r2).message.tool_calls?.[0];
		expect(firstChoice(r2).finish_reason).toBe("tool_calls");
		expect(call?.type === "function" ? call.function.arguments : undefined).toBe('{"a":1}');
	});

	test("toolCall and toolCalls", async () => {
		await arm("s", [
			{ toolCall: { name: "effect", args: { key: "k1" } } },
			{
				toolCalls: [
					{ name: "a", args: {} },
					{ name: "b", args: { x: 2 } },
				],
			},
		]);
		const c1 = await streamAll("s");
		const tc = toolDeltas(c1);
		expect(tc[0]).toMatchObject({ id: "call_1_0", function: { name: "effect" } });
		expect(tc.map((t) => t.function?.arguments ?? "").join("")).toBe('{"key":"k1"}');
		expect(finishOf(c1)).toBe("tool_calls");
		const c2 = await streamAll("s");
		const ids = toolDeltas(c2).flatMap((t) => (t.id === undefined ? [] : [t.id]));
		expect(ids).toEqual(["call_2_0", "call_2_1"]);
	});

	test("empty: stop with no content", async () => {
		await arm("s", ["empty"]);
		const chunks = await streamAll("s");
		expect(chunks.map(deltaText).join("")).toBe("");
		expect(finishOf(chunks)).toBe("stop");
	});

	test("http steps carry status, OpenAI error body, retry-after", async () => {
		await arm("s", [
			{ http: { status: 503 } },
			{ http: { status: 429, retryAfter: 1 } },
			{ http: { status: 401, code: "invalid_api_key" } },
			{ http: { status: 429, code: "insufficient_quota" } },
			{ http: { status: 402, message: "billing problem" } },
			{ http: { status: 418, message: "weird" } },
		]);
		const e1 = await apiError("s");
		const e2 = await apiError("s");
		const e3 = await apiError("s");
		const e4 = await apiError("s");
		const e5 = await apiError("s");
		const e6 = await apiError("s");
		expect([e1.status, e1.type]).toEqual([503, "server_error"]);
		expect([e2.status, e2.headers?.get("retry-after")]).toEqual([429, "1"]);
		expect([e3.status, e3.code, e3.message]).toEqual([401, "invalid_api_key", "401 Incorrect API key provided: fake-key."]);
		expect([e4.status, e4.code, e4.type]).toEqual([429, "insufficient_quota", "insufficient_quota"]);
		expect([e5.status, e5.message, e6.status, e6.message]).toEqual([402, "402 billing problem", 418, "418 weird"]);
	});

	test("explicit http 500 and 403", async () => {
		await arm("s", [{ http: { status: 500 } }, { http: { status: 403 } }]);
		const e1 = await apiError("s");
		const e2 = await apiError("s");
		expect([e1.status, e1.type, e1.message]).toEqual([500, "server_error", "500 The server had an error while processing your request"]);
		expect([e2.status, e2.type, e2.message]).toEqual([403, "invalid_request_error", "403 You are not allowed to access this resource"]);
	});

	test("refuse destroys the socket", async () => {
		await arm("s", ["refuse"]);
		expect(await fails("s")).toBeInstanceOf(OpenAI.APIConnectionError);
	});

	test("dropAfter streams N chunks then destroys the socket", async () => {
		await arm("s", [{ dropAfter: { text: "one two three four", chunks: 2 } }]);
		const seen: string[] = [];
		let err: unknown;
		try {
			for await (const c of await streamOf("s", false)) {
				seen.push(deltaText(c));
			}
		} catch (e: unknown) {
			err = e;
		}
		expect(err).toBeDefined();
		expect(seen.join("")).toBe("one two ");
	});

	test("noFinish: text then [DONE] without finish_reason", async () => {
		await arm("s", [{ noFinish: { text: "partial" } }]);
		const chunks = await streamAll("s");
		expect(chunks.map(deltaText).join("")).toBe("partial");
		expect(finishOf(chunks)).toBeUndefined();
	});

	test("malformed SSE chunk fails the SDK parse", async () => {
		await arm("s", ["malformed"]);
		await expect(streamAll("s")).rejects.toBeDefined();
	});

	test("hang is ended cleanly by /release", async () => {
		await arm("s", ["hang", "hang", { reply: "after" }]);
		const p = streamAll("s");
		await expect.poll(async () => (await adminState()).openStreams).toBe(1);
		await admin("release", { script: "s" });
		const chunks = await p;
		expect(finishOf(chunks)).toBe("stop");
		expect((await adminState()).openStreams).toBe(0);
	});

	test("hang is aborted on client abort", async () => {
		await arm("s", ["hang", "hang", { reply: "after" }]);
		const p = streamAll("s");
		await expect.poll(async () => (await adminState()).openStreams).toBe(1);
		await admin("release", { script: "s" });
		await p;

		const ac = new AbortController();
		const p2 = client.chat.completions.create({ model: "fake-a", stream: true, messages: userMsg("s") }, { signal: ac.signal }).catch((e: unknown) => e);
		await expect.poll(async () => (await adminState()).openStreams).toBe(1);
		ac.abort();
		await p2;
		await expect.poll(async () => (await adminState()).openStreams).toBe(0);
		const log = await adminRequests("s");
		expect(log.map((r) => r.aborted)).toEqual([false, true]);
	});

	test("slow delays then serves the inner step", async () => {
		await arm("s", [{ slow: { ms: 150, then: { reply: "late" } } }]);
		const t0 = performance.now();
		const r = await ask("s");
		const elapsed = performance.now() - t0;
		expect(elapsed).toBeGreaterThanOrEqual(140);
		expect(replyText(r)).toBe("late");
		expect((await adminRequests("s"))[0]?.served).toBe("slow>reply");
	});

	test("crashParent sets crashRequested and hangs until release", async () => {
		await arm("s", ["crashParent"]);
		const p = ask("s");
		await expect.poll(async () => (await adminState()).crashRequested).toBe(true);
		await admin("release", {});
		expect(firstChoice(await p).finish_reason).toBe("stop");
	});
});

describe("fake-llm robustness", () => {
	test("reset cancels pending slow work: nothing served/crashed later", async () => {
		await arm("s", [{ slow: { ms: 300, then: { crashParent: true } } }]);
		const p = fails("s");
		await expect.poll(async () => (await adminState()).pendingTimers).toBe(1);
		await admin("reset", {});
		expect(await p).toBeInstanceOf(OpenAI.APIConnectionError);
		await sleep(400);
		expect(await adminState()).toMatchObject({ crashRequested: false, openStreams: 0, pendingTimers: 0, requestCount: 0 });
	});

	test("peakInflight tracks the highest concurrent requests and reset clears it", async () => {
		await arm("s", [{ slow: { ms: 200, then: { reply: "x" } } }, { slow: { ms: 200, then: { reply: "y" } } }]);
		await Promise.all([ask("s"), ask("s")]);
		expect((await adminState()).peakInflight).toBe(2);
		await admin("reset", {});
		expect((await adminState()).peakInflight).toBe(0);
	});

	test("reset cancels hung requests too", async () => {
		await arm("s", ["hang"]);
		const p = fails("s");
		await expect.poll(async () => (await adminState()).openStreams).toBe(1);
		await admin("reset", {});
		expect(await p).toBeInstanceOf(OpenAI.APIConnectionError);
		expect((await adminState()).openStreams).toBe(0);
	});

	test("client abort clears slow timer", async () => {
		await arm("s", [{ slow: { ms: 10_000, then: { reply: "x" } } }]);
		const ac = new AbortController();
		const p = client.chat.completions.create({ model: "fake-a", messages: userMsg("s") }, { signal: ac.signal }).catch((e: unknown) => e);
		await expect.poll(async () => (await adminState()).pendingTimers).toBe(1);
		ac.abort();
		await p;
		await expect.poll(async () => (await adminState()).pendingTimers).toBe(0);
	});

	test("close() with a 10s slow request resolves fast and leaves no timer", async () => {
		const f = await startFakeLlm({ port: 0 });
		const c = new OpenAI({ baseURL: f.baseUrl, apiKey: "k", maxRetries: 0 });
		await fetch(`${f.url}/__admin/scripts`, { method: "POST", body: JSON.stringify({ name: "s", steps: [{ slow: { ms: 10_000, then: { reply: "x" } } }] }) });
		const p = c.chat.completions.create({ model: "fake-a", messages: userMsg("s") }).catch((e: unknown) => e);
		await expect.poll(() => f.state().pendingTimers).toBe(1);
		const t0 = performance.now();
		await f.close();
		const elapsed = performance.now() - t0;
		expect(elapsed).toBeLessThan(2000);
		expect(f.state().pendingTimers).toBe(0);
		expect(await p).toBeInstanceOf(OpenAI.APIConnectionError);
	});

	test("invalid steps are rejected at arm time with 400", async () => {
		const bad: unknown[] = [
			"bogus",
			"reply",
			{ bogus: true },
			{ reply: 5 },
			{ reply: "a", extra: 1 },
			{ toolCall: {} },
			{ toolCalls: [] },
			{ toolCalls: [{ name: 1 }] },
			{ http: { status: "x" } },
			{ http: { status: 99 } },
			{ dropAfter: { text: "a" } },
			{ noFinish: {} },
			{ slow: { ms: -1, then: "hang" } },
			{ slow: { ms: 1, then: "nope" } },
			{ hang: false },
			7,
			null,
		];
		const results: { step: string; status: number; errorType: string }[] = [];
		for (const step of bad) {
			for (const [path, body] of [
				["scripts", { name: "s", steps: [step] }],
				["default", { steps: [step] }],
			] as const) {
				const r = await fetch(`${fake.url}/__admin/${path}`, { method: "POST", body: JSON.stringify(body) });
				const json: unknown = await r.json();
				results.push({ step: JSON.stringify(step), status: r.status, errorType: isRecord(json) ? typeof json.error : "none" });
			}
		}
		expect(results.filter((r) => r.status !== 400 || r.errorType !== "string")).toEqual([]);
		expect((await adminState()).cursors).toEqual({});
	});

	test("markers are found in assistant, tool, and content-array user messages", async () => {
		await arm("m", [{ reply: "1" }, { reply: "2" }, { reply: "3" }]);
		const m = (messages: MessageParam[]) => client.chat.completions.create({ model: "fake-a", messages });
		await m([
			{ role: "assistant", content: mark("m", "a") },
			{ role: "user", content: "x" },
		]);
		await m([
			{ role: "user", content: "x" },
			{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "t", arguments: "{}" } }] },
			{ role: "tool", tool_call_id: "c", content: mark("m", "tool") },
		]);
		await m([
			{
				role: "user",
				content: [
					{ type: "text", text: "pre " },
					{ type: "text", text: mark("m") },
				],
			},
		]);
		const log = await adminRequests("m");
		expect(log.map((r) => r.served)).toEqual(["reply", "reply", "reply"]);
		expect(log.map((r) => r.messages.some((x) => x.hasMarker))).toEqual([true, true, true]);
	});
});

describe("fake-llm admin semantics", () => {
	test("marker binds scripts; others use default; cursors independent", async () => {
		await arm("a", [{ reply: "A1" }, { reply: "A2" }]);
		await arm("b", [{ reply: "B1" }]);
		await admin("default", { steps: [{ reply: "D1" }] });
		const text = async (r: Promise<Completion>) => replyText(await r);
		expect(await text(ask("a"))).toBe("A1");
		expect(await text(ask("b"))).toBe("B1");
		expect(await text(ask("a"))).toBe("A2");
		expect(await text(client.chat.completions.create({ model: "fake-a", messages: [{ role: "user", content: "no marker" }] }))).toBe("D1");
		expect((await adminState()).cursors).toEqual({ a: 2, b: 1 });
	});

	test("marker in any message (e.g. earlier user message) binds", async () => {
		await arm("a", [{ reply: "A1" }]);
		const r = await client.chat.completions.create({
			model: "fake-a",
			messages: [
				{ role: "user", content: mark("a") },
				{ role: "assistant", content: "x" },
				{ role: "user", content: "continue" },
			],
		});
		expect(replyText(r)).toBe("A1");
	});

	test("outage overrides and does not advance the cursor", async () => {
		await arm("s", [{ reply: "one" }]);
		await admin("outage", { mode: "http", status: 503 });
		const during503 = await apiError("s");
		await admin("outage", { mode: "http", status: 500, body: { error: { message: "custom", type: "server_error" } } });
		const duringCustom = await apiError("s");
		await admin("outage", { mode: "refuse" });
		const duringRefuse = await fails("s");
		await admin("outage", { mode: "hang" });
		const p = ask("s");
		await expect.poll(async () => (await adminState()).openStreams).toBe(1);
		await admin("release", {});
		await p;
		const cursorDuring = (await adminState()).cursors.s;
		await admin("outage", { mode: "off" });
		const after = replyText(await ask("s"));
		const log = (await adminRequests("s")).map((r) => [r.cursor, r.served]);
		expect({
			status: during503.status,
			message: duringCustom.message,
			refuse: duringRefuse instanceof OpenAI.APIConnectionError,
			cursorDuring,
			after,
			log,
			exhausted: (await adminState()).exhausted,
		}).toEqual({
			status: 503,
			message: "500 custom",
			refuse: true,
			cursorDuring: 0,
			after: "one",
			log: [
				[0, "outage:http"],
				[0, "outage:http"],
				[0, "outage:refuse"],
				[0, "outage:hang"],
				[0, "reply"],
			],
			exhausted: [],
		});
	});

	test("scoped outage only hits the listed scripts; others keep being served", async () => {
		await arm("s", [{ reply: "s1" }]);
		await arm("t", [{ reply: "t1" }]);
		await admin("outage", { mode: "http", status: 503, scripts: ["t"] });
		const sReply = replyText(await ask("s"));
		const tErr = await apiError("t");
		const during = await adminState();
		await admin("outage", { mode: "off" });
		const tReply = replyText(await ask("t"));
		const after = await adminState();
		expect({ sReply, tStatus: tErr.status, tCursor: during.cursors.t, tReply }).toEqual({ sReply: "s1", tStatus: 503, tCursor: 0, tReply: "t1" });
		expect(during.outage).toMatchObject({ mode: "http", scripts: ["t"] });
		expect(after.outage).toEqual({ mode: "off" });
	});

	test("outage rejects a non-array scripts list", async () => {
		const bad = await fetch(`${fake.url}/__admin/outage`, { method: "POST", body: JSON.stringify({ mode: "http", scripts: "t" }) });
		expect(bad.status).toBe(400);
	});

	test("exhausted → 599 SCRIPT_EXHAUSTED + state flag; unarmed marker too", async () => {
		await arm("s", [{ reply: "only" }]);
		await ask("s");
		const e = await apiError("s");
		await ask("ghost").catch(() => undefined);
		await client.chat.completions.create({ model: "fake-a", messages: [{ role: "user", content: "plain" }] }).catch(() => undefined);
		const exhausted = [...(await adminState()).exhausted].sort();
		await arm("s", [{ reply: "re" }]); // re-arming clears the flag and resets the cursor
		const afterRearm = (await adminState()).exhausted;
		expect({ status: e.status, code: e.code, exhausted, rearmedStillExhausted: afterRearm.includes("s"), reply: replyText(await ask("s")) }).toEqual({
			status: 599,
			code: "SCRIPT_EXHAUSTED",
			exhausted: ["default", "ghost", "s"],
			rearmedStillExhausted: false,
			reply: "re",
		});
	});

	test("reset clears scripts, default, outage, log, flags", async () => {
		await arm("s", [{ reply: "x" }]);
		await admin("outage", { mode: "refuse" });
		await ask("s").catch(() => undefined);
		await admin("reset", {});
		const st = await adminState();
		expect(st).toMatchObject({ cursors: {}, outage: { mode: "off" }, exhausted: [], crashRequested: false, requestCount: 0, openStreams: 0 });
		expect(await admin("requests")).toEqual([]);
	});

	test("bad admin input → 400, unknown → 404", async () => {
		const r = await fetch(`${fake.url}/__admin/outage`, { method: "POST", body: JSON.stringify({ mode: "nope" }) });
		expect(r.status).toBe(400);
		expect((await fetch(`${fake.url}/__admin/zzz`)).status).toBe(404);
	});

	test("request log records messages, tools, effort, model", async () => {
		await arm("s", [{ toolCall: { name: "effect", args: {} } }, { reply: "done" }]);
		await client.chat.completions.create({
			model: "fake-b",
			reasoning_effort: "high",
			tools: [{ type: "function", function: { name: "effect", parameters: { type: "object", properties: {} } } }],
			messages: [{ role: "user", content: mark("s", "start") }],
		});
		await client.chat.completions.create({
			model: "fake-b",
			messages: [
				{ role: "user", content: mark("s", "start") },
				{ role: "assistant", content: null, tool_calls: [{ id: "call_1_0", type: "function", function: { name: "effect", arguments: "{}" } }] },
				{ role: "tool", tool_call_id: "call_1_0", content: "ok:k1" },
				{ role: "user", content: "Continue the task" },
			],
		});
		const log = await adminRequests("s");
		const a = log.at(0);
		const b = log.at(1);
		expect(a).toMatchObject({
			seq: 1,
			script: "s",
			cursor: 0,
			served: "toolCall",
			model: "fake-b",
			tools: ["effect"],
			reasoningEffort: "high",
			aborted: false,
		});
		expect(b).toMatchObject({ seq: 2, cursor: 1, served: "reply", lastUserText: "Continue the task", reasoningEffort: null });
		const messages = b?.messages ?? [];
		expect(messages.map((m) => m.digest)).toEqual(messages.map(() => expect.stringMatching(/^[0-9a-f]{12}$/) as unknown));
		expect(messages[0]?.text).toContain("start");
		expect(messages.map((m, i) => ({ ...m, digest: "<digest>", text: i === 0 ? "<start>" : m.text }))).toEqual([
			{ role: "user", digest: "<digest>", hasMarker: true, text: "<start>" },
			{ role: "assistant", digest: "<digest>", hasMarker: false, toolCallIds: ["call_1_0"], text: "" },
			{ role: "tool", digest: "<digest>", hasMarker: false, toolCallId: "call_1_0", text: "ok:k1" },
			{ role: "user", digest: "<digest>", hasMarker: false, text: "Continue the task" },
		]);
	});

	test("request log is empty for an unknown script", async () => {
		expect(await adminRequests("other")).toEqual([]);
	});
});

// ── Real pi provider: capture error strings into a golden file ─────

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(here, "corpora", "errors.golden.json");
const FAULTS: Record<string, StepInput> = {
	"http-503": { http: { status: 503 } },
	"http-429-retry-after": { http: { status: 429, retryAfter: 1 } },
	"http-500": { http: { status: 500 } },
	"http-401-invalid_api_key": { http: { status: 401, code: "invalid_api_key" } },
	"http-403": { http: { status: 403 } },
	"http-429-insufficient_quota": { http: { status: 429, code: "insufficient_quota" } },
	"http-402-billing": { http: { status: 402, message: "billing hard limit reached" } },
	"http-418-weird": { http: { status: 418, message: "weird" } },
	refuse: "refuse",
	"dropAfter-2": { dropAfter: { text: "alpha beta gamma delta", chunks: 2 } },
	noFinish: { noFinish: { text: "partial text" } },
	malformed: "malformed",
	empty: "empty",
	"script-exhausted": { reply: "unused" },
};

interface Brief {
	stopReason: string | null;
	errorMessage: string | null;
}
interface PiMsg {
	role: string;
	content: unknown;
	stopReason?: string;
	errorMessage?: string;
}
interface PiRun extends Brief {
	messages: PiMsg[];
	last: PiMsg | undefined;
	crashSeen: boolean | undefined;
}
/** Golden JSON is compared exactly as parsed (no projection). */
const parseBriefMap = (text: string): unknown => JSON.parse(text);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const toPiMsg = (m: unknown): PiMsg => {
	const r = isRecord(m) ? m : {};
	return { role: str(r.role) ?? "", content: r.content, stopReason: str(r.stopReason), errorMessage: str(r.errorMessage) };
};
const parts = (m: PiMsg | undefined): Record<string, unknown>[] => (Array.isArray(m?.content) ? m.content.filter(isRecord) : []);
const textsOf = (m: PiMsg | undefined): string[] => parts(m).map((c) => str(c.text) ?? "");
const toolResultTexts = (r: PiRun): string[] => r.messages.filter((m) => m.role === "toolResult").flatMap((m) => textsOf(m).slice(0, 1));

describe("pi provider error corpus", () => {
	let root: string;
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "fake-llm-pi-"));
		await mkdir(join(root, "agent"), { recursive: true });
		await mkdir(join(root, "project"), { recursive: true });
		await writeFile(
			join(root, "agent", "models.json"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: fake.baseUrl,
						api: "openai-completions",
						apiKey: "fake-key",
						models: [{ id: "fake-a" }, { id: "fake-b", reasoning: true }],
					},
				},
			}),
		);
	});
	afterAll(() => rm(root, { recursive: true, force: true }));

	const echoTool = defineTool({
		name: "echo",
		label: "Echo",
		description: "echo",
		parameters: Type.Object({ v: Type.Optional(Type.String()) }),
		execute: (_id, p) => Promise.resolve({ content: [{ type: "text" as const, text: `echoed:${p.v ?? ""}` }], details: {} }),
	});
	const brief = (r: PiRun): Brief => ({ stopReason: r.stopReason, errorMessage: r.errorMessage });

	async function runPi(name: string, step: StepInput | StepInput[], interrupt?: "abort" | "crash"): Promise<PiRun> {
		const agentDir = join(root, "agent");
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: join(root, "project"),
			agentDir,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const model = modelRuntime.getModel("fake", "fake-a");
		if (model === undefined) {
			throw new Error("fake/fake-a not registered");
		}
		const { session } = await createAgentSession({
			cwd: join(root, "project"),
			agentDir,
			modelRuntime,
			resourceLoader,
			model,
			noTools: "all",
			customTools: [echoTool],
			tools: ["echo"],
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.inMemory({ retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } }),
		});
		await arm(name, name === "script-exhausted" ? [] : Array.isArray(step) ? step : [step]);
		const prompting = session.prompt(mark(name, "do it")).catch((e: unknown) => ({ thrown: String(e) }));
		let crashSeen: boolean | undefined;
		if (interrupt !== undefined) {
			await expect.poll(async () => (await adminState()).openStreams, { timeout: 10_000 }).toBe(1);
			crashSeen = (await adminState()).crashRequested;
			await session.abort();
		}
		await prompting;
		const messages: PiMsg[] = session.messages.map(toPiMsg);
		session.dispose();
		const last = [...messages].reverse().find((m) => m.role === "assistant");
		return { stopReason: last?.stopReason ?? null, errorMessage: last?.errorMessage ?? null, messages, last, crashSeen };
	}

	/** Pure helpers (no conditionals in the test bodies). */
	const writeGolden = async (sorted: Record<string, Brief>) => {
		if (process.env.UPDATE_GOLDEN === "1") {
			await mkdir(dirname(GOLDEN), { recursive: true });
			await writeFile(GOLDEN, `${JSON.stringify(sorted, null, "\t")}\n`);
		}
		if (!existsSync(GOLDEN)) {
			throw new Error(`golden file missing: ${GOLDEN} (run with UPDATE_GOLDEN=1 to create it)`);
		}
		return parseBriefMap(await readFile(GOLDEN, "utf8"));
	};

	test("errors.golden.json matches what the real pi provider reports", async () => {
		const actual: Record<string, Brief> = {};
		for (const [name, step] of Object.entries(FAULTS)) {
			actual[name] = brief(await runPi(name, step));
		}
		actual["hang+abort"] = brief(await runPi("hang", "hang", "abort"));
		const sorted = Object.fromEntries(Object.entries(actual).sort(([a], [b]) => a.localeCompare(b)));
		const golden = await writeGolden(sorted);
		expect(sorted).toEqual(golden);
	}, 120_000);

	test("successful reply through real pi", async () => {
		const ok = await runPi("ok", { reply: "all good" });
		expect([ok.stopReason, textsOf(ok.last).join("")]).toEqual(["stop", "all good"]);
	}, 60_000);

	test("toolCall through real pi", async () => {
		const tc = await runPi("tc", [{ toolCall: { name: "echo", args: { v: "one" } } }, { reply: "done" }]);
		expect(toolResultTexts(tc)).toEqual(["echoed:one"]);
		expect(textsOf(tc.last)[0]).toBe("done");
	}, 60_000);

	test("toolCalls through real pi", async () => {
		const tcs = await runPi("tcs", [
			{
				toolCalls: [
					{ name: "echo", args: { v: "a" } },
					{ name: "echo", args: { v: "b" } },
				],
			},
			{ reply: "done2" },
		]);
		const firstAssistant = tcs.messages.find((m) => m.role === "assistant");
		expect(toolResultTexts(tcs)).toEqual(["echoed:a", "echoed:b"]);
		expect(parts(firstAssistant).filter((c) => c.type === "toolCall")).toHaveLength(2);
	}, 60_000);

	test("slow→reply through real pi", async () => {
		const slow = await runPi("slow", { slow: { ms: 100, then: { reply: "late" } } });
		expect([slow.stopReason, textsOf(slow.last)[0]]).toEqual(["stop", "late"]);
	}, 60_000);

	test("crashParent through real pi", async () => {
		const crash = await runPi("crash", "crashParent", "crash");
		expect(crash.stopReason).toBe("aborted");
		expect(crash.crashSeen).toBe(true);
		expect((await adminState()).crashRequested).toBe(true);
	}, 60_000);
});
