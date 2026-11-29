import { resolveLatestPi } from "./compat-fixture.mjs";
import { repoRootFromScript } from "./compat-process.mjs";

const ROOT = repoRootFromScript(import.meta.url);

// Emit the resolved versions as GITHUB_OUTPUT-style `name=value` lines for the
// workflow's resolve-latest-pi job. The active `current-pi` semantics live in
// resolveLatestPi; this script is only the CI entrypoint that shares one fresh
// resolution with every downstream lane so all jobs pin the exact same versions.
const { piVersion, typeboxVersion } = await resolveLatestPi(ROOT);
process.stdout.write(`pi-version=${piVersion}\ntypebox-version=${typeboxVersion}\n`);
