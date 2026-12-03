/** The `model` field of a v2 manifest: a portable tier, one model, or a model per harness. */

import { HARNESSES, type Harness, ManifestError } from "./types.js";

export type ModelTier = "fast" | "balanced" | "reasoning";
export type ModelSpec = { tier: ModelTier } | { perHarness: Partial<Record<Harness, string>> } | { single: string };

const TIERS: readonly string[] = ["fast", "balanced", "reasoning"] satisfies ModelTier[];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function own<T>(obj: Partial<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/**
 * A tier name gives `{tier}`; any other non-empty string gives `{single}`;
 * a map of known harness to model string gives `{perHarness}` (null prototype).
 */
export function parseModel(doc: unknown, file: string): ModelSpec {
  if (typeof doc === "string") {
    if (doc.trim() === "") throw new ManifestError(file, "model", "model must not be empty");
    return TIERS.includes(doc) ? { tier: doc as ModelTier } : { single: doc };
  }
  if (!isPlainObject(doc)) {
    throw new ManifestError(
      file,
      "model",
      `model must be a tier (${TIERS.join(", ")}), a model name, or a map of harness to model name`,
    );
  }
  const keys = Object.keys(doc);
  if (keys.length === 0) {
    throw new ManifestError(file, "model", "model map must name at least one harness");
  }
  const perHarness: Partial<Record<Harness, string>> = Object.create(null);
  for (const key of keys) {
    const field = `model.${key}`;
    if (!(HARNESSES as readonly string[]).includes(key)) {
      throw new ManifestError(file, field, `model: unknown harness '${key}' (known: ${HARNESSES.join(", ")})`);
    }
    const value = doc[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new ManifestError(file, field, `${field} must be a non-empty model name`);
    }
    perHarness[key as Harness] = value;
  }
  return { perHarness };
}

/**
 * Picks the model for one harness. Two cases warn (and with `strict` throw a
 * ManifestError): a tier the adapter has no mapping for, and a single model the
 * adapter doesn't own. A per-harness map without this harness gives no model
 * and no warning.
 */
export function resolveModel(
  spec: ModelSpec | undefined,
  harness: Harness,
  adapter: { tiers: Partial<Record<ModelTier, string>>; ownsModel(m: string): boolean },
  opts: { strict?: boolean },
): { model?: string; warnings: string[] } {
  if (spec === undefined) return { warnings: [] };
  if ("perHarness" in spec) {
    const model = own(spec.perHarness, harness);
    return model === undefined ? { warnings: [] } : { model, warnings: [] };
  }
  let problem: string;
  if ("tier" in spec) {
    const model = own(adapter.tiers, spec.tier);
    if (model !== undefined) return { model, warnings: [] };
    problem = `tier '${spec.tier}' has no mapping on ${harness}`;
  } else {
    if (adapter.ownsModel(spec.single)) return { model: spec.single, warnings: [] };
    problem = `'${spec.single}' is not a ${harness} model; skipped`;
  }
  const error = new ManifestError("model", "model", problem);
  if (opts.strict) throw error;
  return { warnings: [error.message] };
}
