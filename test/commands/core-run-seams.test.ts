/**
 * `suit run`/`suit resume` against mocked core seams (Task 14 fix round 1):
 * the launch flags reach `launchSuit` on every path (ruling R42), the
 * blocked outcome and its hint, and the R33 mapping to exit 3. Nothing
 * spawns here: `launchSuit` is a mock.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordSession } from "../../src/core/launch/sessions.js";
import { launchSuit } from "../../src/core/launch/run.js";
import { inspectSuit } from "../../src/core/review/inspect.js";
import { NativeHooksNeedReviewError, reviewSuit } from "../../src/core/review/review-suit.js";
import { outsideDir, reviewedLocal, runCli, useTempHome } from "../core/helpers.js";

vi.mock("../../src/core/launch/run.js", () => ({ launchSuit: vi.fn() }));
vi.mock("../../src/core/review/inspect.js", async (orig) => {
  const real = await orig<typeof import("../../src/core/review/inspect.js")>();
  return { ...real, inspectSuit: vi.fn(real.inspectSuit) };
});
vi.mock("../../src/core/review/review-suit.js", async (orig) => {
  const real = await orig<typeof import("../../src/core/review/review-suit.js")>();
  return { ...real, reviewSuit: vi.fn(real.reviewSuit) };
});

useTempHome();

const launch = vi.mocked(launchSuit);
const FLAGS = ["--strict", "--allow-untested", "--allow-degraded-security", "d1g"];

beforeEach(() => {
  launch.mockReset();
  launch.mockResolvedValue({ kind: "exited", code: 0 });
});

describe("launch flags (R42)", () => {
  it("run, resume and run --continue pass --strict, --allow-untested and --allow-degraded-security to launchSuit", async () => {
    const cwd = outsideDir();
    const prev = process.cwd();
    process.chdir(cwd);
    try {
      await reviewedLocal("s", "", {});
      recordSession({ id: "sess-1", suit: "s", harness: "claude", cwd, launchedAt: "2026-12-01T00:00:00.000Z", artifactKey: "a".repeat(64) });
      expect((await runCli(["run", "s", ...FLAGS])).code).toBe(0);
      expect((await runCli(["resume", ...FLAGS])).code).toBe(0);
      expect((await runCli(["resume", "sess-1", ...FLAGS])).code).toBe(0);
      expect((await runCli(["run", "--continue", ...FLAGS])).code).toBe(0);
    } finally {
      process.chdir(prev);
    }
    const calls = launch.mock.calls.map(([o]) => o);
    expect(calls).toHaveLength(4);
    for (const o of calls) expect(o).toMatchObject({ spec: "s", strict: true, allowUntested: true, degradedConsent: "d1g" });
    expect(calls[0].resumeId).toBeUndefined();
    for (const o of calls.slice(1)) expect(o.resumeId).toBe("sess-1");
  });

  it("without the flags none is set", async () => {
    await reviewedLocal("s", "", {});
    expect((await runCli(["run", "s"])).code).toBe(0);
    expect(launch.mock.calls[0][0]).toMatchObject({ strict: false, allowUntested: false });
    expect(launch.mock.calls[0][0].degradedConsent).toBeUndefined();
  });
});

describe("outcomes", () => {
  it("blocked prints each detail and the consent hint, exit 4", async () => {
    await reviewedLocal("s", "", {});
    launch.mockResolvedValue({ kind: "not-launched", reason: "blocked", details: ["loss one", "loss two"], lossDigest: "f00d" });
    const r = await runCli(["run", "s"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("loss one\nloss two\nto launch anyway with exactly these losses: --allow-degraded-security f00d");
  });

  it("blocked without a digest has no hint", async () => {
    await reviewedLocal("s", "", {});
    launch.mockResolvedValue({ kind: "not-launched", reason: "blocked", details: ["no claude"] });
    const r = await runCli(["run", "s"]);
    expect(r.code).toBe(4);
    expect(r.stderr).not.toContain("--allow-degraded-security");
  });

  it("native hooks that predate hook ids exit 3 with the suit review hint (R33)", async () => {
    await reviewedLocal("s", "", {});
    vi.mocked(inspectSuit).mockResolvedValueOnce({ suit: "s", origin: "local", reviewed: true, content: [{} as never], needsConfirm: [], blocked: [] });
    vi.mocked(reviewSuit).mockRejectedValueOnce(
      new NativeHooksNeedReviewError([{ key: "x:claude", reason: "review suit 's' again: its native hooks predate hook ids" }]),
    );
    const r = await runCli(["run", "s"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("x:claude: review suit 's' again: its native hooks predate hook ids");
    expect(r.stderr).toContain("suit 's' needs review: run 'suit review s'");
    expect(launch).not.toHaveBeenCalled();
  });
});
