/**
 * On Windows a hook line can run in PowerShell, where a backslash separates
 * folders. The words strongsuit links to the library must be the ones that run.
 */

import { describe, expect, it } from "vitest";
import { shellSpans } from "../../src/core/launch-rules.js";
import { expandHome } from "../../src/core/owned-path.js";

const words = (line: string, platform: NodeJS.Platform): string[] => shellSpans(line, platform).map((w) => w.text);

describe("hook words on Windows", () => {
  it.each([
    [String.raw`C:\Users\a\.strongsuit\library\skills\a\run.sh`, [String.raw`C:\Users\a\.strongsuit\library\skills\a\run.sh`]],
    [String.raw`node C:\x\y.js --in=D:\z\w ~\lib\s.sh`, ["node", String.raw`C:\x\y.js`, String.raw`--in=D:\z\w`, String.raw`~\lib\s.sh`]],
    [String.raw`"C:\a b\run.sh" 'C:\c\d' C:/e\ f a\ b`, [String.raw`C:\a b\run.sh`, String.raw`C:\c\d`, "C:/e f", "a b"]],
  ])("keeps the backslashes of a drive or home path: %s", (line, expected) => {
    expect(words(line, "win32")).toEqual(expected);
  });

  it("reads a backslash as an escape everywhere else", () => {
    expect(words(String.raw`C:\x\y ~\z a\ b`, "linux")).toEqual(["C:xy", "~z", "a b"]);
    expect(words(String.raw`C:\x\y`, "darwin")).toEqual(["C:xy"]);
  });

  it("expands a home written with a backslash on Windows only", () => {
    expect(expandHome(String.raw`~\lib`, "win32")).toBeDefined();
    expect(expandHome(String.raw`~\lib`, "linux")).toBeUndefined();
  });
});
