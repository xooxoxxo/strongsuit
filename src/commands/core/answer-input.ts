/**
 * The answers of `suit review <suit> --answer`, read from stdin:
 * `{ "fingerprint": string, "answers": { <key>: boolean } }`, at most 1 MiB.
 * The limit is applied while reading, and only that exact shape is taken.
 */

import type { ReviewAnswer } from "../../core/review/review-suit.js";

const MAX_BYTES = 1024 * 1024;
const SHAPE = 'the answers must be one JSON object {"fingerprint": "…", "answers": {"<key>": true or false}}';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export async function readAnswer(stream: NodeJS.ReadStream = process.stdin): Promise<ReviewAnswer> {
  if (stream.isTTY) throw new Error(`--answer reads its answers from a pipe: ${SHAPE}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BYTES) throw new Error("the answers are larger than 1 MiB");
    chunks.push(bytes);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error(SHAPE);
  }
  if (!isObject(doc) || Object.keys(doc).sort().join() !== "answers,fingerprint") throw new Error(SHAPE);
  const { fingerprint, answers } = doc;
  if (typeof fingerprint !== "string" || !isObject(answers)) throw new Error(SHAPE);
  const invalid = Object.keys(answers).filter((k) => typeof answers[k] !== "boolean");
  if (invalid.length > 0) throw new Error(`${SHAPE}; not a boolean: ${invalid.join(", ")}`);
  return { fingerprint, answers: answers as Record<string, boolean> };
}
