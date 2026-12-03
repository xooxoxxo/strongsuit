import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted at every depth, no whitespace.
 * Only JSON values are accepted. `undefined` (anywhere), functions, symbols,
 * bigints, non-finite numbers, non-plain objects and cycles throw a TypeError
 * instead of being silently dropped or coerced, so two different values can
 * never share a digest by accident.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new Set(), "$");
}

function encode(value: unknown, stack: Set<object>, at: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number at ${at}`);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(`canonicalJson: ${typeof value} at ${at} is not a JSON value`);
  }
  const obj = value as object;
  if (stack.has(obj)) throw new TypeError(`canonicalJson: cycle at ${at}`);
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      // Index loop, not map: map skips holes, so a sparse array would encode
      // as invalid JSON or collide with a shorter array. A hole is undefined.
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) items.push(encode(obj[i], stack, `${at}[${i}]`));
      return `[${items.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`canonicalJson: non-plain object at ${at}`);
    }
    const rec = obj as Record<string, unknown>;
    const parts = Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${encode(rec[k], stack, `${at}.${k}`)}`);
    return `{${parts.join(",")}}`;
  } finally {
    stack.delete(obj);
  }
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** sha256 hex of `canonicalJson(value)`. */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
