import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { latestPiDependencies, resolveLatestPi, resolvePinnedLatestPi } from "../../scripts/pi-release.mjs";

// One line of the stub npm's call log: the arguments of one call, which must be strings.
function parseCallArgs(line: string): string[] {
	const args: unknown = JSON.parse(line);
	if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
		throw new Error(`The stub npm logged a call that is not an array of strings: ${line}`);
	}
	return args;
}

// resolveLatestPi reaches npm through the npm_execpath seam: a stub npm-cli.js answers each lookup.
async function withStubNpm(
	versionStdout: string,
	typeboxStdout: string,
	run: (temp: string, calls: () => string[][], options: { env: NodeJS.ProcessEnv }) => Promise<void>,
): Promise<void> {
	const temp = mkdtempSync(join(tmpdir(), "compat-resolve-latest-pi-"));
	const callLog = join(temp, "calls.jsonl");
	const stub = join(temp, "npm-cli.js");
	writeFileSync(
		stub,
		`
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + "\\n");
if (args.includes("version")) process.stdout.write(${JSON.stringify(versionStdout)});
else if (args.includes("dependencies.typebox")) process.stdout.write(${JSON.stringify(typeboxStdout)});
else process.stdout.write("unexpected npm args: " + args.join(" "));
`,
	);
	try {
		await run(temp, () => readFileSync(callLog, "utf8").trim().split("\n").map(parseCallArgs), {
			env: { ...process.env, npm_execpath: stub },
		});
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

test("resolveLatestPi rejects when npm prints no latest version, without a TypeBox lookup", async () => {
	await withStubNpm("", "", async (temp, calls, options) => {
		await expect(resolveLatestPi(temp, options)).rejects.toSatisfy((error: Error) => {
			expect(error.message).toMatch(/did not declare a usable version/);
			expect(error.message).toContain(JSON.stringify(""));
			return true;
		});
		expect(calls().length).toBe(1);
	});
});

test("resolveLatestPi rejects when npm resolves several latest versions, quoting its output", async () => {
	const stdout = '["1.0.0","1.1.0"]';
	await withStubNpm(stdout, "", async (temp, calls, options) => {
		await expect(resolveLatestPi(temp, options)).rejects.toSatisfy((error: Error) => {
			expect(error.message).toMatch(/did not declare a usable version/);
			expect(error.message).toContain(JSON.stringify(stdout));
			return true;
		});
		expect(calls().length).toBe(1);
	});
});

test("resolveLatestPi rejects when the resolved Pi version declares no TypeBox dependency", async () => {
	await withStubNpm('["1.2.0"]', "", async (temp, calls, options) => {
		await expect(resolveLatestPi(temp, options)).rejects.toSatisfy((error: Error) => {
			expect(error.message).toMatch(/Pi coding-agent 1\.2\.0 did not declare a usable TypeBox version/);
			expect(error.message).toContain(JSON.stringify(""));
			return true;
		});
		expect(calls().map((args) => args[1])).toStrictEqual(["@earendil-works/pi-coding-agent@latest", "@earendil-works/pi-coding-agent@1.2.0"]);
	});
});

test("resolveLatestPi resolves the Pi version and the TypeBox version it requires", async () => {
	await withStubNpm('["1.2.0"]', '["1.3.27"]', async (temp, _calls, options) => {
		expect(await resolveLatestPi(temp, options)).toStrictEqual({ piVersion: "1.2.0", typeboxVersion: "1.3.27" });
	});
});

test("latestPiDependencies pins the three peers and TypeBox exactly", () => {
	expect(latestPiDependencies({ piVersion: "1.2.0", typeboxVersion: "1.3.27" })).toStrictEqual({
		"@earendil-works/pi-ai": "1.2.0",
		"@earendil-works/pi-coding-agent": "1.2.0",
		"@earendil-works/pi-tui": "1.2.0",
		typebox: "1.3.27",
	});
});

// Each test controls its own COMPAT_* env: clear both, then optionally set what the test needs.
function withUnsetPiEnv(mutate?: () => void): void {
	delete process.env.COMPAT_PI_VERSION;
	delete process.env.COMPAT_TYPEBOX_VERSION;
	mutate?.();
}

test("resolvePinnedLatestPi returns the pins supplied by the workflow job", () => {
	withUnsetPiEnv(() => {
		process.env.COMPAT_PI_VERSION = "9.9.9";
		process.env.COMPAT_TYPEBOX_VERSION = "8.8.8";
	});
	expect(resolvePinnedLatestPi()).toStrictEqual({ piVersion: "9.9.9", typeboxVersion: "8.8.8" });
});

test("resolvePinnedLatestPi fails closed when neither pin is set", () => {
	withUnsetPiEnv();
	expect(() => resolvePinnedLatestPi()).toThrow(/COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION must be set/);
});

test("resolvePinnedLatestPi fails closed when only one pin is set", () => {
	withUnsetPiEnv(() => {
		process.env.COMPAT_PI_VERSION = "9.9.9";
	});
	expect(() => resolvePinnedLatestPi()).toThrow(/Set both COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION/);
});
