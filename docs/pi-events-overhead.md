# pi-events no-listener overhead (measurement, not a gate)

What public events cost when **no extension listens**, for representative handoff, spawn and
notebook operations, measured against the pre-feature tree. Issue #119 claims the no-listener overhead is negligible;
turning that into a gate needs a noise-aware budget agreed **before** any number becomes one. None is agreed, so this page
reports numbers and sets **no pass threshold**.

## Method

`scripts/bench-public-events.mjs` loads each source tree's real `createState` and registers its
real `notebook_write`/`notebook_read`, `handoff` and `spawn` tools on a minimal host double: no
listener on the bus, an in-memory session, and a scripted child session for spawn. It is not part
of any test run.

| Variant    | Source                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------- |
| `baseline` | The pre-feature tree (`BENCH_BASELINE_DIR`, here `git archive c769fdb`)                                                   |
| `no-op`    | This tree with no bus bound to the state: `emitPublic` returns before its copy, freeze and emit; facts are still captured |
| `events`   | This tree as shipped, emitting on pi's `createEventBus()` with no listener                                                |

Each operation is warmed up, then timed in 30 samples × 200 operations; samples alternate the
variant order. The table gives the median µs per operation with the interquartile range.

```sh
git worktree add /tmp/pi-schematic-baseline c769fdb   # or: git archive c769fdb | tar -x -C <dir>
BENCH_BASELINE_DIR=/tmp/pi-schematic-baseline node --import ./register-loader.mjs scripts/bench-public-events.mjs --samples 30 --iterations 200
```

The baseline tree needs `node_modules` (a symlink to this checkout's is enough).

## Results (2026-11-28)

Linux 5.15 x86-64, 8 vCPUs, Node v24.21.0, Pi 1.2.0. µs per operation: median [Q1–Q3].

| Operation                    | baseline            | no-op               | events              | events − no-op | events − baseline |
| ---------------------------- | ------------------- | ------------------- | ------------------- | -------------- | ----------------- |
| `notebook_write`             | 6.09 [5.90–6.44]    | 7.24 [7.14–7.71]    | 10.44 [10.05–12.28] | +3.2 µs (+44%) | +4.4 µs (+72%)    |
| `notebook_read`              | 4.44 [4.34–5.33]    | 5.49 [5.38–6.64]    | 8.11 [7.89–9.20]    | +2.6 µs (+48%) | +3.7 µs (+83%)    |
| `handoff` (validate + stage) | 1.26 [1.19–1.43]    | 4.48 [4.34–4.84]    | 7.64 [7.50–7.89]    | +3.2 µs (+71%) | +6.4 µs (+505%)   |
| `spawn` (scripted child)     | 38.47 [35.83–46.06] | 41.24 [39.47–50.99] | 50.34 [49.30–58.87] | +9.1 µs (+22%) | +11.9 µs (+31%)   |

Reading the numbers:

- The absolute cost is a few microseconds per operation (about 3 µs per emitted fact for the
  copy, freeze and bus dispatch; spawn emits two). The relative cost looks large only because these
  host doubles make the operations themselves almost free: a real handoff or spawn spends
  milliseconds to seconds in model calls, session persistence and rendering, which the doubles omit.
- `no-op − baseline` is fact capture: lifecycle records, `randomUUID` handoff IDs, UTF-8 byte
  counts and clocks taken at decision points whether or not anything is emitted.
- Ranges overlap little between variants, but the interquartile ranges are wide for spawn; treat
  differences under about 2 µs as noise on this machine.

Payload size does not grow with user-content length: the same run writes, reads, hands off and
spawns with 16-byte and 40 000-byte content and records the largest payload's JSON length on the
bus: 374 and 380 characters (only the digits of byte counts grow). Emission does no I/O: `events.ts`
imports only `node:crypto`, and the conformance corpus asserts no added entries, messages or
notifications with and without listeners.

## Open question

A budget (for example an absolute ceiling per fact, or a relative ceiling against a realistic
operation rather than the doubles above) must be agreed with the maintainers before these numbers
gate anything.
