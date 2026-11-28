// A consumer of the type-only public event surface, imported through the package's own name so
// `npm run typecheck` resolves `@chunkhound/pi-schematic/events` through package.json `exports`.
import type { HandoffEvent, SchematicEventChannel, SchematicEventMap, SpawnEndEvent } from "@chunkhound/pi-schematic/events";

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

export { channel, describeSpawnEnd, handoffKey, staged };
