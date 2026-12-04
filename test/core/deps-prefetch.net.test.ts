/**
 * Real-network prefetch (plan Task 12, Step 4). Opt-in: runs only with
 * STRONGSUIT_NET_TESTS=1 and needs `npm`, `uv` and `python3` on PATH.
 * CI runs it nightly (.github/workflows/net-tests.yml).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectDeps } from "../../src/core/deps/detect.js";
import { defaultResolver, verifyDepArtifact } from "../../src/core/deps/resolve.js";
import { depsDir } from "../../src/core/home.js";
import { useTempHome } from "./helpers.js";

const NET = process.env.STRONGSUIT_NET_TESTS === "1";

describe.skipIf(!NET)("real dependency prefetch (opt-in network test)", () => {
  useTempHome();

  async function prefetchTwice(cmd: string, args: string[]) {
    const r = defaultResolver();
    const first = await r.resolve(detectDeps("mcp:net", cmd, args), { mode: "prefetch" });
    const second = await r.resolve(detectDeps("mcp:net", cmd, args), { mode: "prefetch" });
    return { first, second };
  }

  it("npm: semver@7.6.3 is prefetched, verified, and its copy runs", async () => {
    const { first, second } = await prefetchTwice("npx", ["semver@7.6.3"]);
    const [dep] = first;
    expect(dep, dep.reason).toMatchObject({ status: "pinned" });
    expect(dep.closure).toContainEqual(expect.objectContaining({ name: "semver", version: "7.6.3" }));
    expect(verifyDepArtifact(dep)).toEqual({ ok: true });
    expect(second[0].artifact).toEqual(dep.artifact);
    const run = spawnSync(process.execPath, [path.join(depsDir(), dep.artifact!.id, dep.artifact!.entry), "--help"], { encoding: "utf8" });
    expect(run.status).toBe(0);
  }, 300_000);

  it("npm floating: npx -y cowsay is pinned to the newest release at least 5 days old (D2)", async () => {
    const now = new Date();
    const cutoff = now.getTime() - 5 * 86_400_000;
    const r = defaultResolver();
    const [dep] = await r.resolve(detectDeps("mcp:net", "npx", ["-y", "cowsay"]), { mode: "prefetch", now });
    expect(dep, dep.reason).toMatchObject({ status: "pinned", floating: true, name: "cowsay" });
    expect(dep.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(dep.closure).toContainEqual(expect.objectContaining({ name: "cowsay", version: dep.version }));
    for (const c of dep.closure!) expect(Date.parse(c.publishedAt), `${c.name}@${c.version}`).toBeLessThanOrEqual(cutoff);
    expect(verifyDepArtifact(dep)).toEqual({ ok: true });
    // A later review keeps the pin without fetching.
    const [kept] = await r.resolve(detectDeps("mcp:net", "npx", ["-y", "cowsay"]), { mode: "prefetch", now, previous: [dep] });
    expect(kept).toEqual(dep);
    const run = spawnSync(process.execPath, [path.join(depsDir(), dep.artifact!.id, dep.artifact!.entry), "hi"], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("hi");
  }, 300_000);

  it("pypi: cowsay==6.1 is prefetched, verified, and its copy runs", async () => {
    const { first, second } = await prefetchTwice("uvx", ["cowsay==6.1"]);
    const [dep, interpreter] = first;
    expect(dep, dep.reason).toMatchObject({ status: "pinned", artifact: { entry: "venv/bin/cowsay" } });
    expect(dep.closure).toContainEqual(expect.objectContaining({ name: "cowsay", version: "6.1" }));
    expect(interpreter).toMatchObject({ kind: "host", status: "pinned", addedFor: dep.key });
    expect(verifyDepArtifact(dep)).toEqual({ ok: true });
    expect(second[0].artifact).toEqual(dep.artifact);
    const run = spawnSync(path.join(depsDir(), dep.artifact!.id, dep.artifact!.entry), ["--help"], { encoding: "utf8" });
    expect(run.status).toBe(0);
  }, 300_000);
});
