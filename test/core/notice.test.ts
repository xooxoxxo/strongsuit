import { describe, expect, it } from "vitest";
import { noticeText } from "../../src/core/notice.js";
import { builtFrom, inputOf, useTempHome, writeLibraryFile } from "./helpers.js";

const home = useTempHome();

describe("noticeText", () => {
  it("names the suit, its revision and its items, sorted; deterministic", async () => {
    writeLibraryFile("agents", "rev", { "rev.md": "---\nname: rev\ndescription: d\n---\n" });
    writeLibraryFile("rules", "style", { "style.md": "be brief\n" });
    const yaml =
      "skills: [zeta, alpha]\nagents: [rev]\nrules: [style]\nmcp:\n  web: {type: http, url: 'https://example.com/mcp'}\n  db: {command: jq}\n" +
      "hooks:\n  - {event: stop, command: 'jq .'}\n  - {event: stop, command: 'jq -c .'}\n";
    const built = await builtFrom({ base: { yaml: "", skills: {} }, top: { yaml: `extends: base\n${yaml}`, skills: { zeta: "z", alpha: "a" } } }, "base+top");
    const text = noticeText(inputOf(built));
    expect(text).toBe(
      [
        "<!-- strongsuit notice -->",
        `You are wearing the suit "base+top" (revision ${built.hash.slice(0, 8)}) in claude.`,
        "Skills: alpha, zeta. MCP servers: db, web. Agents: rev. Commands: none. Rules: style. Hooks: 2.",
        "To check the current suit, run `suit status --json`.",
        "",
      ].join("\n"),
    );
    expect(noticeText(inputOf(built))).toBe(text);
    expect(text).not.toContain(home());
    expect(text).not.toMatch(/\/(Users|home)\//);
  });

  it("leaves out skipped and inactive items; an empty list is none", async () => {
    const yaml = "skills: [s, t, gone]\nmcp:\n  a: {command: jq}\n  rel: {command: jq, cwd: rel/dir}\nhooks:\n  - {event: stop, command: 'jq .'}\n";
    const built = await builtFrom({ e: { yaml, skills: { s: "s", t: "t" } } }, "e");
    expect(built.inactive.map((i) => i.key).sort()).toEqual(["mcp:rel", "skills:gone"]);
    const hookKey = `hook:${built.resolved.hookOrigins[0].id}`;
    const text = noticeText(inputOf(built, { skipped: [{ key: "skills:t", reason: "x" }, { key: "mcp:a", reason: "x" }, { key: hookKey, reason: "x" }] }));
    expect(text.split("\n")[2]).toBe("Skills: s. MCP servers: none. Agents: none. Commands: none. Rules: none. Hooks: 0.");
  });
});
