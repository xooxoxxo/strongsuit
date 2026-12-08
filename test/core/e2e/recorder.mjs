#!/usr/bin/env node
/**
 * A loopback stand-in for the Anthropic API (plan Task 17):
 * `recorder.mjs <record-file>`. No model runs behind it.
 *
 * It listens on 127.0.0.1 on a free port and prints `{"port":<n>}` on one
 * stdout line once it listens. Every HTTP request is appended to
 * `<record-file>` as one JSON line `{ method, path, body }` (the body parsed
 * as JSON when it is JSON, else the text); headers are never recorded, so no
 * key or token reaches the file. Every `/v1/messages…` request gets a fixed
 * 400 `invalid_request_error` (a client error Claude doesn't retry); any
 * other path gets a 404 of the same shape.
 *
 * It is also meant as the client's HTTP(S) proxy: a `CONNECT host:port` is
 * recorded as `{ method: "CONNECT", path: "host:port" }` and refused with
 * 403, so nothing reaches the network through it.
 *
 * It stops when its stdin ends or on SIGTERM/SIGINT.
 */
import fs from "node:fs";
import http from "node:http";

const file = process.argv[2];
if (file === undefined) {
  process.stderr.write("usage: recorder.mjs <record-file>\n");
  process.exit(2);
}

const record = (entry) => fs.appendFileSync(file, JSON.stringify(entry) + "\n");

function errorBody(type, message) {
  return JSON.stringify({ type: "error", error: { type, message } });
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    record({ method: req.method, path: req.url, body });
    const messages = (req.url ?? "").startsWith("/v1/messages");
    res.writeHead(messages ? 400 : 404, { "content-type": "application/json", connection: "close" });
    res.end(messages ? errorBody("invalid_request_error", "strongsuit recorder: no model runs here") : errorBody("not_found_error", "strongsuit recorder: not found"));
  });
});

server.on("connect", (req, socket) => {
  record({ method: "CONNECT", path: req.url, body: "" });
  socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
});

const stop = () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
process.stdin.resume();

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + "\n");
});
