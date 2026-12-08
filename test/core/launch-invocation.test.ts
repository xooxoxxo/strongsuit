/**
 * R41(3): `adapter.invocation` throwing removes the session home it was
 * given, when that home is new. Nothing spawns: the invocation throws first.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { strongsuitHome } from "../../src/core/home.js";
import { launchSuit } from "../../src/core/launch/run.js";
import { outsideDir, reviewedLocal, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath } from "./helpers.js";

vi.mock("../../src/core/adapters/claude/index.js", async (orig) => {
  const real = await orig<typeof import("../../src/core/adapters/claude/index.js")>();
  return {
    ...real,
    claudeAdapter: () => ({
      ...real.claudeAdapter(),
      invocation: () => {
        throw new Error("invocation failed");
      },
    }),
  };
});

useTempHome();

describe.skipIf(process.platform === "win32")("launchSuit when the invocation throws", () => {
  it(
    "removes the new session home and records nothing",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      const spawnImpl = vi.fn();
      await expect(launchSuit({ spec: "s", cwd: outsideDir(), args: [], print: () => {} }, spawnImpl as never)).rejects.toThrow("invocation failed");
      expect(spawnImpl).not.toHaveBeenCalled();
      const dir = path.join(strongsuitHome(), "sessions");
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    },
    60_000,
  );
});
