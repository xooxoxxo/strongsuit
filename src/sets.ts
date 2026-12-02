import fs from "node:fs";
import path from "node:path";
import { SETS_FILE, STRONGSUIT_DIR, SUITS_DIR } from "./paths.js";
import type { SetsFile } from "./types.js";
import { listSuits, loadSuit, saveSuit, deleteSuit, suitExists } from "./suits.js";

/**
 * Load sets from suit manifests. Derives setName -> skills from each suit's
 * components.skills field. Also handles legacy conversion on first call.
 */
export function loadSets(): SetsFile {
  fs.mkdirSync(STRONGSUIT_DIR, { recursive: true });

  // Legacy conversion: if sets.json exists and suits/ doesn't, convert
  if (fs.existsSync(SETS_FILE) && !fs.existsSync(SUITS_DIR)) {
    convertLegacySets();
  }

  // Derive sets from suit manifests
  const sets: SetsFile = {};
  for (const suitName of listSuits()) {
    try {
      const suit = loadSuit(suitName);
      const skills = suit.components?.skills ?? [];
      if (skills.length > 0 || true) {
        // Include all suits, even empty ones
        sets[suit.name] = skills;
      }
    } catch {
      // Skip suits that can't be loaded
    }
  }

  return sets;
}

/**
 * Save sets by creating/updating/deleting suit manifests to match the record.
 * The adapter owns ONLY components.skills — every other manifest field
 * (description, tags, mcp, hooks, ...) is preserved on update. Dropping them
 * here turned every `suit tailor --add` into silent data loss.
 */
export function saveSets(sets: SetsFile): void {
  fs.mkdirSync(STRONGSUIT_DIR, { recursive: true });

  const targetSuits = new Set(Object.keys(sets));

  // Delete suits not in the new sets — but never one that fails to load:
  // loadSets skips unreadable manifests, so a YAML typo would otherwise put
  // the suit on this delete list and turn the typo into data loss.
  for (const suitName of listSuits()) {
    if (targetSuits.has(suitName)) continue;
    try {
      loadSuit(suitName);
    } catch {
      continue;
    }
    deleteSuit(suitName);
  }

  // Create or update suits, replacing only the skill list.
  for (const [setName, skills] of Object.entries(sets)) {
    let existing;
    if (suitExists(setName)) {
      try {
        existing = loadSuit(setName);
      } catch {
        // Explicitly saving over a corrupt manifest is the repair path.
      }
    }
    saveSuit({
      ...existing,
      name: setName,
      components: { ...existing?.components, skills },
    });
  }
}

/**
 * Convert legacy sets.json to suit manifests.
 * Creates one manifest per set, then renames sets.json to sets.json.migrated.
 * Prints a one-line notice. Idempotent.
 */
function convertLegacySets(): void {
  if (!fs.existsSync(SETS_FILE)) return;

  try {
    const raw = fs.readFileSync(SETS_FILE, "utf8");
    const sets = JSON.parse(raw) as SetsFile;

    // Create manifests for each set
    for (const [setName, skills] of Object.entries(sets)) {
      saveSuit({
        name: setName,
        components: {
          skills,
        },
      });
    }

    // Backup: rename sets.json to sets.json.migrated
    const backupPath = SETS_FILE + ".migrated";
    fs.renameSync(SETS_FILE, backupPath);

    console.log(`Migrated legacy sets.json to suit manifests (backup: sets.json.migrated)`);
  } catch {
    // If conversion fails, leave sets.json alone; loadSets will derive from empty suits
  }
}
