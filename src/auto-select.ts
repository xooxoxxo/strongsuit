import type { SuitManifest } from "./suits.js";

/**
 * Deterministic suit selection from task text (spec:
 * docs/superpowers/specs/2026-08-08-suit-swap-and-auto-select-design.md).
 *
 * Keyword overlap, not semantics — name token ×3, tag ×2, description token ×1.
 * The one hard rule: REFUSE on no signal or a tie. A matcher that silently
 * picks is how the wrong MCP servers end up in a session.
 */

export interface SuitScore {
  name: string;
  score: number;
  matched: string[];
}

const STOP_WORDS = new Set([
  "a", "an", "and", "any", "for", "from", "in", "into", "is", "it", "of", "on",
  "or", "our", "task", "tasks", "the", "this", "that", "to", "use", "when", "with",
]);

export function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9][a-z0-9-]*/g) ?? [];
  const out = new Set<string>();
  for (const token of raw) {
    if (STOP_WORDS.has(token)) continue;
    out.add(token);
    // "auto-select" should also match a task that says "select".
    for (const part of token.split("-")) {
      if (part !== "" && !STOP_WORDS.has(part)) out.add(part);
    }
  }
  return Array.from(out);
}

export function scoreSuit(taskTokens: Set<string>, suit: SuitManifest): SuitScore {
  let score = 0;
  const matched = new Set<string>();

  for (const token of tokenize(suit.name)) {
    if (taskTokens.has(token)) {
      score += 3;
      matched.add(token);
    }
  }
  for (const tag of suit.tags ?? []) {
    const parts = tokenize(tag);
    if (parts.length > 0 && parts.every((part) => taskTokens.has(part))) {
      score += 2;
      matched.add(tag.toLowerCase());
    }
  }
  for (const token of tokenize(suit.description ?? "")) {
    if (taskTokens.has(token)) {
      score += 1;
      matched.add(token);
    }
  }

  return { name: suit.name, score, matched: Array.from(matched) };
}

export interface AutoSelection {
  chosen: SuitScore;
  scores: SuitScore[];
}

/**
 * Pick the single best-scoring suit, or throw: no suits, no signal at all, or
 * a tie at the top. The error lists every score so the refusal is inspectable.
 */
export function autoSelectSuit(taskText: string, suits: SuitManifest[]): AutoSelection {
  if (suits.length === 0) {
    throw new Error("No suits defined; create one with 'suit tailor <name>' before using --auto.");
  }

  const taskTokens = new Set(tokenize(taskText));
  const scores = suits
    .map((suit) => scoreSuit(taskTokens, suit))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const table = scores.map((s) => `${s.name}=${s.score}`).join(", ");
  if (scores[0].score === 0) {
    throw new Error(
      `--auto found no signal for any suit (${table}). ` +
        "Name the suit explicitly, or add matching tags to a suit's manifest."
    );
  }
  if (scores.length > 1 && scores[1].score === scores[0].score) {
    throw new Error(
      `--auto refuses to guess between equally-scored suits (${table}). Name the suit explicitly.`
    );
  }

  return { chosen: scores[0], scores };
}
