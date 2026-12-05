# Compatibility lane: language and contexts

The compatibility lane checks the extension against the current Pi release. This page fixes its
vocabulary and its module boundaries. Read it before changing anything under `scripts/`.

## Ubiquitous language

| Term                     | Meaning                                                                                                                                      | Owned by              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| **compatibility lane**   | One check of the extension against a Pi release. Two lanes exist: current Pi, and packed host.                                               | composition roots     |
| **repository copy**      | An unmodified copy of this repository in a temp directory.                                                                                   | compat environment    |
| **prepared copy**        | The repository copy after its `prepare` script is removed. It keeps the committed `package-lock.json`.                                       | compat environment    |
| **prepared-copy layout** | `package.json`, `package-lock.json` and `node_modules` at one root. This is the shared kernel: every context reads it and none redefines it. | compat environment    |
| **tree root**            | Any directory with the prepared-copy layout.                                                                                                 | shared kernel         |
| **Pi release**           | One published version of `@earendil-works/pi-coding-agent`.                                                                                  | Pi release resolution |
| **peer set**             | The three Pi packages the extension declares as peers: `pi-ai`, `pi-coding-agent`, `pi-tui`. They move together with the release.            | Pi release resolution |
| **pin**                  | An exact version of one package. The lane never installs a range.                                                                            | Pi release resolution |
| **pinned versions**      | The Pi release plus the TypeBox version that release declares.                                                                               | Pi release resolution |
| **basis**                | The prepared copy's committed `package-lock.json`, used as the stable starting point.                                                        | derived tree assembly |
| **derived tree**         | The install tree produced by overlaying the pinned versions on the basis.                                                                    | derived tree assembly |
| **overlay**              | One `npm install` that writes the pins into the manifest and the lockfile.                                                                   | derived tree assembly |
| **installed graph**      | The tree that `npm ls --all --json` reports.                                                                                                 | npm CLI adaptation    |
| **synchronized set**     | Package names that must resolve to one version at every depth: the Pi set, and TypeBox.                                                      | graph verification    |
| **occurrence**           | One appearance of a synchronized package at one path in the graph.                                                                           | graph verification    |
| **staged tree**          | A relocatable copy of a tree root, written to a transport directory.                                                                         | tree transport        |
| **relocatable**          | Every internal reference resolves inside the tree root, so the directory can move.                                                           | tree transport        |
| **evidence**             | The files a lane leaves behind: success evidence, or failure evidence.                                                                       | evidence recording    |
| **producer**             | The job that builds and stages a derived tree once per environment.                                                                          | composition roots     |
| **consumer**             | The job that applies a staged tree and tests it. It never installs.                                                                          | composition roots     |

## Bounded contexts

| Context               | Module                                    | Owns                                           | Does not own                        |
| --------------------- | ----------------------------------------- | ---------------------------------------------- | ----------------------------------- |
| Compat environment    | `scripts/compat-environment.mjs`          | repository copy, prepared copy, the layout     | npm, registry, assertions           |
| Pi release resolution | `scripts/pi-release.mjs`                  | release lookup, pins, peer set                 | installing, verifying               |
| Derived tree assembly | `scripts/compat-tree-assembly.mjs`        | basis overlay, derived tree                    | judging the result, moving the tree |
| Graph verification    | `scripts/dependency-graph-assertions.mjs` | synchronized set, version assertions           | running npm, reading files          |
| Tree transport        | `scripts/compat-tree-transport.mjs`       | staged tree, relocatable links                 | Pi versions, npm, correctness       |
| npm CLI adaptation    | `scripts/compat-process.mjs`              | invocation, npm output shapes, installed graph | policy, Pi versions                 |
| Evidence recording    | `scripts/compat-evidence.mjs`             | success and failure evidence                   | deciding, asserting                 |

The two composition roots stay thin. They only order calls:

- `scripts/test-compat-current.mjs` — consumer lane.
- `scripts/build-compat-tree.mjs` — producer, and validate-on-restore.
- `scripts/test-package-host.mjs` — packed-host lane.
- `scripts/resolve-latest-pi.mjs` — the CI resolution entrypoint.

## Dependency direction

Arrows point from a context to the context it depends on. The graph is acyclic.

```mermaid
flowchart LR
    env[Compat environment]
    rel[Pi release resolution]
    asm[Derived tree assembly]
    ver[Graph verification]
    tra[Tree transport]
    npm[npm CLI adaptation]
    evi[Evidence recording]
    kernel[(prepared-copy layout)]

    rel --> npm
    asm --> rel
    asm --> npm
    ver --> kernel
    tra --> kernel
    evi --> kernel
    env --> kernel
    asm --> kernel
```

Two rules follow from the graph:

1. **Graph verification imports nothing.** It is a pure function of the installed graph, so it is
   testable without npm, a filesystem or a registry.
2. **Tree transport imports nothing.** It knows no Pi version and runs no package manager, so any
   lane that moves a tree can use it.

## Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant P as build-compat-tree.mjs (producer)
    participant C as test-compat-current.mjs (consumer)

    P->>P: createCompatCopy + prepareCompatCopy
    P->>P: resolvePinnedLatestPi (pins)
    P->>P: installDerivedTree (basis + overlay)
    P->>P: readInstalledGraph + assertSynchronizedPackageVersions
    P->>P: stageCompatTree (relocatable payload)
    Note over P: upload artifact, save cache

    C->>C: download artifact
    C->>C: createCompatCopy + prepareCompatCopy
    C->>C: applyStagedTree (no install)
    C->>C: readInstalledGraph + assertSynchronizedPackageVersions
    C->>C: typecheck, audit, unit, e2e
```

## Invariants

- **The basis is stable.** The committed lockfile is never deleted, so a run tests `pi@latest` over
  a known basis. Only the Pi pins vary between runs.
- **Injection is strict.** A consumer never installs, repairs or rebuilds. A bad tree fails the run.
- **Evidence describes the tested tree.** Both lanes pass the same tree root to evidence recording.
- **Transport is Pi-agnostic.** A change that makes tree transport import `pi-release.mjs` breaks
  the boundary.
