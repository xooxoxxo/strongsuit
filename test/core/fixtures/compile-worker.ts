/**
 * Child process for the cross-process test in compile.test.ts. Forked with
 * `process.execPath --import tsx` and an IPC channel; STRONGSUIT_HOME comes
 * from the parent's environment.
 *
 *   <input.json>   read the CompileInput; send "ready"; on "start", compile it
 *                  with a fresh fake adapter and send { ok, result | error }
 */
import fs from "node:fs";
import type { CompileInput } from "../../../src/core/build.js";
import { compile } from "../../../src/core/compile.js";
import { makeFakeAdapter } from "./fake-adapter.js";

const [inputFile] = process.argv.slice(2);

function send(msg: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    process.send!(msg, undefined, {}, (err) => (err ? reject(err) : resolve()));
  });
}

async function main(): Promise<void> {
  if (!inputFile) throw new Error("usage: compile-worker <input.json>");
  const input = JSON.parse(fs.readFileSync(inputFile, "utf8")) as CompileInput;
  const started = new Promise<void>((resolve) => {
    process.on("message", (m) => {
      if (m === "start") resolve();
    });
  });
  await send("ready");
  await started;
  try {
    await send({ ok: true, result: compile(input, makeFakeAdapter()) });
  } catch (err) {
    await send({ ok: false, error: String(err) });
  }
}

main().then(
  () => process.disconnect?.(),
  (err: unknown) => {
    console.error(err);
    process.exitCode = 1;
    process.disconnect?.();
  },
);
