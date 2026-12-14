/**
 * A stubbed `codex` for the probe: answers only `--version`, printed as the
 * real CLI does (`codex-cli <version>`). Returns restore.
 */

import { setCodexPlatform } from "../../../src/core/adapters/codex/probe.js";
import { setBinaryResolver, setToolRunner, type ToolResult } from "../../../src/core/adapters/run-tool.js";
import { VERSIONS } from "../../../src/core/adapters/versions.js";

const FAKE_BINARY = "/fake/codex";

export function fakeCodex(over: { version?: string; versionExit?: number; versionOut?: string } = {}): () => void {
  const version = over.version ?? VERSIONS.find((r) => r.harness === "codex")!.version;
  // The stub stands in for a codex that runs, whatever machine the test runs on (the adapter refuses Windows).
  setCodexPlatform("linux");
  setBinaryResolver((name) => (name === "codex" ? FAKE_BINARY : undefined));
  setToolRunner((bin, args): ToolResult => {
    if (bin !== FAKE_BINARY) return { status: null, stdout: "", stderr: `fakeCodex: no binary ${bin}` };
    if (args.join(" ") === "--version") {
      const status = over.versionExit ?? 0;
      if (status !== 0) return { status, stdout: "", stderr: "boom\n" };
      return { status: 0, stdout: over.versionOut ?? `codex-cli ${version}\n`, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `fakeCodex: unexpected args ${args.join(" ")}\n` };
  });
  return () => {
    setToolRunner(null);
    setBinaryResolver(null);
    setCodexPlatform(null);
  };
}
