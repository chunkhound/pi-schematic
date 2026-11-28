# pi-events v1: pi-schematic lifecycle events (consumer contract)

Status: **draft**. This document is normative for the `pi-events/v1` contract that pi-schematic
implements for [issue #119](https://github.com/chunkhound/pi-schematic/issues/119). It follows the
issue's payload definitions except for amendments **A1–A6**, which are marked _(amendment, pending
upstream acceptance)_ wherever they apply. Until upstream accepts them, this contract and unamended
#119 are **not** the same contract. Every family is emitted; per-requirement status and lanes are tracked in
[`contracts/pi-events/v1/coverage.json`](../../contracts/pi-events/v1/coverage.json), where a
partial or pending requirement is an explicit exclusion.

Machine-readable artifacts (normative together with this text):

| Artifact                                                                                                                                                                                                            | Role                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`manifest.json`](../../contracts/pi-events/v1/manifest.json)                                                                                                                                                       | Channels, discriminators, lifecycles, amendment ledger                        |
| [`schemas/*.json`](../../contracts/pi-events/v1/schemas/)                                                                                                                                                           | One strict JSON Schema (draft 2020-12) per channel                            |
| [`coverage.json`](../../contracts/pi-events/v1/coverage.json)                                                                                                                                                       | Requirement IDs → fixture IDs → lanes, with honest status                     |
| [`fixture.schema.json`](../../contracts/pi-events/v1/fixture.schema.json), [`assertions.md`](../../contracts/pi-events/v1/assertions.md), [`adapter-protocol.md`](../../contracts/pi-events/v1/adapter-protocol.md) | Portable conformance fixture grammar, oracle semantics and adapter operations |
| `event-types.ts` (`import type … from "@chunkhound/pi-schematic/events"`)                                                                                                                                           | Type-only TypeScript mirror of the schemas                                    |

If this text and a schema disagree, the disagreement is a contract defect to fix; producers must
satisfy both until it is fixed.

## 1. Delivery

- Events are sent on pi's inter-extension bus, `pi.events`, on the eleven channels below. Subscribe
  with `pi.events.on(channel, handler)` from an ordinary extension.
- Delivery is **fire-and-forget**. Emission never throws into schematic, never awaits a listener and
  never changes schematic's behavior, results, details, notifications, prompts, session entries or
  rendered output.
- Pi's bus calls listeners synchronously in registration order; code before a listener's first
  `await` runs inside schematic's call. **Listeners must be cheap and defer I/O.** Pi isolates
  listener errors (older supported hosts report them with `console.error`; Pi 1.6.0 and later
  report `extension_error` against the listener's extension). Error reporting is host behavior,
  not schematic behavior.
- Each emission delivers a **fresh, recursively frozen** object; every listener of that emission
  receives the same object. Do not attempt to mutate it; copy it if you need to.
- Events add **no** messages, prompt sections or session entries, and nothing is persisted.
- Payloads never contain user content: no instructions, context, prompts, notebook page names or
  bodies, topic text, child output, shell commands, error messages, file paths, or skill/prompt
  names. They carry only numbers, booleans, closed enums, opaque IDs and operator configuration
  (provider/model IDs and Model Group names, as already exposed in spawn `details.route`).
- There is no global order across independent lifecycles (for example sibling children). Orders
  that are guaranteed are listed in §5.

## 2. Common fields

Every payload has:

| Field       | Type             | Meaning                                                                                                                          |
| ----------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `v`         | `1`              | Contract version                                                                                                                 |
| `ts`        | integer          | Epoch milliseconds at emission; may move backward with wall-clock correction                                                     |
| `sessionId` | string \| `null` | The emitting **parent** session; `null` if unavailable. A late fact keeps its originating session, never a replacement session's |

Where applicable: `origin: "parent" | "child"` with `spawnId` (`null` for parent, the spawn tool
call ID for child), and `readonly` (posture when the fact happened).

Units: byte sizes are **UTF-8 bytes** of the exact string (never UTF-16 length); counts, bytes and
epochs are nonnegative integers; `durationMs` is finite, nonnegative, monotonic elapsed milliseconds
(fractional allowed), measured to the logical terminal decision, not to listener completion.
Context token estimates and percentages may be fractional; a percentage may exceed 100.

**Closed producer shapes.** A field documented for a phase/op appears only there. Absent optional
values are omitted, never encoded as `undefined` or an arbitrary `null`; unknown values are never
filled with fabricated zeroes. `pageHash` is never emitted by this producer.

**Versioning.** Adding an optional field keeps `v: 1`; removing or renaming a field, or changing an
enum value's meaning, requires `v: 2`. Consumers should ignore unknown optional fields; the schemas
here describe today's producer and are strict.

## 3. Channels

Each channel's exact shape, including which fields are required or forbidden per discriminator
value, is its schema in `contracts/pi-events/v1/schemas/`. The summary below gives meaning.

### 3.1 `schematic:handoff` (discriminator `phase`)

| Phase       | Terminal | Meaning and phase fields                                                                                                                                                                                                                                                  |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refused`   | yes      | Blocked before the tool ran (`refuseReason`: `not_alone`, `extra_call`, `failed_in_run`, `readonly_blocked`); `handoffId: null`                                                                                                                                           |
| `rejected`  | yes      | The tool ran and rejected (`rejectReason`: `already_staged`, `empty_instruction`, `usage_unavailable`, `below_threshold`); `handoffId: null`; `contextTokens`/`contextPercent` from the validation's usage read, omitted for `already_staged` (rejected before that read) |
| `staged`    | no       | Accepted; opens the lifecycle. `handoffId` equals the cut's `details.handoffId`. Usage, `instructionBytes`, `contextBytes`, `discardRequested`, `notebookPages`, `topicSet`                                                                                               |
| `completed` | yes      | Cut and successor on the branch: `successorRan`, `pagesKept`, `pagesDiscarded`, `discardNotPersisted`, `durationMs`                                                                                                                                                       |
| `failed`    | yes      | No usable cut: `failReason` (`aborted`, `turn_failed`, `result_missing`, `no_boundary`, `not_persisted`, `successor_not_persisted`), `contextCut` (true only for `successor_not_persisted`), `requestStillPending`, `durationMs`                                          |
| `abandoned` | yes      | A staged handoff dropped by `/tree` or `/new` (`abandonCause`), `durationMs`                                                                                                                                                                                              |

All phases carry `toolCallId`, `trigger` (`model` | `requested`), `instructionSource`
(`human` | `model`) and `readonly`. `enforcementAttempts` appears on staged/rejected only when a
required request was pending. `successorRan` is true only when settlement observed the successor at
`turn_start`; it does not assert successful model execution. Readonly blocking `handoff` is reported
only as `refused/readonly_blocked`, never also as a readonly guard fact.

### 3.2 `schematic:handoff_request` (discriminator `action`)

Opens with `requested` (`source: command`, `instructionSource: human`) or `promoted`
(`source: topic_boundary`, `instructionSource: model`); closes with exactly one of `fulfilled`
(`handoffId` of the completing handoff), `cancelled` (enforcement budget exhausted) or `cleared`
(`clearCause`). Every action carries `eligible`, `enforcementAttempts`, `maxAttempts` (the
enforcement budget) and `readonly`. Terminals carry `durationMs`; only `cleared` carries
`clearCause`.

- **A1** _(amendment, pending upstream acceptance)_: every payload carries an opaque `requestId`,
  fresh per request (process memory only). `clearCause` is `tree | new | replaced |
successor_not_persisted`. A nonblank `/handoff` while a request is pending closes the old request
  with `cleared/replaced` and then opens a new `requested` with fresh counters and clock.
  A persisted cut whose successor is missing closes the request with
  `cleared/successor_not_persisted` carrying the failed `handoffId`; it is never `fulfilled`.
  `handoffId` is required on `fulfilled` and on `cleared/successor_not_persisted` and forbidden
  elsewhere.
- **A5** _(amendment, pending upstream acceptance)_: `eligible` is `boolean | null`; `null` means no
  usage sample was already obtained for that decision (not "ineligible").

### 3.3 `schematic:watchdog` (discriminator `kind`)

One event per context nudge actually injected (`default`, `topic_boundary`, `requested_handoff`),
with `handoffRequiredNow`, `eligible`, `contextPercent`, `topicSet`, `readonly`. A suppressed or
throttled nudge emits nothing.

### 3.4 `schematic:spawn_attempt_start` and `schematic:spawn_end`

An **invocation** is one `spawn` tool call; an **attempt** is a successfully returned child session
(v1: zero or one). `spawn_attempt_start` is emitted after the child becomes the live child, with
`attempt: 1`, `childSessionId`, `route` (same shape as `details.route`: `{ status: "inherited" }`,
`{ status: "routed", group, provider, modelId }` or `{ status: "unknown-fallback",
requestedGroup, provider, modelId }`), `thinkingRequested`, `thinkingEffective` (thinking levels
`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `constraintKeys` (registry names only,
such as `modalities`), `promptBytes` (caller's prompt), `toolCount`, `notebookPages`, `readonly`
and `liveChildren` (this child included).

`spawn_end` is emitted **exactly once per invocation** with `attempts`, `childSessionId`, `outcome`
and `durationMs` (from tool execution entry to after cleanup/accounting):

- No returned child: `attempts: 0`, `childSessionId: null`, `outcome: rejected`, `errorKind` one of
  `no_model`, `constraint_invalid`, `route` (optionally `routeErrorReason`), `session_create`
  (with the resolved `route`), or `unknown`. The tool call still throws as today.
  **A3** _(amendment, pending upstream acceptance)_: `unknown` is allowed with `rejected`.
- Returned child: `attempts: 1`, `route`, `thinkingEffective`, `resultBytes` (UTF-8 size of the
  selected trimmed assistant answer before limiting; 0 when none), `truncated` (the returned
  result text limiter), optional `statsUnavailable: true`; `outcome` `success`, `aborted`,
  `invalidated`, or `error` with `errorKind` (`child_error`, `no_output`, `prompt`, `cleanup`,
  `unknown`). `invalidated` is metadata only: the tool result is still the existing error.
  A returned child that reset prevented from being published counts one attempt and has no start.
- **A6** _(amendment, pending upstream acceptance)_: `/new` reports a child `invalidated` only when
  the existing stale checkpoint selects the invalidation failure; a result already selected keeps
  its outcome.

No usage or cost totals are emitted; spend comes from the spawn result's `usage`.

### 3.5 `schematic:notebook` (discriminator `op`)

`write` (`outcome: stored` with `overwrite`, `inputBytes`, `storedBytes`, `storedLines`,
`clipped`; or `rejected` with `rejectReason` `first_line_too_long` / `empty_after_truncation`
(with `inputBytes`, `overwrite`) or `invalidated` (stale child write: `inputBytes`, no
`overwrite`)), `read` (`found`, `bytes`, `readClipped`), `index`, `topic_set` (`topicSource`
`human | agent`, `topicOutcome` `set | unchanged | changed | refused`, `boundary`), `rebuilt`
(`rebuildCause`).
All ops carry `origin`, `spawnId`, `pageCount` and `epoch`.

- `stored` follows a successful `appendEntry`. An append failure, and any other unexpected failure,
  emits **no** write fact (and memory is not rolled back). Invalidated child reads and indexes emit
  nothing.
- Pages discarded by a handoff are reported only on the handoff event.
- **A2** _(amendment, pending upstream acceptance)_: `rebuildCause` is `tree | handoff |
session_start | new`. Every non-new session start (including resume) emits one final-state
  `rebuilt/session_start`; `/new` emits one `rebuilt/new` describing the post-reset state (no
  intermediate start reconstruction is reported, and `/new` does not replay or restore like
  `/tree`).

### 3.6 `schematic:readonly` (discriminator `source`) and `schematic:readonly_guard` (discriminator `decision`)

`readonly`: `enabled`, `previous`, `source` (`command`, `shortcut`, `flag`, `frontmatter`,
`branch`), `pendingHandoffRequest`. Emitted when the value changes, or at session start when it
starts enabled; a restoration (session start or `/tree`) emits at most one final-posture fact.

`readonly_guard`: one per actual guard decision for `write`, `edit`, `powershell` and `bash`, with
`origin`/`spawnId`, `decision` (`block`; `sandbox` and `allow` for bash only), `enforcement`
(`os_sandbox` with `sandbox` `sandbox-exec | bwrap`, or `classifier_only`) and, for blocks,
`blockKind` (`tool`, `classifier`, `shell_launch`, `invalid_input`). Tools filtered out of a child
before invocation emit nothing. `enforcement` describes the guard's observed enforcement posture,
not machine capability: `os_sandbox` means an already-probed usable backend, not that a blocked
call actually launched a sandbox process. Reporting never probes. Before any valid-string readonly
bash decision has run the availability probe, tool blocks and `invalid_input` report
`classifier_only` (only the tool/classifier gate has been used); this does **not** establish that an
OS sandbox is unavailable. After probing they report the cached posture. The v1 enum deliberately
has no unknown/unprobed value; consumers must not infer availability from `classifier_only` on a
block. `shell_launch` is a classifier block of PowerShell or cmd launched through bash.

### 3.7 `schematic:model_groups_loaded`, `schematic:model_groups_changed`, `schematic:frontmatter`

`model_groups_loaded` at session start after load and validation: `groupCount` (loaded
scope-qualified definitions, shadowed globals included), `projectScopeEnabled`, `unavailableCount`,
`overrideCount`, `emptyModalityCount`, `staleModalityOverrideCount`, `loadIssueCount`.

`model_groups_changed` after a committed `/model-groups` change and its normal refresh: `change`
(`created`, `updated`, `renamed`, `moved`, `deleted`), `scope` (destination for move),
`fromScope` (move only), `memberCount` (omitted on delete), `groupCount` (effective groups). `memberCount` counts authored references (duplicates and unavailable ones included).
Cancelled, failed, partially moved, or saved-then-refresh-failed changes emit nothing.

`frontmatter`: decision-level facts for skills/prompts (`kind`), with `fields` (unique, canonical
order `model`, `model-group`, `thinking`, `readonly`, only the fields that fact addresses) and
`outcome` (`applied`, `blocked_streaming`, `selection_failed`, `invalid`). Only selection facts
carry `route` (success: `{ status: "routed", group, provider, modelId, thinking }` or
`{ status: "explicit-model", provider, modelId, thinking? }`; failure: `{ status: "error" }` with
`group`, `provider`, `modelId`, `thinking` only when known); `routeErrorReason` (`empty`, `no-usable-models`, `missing-modality`,
`constraint-unsatisfied`, `set_model_failed`) only on `selection_failed` and only when known.
**A4** _(amendment, pending upstream acceptance)_: `ignored_headless` is removed; headless,
bypassed and no-action input emit nothing. Successful explicit-model routes carry `thinking` only
when the directive explicitly supplied a valid level (the existing clamped selection value).
Model-only selection omits it: no telemetry-only thinking getter is added, and unknown thinking
never suppresses the successful application fact. Routed group selection always knows its level.

## 4. Lifecycles and joins

- `handoffId` joins handoff events to the persisted cut (`compaction` entry `details.handoffId`)
  and the successor entry. Every staged handoff ends in exactly one of `completed`, `failed`,
  `abandoned`; every handoff tool call ends in exactly one terminal phase.
- `requestId` _(A1)_ identifies a request: one start, exactly one terminal.
- `spawnId` (the spawn tool call ID) joins `spawn_attempt_start`, `spawn_end`, and child-origin
  notebook and readonly-guard events. `childSessionId` lets a consumer running inside the child
  dedupe.
- Children cannot spawn or hand off (depth 1). Child-caused facts are emitted on the parent's bus
  with the parent's `sessionId`.

The machine-readable lifecycle definitions are `manifest.json` `lifecycles`.

## 5. Ordering

Arrows order **emission**. Facts are captured at decision points and emitted after the owning
transition's internal reactions, so listeners see already-applied state.

- Request replacement: old `cleared/replaced` → new `requested`.
- Confirmed handoff: `notebook rebuilt/handoff` → request `fulfilled` (if any) → handoff `completed`.
- Lost successor: `rebuilt/handoff` → request `cleared/successor_not_persisted` (if any) → handoff
  `failed` with `contextCut: true`, `requestStillPending: false`.
- Submitted boundary with missing cut: `rebuilt/handoff` → handoff `failed`; no immediate request
  terminal unless the watchdog later cancels it.
- `/tree` and `/new`: staged handoff `abandoned` (if any) → pending request `cleared` (if any) →
  final `rebuilt/tree` or `rebuilt/new` → readonly restoration (if required). Old terminals keep
  the old `sessionId`; new-state facts use the new one.
- Session start (including new): final notebook rebuild → `model_groups_loaded` (if a load
  occurred) → readonly restoration (if required).
- Deferred readonly frontmatter: actual `readonly` change (if any) → frontmatter readonly fact.
- A child's start precedes its child-tool facts, which precede its `spawn_end`. Serialized notebook
  writes keep lock order. No order between unrelated children.

## 6. Best effort

- **Stale runtime.** After session replacement or reload, `pi.events.emit` throws; schematic
  swallows it and the event is lost. Treat an unmatched start (`staged`, `requested`/`promoted`,
  `spawn_attempt_start`) as abandoned when you see your own next `session_start`.
- **Process exit.** A lifecycle open at exit has no terminal.
- **Instance replacement without a cause.** Pi replaces schematic's extension instance on `/new`,
  resume, fork/clone, reload and quit. Only `/new` (and `/tree`, which keeps the instance) closes
  open handoff and request lifecycles, with cause `new` (or `tree`). Resume, fork/clone, reload
  and quit have no v1 abandon/clear cause, so schematic emits no terminal for them: a lifecycle
  open at that point stays unmatched (including an in-flight spawn, whose `spawn_end` may then be
  lost to the stale runtime). Reconcile as described below.
- **Slow listeners.** A synchronous listener prefix delays schematic by its own cost; keep it cheap.
- A settled lifecycle is terminal even if its emission failed; schematic never retries (no
  duplicates) and never invents a success.

These are success and known-rejection facts, **not** a complete persistence audit: the absence of
an event does not prove memory or disk is unchanged.

**Consumer reconciliation of unmatched starts.** Keep open lifecycles keyed by `handoffId`
(`staged`), `requestId` (`requested`/`promoted`) and `spawnId` (`spawn_attempt_start`), each with
its `sessionId`. When your own extension sees its next `session_start` (any reason), or when the
process ends, treat every lifecycle still open for the previous session as abandoned with unknown
cause: do not invent a success, and ignore a terminal that arrives later for a key you already
closed. A terminal that arrives after a replacement carries the **originating** `sessionId`, so
join on the key, not on the current session. Join `handoffId` against the persisted
`compaction` entry's `details.handoffId` when you need ground truth.

## 7. Host support

Pi `>=1.2.0` (the package's peer floor), with direct `pi.events` delivery. No schematic-owned
dispatcher (#135) is involved; if one lands later, payloads and ordering stay as specified here.
Verified lanes: the deterministic conformance lane and the real-host lane on Pi 1.2.0 (the pinned
floor) and Pi 1.7.0 (the current release resolved on 2026-11-28 by `npm run test:compat:current`).
Pi 1.6.0 and later report a throwing listener as an `extension_error` against the listener's
extension instead of printing it; that is host behavior, outside this contract.

## 8. Conformance

`npm run test:conformance` (deterministic lane) and `npm run test:conformance:real-host` (both
lanes) run the fixture corpus and print a report against `coverage.json`: requirement status,
failing and excluded fixtures per lane, and the named `laneExclusions`. A partial or pending
requirement, or an unsupported fixture, is an exclusion, never a pass; the report makes no full-v1
claim while any exist or while a lane some requirement claims was not run, and none while
amendments A1–A6 are pending upstream acceptance. Beyond the portable corpus, three supplementary
suites use the same oracle: mutation controls on recorded traces
(`tests/unit/public-events-mutations.test.ts`), seeded generated schedules
(`tests/unit/public-events-properties.test.ts`) and a process-exit subprocess test on the real host
(`tests/e2e/public-events-exit.test.ts`).
