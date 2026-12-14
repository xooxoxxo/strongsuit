/** The lockfile (R2, L3): `smol-toml` pinned, and nothing else changed by a stray `npm install`. */

import fs from "node:fs";
import { describe, expect, it } from "vitest";

const lock = JSON.parse(fs.readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
  packages: Record<string, { version?: string; libc?: string[]; resolved?: string }>;
};

describe("package-lock.json", () => {
  it("pins smol-toml to 1.9.1", () => {
    expect(lock.packages["node_modules/smol-toml"]?.version).toBe("1.9.1");
  });

  it("keeps the glibc/musl filter of the optional native packages", () => {
    const native = Object.entries(lock.packages).filter(([name]) => /-(linux)-[a-z0-9-]*-(gnu|musl)$/.test(name));
    expect(native.length).toBeGreaterThan(0);
    for (const [name, p] of native) expect(p.libc, name).toEqual([name.endsWith("musl") ? "musl" : "glibc"]);
  });
});
