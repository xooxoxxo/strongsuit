/**
 * Child process for the cross-process tests in fslock.test.ts. Forked with
 * `process.execPath --import tsx` and an IPC channel.
 *
 *   pair-a <target> <log> <go>   lock; send "in"; wait for the go file; append "A"
 *   pair-b <target> <log>        send "trying" (flushed), then lock; append "B"
 *   count <target> <counter> <n> send "ready"; on "start", n× read-increment-write under the lock
 */
import fs from "node:fs";
import { withFileLock } from "../../../src/core/fslock.js";

const [mode, target, file, extra] = process.argv.slice(2);
const cell = new Int32Array(new SharedArrayBuffer(4));
const TIMEOUT_MS = 15_000;

function send(msg: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.send!(msg, undefined, {}, (err) => (err ? reject(err) : resolve()));
  });
}

function done(): void {
  process.disconnect?.();
}

async function main(): Promise<void> {
  if (!mode || !target || !file) throw new Error("usage: lock-worker <mode> <target> <file> [extra]");
  if (mode === "pair-a") {
    const go = extra!;
    // fn is synchronous, so the parent's go signal arrives as a file; "in" is
    // written to the IPC pipe directly (libuv writes small messages at once).
    withFileLock(
      target,
      () => {
        process.send!("in");
        const deadline = Date.now() + TIMEOUT_MS;
        while (!fs.existsSync(go)) {
          if (Date.now() > deadline) throw new Error("pair-a: no go signal");
          Atomics.wait(cell, 0, 0, 5);
        }
        fs.appendFileSync(file, "A");
      },
      { timeoutMs: TIMEOUT_MS },
    );
  } else if (mode === "pair-b") {
    await send("trying");
    withFileLock(target, () => fs.appendFileSync(file, "B"), { timeoutMs: TIMEOUT_MS });
  } else if (mode === "count") {
    const n = Number(extra);
    const started = new Promise<void>((resolve) => {
      process.on("message", (m) => {
        if (m === "start") resolve();
      });
    });
    await send("ready");
    await started;
    for (let i = 0; i < n; i++) {
      withFileLock(
        target,
        () => {
          const v = Number(fs.readFileSync(file, "utf8"));
          // Widen the read-modify-write window so a broken lock shows up.
          Atomics.wait(cell, 0, 0, 1);
          fs.writeFileSync(file, String(v + 1));
        },
        { timeoutMs: TIMEOUT_MS },
      );
    }
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
}

main().then(done, (err: unknown) => {
  console.error(err);
  process.exitCode = 1;
  done();
});
