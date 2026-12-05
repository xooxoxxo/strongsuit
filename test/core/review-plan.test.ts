import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { IntegrityResolver } from "../../src/core/deps/resolve.js";
import { sha256Hex } from "../../src/core/hash.js";
import { buildPlan, escapePath, renderItem, renderOverview, type ReviewItemV2 } from "../../src/core/review/plan.js";
import { stageSuit } from "../../src/core/stage.js";
import { fakeResolver, outsideDir, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

/** fakeResolver, with the host program `node` resolved to `nodePath`. */
function nodeAt(nodePath: string): IntegrityResolver {
  return {
    async resolve(deps, opts) {
      const out = await fakeResolver.resolve(deps, opts);
      return out.map((d) => (d.kind === "host" && d.spec === "node" ? { ...d, resolvedPath: nodePath } : d));
    },
  };
}

/** The header and `| ` lines plan.ts writes for a text file. */
function textBlock(p: string, mode: string, text: string): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const bytes = Buffer.byteLength(text);
  const head = `--- ${p} (${mode}, ${lines.length} line${lines.length === 1 ? "" : "s"}, ${bytes} byte${bytes === 1 ? "" : "s"}, sha256 ${sha256Hex(text)})`;
  return [head, ...lines.map((l) => `| ${l}`)].join("\n");
}

const stage = (resolver: IntegrityResolver = fakeResolver) => stageSuit("t", { kind: "library" }, "local", resolver);

describe("buildPlan", () => {
  const home = useTempHome();

  it("shows every staged file and grades bundled helpers orange", async () => {
    writeLibraryFile("skills", "md", { "SKILL.md": "x" });
    writeLibraryFile("skills", "py", { "SKILL.md": "x", "run.py": "print(1)" });
    writeSuit("t", "version: 2\nname: t\nskills: [md, py]\n");
    const items = buildPlan(await stage());
    expect(items.map((i) => [i.key, i.risk])).toEqual([["skills:md", "yellow"], ["skills:py", "orange"]]);
    expect(items[1].detail).toContain(textBlock("run.py", "644", "print(1)"));
    expect(items[1].reason).toBe("bundled files the agent may run");
    expect(items[0]).toMatchObject({ type: "file", restriction: false, detail: textBlock("SKILL.md", "644", "x") });
    for (const i of items) expect(i.hash).toBe(sha256Hex(i.detail));
  });

  it("an executable .md, a binary file and a link are shown and graded orange", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "data.md": "a\0b" });
    if (process.platform !== "win32") fs.chmodSync(path.join(root, "SKILL.md"), 0o755);
    fs.symlinkSync("SKILL.md", path.join(root, "alias.md"));
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const [item] = buildPlan(await stage());
    // The exec bit makes it orange; Windows has no exec bit, so there it stays yellow.
    expect(item.risk).toBe(process.platform === "win32" ? "yellow" : "orange");
    expect(item.detail).toContain(`--- data.md (644, binary, 3 bytes, sha256 ${sha256Hex("a\0b")})`);
    expect(item.detail).toContain("--- alias.md (link)\n| -> SKILL.md");
    if (process.platform !== "win32") expect(item.detail).toContain(textBlock("SKILL.md", "755", "x"));
  });

  it("a single-file component and a .md-only link stay yellow", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    fs.symlinkSync("SKILL.md", path.join(root, "alias.md"));
    fs.mkdirSync(path.join(home(), "library", "rules"), { recursive: true });
    fs.writeFileSync(path.join(home(), "library", "rules", "r.md"), "rule");
    writeSuit("t", "version: 2\nname: t\nskills: [s]\nrules: [r]\n");
    const items = buildPlan(await stage());
    expect(items.map((i) => [i.key, i.risk])).toEqual([["skills:s", "yellow"], ["rules:r", "yellow"]]);
    expect(items[1].detail).toBe(textBlock("r.md", "644", "rule"));
  });

  it("one red item per hook occurrence and per native hook", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nhooks: [{event: stop, command: a}, {event: stop, command: a}]\nx-codex:\n  hooks: [{command: one}, {command: two}]\n  profile: {x: 1}\n",
    );
    const items = buildPlan(await stage());
    const keys = items.map((i) => i.key);
    expect(keys.filter((k) => k.startsWith("hook:"))).toHaveLength(2);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(expect.arrayContaining(["xhook:codex:t.0", "xhook:codex:t.1", "x:codex"]));
    for (const i of items) expect(i).toMatchObject({ risk: "red", restriction: true });
    const hookItem = items.find((i) => i.key.startsWith("hook:"))!;
    expect(hookItem.type).toBe("hook");
    expect(hookItem.detail).toContain("stop required: a");
    expect(hookItem.detail).toContain("/usr/bin/a");
    const x = items.find((i) => i.key === "x:codex")!;
    expect(x.detail).toContain("profile");
    expect(x.detail).not.toContain("one");
    expect(items.find((i) => i.key === "xhook:codex:t.1")!.detail).toContain("two");
    expect(items.find((i) => i.key === "xhook:codex:t.1")!.reason).toBe("can't run yet: the codex adapter isn't built");
  });

  it("native hooks under event keys are numbered across events in sorted key order; an optional hook is not a restriction", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nhooks: [{event: stop, command: a, optional: true}]\n" +
        "x-claude:\n  hooks:\n    Stop: [{hooks: [{type: command, command: one}]}]\n" +
        "    PreToolUse: [{hooks: [{type: command, command: two}]}, {hooks: [{type: command, command: three}]}]\n",
    );
    const items = buildPlan(await stage());
    expect(items.map((i) => i.key).filter((k) => k.startsWith("xhook:"))).toEqual([
      "xhook:claude:t.0",
      "xhook:claude:t.1",
      "xhook:claude:t.2",
    ]);
    expect(items.find((i) => i.key === "xhook:claude:t.0")!.detail).toMatch(/PreToolUse[\s\S]*two[\s\S]*\/usr\/bin\/two/);
    expect(items.find((i) => i.key === "xhook:claude:t.1")!.detail).toMatch(/PreToolUse[\s\S]*three/);
    expect(items.find((i) => i.key === "xhook:claude:t.2")!.detail).toMatch(/Stop[\s\S]*one/);
    // Nothing but hooks in the block: no x:claude item.
    expect(items.some((i) => i.key === "x:claude")).toBe(false);
    expect(items.find((i) => i.key.startsWith("hook:"))).toMatchObject({ risk: "red", restriction: false });
  });

  it("a dependency resolution change changes the MCP hash", async () => {
    const script = path.join(outsideDir(), "srv.js");
    fs.writeFileSync(script, "console.log(1)");
    writeSuit("t", `version: 2\nname: t\nmcp:\n  b: {command: node, args: [${JSON.stringify(script)}]}\n`);
    const one = buildPlan(await stage(nodeAt("/opt/one/node"))).find((i) => i.key === "mcp:b")!;
    const two = buildPlan(await stage(nodeAt("/opt/two/node"))).find((i) => i.key === "mcp:b")!;
    expect(one).toMatchObject({ type: "mcp", risk: "orange", restriction: false });
    // The server is named, its JSON quoted; its records and notes follow.
    expect(one.detail.split("\n").slice(0, 2)).toEqual(['server: "b"', "| {"]);
    expect(one.detail).toContain("/opt/one/node");
    expect(two.detail).toContain("/opt/two/node");
    expect(one.hash).not.toBe(two.hash);
    // D5: the outside script is named as unpinned, not content-hashed, so editing it doesn't ask again.
    expect(one.detail.split("\n").at(-1)).toBe(`note: '${script}' is outside the suit: its content isn't pinned`);
    expect(one.detail).not.toContain(sha256Hex("console.log(1)"));
    fs.writeFileSync(script, "console.log(2)");
    const edited = buildPlan(await stage(nodeAt("/opt/one/node"))).find((i) => i.key === "mcp:b")!;
    expect(edited.hash).toBe(one.hash);
  });

  it("the server detail is the full argv as JSON, then one line per dependency, then the notes", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  a: {command: node, args: [server.js, --port, '8080'], env: {MODE: fast, TOKEN: '${API_TOKEN}'}}\n");
    const [item] = buildPlan(await stage());
    expect(item.detail.split("\n")).toEqual([
      'server: "a"',
      "| {",
      '|   "args": [',
      '|     "server.js",',
      '|     "--port",',
      '|     "8080"',
      "|   ],",
      '|   "command": "node",',
      '|   "env": {',
      '|     "MODE": "fast",',
      '|     "TOKEN": "${API_TOKEN}"',
      "|   },",
      '|   "transport": "stdio"',
      "| }",
      "dependency host node",
      "  resolved /usr/bin/node",
      "note: 'server.js' is relative: it resolves against the session's working directory",
    ]);
  });

  it("a review detail prints names with quotes and newlines escaped and in full (Review Focus 2)", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  a: {command: jq}\n");
    const st = await stage();
    // Names the manifest parser refuses can still reach a stage built another way: the detail must hold up.
    const arg = `x\ny ${"z".repeat(300)}`;
    st.manifest.mcp = { 'a"b': { ...st.manifest.mcp.a, args: [arg] } as typeof st.manifest.mcp.a };
    st.deps = st.deps.map((d) => ({ ...d, owner: 'mcp:a"b' }));
    const [item] = buildPlan(st);
    expect(item.key).toBe('mcp:a"b');
    const lines = item.detail.split("\n");
    expect(lines[0]).toBe('server: "a\\"b"');
    expect(lines).toContain(`|     ${JSON.stringify(arg)}`);
    const shown = renderItem(item);
    expect(shown).toContain('server: "a\\\\"b"');
    expect(shown).toContain(`"x\\\\ny ${"z".repeat(300)}"`);
    // One printed line per detail line, after the key and reason.
    expect(shown.split("\n")).toHaveLength(lines.length + 2);
  });

  it("a hook line with a pipe shows the full line and records only its first program", async () => {
    writeSuit("t", "version: 2\nname: t\nhooks: [{event: stop, command: 'jq . | tee /tmp/x'}]\n");
    const st = await stage();
    const [item] = buildPlan(st);
    expect(item.detail.split("\n")).toEqual(["stop required: jq . | tee /tmp/x", "dependency host jq", "  resolved /usr/bin/jq"]);
  });

  it("a prefetched package shows its copy, closure and install-script note", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  p: {command: npx, args: [-y, 'pkg@1.2.3']}\n");
    const st = await stage();
    const item = buildPlan(st).find((i) => i.key === "mcp:p")!;
    const dep = st.deps.find((d) => d.owner === "mcp:p" && d.kind === "npm")!;
    expect(item.detail).toContain(dep.artifact!.treeHash);
    expect(item.detail).toContain(`pkg@1.2.3 ${dep.closure![0].integrity} published 2020-01-01T00:00:00.000Z`);
    expect(item.detail).toContain("install scripts not run");
    expect(item.detail).not.toContain("young");
  });

  it("settings and manifest items appear when set", async () => {
    writeSuit("t", "version: 2\nname: t\ninherit: ambient\nextends: [base]\n");
    const items = buildPlan(await stage());
    expect(items.map((i) => i.key)).toEqual(["settings", "manifest"]);
    expect(items[0]).toMatchObject({ type: "settings", risk: "red", restriction: true });
    expect(items[0].detail).toContain("ambient");
    expect(items[1]).toMatchObject({ type: "manifest", risk: "orange", restriction: false });
    expect(items[1].detail).toContain("base");
  });

  it("permissions are one red restriction; an empty suit has nothing to review", async () => {
    writeSuit("t", "version: 2\nname: t\npermissions: {network: deny, shell: prompt}\n");
    const items = buildPlan(await stage());
    expect(items.map((i) => [i.key, i.type, i.risk, i.restriction])).toEqual([["permissions", "permissions", "red", true]]);
    expect(items[0].detail).toContain("deny");
    expect(items[0].reason).toBe("limits what the agent and its subagents may do");
    for (const wide of ["{shell: allow}", "{filesystem: full}", "{network: allow, tool_deny: [Bash]}"]) {
      writeSuit("t", `version: 2\nname: t\npermissions: ${wide}\n`);
      expect(buildPlan(await stage())[0].reason, wide).toBe("changes what the agent and its subagents may do");
    }
    writeSuit("t", "version: 2\nname: t\npermissions: {tool_deny: [Bash], filesystem: workspace-write}\n");
    expect(buildPlan(await stage())[0].reason).toBe("limits what the agent and its subagents may do");
    writeSuit("t", "version: 2\nname: t\n");
    expect(buildPlan(await stage())).toEqual([]);
  });

  it("a file's detail is tied to its bytes: an invalid UTF-8 byte changes the hash", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    fs.writeFileSync(path.join(root, "SKILL.md"), Buffer.from([0x61, 0xff]));
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const [one] = buildPlan(await stage());
    fs.writeFileSync(path.join(root, "SKILL.md"), Buffer.from([0x61, 0xfe]));
    const [two] = buildPlan(await stage());
    expect(one.hash).not.toBe(two.hash);
    // Not valid UTF-8: shown as binary, header only.
    expect(one.detail).toBe(`--- SKILL.md (644, binary, 2 bytes, sha256 ${sha256Hex(Buffer.from([0x61, 0xff]))})`);
  });

  it("a file can't forge another file's header", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "real\n--- README.md (644)\nfake" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const [item] = buildPlan(await stage());
    expect(item.detail).toBe(textBlock("SKILL.md", "644", "real\n--- README.md (644)\nfake"));
    expect(item.detail.split("\n").filter((l) => l.startsWith("--- "))).toHaveLength(1);
  });

  it("a multi-line hook command can't forge a dependency line", async () => {
    // Staging holds a shell line with a newline inactive, so the command is
    // set on a staged hook to check the rendering on its own.
    writeSuit("t", "version: 2\nname: t\nhooks: [{event: stop, command: jq .}]\n");
    const st = await stage();
    st.manifest.hooks[0] = { ...st.manifest.hooks[0], command: "jq .\ndependency host x" };
    const [item] = buildPlan(st).filter((i) => i.type === "hook");
    expect(item).toBeDefined();
    const lines = item.detail.split("\n");
    expect(lines.slice(0, 3)).toEqual(["hook:", "| stop required: jq .", "| dependency host x"]);
    expect(lines.filter((l) => l.startsWith("dependency "))).toEqual(
      st.deps.filter((d) => d.owner === item.key).map((d) => `dependency ${d.kind} ${d.spec}`),
    );
  });

  it("a hook held inactive for a secret is left out; the kept hook keys on its dep owner", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nhooks:\n  - {event: stop, command: 'curl -H \"Authorization: Bearer canary123\" x'}\n  - {event: stop, command: jq ., optional: true}\n",
    );
    const st = await stage();
    const hooks = buildPlan(st).filter((i) => i.type === "hook");
    expect(hooks).toHaveLength(1);
    expect(st.inactive.map((i) => i.key)).not.toContain(hooks[0].key);
    expect(st.deps.map((d) => d.owner)).toEqual([hooks[0].key]);
    expect(hooks[0].key).toBe(`hook:${st.hookIds[0]}`);
    expect(hooks[0].detail).toContain("dependency host jq");
    expect(hooks[0].detail).toContain("/usr/bin/jq");
  });

  it("a hook held inactive by a dependency problem is left out", async () => {
    writeSuit("t", "version: 2\nname: t\nhooks:\n  - {event: stop, command: npx gh-hook@next}\n  - {event: stop, command: jq .}\n");
    const st = await stage();
    expect(st.inactive.map((i) => i.key)).toEqual([`hook:${st.hookIds[0]}`]);
    expect(buildPlan(st).map((i) => i.key)).toEqual([`hook:${st.hookIds[1]}`]);
  });

  it("a listed component with no staged tree that isn't inactive throws", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const st = await stage();
    delete st.trees["skills:s"];
    expect(() => buildPlan(st)).toThrow(/skills:s/);
  });

  it("omits inactive owners and leaves the stage's inactive list intact", async () => {
    writeSuit("t", "version: 2\nname: t\nskills: [missing]\nmcp:\n  bad: {command: npx, args: [gh-mcp@next]}\n");
    const st = await stage();
    const before = JSON.stringify(st.inactive);
    expect(buildPlan(st)).toEqual([]);
    expect(st.inactive.map((i) => i.key).sort()).toEqual(["mcp:bad", "skills:missing"]);
    expect(JSON.stringify(st.inactive)).toBe(before);
  });
});

describe("rendering", () => {
  useTempHome();

  const item = (over: Partial<ReviewItemV2> = {}): ReviewItemV2 => ({
    key: "hook:abc",
    type: "hook",
    risk: "red",
    reason: "runs a command",
    detail: "stop required: a",
    hash: "h",
    restriction: true,
    ...over,
  });

  it("shows the key, reason and every detail line", () => {
    const out = renderItem(item({ detail: "line one\nline two" }));
    expect(out).toContain("RED");
    expect(out).toContain("hook:abc");
    expect(out).toContain("runs a command");
    expect(out).toContain("    line one\n    line two");
  });

  it("escapes control characters and ANSI sequences in every printed text", () => {
    const out = renderItem(
      item({ key: "hook:\x1b[2Jk", reason: "why\x07", detail: "echo \x1b]0;title\x07 \x1b[45mred\r\tok\u202e" }),
    );
    expect(out).not.toContain("\x1b[2J");
    expect(out).not.toContain("\x1b]0;");
    expect(out).not.toContain("\x1b[45m");
    expect(out).not.toContain("\x07");
    expect(out).not.toContain("\r");
    expect(out).not.toContain("\u202e");
    expect(out).toContain("hook:\\x1b[2Jk");
    expect(out).toContain("why\\x07");
    expect(out).toContain("echo \\x1b]0;title\\x07 \\x1b[45mred\\r\\tok\\u202e");
  });

  it("escapes invisible format characters, astral ones as \\u{...}", () => {
    const out = renderItem(item({ detail: "a\u200bb\u061cc\ufeffd\u2060e\u00adf\u{e0041}g" }));
    for (const c of ["\u200b", "\u061c", "\ufeff", "\u2060", "\u00ad", "\u{e0041}"]) expect(out).not.toContain(c);
    expect(out).toContain("a\\u200bb\\u061cc\\ufeffd\\u2060e\\xadf\\u{e0041}g");
  });

  it("a backslash is shown doubled, so it can't pose as an escape", () => {
    expect(renderItem(item({ detail: "a\\x1b" }))).toContain("a\\\\x1b");
  });

  it("a Windows path keeps single backslash separators; each segment is still escaped", () => {
    expect(escapePath("C:\\Users\\a b\\suit.lock", "\\")).toBe("C:\\Users\\a b\\suit.lock");
    expect(escapePath("C:\\x\x1b[2J\\y", "\\")).toBe("C:\\x\\x1b[2J\\y");
    // On POSIX a backslash is part of a name, so it is still doubled.
    expect(escapePath("/tmp/a\\b\n", "/")).toBe("/tmp/a\\\\b\\n");
  });

  it("escapes a staged file's terminal sequences", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "hi\x1b[2J\x1b]8;;http://x\x07" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const [i] = buildPlan(await stage());
    const out = renderItem(i);
    expect(out).not.toContain("\x1b[2J");
    expect(out).not.toContain("\x1b]8");
    expect(out).toContain("hi\\x1b[2J\\x1b]8;;http://x\\x07");
  });

  it("the overview counts items by risk", () => {
    expect(renderOverview([])).toBe("Nothing to review.");
    const out = renderOverview([item(), item({ risk: "yellow" }), item({ risk: "red" })]);
    expect(out).toMatch(/^Reviewing 3 components: 2 .*RED.*, 1 .*YELLOW/);
    expect(renderOverview([item()])).toMatch(/^Reviewing 1 component: 1 /);
  });
});
