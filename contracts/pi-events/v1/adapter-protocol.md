# pi-events/v1 adapter protocol (fixture protocol 1)

An **adapter** connects the portable fixture corpus to one implementation stack. It translates
fixture actions into real operations on the real implementation and returns raw observations. It
must **not** implement event decisions, manufacture events from expectations, normalize wrong
joins into correct ones, or decide pass/fail; the oracle ([`assertions.md`](assertions.md)) does
that. Fixture grammar: [`fixture.schema.json`](fixture.schema.json).

Reference adapters in this repository:

| Lane            | Adapter                                                                     | Host                                                                                |
| --------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `deterministic` | `tests/conformance/pi-adapter.ts` (actions in `tests/conformance/actions/`) | The real extension loaded through pi's real loader (unit test host), in-process bus |
| `real-host`     | `tests/e2e/real-host-adapter.ts` with `real-host-events-observer.ts`        | The real pi CLI over RPC; an ordinary observer extension on the real `pi.events`    |

## 1. Operations

An adapter instance runs **one** observer mode of **one** fixture and is then discarded.

1. `open(given, mode)`: create an isolated session and configuration; apply `given` (§3); attach
   the transport recorder and then the mode's observers, in order, to every contract channel; arm
   the mode's faults.
2. `act(step)`: perform one action (§4) and return once the action has settled. An action whose
   operation fails records the failure as an observation; only an adapter defect (unknown action,
   malformed argument) throws. The runner checks capabilities first: a missing capability makes the
   fixture unsupported (an exclusion), while an action the adapter does not declare fails the
   fixture.
3. `observe()`: return the trace: `events` (transport recorder records), `observations` (§5) and,
   with `in-process-evidence`, `evidence`. After collecting evidence the adapter releases async
   gates.
4. `close()`: release gates, unsubscribe observers, restore injected clocks/IDs and dispose
   resources, also after failures.

Faults and gates are family actions (§4): the spawn family realizes faults as `fault` and
`armChild` failure modes (child creation failure, unavailable usage, disposal failure) and gates as
`armChild` `factory`/`prompt: "gate"` released by `releaseChild` (for example "child created but
not published"). `barrier` (await a settled state with a bounded timeout and diagnostics; no
arbitrary sleeps) remains a reserved name no fixture uses yet; spawn's `awaitSpawn` awaits one
run's settlement. Faults describe dependencies, never private method names.

Out-of-process adapters exchange the same operations as JSONL envelopes
`{ "protocol": 1, "requestId": n, "op": "act", ... }` over a dedicated pipe or artifact file —
never over the application's TUI stdout. Event records are `{ "seq", "channel", "payload" }` with
the unmodified payload.

## 2. Capabilities

An adapter reports the capabilities it supports. A fixture lists the ones it needs in `requires`;
a missing one makes it **unsupported** (an exclusion, never a pass).

| Capability                                    | Meaning                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `deterministic-core`                          | Drives the real implementation in-process with deterministic host doubles               |
| `deterministic-clock`                         | Applies `given.clock` to emission timestamps and monotonic durations                    |
| `deterministic-ids`                           | Applies `given.idPrefix` to opaque IDs the implementation generates (request IDs)       |
| `in-process-evidence`                         | Reports per-emission evidence (§6) from listeners running in the emitting process       |
| `observer-behaviors`                          | Supports every observer behavior of §6                                                  |
| `fault-transport-throws`                      | Supports the `transport-throws` mode fault                                              |
| `runtime-invalidation`                        | Supports the `invalidateRuntime` action                                                 |
| `real-host`                                   | Runs the real host process (pi CLI) with the real inter-extension bus                   |
| `branch-persistence`                          | Persists session entries on a real branch (cuts, successors) observable as observations |
| `os-sandbox-bwrap`, `os-sandbox-sandbox-exec` | This machine really runs that readonly bash OS sandbox (a sandboxed command executes)   |
| `os-sandbox-none`                             | This machine has no usable readonly bash OS sandbox (classifier-only lane)              |

## 3. `given`

| Member               | Meaning                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `sessionId`          | The parent session ID the host reports                                                                            |
| `sessionUnavailable` | The host reports no session ID (payloads must carry `sessionId: null`)                                            |
| `newSessionIds`      | Session IDs successive `/new` replacements take                                                                   |
| `clock`              | `{ epochMs, monotonicMs }`: the injected epoch and monotonic clocks start here and advance only by `advanceClock` |
| `idPrefix`           | Injected opaque IDs are `<idPrefix>1`, `<idPrefix>2`, … in generation order                                       |
| `contextUsage`       | Initial `ctx.getContextUsage()` value (`null` = unavailable)                                                      |
| `hasUI`              | Default `true`; `false` runs headless                                                                             |

## 4. Actions

Each step is `{ "act": name, ...arguments }`. Results are recorded under `as` when given, else the
default observation name shown. Outcome observations are `{ "ok": true, "value": json }` or
`{ "ok": false, "error": message }`.

| Action              | Arguments                                                                  | Effect                                                                                                                                                                                                                                                                                                                | Default observation |
| ------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `sessionStart`      | `reason` (`startup`, `reload`, `new`, `resume`, `fork`; default `startup`) | Deliver a session start to the extension                                                                                                                                                                                                                                                                              | —                   |
| `tool`              | `name`, `callId`, `args`                                                   | Execute the registered tool; value is `{ content, details, terminate }`                                                                                                                                                                                                                                               | `tool.<callId>`     |
| `command`           | `name`, `args` (string)                                                    | Run the registered slash command                                                                                                                                                                                                                                                                                      | `command.<name>`    |
| `hostEvent`         | `event`, `payload`                                                         | Deliver one host lifecycle event (`tool_call`, `tool_result`, `turn_start`, `turn_end`, `message_end`, `agent_end`, `agent_settled`, `session_tree`, `session_shutdown`, `context`, `input`) to every handler in registration order; value is the handlers' results. The payload is supplied verbatim by the fixture. | `event.<event>`     |
| `advanceClock`      | `ms`                                                                       | Advance both injected clocks                                                                                                                                                                                                                                                                                          | —                   |
| `setContextUsage`   | `usage` (object or `null`)                                                 | Change what `ctx.getContextUsage()` reports                                                                                                                                                                                                                                                                           | —                   |
| `invalidateRuntime` | —                                                                          | Invalidate the extension runtime as the host does on session replacement or reload                                                                                                                                                                                                                                    | —                   |

Handoff, request and watchdog family actions (`tests/conformance/actions/handoff.ts`):

| Action             | Arguments                                                                                                      | Effect                                                                                                                                                                                                                                                                                                                       | Default observation |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `assistantMessage` | `calls` (`[{ id, name, args? }]`)                                                                              | Deliver the assistant `message_end` holding these tool calls                                                                                                                                                                                                                                                                 | —                   |
| `modelToolCall`    | `name`, `callId`, `args`                                                                                       | Dispatch a model tool call as the host does: every `tool_call` handler until the first block; unblocked, execute the tool. A block records `{ ok: true, value: { blocked: true, reason, terminate } }`                                                                                                                       | `tool.<callId>`     |
| `endTurn`          | `toolResults` (`[{ callId, isError? }]`), `outcome` (`completed`/`aborted`/`error`), `drop`, `laterCompaction` | Deliver `turn_end` with the host's boundary chaining, then persist the final entries on the branch. `drop` is a later-extension fault: `boundary` (nothing persists), `cut` (all but the cut), `successor` (all but the successor), `notebook` (all but notebook entries). `laterCompaction` appends an unrelated compaction | `event.turn_end`    |
| `navigateTree`     | `to` (`"root"` or a 0-based branch entry index)                                                                | Move the leaf, then deliver `session_tree`                                                                                                                                                                                                                                                                                   | —                   |
| `newSession`       | —                                                                                                              | `/new`: `session_shutdown` (reason `new`) on the outgoing session, a fresh empty session (next `given.newSessionIds` ID), then `session_start` (reason `new`)                                                                                                                                                                | —                   |
| `contextHook`      | —                                                                                                              | One provider request's `context` hook over an empty conversation; records the appended messages as `[{ customType, content }]`                                                                                                                                                                                               | `event.context`     |

Spawn family actions (`tests/conformance/actions/spawn.ts`). A scripted child is a test double of
the child session the real spawn tool creates through its session factory; the spawn tool, route
resolution, limiter and accounting are the implementation under test.

| Action           | Arguments                                                                                                                                                                                | Effect                                                                                                                                                                                                                                                                                                                                                                                                          | Default observation |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `spawnHost`      | `parentModel` (`{ provider, id, input?, reasoning?, contextWindow? }` or `null`), `models` (same, plus `auth: false`), `modelGroups`, `constraints`                                      | What `ctx.model` and `ctx.modelRegistry` report; `modelGroups` is the global Model Groups config (`groups` object) a later `sessionStart` loads from an isolated agent directory; `constraints: "with-test-min-context"` adds a tests-only scalar constraint to the registry                                                                                                                                    | —                   |
| `armChild`       | `name`, `sessionId` (string or `null`), `thinkingLevel`, `messages` (`[{ text?, repeat?, stopReason?, errorMessage? }]`), `factory`, `prompt`, `abort`, `dispose`, `accounting`, `error` | Queue the next child the factory returns (FIFO). `factory`: `return`, `throw`, `gate`. `prompt`: `resolve`, `reject`, `abortError`, `gate`, `resetThenResolve`, `resetThenReject` (deliver `/new` from inside the prompt). `abort`: `ok`, `throws`. `dispose`: `ok`, `throws`, `reset`, `resetThrows`. `accounting`: `ok`, `throws` (the child's entries cannot be read). Failures use `error` as their message | —                   |
| `startSpawn`     | `callId`, `args`, `abort` (`before`), `onUpdate` (`throws`)                                                                                                                              | Execute the spawn tool without awaiting it, with its own abort signal (aborted first with `abort: before`) and an update callback that throws with `onUpdate: throws`; returns once the run reached its next pending gate                                                                                                                                                                                       | `tool.<callId>`     |
| `awaitSpawn`     | `callId`                                                                                                                                                                                 | Wait until a started spawn settled                                                                                                                                                                                                                                                                                                                                                                              | —                   |
| `abortSpawn`     | `callId`                                                                                                                                                                                 | Abort a started spawn's signal                                                                                                                                                                                                                                                                                                                                                                                  | —                   |
| `releaseChild`   | `child` (armed name), `stage` (`factory` or `prompt`)                                                                                                                                    | Release a gate: the factory returns the child, or its prompt ends with the scripted messages                                                                                                                                                                                                                                                                                                                    | —                   |
| `abortResetRace` | `callId`, `order` (`["abort","reset"]` or `["reset","abort"]`)                                                                                                                           | Abort the spawn's signal and deliver `/new` synchronously in that order within one tick                                                                                                                                                                                                                                                                                                                         | —                   |
| `fault`          | `name` (`tool-registry-throws`, `thinking-getter-throws`)                                                                                                                                | Arm an environmental fault mid-run: pi's tool registry read throws, or the registered tool's parent-thinking read throws                                                                                                                                                                                                                                                                                        | —                   |

`armChild` also takes `calls`: `[{ tool, args }]` run in order at the start of the child's prompt
through the custom tools spawn offered that child (its real notebook tools and readonly bash
wrapper), each recorded as `child.<name>.<index>` (`{ unavailable: tool }` when spawn did not
offer it, as for a tool filtered out in readonly), `{ reset: true }` to deliver `/new` there, or
`{ writes: [{ name, content }], whileQueued }` to start those child `notebook_write` calls in one
tick (they queue on the write lock in order), deliver `whileQueued` (`new` or `tree`, the latter
moving the leaf to the root) synchronously while they wait, then await them, each recorded as
`child.<name>.<index>.<n>`.

A `/new` delivered from a child callback is `session_shutdown` (new), replacement by the next
`given.newSessionIds` session, then `session_start` (new), as `newSession` does.

Notebook, readonly, Model Groups and frontmatter actions (`tests/conformance/actions/notebook-readonly.ts`, `tests/conformance/actions/model-groups-frontmatter.ts`):

| Action                   | Arguments                                                                                                                             | Effect                                                                                                                                                                                                                                           | Default observation        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `setFlag`                | `name`, `value`                                                                                                                       | What the extension reads for that CLI flag (`--readonly`)                                                                                                                                                                                        | —                          |
| `setUI`                  | `hasUI`                                                                                                                               | Whether the host has a UI from now on                                                                                                                                                                                                            | —                          |
| `shortcut`               | —                                                                                                                                     | Press the readonly shortcut while idle                                                                                                                                                                                                           | `shortcut`                 |
| `seedEntry`              | `customType`, `data`                                                                                                                  | Append a custom entry to the current branch, as an earlier run persisted it (resume, `/tree`)                                                                                                                                                    | —                          |
| `sandboxBackend`         | `backend` (`bwrap`, `sandbox-exec`, `none`)                                                                                           | The readonly bash backend the guard reports and uses, without probing the machine                                                                                                                                                                | —                          |
| `notebookWrites`         | `writes` (`[{ callId, page, content }]` or `generate: { line, repeat, join?, prefix?, suffix? }`), `whileQueued` (`new` or `tree`)    | Start every `notebook_write` in the same tick (they queue on the write lock in order) and await them all; `whileQueued` delivers that reset synchronously while every write waits on the lock (`tree` moves the leaf to the root)                | `tool.<callId>` each       |
| `appendFault`            | `customType`, `count`                                                                                                                 | The next `count` (default 1) session appends of that custom type throw (persistence failure)                                                                                                                                                     | —                          |
| `frontmatterHost`        | `files` (`[{ kind: skill\|prompt, name, frontmatter }]`), `extraCommands`, `parentModel`, `models`, `setModel: false`, `keepAgentDir` | Write the files, register them as pi's commands (`/skill:<name>`, `/<name>`; `extraCommands` as non-prompt commands), set `ctx.model`/`ctx.modelRegistry`; `setModel: false` makes model switches fail; an empty agent dir unless `keepAgentDir` | —                          |
| `input`                  | `text`, `source` (`interactive`/`extension`), `streaming` (`steer`/`followUp`)                                                        | Deliver one input to every `input` handler until one handles it                                                                                                                                                                                  | `event.input`              |
| `beforeAgentStart`       | —                                                                                                                                     | A user-prompt `before_agent_start` whose final metadata lists the `frontmatterHost` skills                                                                                                                                                       | `event.before_agent_start` |
| `modelGroupsHost`        | `global`, `project` (`groups` objects, or raw text), `projectTrusted`, `models`, `parentModel`                                        | Isolated agent (global) and project directories with those Model Groups configs; `ctx.cwd` becomes the project                                                                                                                                   | —                          |
| `modelGroupsUi`          | `keys` (`enter`, `esc`, `down`, `up`, `delete`, `backspace` or literal text)                                                          | Run `/model-groups`, press the keys in its UI, then close it                                                                                                                                                                                     | `command.model-groups`     |
| `modelGroupsFsFault`     | `fault` (`rename`: the `nth` config commit throws; `readAfterCommit`: commits succeed, later config reads fail), `nth`                | Model Groups persistence fault (failed save, partial move, refresh failure after a save)                                                                                                                                                         | —                          |
| `recordModelGroupsFiles` | `as`                                                                                                                                  | Record the group names each scope's config file holds (`null`: none)                                                                                                                                                                             | `modelGroups.files`        |

Family owners add actions (for example handoff settlement, tree navigation, `/new`, child scripts,
persistence faults). A new action is defined here first, with its arguments, effect and
observations, and only then implemented by adapters.

### Real-host lane

The real-host adapter (`tests/e2e/real-host-adapter.ts`) reports capabilities `real-host`,
`branch-persistence`, `in-process-evidence`, `observer-behaviors` and this machine's
`os-sandbox-<backend>`. It runs one observer mode per real pi process, so it supports no mode
`faults`. Launch-time setup actions must precede `sessionStart`, which launches pi (its session
start is the process start; reason `startup` only). It supports these actions:

| Action            | Arguments                                                       | Effect                                                                                                                                                                                                                                                                                                                                | Default observation |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `setFlag`         | `name: "readonly"`, `value: true`                               | Launch with `--readonly`                                                                                                                                                                                                                                                                                                              | —                   |
| `modelGroupsHost` | `global` (`groups` object or raw text)                          | The global Model Groups config in pi's agent directory (no project scope)                                                                                                                                                                                                                                                             | —                   |
| `frontmatterHost` | `files` (`[{ kind: "prompt", name, frontmatter }]`)             | Prompt templates loaded with `--prompt-template`                                                                                                                                                                                                                                                                                      | —                   |
| `sessionStart`    | —                                                               | Launch pi with the setup; `given.sessionId` becomes `--session-id`                                                                                                                                                                                                                                                                    | —                   |
| `command`         | `name`, `args`, `script`, `runs` (default 0)                    | Arm `script` (scripted model steps: `{ name, id?, arguments }`, `{ calls }`, `{ text, inputTokens }`), then run the slash command; it must start exactly `runs` runs. With `runs: 0` a handled command's failure is recorded as an outcome; with `runs > 0` a failed step (wrong run count, an extension error) is an adapter failure | `command.<name>`    |
| `prompt`          | `text` (default `"go"`), `script`, `runs` (default 1)           | Arm `script`, then submit `text` (a user prompt or a prompt template) on the idle session; it must start exactly `runs` runs                                                                                                                                                                                                          | —                   |
| `newSession`      | —                                                               | `/new` through the command context (one `session_start`), taking the next `given.newSessionIds` ID                                                                                                                                                                                                                                    | —                   |
| `boundaryFault`   | `drop` (`boundary`, `successor`, `notebook`, `laterCompaction`) | Another extension alters the next handoff cut's `turn_end` boundary (drops all, drops the successor, drops the notebook rewrite, appends a later compaction)                                                                                                                                                                          | —                   |

Real-host observations: `tool.<toolCallId>` (`{ isError, text }` of each persisted tool result),
`command.<name>`, `host.branch` (`{ type, customType?, details? }` per persisted entry, messages
included), `host.cuts` and `host.successors` (persisted `details.handoffId`s), `host.notifications`,
`host.sessionId` (the final session), and `delivery.<seq>.branch`: the extension and boundary
entries (custom entries, custom messages and compactions, as `{ type, customType?, handoffId? }`)
already persisted on the branch when event `<seq>` was delivered (`null` before the first session
start reached the observer). This is what proves listeners see already-applied internal reactions.

The real-host lane cannot run `deterministic-core` fixtures; coverage.json `laneExclusions` names
every excluded case.

## 5. Observations

Besides action outcomes, `observe()` reports these host observations (JSON snapshots):

| Name                    | Content                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `host.appendedEntries`  | Every `pi.appendEntry` call, `{ customType, data }`, in order                                                 |
| `host.sentMessages`     | Every `pi.sendMessage` call                                                                                   |
| `host.sentUserMessages` | Every `pi.sendUserMessage` call                                                                               |
| `host.notifications`    | Every UI notification, `{ message, type }`, in order                                                          |
| `host.statuses`         | Final UI status values by key                                                                                 |
| `host.widgets`          | Final UI widget values by key                                                                                 |
| `host.activeTools`      | Final active tool names                                                                                       |
| `host.branch`           | The current branch as `{ type, customType?, details? }` per entry (no content); requires `branch-persistence` |
| `host.aborts`           | How often the extension called `ctx.abort()`                                                                  |

Private state inspection may support local unit tests but is not part of the portable oracle.

## 6. Observer behaviors and evidence

Observers are ordinary bus listeners attached, in mode order, to every contract channel after the
transport recorder. Behaviors:

| Behavior      | Listener action                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recorder`    | Snapshots the payload it sees                                                                                                                                                           |
| `thrower`     | Snapshots, then throws synchronously                                                                                                                                                    |
| `mutator`     | Snapshots, then tries to change every object and array in the payload (or only those at `targets`, JSON-pointer paths; `""` is the root): adds a key, overwrites keys, pushes to arrays |
| `retainer`    | Snapshots and keeps a reference; the reference is snapshotted again after the last step                                                                                                 |
| `async-gated` | Snapshots, then returns a continuation that settles only when the adapter releases its gate at `observe()`                                                                              |

Per-emission evidence (`in-process-evidence`): `seq`; `identity` (equal numbers mean the same
object was delivered twice); `unfrozenPaths` (JSON-pointer paths of objects/arrays not frozen at
emission); `listenerViews` (each observer's entry snapshot, by observer index); `mutations`
(`{ observer, path, accepted }`); `retainedAtEnd` (retainer snapshots after the last step);
`gatedInvoked` and `gatedPendingAtStepEnd` (async-gated observers invoked for this emission, and
how many were still pending when the emitting step returned).

## 7. Determinism and normalization

The deterministic lane injects clocks and IDs and asserts exact `ts`/durations. The real-host lane
asserts units and bounded windows (`$range`) instead of wall-clock equality. Only declared
nondeterministic host IDs and times may be matched loosely (`$any`, `$var`, `$range`); content,
result and error text, details, notification order and rendered bytes are compared exactly.
