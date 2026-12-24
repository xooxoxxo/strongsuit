/**
 * Child process for the SIGTERM test in review-plan-json.test.ts. Spawned with
 * `process.execPath --import tsx`; STRONGSUIT_HOME and STRONGSUIT_CACHE come
 * from the environment. Runs `suit review s --plan` with a resolver that never
 * finishes, so the signal arrives while staging is still running; it says
 * "staging" on stderr once it is there.
 *
 * With `late <signal>`, the resolver finishes: it sends this process the
 * signal from inside an I/O callback and only synchronous work follows, so
 * the signal is still pending when the plan is done, with the event loop in
 * its poll phase (where one `setImmediate` turn doesn't poll again).
 */
import fs from "node:fs";
import { main } from "../../../src/cli.js";
import { defaultResolver, setDefaultResolver } from "../../../src/core/deps/resolve.js";

const real = defaultResolver();
setDefaultResolver({
  resolve: (deps, opts) => {
    if (process.argv[2] === "late") {
      return new Promise((resolve) => {
        fs.readFile(import.meta.filename, () => {
          process.kill(process.pid, process.argv[3] as NodeJS.Signals);
          resolve(real.resolve(deps, opts));
        });
      });
    }
    return new Promise<never>(() => {
      setInterval(() => {}, 1_000);
      process.stderr.write("staging\n");
    });
  },
});
process.exitCode = await main(["review", "s", "--plan"]);
