// The actions the real-host adapter (tests/e2e/real-host-adapter.ts) implements, in an import-free
// module so the deterministic lane can check that every fixture action is declared by some adapter
// without loading the e2e harness. adapter-protocol.md "Real-host lane" documents each.

export const REAL_HOST_ACTIONS = ["setFlag", "modelGroupsHost", "frontmatterHost", "sessionStart", "command", "prompt", "newSession", "boundaryFault"] as const;
