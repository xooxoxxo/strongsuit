import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * G2: Setup isolation guard — before any module loads, if STRONGSUIT_HOME
 * is not set, create a fresh temp directory and point to it.
 * This safety net catches any module that forgets the env override
 * and tries to use os.homedir() directly.
 */
if (!process.env.STRONGSUIT_HOME) {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-test-"));
  process.env.STRONGSUIT_HOME = tempHome;
}

/**
 * The legacy commands' Claude home (`src/paths.ts`) is always a fresh temp
 * dir: an exported STRONGSUIT_LEGACY_HOME may name a real ~/.claude.
 */
process.env.STRONGSUIT_LEGACY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-legacy-"));

/**
 * The cache (D7) is always a fresh temp dir: an exported STRONGSUIT_CACHE
 * would otherwise point tests at the real cache.
 */
process.env.STRONGSUIT_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-cache-"));

/**
 * Same net for the materializer's temp root: tests must never create or sweep
 * dirs in the shared OS temp dir.
 */
if (!process.env.STRONGSUIT_TMP) {
  process.env.STRONGSUIT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-tmproot-"));
}
