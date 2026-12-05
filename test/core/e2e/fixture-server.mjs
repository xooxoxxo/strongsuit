#!/usr/bin/env node
/**
 * A stdio MCP server stand-in (plan Task 13): `fixture-server.mjs <name>`.
 *
 * On start it appends one JSON line `{ name, argv, cwd, envHashes }` to
 * `$FIXTURE_MARKERS`: `envHashes` holds the sha256 of each variable named in
 * `FIXTURE_ENV_NAMES` (a comma list) that is set; never a value. Then it
 * answers `initialize` and `tools/list` (one tool, `<name>_ping`), one JSON
 * message per line, until stdin ends.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const name = process.argv[2] ?? "fixture";
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

const envHashes = {};
for (const n of (process.env.FIXTURE_ENV_NAMES ?? "").split(",")) {
  if (n !== "" && process.env[n] !== undefined) envHashes[n] = sha256(process.env[n]);
}
if (process.env.FIXTURE_MARKERS) {
  fs.appendFileSync(process.env.FIXTURE_MARKERS, JSON.stringify({ name, argv: process.argv.slice(2), cwd: process.cwd(), envHashes }) + "\n");
}

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg === null || typeof msg !== "object" || msg.id === undefined) return;
  if (msg.method === "initialize") {
    reply(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "0.0.0" } });
  } else if (msg.method === "tools/list") {
    reply(msg.id, { tools: [{ name: `${name}_ping`, description: "answers pong", inputSchema: { type: "object", properties: {} } }] });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\n");
  }
});
lines.on("close", () => process.exit(0));
