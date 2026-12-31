/** Parses audit-ci.jsonc text: full-line // comments are stripped. */
export declare function parseAuditAllowlistConfig(text: string): unknown;

/** Returns every allowlist invariant violation for `today` (YYYY-MM-DD, UTC); an empty array means valid. */
export declare function validateAuditAllowlist(config: unknown, today: string): string[];

export {};
