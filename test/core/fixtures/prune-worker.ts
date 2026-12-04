/**
 * Child process for the prune/compile race test in prune.test.ts. Run with
 * `process.execPath --import tsx`; STRONGSUIT_HOME and STRONGSUIT_CACHE come
 * from the parent's environment. Prints the PruneReport as JSON.
 */
import { pruneCache } from "../../../src/core/prune.js";

process.stdout.write(JSON.stringify(pruneCache({ timeoutMs: 20_000 })));
