// A consumer of the type-only public event surface, imported through the package's own name so
// `npm run typecheck` resolves `@chunkhound/pi-schematic/events` through package.json `exports`.
import type {
	FrontmatterEvent,
	HandoffEvent,
	HandoffStagedEvent,
	SchematicEventChannel,
	SchematicEventMap,
	SpawnEndEvent,
} from "@chunkhound/pi-schematic/events";

const channel: SchematicEventChannel = "schematic:spawn_end";

function describeSpawnEnd(event: SpawnEndEvent): string {
	return event.outcome === "rejected" ? `rejected:${event.errorKind}` : `${event.outcome}:${event.attempts}`;
}

function handoffKey(event: HandoffEvent): string | null {
	return event.handoffId;
}

const staged: SchematicEventMap["schematic:handoff"] = {
	v: 1,
	ts: 0,
	sessionId: null,
	phase: "staged",
	toolCallId: "call",
	handoffId: "handoff",
	trigger: "model",
	instructionSource: "model",
	readonly: false,
	contextTokens: 40_000,
	contextPercent: null,
	instructionBytes: 1,
	contextBytes: 0,
	discardRequested: 0,
	notebookPages: 0,
	topicSet: false,
};

// The types are Static<> of the TypeBox schemas the JSON Schemas are generated from, so they reject
// what the schemas reject.
const STAGED_FIELDS = {
	v: 1,
	ts: 0,
	sessionId: null,
	phase: "staged",
	toolCallId: "call",
	handoffId: "handoff",
	readonly: false,
	contextTokens: 40_000,
	contextPercent: null,
	instructionBytes: 1,
	contextBytes: 0,
	discardRequested: 0,
	notebookPages: 0,
	topicSet: false,
} as const;

const requested: HandoffStagedEvent = { ...STAGED_FIELDS, trigger: "requested", instructionSource: "human", enforcementAttempts: 0 };

// @ts-expect-error a human instruction implies a requested trigger
const humanModel: HandoffStagedEvent = { ...STAGED_FIELDS, trigger: "model", instructionSource: "human" };

// @ts-expect-error a requested trigger requires enforcementAttempts on staged
const requestedWithoutAttempts: HandoffStagedEvent = { ...STAGED_FIELDS, trigger: "requested", instructionSource: "model" };

// @ts-expect-error enforcementAttempts appears only with a requested trigger
const modelWithAttempts: HandoffStagedEvent = { ...STAGED_FIELDS, trigger: "model", instructionSource: "model", enforcementAttempts: 0 };

const refused: HandoffEvent = {
	v: 1,
	ts: 0,
	sessionId: null,
	phase: "refused",
	toolCallId: "call",
	handoffId: null,
	readonly: false,
	refuseReason: "not_alone",
	trigger: "requested",
	instructionSource: "human",
	// @ts-expect-error enforcementAttempts never appears on a refusal
	enforcementAttempts: 0,
};

const thinkingOnly: Extract<FrontmatterEvent, { outcome: "applied"; fields: ["thinking"] }> = {
	v: 1,
	ts: 0,
	sessionId: null,
	kind: "skill",
	outcome: "applied",
	fields: ["thinking"],
	// @ts-expect-error only selection facts carry a route
	route: { status: "explicit-model", provider: "p", modelId: "m" },
};

export { channel, describeSpawnEnd, handoffKey, humanModel, modelWithAttempts, refused, requested, requestedWithoutAttempts, staged, thinkingOnly };
