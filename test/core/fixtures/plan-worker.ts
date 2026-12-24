/**
 * Child process for the SIGTERM test in review-plan-json.test.ts. Spawned with
 * `process.execPath --import tsx`; STRONGSUIT_HOME and STRONGSUIT_CACHE come
 * from the environment. Runs `suit review s --plan` with a resolver that never
 * finishes, so the signal arrives while staging is still running; it says
 * "staging" on stderr once it is there.
 */
import { main } from "../../../src/cli.js";
import { setDefaultResolver } from "../../../src/core/deps/resolve.js";

setDefaultResolver({
  resolve: () =>
    new Promise<never>(() => {
      setInterval(() => {}, 1_000);
      process.stderr.write("staging\n");
    }),
});
process.exitCode = await main(["review", "s", "--plan"]);
