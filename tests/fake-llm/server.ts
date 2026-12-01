// Fake OpenAI-compatible LLM server for the resumable-spawn conformance suite.
// Single file, zero dependencies (node:http). Design: 06-fake-llm-server.md.
//
// Module:  const fake = await startFakeLlm({ port: 0 });  ...  await fake.close();
// CLI:     node --import ./register-loader.mjs tests/fake-llm/server.ts --port 0 [--port-file <path>]
//          Without --port-file the first stdout line is {"port":N}; with it stdout stays silent.
//
// Design choices where the doc leaves room:
// - `crashParent` sets state.crashRequested and then behaves like `hang` (the runner SIGKILLs pi;
//   /release or reset ends it with a clean stop).
// - A marker naming a script that was never armed is treated as exhausted (HTTP 599).
// - Steps are objects with one key (`{reply:"x"}`); no-arg steps also accept a bare string ("hang").
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { pathToFileURL } from "node:url";

interface ToolCallSpec {
	name: string;
	args?: unknown;
}
interface HttpStep {
	status: number;
	code?: string;
	message?: string;
	retryAfter?: number;
}
type Step =
	| { reply: string }
	| { toolCall: ToolCallSpec }
	| { toolCalls: ToolCallSpec[] }
	| { empty: true }
	| { http: HttpStep }
	| { refuse: true }
	| { dropAfter: { text: string; chunks: number } }
	| { noFinish: { text: string } }
	| { malformed: true }
	| { hang: true }
	| { slow: { ms: number; then: Step } }
	| { crashParent: true };
type StepKind = "reply" | "toolCall" | "toolCalls" | "empty" | "http" | "refuse" | "dropAfter" | "noFinish" | "malformed" | "hang" | "slow" | "crashParent";
export type StepInput = Step | "empty" | "refuse" | "malformed" | "hang" | "crashParent";

type OutageMode = "off" | "http" | "refuse" | "hang";
/** `scripts`: when set, the outage only affects requests of these script names (`default` = the parent's default script). */
interface Outage {
	mode: OutageMode;
	status?: number;
	body?: unknown;
	scripts?: string[];
}

interface LoggedMessage {
	role: string;
	digest: string;
	hasMarker: boolean;
	toolCallIds?: string[];
	toolCallId?: string;
	text?: string;
}
export interface RequestRecord {
	seq: number;
	script: string;
	cursor: number;
	/** Step kind served; `outage:<mode>`, `exhausted`, or `slow>kind`. */
	served: string;
	model: string;
	tools: string[];
	messages: LoggedMessage[];
	lastUserText: string;
	reasoningEffort: string | null;
	aborted: boolean;
}
export interface FakeLlmState {
	cursors: Record<string, number>;
	defaultCursor: number;
	outage: Outage;
	openStreams: number;
	/** Highest number of simultaneously in-flight chat requests since start/reset. */
	peakInflight: number;
	exhausted: string[];
	crashRequested: boolean;
	requestCount: number;
	/** Live `slow`/delay timers (should be 0 when idle, after abort, reset or close). */
	pendingTimers: number;
}
export interface FakeLlm {
	port: number;
	url: string;
	/** Base URL for provider config, e.g. http://127.0.0.1:PORT/v1 */
	baseUrl: string;
	close(): Promise<void>;
	/** Directly read the admin state / log (same data as the HTTP admin API). */
	state(): FakeLlmState;
	requests(script?: string): RequestRecord[];
}

const MARKER = /⟦script:([^⟧\s]+)⟧/;
const EPOCH = 1_700_000_000;
const DEFAULT_SCRIPT = "default";

interface Script {
	steps: Step[];
	cursor: number;
}
interface OpenStream {
	script: string;
	release: (text?: string) => void;
}
interface ChatMessage {
	role?: unknown;
	content?: unknown;
	tool_calls?: unknown;
	tool_call_id?: unknown;
	id?: unknown;
}
interface ChatTool {
	function?: unknown;
	name?: unknown;
}
interface ChatRequest {
	messages?: unknown;
	stream?: unknown;
	stream_options?: unknown;
	model?: unknown;
	tools?: unknown;
	reasoning_effort?: unknown;
}
const asChatMessage = (value: unknown): ChatMessage => {
	if (!isRecord(value)) {
		return {};
	}
	return { role: value.role, content: value.content, tool_calls: value.tool_calls, tool_call_id: value.tool_call_id, id: value.id };
};
const asChatTool = (value: unknown): ChatTool => {
	if (!isRecord(value)) {
		return {};
	}
	return { function: value.function, name: value.name };
};
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const FLAG_KINDS = ["empty", "refuse", "malformed", "hang", "crashParent"];
const isOutageMode = (v: unknown): v is OutageMode => v === "off" || v === "http" || v === "refuse" || v === "hang";
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown, min: number) => typeof v === "number" && Number.isFinite(v) && v >= min;
function checkToolCall(c: unknown, where: string): asserts c is ToolCallSpec {
	if (!isRecord(c) || typeof c.name !== "string" || c.name === "") {
		throw new Error(`${where}: needs a non-empty string "name"`);
	}
}
function normalize(input: unknown): Step {
	if (typeof input === "string") {
		if (!FLAG_KINDS.includes(input)) {
			throw new Error(`invalid step string ${JSON.stringify(input)} (bare strings allowed: ${FLAG_KINDS.join(", ")})`);
		}
		switch (input) {
			case "empty":
				return { empty: true };
			case "refuse":
				return { refuse: true };
			case "malformed":
				return { malformed: true };
			case "hang":
				return { hang: true };
			case "crashParent":
				return { crashParent: true };
			default:
				throw new Error(`invalid step string ${JSON.stringify(input)}`);
		}
	}
	if (!isRecord(input) || Object.keys(input).length !== 1) {
		throw new Error(`invalid step (need an object with exactly one key): ${JSON.stringify(input)}`);
	}
	const kind = Object.keys(input)[0];
	const v = input[kind];
	switch (kind) {
		case "reply":
			if (typeof v !== "string") {
				throw new Error("reply: payload must be a string");
			}
			break;
		case "toolCall":
			checkToolCall(v, "toolCall");
			break;
		case "toolCalls":
			if (!Array.isArray(v) || v.length === 0) {
				throw new Error("toolCalls: payload must be a non-empty array");
			}
			v.forEach((c) => {
				checkToolCall(c, "toolCalls[]");
			});
			break;
		case "empty":
		case "refuse":
		case "malformed":
		case "hang":
		case "crashParent":
			if (v !== true) {
				throw new Error(`${kind}: payload must be true`);
			}
			break;
		case "http":
			if (!isRecord(v) || typeof v.status !== "number" || !Number.isInteger(v.status) || v.status < 100 || v.status > 599) {
				throw new Error("http: status must be an integer 100-599");
			}
			if (v.code !== undefined && typeof v.code !== "string") {
				throw new Error("http: code must be a string");
			}
			if (v.message !== undefined && typeof v.message !== "string") {
				throw new Error("http: message must be a string");
			}
			if (v.retryAfter !== undefined && !isNum(v.retryAfter, 0)) {
				throw new Error("http: retryAfter must be a non-negative number");
			}
			break;
		case "dropAfter":
			if (!isRecord(v) || typeof v.text !== "string" || typeof v.chunks !== "number" || !Number.isInteger(v.chunks) || v.chunks < 0) {
				throw new Error("dropAfter: needs {text: string, chunks: non-negative integer}");
			}
			break;
		case "noFinish":
			if (!isRecord(v) || typeof v.text !== "string") {
				throw new Error("noFinish: needs {text: string}");
			}
			break;
		case "slow":
			if (!isRecord(v) || typeof v.ms !== "number" || !isNum(v.ms, 0)) {
				throw new Error("slow: needs {ms: non-negative number, then: step}");
			}
			normalize(v.then);
			return { slow: { ms: v.ms, then: normalize(v.then) } };
		default:
			throw new Error(`unknown step kind ${JSON.stringify(kind)}`);
	}
	if (kind === "reply" && typeof v === "string") {
		return { reply: v };
	}
	if (kind === "toolCall") {
		checkToolCall(v, "toolCall");
		return { toolCall: v };
	}
	if (kind === "toolCalls" && Array.isArray(v)) {
		return {
			toolCalls: v.map((c) => {
				checkToolCall(c, "toolCalls[]");
				return c;
			}),
		};
	}
	if (kind === "empty") {
		return { empty: true };
	}
	if (kind === "refuse") {
		return { refuse: true };
	}
	if (kind === "malformed") {
		return { malformed: true };
	}
	if (kind === "hang") {
		return { hang: true };
	}
	if (kind === "crashParent") {
		return { crashParent: true };
	}
	if (kind === "http" && isRecord(v) && typeof v.status === "number") {
		return {
			http: {
				status: v.status,
				...(typeof v.code === "string" ? { code: v.code } : {}),
				...(typeof v.message === "string" ? { message: v.message } : {}),
				...(typeof v.retryAfter === "number" ? { retryAfter: v.retryAfter } : {}),
			},
		};
	}
	if (kind === "dropAfter" && isRecord(v) && typeof v.text === "string" && typeof v.chunks === "number") {
		return { dropAfter: { text: v.text, chunks: v.chunks } };
	}
	if (kind === "noFinish" && isRecord(v) && typeof v.text === "string") {
		return { noFinish: { text: v.text } };
	}
	throw new Error(`unknown step kind ${JSON.stringify(kind)}`);
}
function normalizeSteps(steps: unknown): Step[] {
	if (!Array.isArray(steps)) {
		throw new Error("steps must be an array");
	}
	return steps.map(normalize);
}
function kindOf(step: Step): StepKind {
	if ("reply" in step) {
		return "reply";
	}
	if ("toolCall" in step) {
		return "toolCall";
	}
	if ("toolCalls" in step) {
		return "toolCalls";
	}
	if ("empty" in step) {
		return "empty";
	}
	if ("http" in step) {
		return "http";
	}
	if ("refuse" in step) {
		return "refuse";
	}
	if ("dropAfter" in step) {
		return "dropAfter";
	}
	if ("noFinish" in step) {
		return "noFinish";
	}
	if ("malformed" in step) {
		return "malformed";
	}
	if ("hang" in step) {
		return "hang";
	}
	if ("slow" in step) {
		return "slow";
	}
	return "crashParent";
}
function contentText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		return content.map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : "")).join("");
	}
	return "";
}
const digest = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 12);

const ERROR_DEFAULTS: Record<number, { type: string; message: string; code: string | null }> = {
	400: { type: "invalid_request_error", message: "Bad request", code: null },
	401: { type: "invalid_request_error", message: "Incorrect API key provided: fake-key.", code: "invalid_api_key" },
	402: { type: "invalid_request_error", message: "Payment required", code: null },
	403: { type: "invalid_request_error", message: "You are not allowed to access this resource", code: null },
	404: { type: "invalid_request_error", message: "Not found", code: null },
	429: { type: "requests", message: "Rate limit reached for requests", code: "rate_limit_exceeded" },
	500: { type: "server_error", message: "The server had an error while processing your request", code: null },
	502: { type: "server_error", message: "Bad gateway", code: null },
	503: { type: "server_error", message: "The server is overloaded or not ready yet", code: null },
};
function errorBody(h: HttpStep): unknown {
	const d = ERROR_DEFAULTS[h.status] ?? { type: "api_error", message: `Error ${h.status}`, code: null };
	const quota = h.code === "insufficient_quota";
	return {
		error: {
			message: h.message ?? (quota ? "You exceeded your current quota, please check your plan and billing details." : d.message),
			type: quota ? "insufficient_quota" : d.type,
			param: null,
			code: h.code ?? d.code,
		},
	};
}

export async function startFakeLlm(opts: { port?: number; host?: string } = {}): Promise<FakeLlm> {
	const host = opts.host ?? "127.0.0.1";
	let scripts = new Map<string, Script>();
	let dflt: Script = { steps: [], cursor: 0 };
	let outage: Outage = { mode: "off" };
	let log: RequestRecord[] = [];
	let exhausted = new Set<string>();
	let crashRequested = false;
	let seq = 0;
	const open = new Set<OpenStream>();
	const inflight = new Set<AbortController>();
	let peakInflight = 0;
	const timers = new Set<NodeJS.Timeout>();
	/** Resolves after ms, or early when the signal aborts; the timer is always cleared. */
	const sleep = (ms: number, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const done = () => {
				clearTimeout(t);
				timers.delete(t);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const t = setTimeout(done, ms);
			timers.add(t);
			signal.addEventListener("abort", done, { once: true });
		});
	const abortAll = () => {
		for (const ac of [...inflight]) {
			ac.abort();
		}
		inflight.clear();
		open.clear();
	};
	const sockets = new Set<Socket>();

	const snapshot = (): FakeLlmState => ({
		cursors: Object.fromEntries([...scripts].map(([n, s]) => [n, s.cursor])),
		defaultCursor: dflt.cursor,
		outage: { ...outage },
		openStreams: open.size,
		peakInflight,
		exhausted: [...exhausted],
		crashRequested,
		requestCount: seq,
		pendingTimers: timers.size,
	});

	const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
		const text = JSON.stringify(body);
		res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
		res.end(text);
	};
	const readBody = (req: IncomingMessage) =>
		new Promise<string>((resolve, reject) => {
			const parts: Buffer[] = [];
			req.on("data", (c: Buffer) => parts.push(c));
			req.on("end", () => {
				resolve(Buffer.concat(parts).toString("utf8"));
			});
			req.on("error", reject);
		});

	async function admin(req: IncomingMessage, res: ServerResponse, url: URL) {
		const path = url.pathname;
		const method = req.method ?? "GET";
		const raw = method === "POST" ? await readBody(req) : "";
		let body: Record<string, unknown> = {};
		if (raw.trim() !== "") {
			try {
				const parsed: unknown = JSON.parse(raw);
				if (!isRecord(parsed)) {
					throw new Error("invalid JSON");
				}
				body = parsed;
			} catch {
				json(res, 400, { error: "invalid JSON" });
				return;
			}
		}
		try {
			if (method === "POST" && path === "/__admin/scripts") {
				if (typeof body.name !== "string" || !body.name) {
					throw new Error("name required");
				}
				scripts.set(body.name, { steps: normalizeSteps(body.steps), cursor: 0 });
				exhausted.delete(body.name);
				json(res, 200, { ok: true });
				return;
			}
			if (method === "POST" && path === "/__admin/default") {
				dflt = { steps: normalizeSteps(body.steps), cursor: 0 };
				exhausted.delete(DEFAULT_SCRIPT);
				json(res, 200, { ok: true });
				return;
			}
			if (method === "POST" && path === "/__admin/outage") {
				if (!isOutageMode(body.mode)) {
					throw new Error("bad mode");
				}
				if (body.scripts !== undefined && !(Array.isArray(body.scripts) && body.scripts.every((x: unknown) => typeof x === "string"))) {
					throw new Error("bad scripts");
				}
				outage = {
					mode: body.mode,
					...(typeof body.status === "number" ? { status: body.status } : {}),
					body: body.body,
					...(Array.isArray(body.scripts) ? { scripts: body.scripts.filter((x): x is string => typeof x === "string") } : {}),
				};
				if (body.mode === "off") {
					outage = { mode: "off" };
				}
				json(res, 200, { ok: true });
				return;
			}
			if (method === "GET" && path === "/__admin/requests") {
				const s = url.searchParams.get("script");
				json(res, 200, s === null ? log : log.filter((r) => r.script === s));
				return;
			}
			if (method === "GET" && path === "/__admin/state") {
				json(res, 200, snapshot());
				return;
			}
			if (method === "POST" && path === "/__admin/release") {
				for (const o of [...open]) {
					if (body.script === undefined || o.script === body.script) {
						o.release(typeof body.text === "string" ? body.text : undefined);
					}
				}
				json(res, 200, { ok: true });
				return;
			}
			if (method === "POST" && path === "/__admin/reset") {
				abortAll();
				scripts = new Map();
				dflt = { steps: [], cursor: 0 };
				outage = { mode: "off" };
				log = [];
				exhausted = new Set();
				crashRequested = false;
				seq = 0;
				peakInflight = 0;
				json(res, 200, { ok: true });
				return;
			}
		} catch (e: unknown) {
			json(res, 400, { error: errorMessage(e) });
			return;
		}
		json(res, 404, { error: "unknown admin endpoint" });
	}

	async function chat(req: IncomingMessage, res: ServerResponse) {
		const ac = new AbortController();
		inflight.add(ac);
		peakInflight = Math.max(peakInflight, inflight.size);
		res.on("close", () => {
			inflight.delete(ac);
			ac.abort();
		});
		let body: ChatRequest;
		try {
			const parsed: unknown = JSON.parse(await readBody(req));
			body = isRecord(parsed) ? parsed : {};
		} catch {
			json(res, 400, { error: { message: "invalid JSON", type: "invalid_request_error" } });
			return;
		}
		const messages: ChatMessage[] = Array.isArray(body.messages) ? body.messages.map(asChatMessage) : [];
		const stream = body.stream === true;
		const includeUsage = isRecord(body.stream_options) && body.stream_options.include_usage === true;
		const model = typeof body.model === "string" ? body.model : "fake-a";
		if (ac.signal.aborted) {
			return void req.socket.destroy();
		}
		const id = ++seq;

		let marker: string | undefined;
		const logged: LoggedMessage[] = messages.map((m) => {
			const text = contentText(m.content);
			const hit = MARKER.exec(text);
			if (hit !== null && marker === undefined) {
				marker = hit[1];
			}
			const role = typeof m.role === "string" ? m.role : "";
			const rec: LoggedMessage = { role, digest: digest(text), hasMarker: hit !== null };
			if (role === "assistant") {
				rec.toolCallIds = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map(asChatMessage).map((c) => (typeof c.id === "string" ? c.id : ""));
			}
			rec.text = text;
			if (role === "tool" && typeof m.tool_call_id === "string") {
				rec.toolCallId = m.tool_call_id;
			}
			return rec;
		});
		const lastUser = [...messages].reverse().find((m) => m.role === "user");
		const scriptName = marker ?? DEFAULT_SCRIPT;
		const script = marker !== undefined ? scripts.get(marker) : dflt;
		const record: RequestRecord = {
			seq: id,
			script: scriptName,
			cursor: script?.cursor ?? 0,
			served: "",
			model,
			tools: Array.isArray(body.tools)
				? body.tools.map(asChatTool).map((t) => {
						if (isRecord(t.function) && typeof t.function.name === "string") {
							return t.function.name;
						}
						return typeof t.name === "string" ? t.name : "";
					})
				: [],
			messages: logged,
			lastUserText: lastUser === undefined ? "" : contentText(lastUser.content),
			reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : null,
			aborted: false,
		};
		log.push(record);

		let selfClosed = false;
		const goneP = new Promise<void>((r) => {
			ac.signal.addEventListener(
				"abort",
				() => {
					r();
				},
				{ once: true },
			);
		});
		res.on("close", () => {
			if (!res.writableFinished && !selfClosed) {
				record.aborted = true;
			}
		});
		const destroy = () => {
			selfClosed = true;
			req.socket.destroy();
		};

		const usage = () => ({ prompt_tokens: 10 * messages.length, completion_tokens: 5, total_tokens: 10 * messages.length + 5 });
		const base = { id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: EPOCH + id, model };
		const chunk = (delta: unknown, finish: string | null = null) => ({
			...base,
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
		const sse = (data: unknown) => res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
		const startSse = () => {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			res.flushHeaders();
		};
		const finishSse = (finish: string | null) => {
			if (finish !== null) {
				sse(chunk({}, finish));
			}
			if (includeUsage) {
				sse({ ...base, choices: [], usage: usage() });
			}
			sse("[DONE]");
			res.end();
		};
		const words = (text: string) => text.match(/\S+\s*|\s+/g) ?? [];
		const toolDeltas = (calls: ToolCallSpec[]) =>
			calls.map((c, i) => ({
				id: `call_${id}_${i}`,
				args: typeof c.args === "string" ? c.args : JSON.stringify(c.args ?? {}),
				name: c.name,
				index: i,
			}));

		// Serves a message (text and/or tool calls) in either streaming or JSON mode.
		const serveMessage = (text: string | null, calls: ToolCallSpec[]) => {
			const tcs = toolDeltas(calls);
			const finish = tcs.length > 0 ? "tool_calls" : "stop";
			if (!stream) {
				json(res, 200, {
					id: base.id,
					object: "chat.completion",
					created: base.created,
					model,
					choices: [
						{
							index: 0,
							finish_reason: finish,
							message: {
								role: "assistant",
								content: text,
								...(tcs.length ? { tool_calls: tcs.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.args } })) } : {}),
							},
						},
					],
					usage: usage(),
				});
				return;
			}
			startSse();
			sse(chunk({ role: "assistant", content: "" }));
			if (text !== null && text !== "") {
				for (const w of words(text)) {
					sse(chunk({ content: w }));
				}
			}
			for (const t of tcs) {
				sse(chunk({ tool_calls: [{ index: t.index, id: t.id, type: "function", function: { name: t.name, arguments: "" } }] }));
				sse(chunk({ tool_calls: [{ index: t.index, function: { arguments: t.args } }] }));
			}
			finishSse(finish);
		};

		const hang = async (releasedText: string) => {
			if (stream) {
				startSse();
			} else {
				res.writeHead(200, { "content-type": "application/json" });
			}
			let release: ((text?: string) => void) | undefined;
			const released = new Promise<string | undefined>((r) => {
				release = r;
			});
			if (release === undefined) {
				throw new Error("release initialization failed");
			}
			const entry: OpenStream = { script: scriptName, release };
			open.add(entry);
			const releasedOverride = await Promise.race([released, goneP]);
			const responseText = releasedOverride ?? releasedText;
			open.delete(entry);
			if (res.writableEnded || res.destroyed) {
				return;
			}
			if (ac.signal.aborted) {
				destroy();
				return;
			}
			if (stream) {
				sse(chunk({ role: "assistant", content: responseText }));
				finishSse("stop");
			} else {
				res.end(
					JSON.stringify({
						id: base.id,
						object: "chat.completion",
						created: base.created,
						model,
						choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: responseText } }],
						usage: usage(),
					}),
				);
			}
		};

		const serveHttp = (h: HttpStep) => {
			const headers: Record<string, string> = {};
			if (h.retryAfter !== undefined) {
				headers["retry-after"] = String(h.retryAfter);
			}
			json(res, h.status, errorBody(h), headers);
		};

		async function serve(step: Step): Promise<void> {
			if (ac.signal.aborted) {
				if (!res.destroyed) {
					destroy();
				}
				return;
			}
			const kind = kindOf(step);
			switch (kind) {
				case "reply": {
					if ("reply" in step) {
						serveMessage(step.reply, []);
						return;
					}
					break;
				}
				case "toolCall": {
					if ("toolCall" in step) {
						serveMessage(null, [step.toolCall]);
						return;
					}
					break;
				}
				case "toolCalls": {
					if ("toolCalls" in step) {
						serveMessage(null, step.toolCalls);
						return;
					}
					break;
				}
				case "empty": {
					serveMessage(null, []);
					return;
				}
				case "http": {
					if ("http" in step) {
						serveHttp(step.http);
						return;
					}
					break;
				}
				case "refuse": {
					destroy();
					return;
				}
				case "dropAfter": {
					if (!("dropAfter" in step)) {
						break;
					}
					const { text, chunks } = step.dropAfter;
					if (!stream) {
						destroy();
						return;
					}
					startSse();
					sse(chunk({ role: "assistant", content: "" }));
					for (const w of words(text).slice(0, chunks)) {
						sse(chunk({ content: w }));
					}
					// Let the written chunks flush before the socket dies.
					await new Promise<void>((r) =>
						res.write("", () => {
							r();
						}),
					);
					await sleep(20, ac.signal);
					destroy();
					return;
				}
				case "noFinish": {
					if (!("noFinish" in step)) {
						break;
					}
					const { text } = step.noFinish;
					if (!stream) {
						serveMessage(text, []);
						return;
					}
					startSse();
					sse(chunk({ role: "assistant", content: "" }));
					for (const w of words(text)) {
						sse(chunk({ content: w }));
					}
					sse("[DONE]");
					res.end();
					return;
				}
				case "malformed":
					if (!stream) {
						res.writeHead(200, { "content-type": "application/json" });
						return void res.end("{not json");
					}
					startSse();
					res.write('data: {"id": "chatcmpl-bad", "choices": [\n\n');
					res.write("data: [DONE]\n\n");
					return void res.end();
				case "hang":
					return hang("");
				case "crashParent":
					crashRequested = true;
					return hang("");
				case "slow": {
					if (!("slow" in step)) {
						break;
					}
					const { ms, then } = step.slow;
					record.served = `slow>${kindOf(then)}`;
					await sleep(ms, ac.signal);
					return serve(then); // re-checks the abort signal
				}
				default: {
					json(res, 500, { error: { message: `unknown step kind ${String(kind)}`, type: "fake_llm_internal" } });
					return;
				}
			}
		}

		if (outage.mode !== "off" && (outage.scripts === undefined || outage.scripts.includes(scriptName))) {
			record.served = `outage:${outage.mode}`;
			if (outage.mode === "refuse") {
				destroy();
				return;
			}
			if (outage.mode === "hang") {
				return hang("");
			}
			const status = outage.status ?? 503;
			const b = outage.body;
			if (typeof b === "string") {
				res.writeHead(status, { "content-type": "text/plain" });
				return void res.end(b);
			}
			json(res, status, b ?? errorBody({ status }));
			return;
		}
		if (!script || script.cursor >= script.steps.length) {
			exhausted.add(scriptName);
			record.served = "exhausted";
			json(res, 599, {
				error: { message: `Script ${scriptName} exhausted`, type: "script_exhausted", param: null, code: "SCRIPT_EXHAUSTED" },
			});
			return;
		}
		const step = script.steps[script.cursor++];
		record.served = kindOf(step);
		await serve(step);
	}

	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake");
		const fail = (e: unknown) => {
			if (!res.headersSent) {
				json(res, 500, { error: { message: errorMessage(e), type: "fake_llm_internal" } });
			} else {
				res.destroy();
			}
		};
		try {
			if (url.pathname.startsWith("/__admin/")) {
				return void admin(req, res, url).catch(fail);
			}
			if (req.method === "GET" && url.pathname === "/v1/models") {
				json(res, 200, {
					object: "list",
					data: ["fake-a", "fake-b"].map((id) => ({ id, object: "model", created: EPOCH, owned_by: "fake" })),
				});
				return;
			}
			if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
				return void chat(req, res).catch(fail);
			}
			json(res, 404, { error: { message: "not found", type: "invalid_request_error" } });
		} catch (e) {
			fail(e);
		}
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port ?? 0, host, () => {
			resolve();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("server has no network address");
	}
	const port = address.port;
	return {
		port,
		url: `http://${host}:${port}`,
		baseUrl: `http://${host}:${port}/v1`,
		state: snapshot,
		requests: (script) => (script === undefined ? [...log] : log.filter((r) => r.script === script)),
		close: async () => {
			abortAll();
			for (const s of sockets) {
				s.destroy();
			}
			await new Promise<void>((r) =>
				server.close(() => {
					r();
				}),
			);
		},
	};
}

// ── CLI ───────────────────────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	const arg = (name: string) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const fake = await startFakeLlm({ port: Number(arg("--port") ?? 0), host: arg("--host") ?? "127.0.0.1" });
	const portFile = arg("--port-file");
	if (portFile !== undefined && portFile !== "") {
		writeFileSync(portFile, String(fake.port));
	} else {
		process.stdout.write(`${JSON.stringify({ port: fake.port })}\n`);
	}
	const stop = () => void fake.close().then(() => process.exit(0));
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
