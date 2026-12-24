/**
 * Keeps env and header values out of what `suit review <suit> --answer` writes:
 * an app reads it, and a reason or an error can quote a value. (`--plan` shows
 * them, as the terminal review does.)
 */

import { readLockV2 } from "../lock.js";
import { HARNESSES, type ManifestV2 } from "../manifest/types.js";
import { loadSnapshot } from "../snapshot.js";
import { loadSuitDoc } from "../suits.js";
import { escapeText } from "./plan.js";

/** Keys whose values are not printed, wherever they sit. */
const PRIVATE = /^(env|headers|http_headers)$/i;
/** A value that only names an environment variable or a keychain entry. */
const REFERENCE = /^\$\{(?:keychain:[^${}]+|(?:env:)?[A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Adds to `seen` every value under an env or headers key of `v`. */
function collect(v: unknown, seen: Set<string>, inside = false, parent = ""): void {
  if (Array.isArray(v)) {
    for (const x of v) collect(x, seen, inside, parent);
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      // Codex's `shell_environment_policy.set` is env entries under another name.
      const isPrivate = PRIVATE.test(k) || (parent === "shell_environment_policy" && k === "set");
      collect(x, seen, inside || isPrivate, k);
    }
  } else if (inside && !(typeof v === "string" && REFERENCE.test(v))) {
    seen.add(String(v));
  }
}

/** The env and header values of the MCP servers and x-blocks of `m`. */
function collectManifest(m: ManifestV2, seen: Set<string>): void {
  for (const server of Object.values(m.mcp)) collect(server, seen);
  for (const h of HARNESSES) collect(m.x[h], seen);
}

/**
 * A launch rule's reason quotes the value it refuses (`env P '<path>'`): each
 * quoted value in `seen`, as it is or already through `escapeText`, is hidden.
 * For a path into a suit tree it then names that tree (`<kind>:<name>`, part
 * of the value) without quotes (`placeProblem`), so that is hidden too.
 */
function scrubberOf(seen: Set<string>): (s: string) => string {
  const forms = [...seen].filter((v) => v !== "").flatMap((v) => [v, escapeText(v)]);
  // Greedy: a name can hold anything, the closing words included.
  const tree = /('<hidden>' is in )[^]*(, which the suit doesn't have)/g;
  return (s) => forms.reduce((out, v) => out.replaceAll(`'${v}'`, "'<hidden>'"), s).replace(tree, "$1<hidden>$2");
}

/**
 * The scrub for what is written about suit `name`: every env and header value
 * of its suit file and of its approved snapshot. Take it before a review,
 * which replaces that snapshot. What doesn't load has no values to hide: an
 * error about it names fields and paths, never values.
 */
export function suitScrubber(name: string): (s: string) => string {
  const seen = new Set<string>();
  try {
    collectManifest(loadSuitDoc(name).manifest, seen);
  } catch {
    // See above.
  }
  try {
    const read = readLockV2();
    const ref = read.state === "ok" && Object.hasOwn(read.lock.suits, name) ? read.lock.suits[name].snapshot : undefined;
    if (ref !== undefined) collectManifest(loadSnapshot(ref).body.manifest, seen);
  } catch {
    // See above.
  }
  return scrubberOf(seen);
}
