import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { libraryDir, suitsDir } from "../../src/core/home.js";
import { makeWritableRecursive } from "../../src/core/publish.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { parsePermissions, type Permissions } from "../../src/core/manifest/permissions.js";
import type { HookV2, ManifestV2, McpServerV2 } from "../../src/core/manifest/types.js";

export { makeWritableRecursive };

/**
 * Points STRONGSUIT_HOME at a fresh temp dir. `restore()` puts back the
 * previous value (test/setup.ts always sets one, so it is never deleted
 * unless it was unset before) and removes the dir.
 */
export function enterTempHome(): { dir: string; restore(): void } {
  const had = Object.prototype.hasOwnProperty.call(process.env, "STRONGSUIT_HOME");
  const prev = process.env.STRONGSUIT_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-core-"));
  process.env.STRONGSUIT_HOME = dir;
  return {
    dir,
    restore() {
      if (had) process.env.STRONGSUIT_HOME = prev;
      else delete process.env.STRONGSUIT_HOME;
      makeWritableRecursive(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A fresh STRONGSUIT_HOME per test; returns an accessor for its path. */
export function useTempHome(): () => string {
  let current: { dir: string; restore(): void } | undefined;
  beforeEach(() => {
    current = enterTempHome();
  });
  afterEach(() => {
    current?.restore();
    current = undefined;
  });
  return () => {
    if (!current) throw new Error("useTempHome: no temp home outside a test");
    return current.dir;
  };
}

/** Writes `suits/<name>/suit.yaml` under the current home; returns its path. */
export function writeSuit(name: string, yaml: string): string {
  const file = path.join(suitsDir(), name, "suit.yaml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml);
  return file;
}

/** Writes `library/<kind>/<name>/<rel>` for each file; returns the component root. */
export function writeLibraryFile(kind: string, name: string, files: Record<string, string>): string {
  const root = path.join(libraryDir(), kind, name);
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}

/** A parsed minimal v2 manifest named `name`, with `fields` laid over it. */
export function v2(name: string, fields: Partial<ManifestV2> = {}): ManifestV2 {
  return { ...parseManifestV2({ version: 2, name }, "mem"), ...fields };
}

/** A normalized stdio MCP server entry. */
export function stdio(command: string, args: string[] = [], env: Record<string, string> = {}): McpServerV2 {
  return { transport: "stdio", command, args, env };
}

/** A normalized portable hook: event `stop`, required, with `extra` laid over it. */
export function hook(command: string, extra: Partial<HookV2> = {}): HookV2 {
  return { event: "stop", command, optional: false, ...extra };
}

/** Parsed portable permissions: `parsePermissions(doc, "f")`. */
export function perms(doc: unknown): Permissions {
  return parsePermissions(doc, "f");
}
