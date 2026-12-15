#!/usr/bin/env node
/**
 * A stand-in for the `codex` binary (M3 C6); never calls a model.
 *
 * - `--version`: `codex-cli ${FAKE_CODEX_VERSION ?? "0.173.0"}`.
 * - `--strict-config …`: stops as the real CLI does with no terminal (R23).
 * - Anything else is a session. A new one (not `resume`) writes
 *   `$CODEX_HOME/sessions/2026/12/09/rollout-<time>-<id>.jsonl` with a
 *   `session_meta` first record, unless `FAKE_CODEX_NO_ROLLOUT`.
 *   `FAKE_CODEX_THREAD` sets the id; `FAKE_CODEX_SECOND` adds a later rollout
 *   with that id. `FAKE_CODEX_REPLACE_AUTH` replaces the `auth.json` link with
 *   a plain file, as a token refresh might. One JSON line
 *   `{ argv, cwd, env }` is appended to `FAKE_CODEX_LOG`, where `env.hashes`
 *   holds the sha256 of each variable named in `FAKE_CODEX_ENV_NAMES` (a comma
 *   list) that is set, never a value; exit `FAKE_CODEX_EXIT` (default 0).
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const env = process.env;

if (argv[0] === "--version") {
  console.log(`codex-cli ${env.FAKE_CODEX_VERSION ?? "0.173.0"}`);
  process.exit(0);
}
if (argv.includes("--strict-config")) {
  console.error("Error: stdin is not a terminal");
  process.exit(1);
}

const home = env.CODEX_HOME;
const config = fs.existsSync(path.join(home, "config.toml")) ? fs.readFileSync(path.join(home, "config.toml"), "utf8") : "";
const provider = /^model_provider = "([^"]+)"/m.exec(config)?.[1] ?? "openai";

function rollout(time, id) {
  const dir = path.join(home, "sessions", "2026", "12", "09");
  fs.mkdirSync(dir, { recursive: true });
  const meta = { type: "session_meta", payload: { id, cwd: process.cwd(), model_provider: provider } };
  fs.writeFileSync(path.join(dir, `rollout-2026-12-09T${time}-${id}.jsonl`), `${JSON.stringify(meta)}\n{"type":"turn_context"}\n`);
}

if (argv[0] !== "resume" && !env.FAKE_CODEX_NO_ROLLOUT) {
  rollout("10-00-00", env.FAKE_CODEX_THREAD ?? randomUUID());
  if (env.FAKE_CODEX_SECOND) rollout("10-05-00", env.FAKE_CODEX_SECOND);
}
if (env.FAKE_CODEX_REPLACE_AUTH) {
  fs.rmSync(path.join(home, "auth.json"), { force: true });
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
}
if (env.FAKE_CODEX_LOG) {
  const seen = { CODEX_HOME: home, STRONGSUIT_SESSION_ID: env.STRONGSUIT_SESSION_ID, STRONGSUIT_SUIT: env.STRONGSUIT_SUIT };
  const hashes = {};
  for (const n of (env.FAKE_CODEX_ENV_NAMES ?? "").split(",")) {
    if (n !== "" && env[n] !== undefined) hashes[n] = createHash("sha256").update(env[n]).digest("hex");
  }
  if (Object.keys(hashes).length > 0) seen.hashes = hashes;
  fs.appendFileSync(env.FAKE_CODEX_LOG, `${JSON.stringify({ argv, cwd: process.cwd(), env: seen })}\n`);
}
process.exit(Number(env.FAKE_CODEX_EXIT ?? 0));
