/**
 * On Windows a hook line can run in Git Bash, where a backslash is an escape,
 * or in PowerShell, where it separates folders. A path into strongsuit written
 * that way is refused: it can't be linked to what was reviewed.
 */

import { describe, expect, it } from "vitest";
import { libraryDir } from "../../src/core/home.js";
import { expandHome } from "../../src/core/owned-path.js";
import { launchProblem } from "../../src/core/launch-rules.js";
import { useTempHome, writeLibraryFile } from "./helpers.js";

useTempHome();

const problem = (hook: string, platform: NodeJS.Platform): string | undefined => launchProblem("hook:h", { hook }, [], ["skills:a"], platform);

describe("a hook path written with backslashes", () => {
  it("is refused on Windows when it leads into strongsuit, however it starts or mixes", () => {
    const script = writeLibraryFile("skills", "a", { "run.sh": "#!/bin/sh\n" }) + "/run.sh";
    const back = script.replaceAll("/", "\\");
    const mixed = `${libraryDir().replaceAll("\\", "/")}\\skills\\a\\run.sh`;
    for (const line of [back, mixed, `node ${back}`, `run --in=${back}`]) {
      expect(problem(line, "win32"), line).toMatch(/forward slashes/);
    }
  });

  it("is refused even when the same path is also written quoted", () => {
    const back = (writeLibraryFile("skills", "a", { "run.sh": "#!/bin/sh\n" }) + "/run.sh").replaceAll("/", "\\");
    expect(problem(`${back} "${back}"`, "win32")).toMatch(/forward slashes/);
  });

  it("reads a home written with a backslash, on Windows only", () => {
    expect(expandHome("~\\lib", "win32")).toBeDefined();
    expect(expandHome("~\\lib", "linux")).toBeUndefined();
  });

  it("is left alone when both shells read it the same, or it leads elsewhere", () => {
    const script = (writeLibraryFile("skills", "a", { "run.sh": "#!/bin/sh\n" }) + "/run.sh").replaceAll("\\", "/");
    for (const line of [script, `"${script}"`, String.raw`run \elsewhere\tool`, String.raw`echo a\ b`]) {
      expect(problem(line, "win32"), line).toBeUndefined();
    }
  });

  it("is an escape everywhere else", () => {
    const script = (writeLibraryFile("skills", "a", { "run.sh": "#!/bin/sh\n" }) + "/run.sh").replaceAll("/", "\\");
    expect(problem(script, "linux")).toBeUndefined();
    expect(problem(script, "darwin")).toBeUndefined();
  });
});
