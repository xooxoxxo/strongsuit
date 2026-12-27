/** `suit info <kind:name> [--json]`: one item's details. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { InfoJson } from "../../src/commands/core/info.js";
import { libraryDir } from "../../src/core/home.js";
import { readLibraryMcp, saveLibraryMcp } from "../../src/core/mcp-library.js";
import { writeNote } from "../../src/core/notes.js";
import { outsideDir, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

async function info(ref: string): Promise<InfoJson> {
  const r = await runCli(["info", ref, "--json"]);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout) as InfoJson;
}

/** Both outputs of `suit info`, to look for a leaked value. */
async function everything(ref: string): Promise<string> {
  const json = await runCli(["info", ref, "--json"]);
  const text = await runCli(["info", ref]);
  expect([json.code, text.code]).toEqual([0, 0]);
  return json.stdout + text.stdout;
}

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

describe("suit info", () => {
  it("a skill with files", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "g" });
    const main = "---\nname: alpha\ndescription: Does A\n---\n\nBody\n";
    writeLibraryFile("skills", "alpha", { "SKILL.md": main, "ref/a.txt": "abc" });
    writeNote("skills", "alpha", "mine\n");
    expect(await info("skills:alpha")).toEqual({
      state: "ok",
      kind: "skills",
      name: "alpha",
      where: "library",
      description: "Does A",
      path: expect.stringContaining(path.join("library", "skills", "alpha")),
      files: [{ path: "SKILL.md", size: main.length }, { path: "ref/a.txt", size: 3 }],
      moreFiles: 0,
      text: { path: "SKILL.md", content: "\nBody\n", truncated: false },
      suits: [],
      notes: "mine\n",
    });
    expect(await info("skills:gamma")).toMatchObject({ where: "available", text: { content: "g" }, notes: "" });
  });

  it("caps the file list and reads a single-file item", async () => {
    syntheticClaudeHome({});
    const names = ["SKILL.md", ...Array.from({ length: 501 }, (_, i) => `f${i}`)];
    writeLibraryFile("skills", "many", Object.fromEntries(names.map((f) => [f, "x"])));
    const many = await info("skills:many");
    expect([many.files.length, many.moreFiles]).toEqual([500, 2]);
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "commands", "go.md"), "---\ndescription: G\n---\nrun");
    expect(await info("commands:go")).toMatchObject({ description: "G", files: [{ path: "go.md" }], text: { path: "go.md", content: "run" } });
  });

  it("a server never shows env or header values", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", {
      transport: "stdio",
      command: "node",
      args: ["-e", "MODE=envv-arg", "-H", "X-Thing: head-arg", "--header=Cookie: head-eq"],
      env: { DB_PASS: "envv-own" },
      cwd: "/tmp/x",
    });
    saveLibraryMcp("web", { transport: "http", url: "https://h.test/mcp", headers: { Authorization: "Bearer head-own" } });
    expect((await info("mcp:db")).mcp).toEqual({
      transport: "stdio",
      command: "node",
      args: ["-e", "MODE=<redacted>", "-H", "X-Thing: <redacted>", "--header=Cookie: <redacted>"],
      cwd: "/tmp/x",
      envNames: ["DB_PASS"],
      headerNames: [],
      differsIn: [],
    });
    expect((await info("mcp:web")).mcp).toEqual({
      transport: "http",
      url: "https://h.test/mcp",
      envNames: [],
      headerNames: ["Authorization"],
      differsIn: [],
    });
    expect((await everything("mcp:db")) + (await everything("mcp:web"))).not.toMatch(/envv-|head-/);
  });

  it("a literal token in args and in the url query is redacted", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("a", {
      transport: "stdio",
      command: `run ${TOKEN}`,
      args: ["ok", TOKEN, "--api-key", "lit-key", "https://u@h.test/?sig=lit-sig#lit-frag"],
      env: {},
      cwd: `/x/${TOKEN}`,
    });
    saveLibraryMcp("b", { transport: "http", url: `https://h.test/?token=${TOKEN}`, headers: {} });
    saveLibraryMcp("c", { transport: "http", url: "https://lit-user@h.test/p?sig=lit-sig&q=${Q}#lit-frag", headers: {} });
    const all = (await everything("mcp:a")) + (await everything("mcp:b")) + (await everything("mcp:c"));
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("lit-");
    expect((await info("mcp:a")).mcp?.args).toEqual([
      "ok",
      "<redacted>",
      "--api-key",
      "<redacted>",
      "https://<redacted>@h.test/?sig=<redacted>#<redacted>",
    ]);
    expect((await info("mcp:c")).mcp?.url).toBe("https://<redacted>@h.test/p?sig=<redacted>&q=${Q}#<redacted>");
  });

  it("names suits that inherit it and from where", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "alpha", { "SKILL.md": "x" });
    writeSuit("base", "version: 2\nname: base\nskills: [alpha]\n");
    writeSuit("web", "version: 2\nname: web\nextends: [base]\n");
    writeSuit("own", "version: 2\nname: own\nskills: [Alpha]\n");
    writeSuit("orphan", "version: 2\nname: orphan\nextends: [gone]\n");
    writeSuit("broken", "version: 2\nname: [\n");
    expect((await info("skills:alpha")).suits).toEqual([{ name: "base" }, { name: "own" }, { name: "web", from: "base" }]);
  });

  it("lists suits whose copy differs", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", { transport: "stdio", command: "node", args: [], env: {} });
    writeSuit("same", "version: 2\nname: same\nmcp:\n  db: {command: node}\n");
    writeSuit("other", "version: 2\nname: other\nmcp:\n  db: {command: deno}\n");
    writeSuit("solo", "version: 2\nname: solo\nmcp:\n  only: {command: solo-cmd}\n");
    expect(await info("mcp:db")).toMatchObject({
      where: "library",
      suits: [{ name: "other" }, { name: "same" }],
      mcp: { command: "node", differsIn: ["other"] },
    });
    expect(await info("mcp:only")).toMatchObject({ where: "suits", files: [], mcp: { command: "solo-cmd", differsIn: [] } });
  });

  it("a binary or huge main file does not break it", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "big", { "SKILL.md": `---\ndescription: B\n---\n${"é".repeat(200_000)}` });
    writeLibraryFile("skills", "bin", { "SKILL.md": "a\u0000b" });
    const big = await info("skills:big");
    expect(big.description).toBe("B");
    expect(big.text?.truncated).toBe(true);
    expect(Buffer.byteLength(big.text!.content)).toBeLessThanOrEqual(256 * 1024);
    expect(big.text!.content).toMatch(/^é+$/);
    const bin = await info("skills:bin");
    expect(bin.text).toBeUndefined();
    expect(bin.files).toEqual([{ path: "SKILL.md", size: 3 }]);
  });

  it("never reads out of the item's folder", async () => {
    syntheticClaudeHome({});
    const outside = path.join(outsideDir(), "o");
    fs.writeFileSync(outside, "outside-text");
    const root = writeLibraryFile("skills", "leak", {});
    fs.symlinkSync(outside, path.join(root, "SKILL.md"));
    const r = await runCli(["info", "skills:leak", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "error" });
    expect(r.stdout).not.toContain("outside-text");
  });

  it("refuses what is not there, a file name and a bad ref", async () => {
    syntheticClaudeHome({});
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "commands", "go.md"), "x");
    for (const ref of ["skills:nope", "commands:go.md", "mcp:nope", "nope"]) {
      const r = await runCli(["info", ref, "--json"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ state: "error" });
    }
  });

  it("redacts a token in the main file's path and in errors", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("commands", "dir", { [`${TOKEN}.md`]: "x" });
    expect((await info("commands:dir")).text?.path).toBe("<token>.md");
    expect(await everything("commands:dir")).not.toContain(TOKEN);
    const root = writeLibraryFile("skills", "dangling", { "SKILL.md": "x" });
    fs.symlinkSync(TOKEN, path.join(root, TOKEN));
    for (const argv of [["info", "skills:dangling", "--json"], ["info", "skills:dangling"]]) {
      const r = await runCli(argv);
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).toContain("<token>");
      expect(r.stdout + r.stderr).not.toContain(TOKEN);
    }
  });

  it("sizes files without reading them", async () => {
    syntheticClaudeHome({});
    const root = writeLibraryFile("skills", "heavy", { "SKILL.md": "x", blob: "" });
    // Sparse, and over what a whole-file read accepts.
    fs.truncateSync(path.join(root, "blob"), 3 * 1024 ** 3);
    expect((await info("skills:heavy")).files).toEqual([{ path: "SKILL.md", size: 1 }, { path: "blob", size: 3 * 1024 ** 3 }]);
  });

  it("prints a folder that is not absolute as it is", async () => {
    syntheticClaudeHome({});
    // A relative folder resolves against the process's own, here the home.
    vi.spyOn(process, "cwd").mockReturnValue(os.homedir());
    onTestFinished(() => vi.restoreAllMocks());
    const cwds = ["${X}/y", "rel/dir", `/x/${TOKEN}`, path.join(os.homedir(), "work")];
    const shown: (string | undefined)[] = [];
    for (const [i, cwd] of cwds.entries()) {
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "node", args: [], env: {}, cwd });
      shown.push((await info(`mcp:s${i}`)).mcp?.cwd);
    }
    expect(shown).toEqual(["${X}/y", "rel/dir", "<redacted>", "~/work"]);
  });

  it("redacts values attached to short flags and inside shell strings", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("flat", {
      transport: "stdio",
      command: "curl -HX-Thing:lit-cmd -eNAME=lit-env",
      args: ["-HAuthorization: Bearer lit-one", "-H=X-Thing: lit-two", "-eNAME=lit-three", "-e=NAME=lit four"],
      env: {},
    });
    saveLibraryMcp("shell", {
      transport: "stdio",
      command: "sh",
      args: [
        "-c",
        "curl -H 'X-Thing: lit a' -H\"X-Other: lit b\" -HX-Third:lit-c --header=X-Four:lit-d https://h.test && docker run -e NAME=lit-e -eB=\"lit f\" -e 'C=lit g' --env=D=lit-h img",
      ],
      env: {},
    });
    expect((await info("mcp:flat")).mcp?.args).toEqual([
      "-HAuthorization: <redacted>",
      "-H=X-Thing: <redacted>",
      "-eNAME=<redacted>",
      "-e=NAME=<redacted>",
    ]);
    const all = (await everything("mcp:flat")) + (await everything("mcp:shell"));
    expect(all).not.toContain("lit");
    expect((await info("mcp:shell")).mcp?.args?.[1]).toContain("docker run -e NAME=<redacted>");
  });

  it("redacts opaque path segments of an address and keeps words", async () => {
    syntheticClaudeHome({});
    const opaque = ["3f2b8c1e-9a4d-4e7b-b1c2-0d5e6f7a8b9c", "Zk9qLm2Xc7Vb4Nh8Tr1Yw6", "0123456789abcdef0123", "QwErTyUiOpAsDfGhJkLzXc"];
    const words = "api/v1/server-filesystem-v2/mcp";
    saveLibraryMcp("p", { transport: "http", url: `https://h.test/${words}/${opaque.join("/")}`, headers: {} });
    saveLibraryMcp("q", { transport: "stdio", command: "npx", args: [`--url=https://h.test/s/${opaque[1]}/sse`], env: {} });
    expect((await info("mcp:p")).mcp?.url).toBe(`https://h.test/${words}/${opaque.map(() => "<redacted>").join("/")}`);
    expect((await info("mcp:q")).mcp?.args).toEqual(["--url=https://h.test/s/<redacted>/sse"]);
  });

  it("hides the server's own env and header values wherever they recur", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("e", {
      transport: "stdio",
      command: "run own-value-1",
      args: ["--x", "pre-own-value-1-post", "a"],
      env: { A: "own-value-1", B: "a" },
      cwd: "/srv/own-value-1",
    });
    saveLibraryMcp("h", { transport: "http", url: "https://h.test/own-value-2/x", headers: { Authorization: "Bearer own-value-2" } });
    expect((await info("mcp:e")).mcp).toMatchObject({
      command: "run <redacted>",
      args: ["--x", "pre-<redacted>-post", "a"],
      cwd: "/srv/<redacted>",
    });
    expect((await info("mcp:h")).mcp?.url).toBe("https://h.test/<redacted>/x");
    expect((await everything("mcp:e")) + (await everything("mcp:h"))).not.toContain("own-value");
  });

  it("parses a whole address, quotes and odd fragments included", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("u", { transport: "http", url: "https://lit-a\"b@h.test/p?q=lit-c'd\"e&lit-bare#lit-f\"g", headers: {} });
    saveLibraryMcp("v", { transport: "http", url: "https://h.test/p#section=lit-frag", headers: {} });
    saveLibraryMcp("w", { transport: "stdio", command: "node", args: ["https://h.test/?q=lit-h\"i", "go 'https://lit\"j@h.test/'"], env: {} });
    expect((await info("mcp:u")).mcp?.url).toBe("https://<redacted>@h.test/p?q=<redacted>&<redacted>#<redacted>");
    expect((await info("mcp:v")).mcp?.url).toBe("https://h.test/p#<redacted>");
    expect((await everything("mcp:u")) + (await everything("mcp:v")) + (await everything("mcp:w"))).not.toContain("lit");
  });

  it("blanks own values without undoing the address scrub", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("pre", {
      transport: "stdio",
      command: "node",
      args: ["https://h.test/?sig=madeup1", "-HX-A: https://h.test", "https://h.test/seg/part-two-here?k=madeup2"],
      env: { U: "https://h.test", P: "h.test/seg/part-two-here?k=madeup2" },
    });
    const args = (await info("mcp:pre")).mcp?.args;
    expect(args?.slice(0, 2)).toEqual(["<redacted>/?sig=<redacted>", "-HX-A: <redacted>"]);
    expect(await everything("mcp:pre")).not.toMatch(/madeup|part-two|h\.test/);
  });

  it("does not choke on a lone surrogate in a value", async () => {
    syntheticClaudeHome({});
    writeSuit("s", 'version: 2\nname: s\nmcp:\n  odd: {command: node, env: {A: "madeup\\uD800value"}}\n');
    expect((await info("mcp:odd")).mcp?.command).toBe("node");
  });

  it("hides a flagged value to its end past escapes", async () => {
    syntheticClaudeHome({});
    const script = [
      String.raw`curl -H "X: aa\"lit1" -HY:aa\ lit2 h; run -e A=made\ lit3 -e B="aa\"lit4" -e "C=aa\"lit5" -e D='aa'\''lit6' img`,
      String.raw`curl -H 'X: aa'\''lit7' -H \"Z: aa lit8\" h`,
    ].join("; ");
    saveLibraryMcp("esc", { transport: "stdio", command: "sh", args: ["-c", script], env: {} });
    expect(await everything("mcp:esc")).not.toContain("lit");
    expect((await info("mcp:esc")).mcp?.args?.[1]).toContain("-e A=<redacted> -e B=<redacted>");
  });

  it("ends a single-quoted value at the next quote, backslash or not", async () => {
    syntheticClaudeHome({});
    const env = String.raw`run -e 'A=x\' -e 'B=madeupsecret' img`;
    const headers = String.raw`curl -H 'X-A: x\' -H 'X-B: madeupsecret' h; curl -H \'X-C: x\' -H \'X-D: madeupsecret\' h`;
    saveLibraryMcp("sq", { transport: "stdio", command: env, args: ["-c", env, headers], env: {} });
    expect(await everything("mcp:sq")).not.toContain("madeup");
    expect((await info("mcp:sq")).mcp?.args?.[1]).toBe("run -e 'A=<redacted>' -e 'B=<redacted>' img");
  });

  it("ends a value opened by \\' only at the next \\', or the end", async () => {
    syntheticClaudeHome({});
    const closed = String.raw`curl -H \'X: a'madeupsecret\' h`;
    const open = String.raw`curl -H \'X: madeupsecret' h`;
    saveLibraryMcp("eq", { transport: "stdio", command: closed, args: ["-c", closed, open], env: {} });
    expect(await everything("mcp:eq")).not.toContain("madeup");
    expect((await info("mcp:eq")).mcp?.args?.[1]).toBe(String.raw`curl -H \'X: <redacted>\' h`);
  });

  it("hides header values after combined short flags", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("c1", { transport: "stdio", command: "curl", args: ["-sH", "X-K: hunter2zz", "-fsSLH", "X-L: hunter3zz"], env: {} });
    saveLibraryMcp("c2", { transport: "stdio", command: "curl", args: ["-sHX-K: hunter2zz", "-fsSLH=X-L: hunter3zz"], env: {} });
    saveLibraryMcp("c3", {
      transport: "stdio",
      command: "curl -fsSLH 'X-C: hunter4zz' u",
      args: ["-c", "curl -sH 'X-K: hunter2zz' u; curl -fsSLHX-M:hunter5zz u"],
      env: {},
    });
    expect((await info("mcp:c1")).mcp?.args).toEqual(["-sH", "X-K: <redacted>", "-fsSLH", "X-L: <redacted>"]);
    expect((await info("mcp:c2")).mcp?.args).toEqual(["-sHX-K: <redacted>", "-fsSLH=X-L: <redacted>"]);
    expect((await everything("mcp:c1")) + (await everything("mcp:c2")) + (await everything("mcp:c3"))).not.toContain("hunter");
    expect((await info("mcp:c3")).mcp?.args?.[1]).toBe("curl -sH 'X-K: <redacted>' u; curl -fsSLHX-M:<redacted>");
  });

  it("never shows a flagged value, in any spelling, as arguments or in a shell string", async () => {
    syntheticClaudeHome({});
    const rows: string[][] = [];
    for (const v of ["madeupsekrit", "madeup:sekrit"]) {
      const h = `X-K: ${v}`;
      for (const flag of ["-H", "-sH", "-fsSLH", "-4sH", "-#H", "--header"]) rows.push([flag, h]);
      for (const flag of ["-H", "-H=", "-sH", "-fsSLH", "-fsSLH=", "-4sH", "-#H", "-#H=", "--header="]) rows.push([flag + h]);
      for (const name of ["NAME", "GITHUB_PAT", "SSH_PASSPHRASE", "DB_PASS"]) {
        const pair = `${name}=${v}`;
        for (const flag of ["-e", "-e=", "--env="]) rows.push([flag + pair]);
        rows.push(["-e", pair], ["--env", pair]);
        for (const before of ["-eOAUTH", "-H", "--header", "-4sH"]) rows.push([before, `-e${pair}`], [before, `--env=${pair}`]);
      }
      rows.push(["-eOAUTH=x", `-eDB_PASS=${v}`]);
    }
    const quoted = (a: string): string => (a.includes(" ") ? `'${a}'` : a);
    const leaked: string[] = [];
    for (const [i, row] of rows.entries()) {
      const line = `run ${row.map(quoted).join(" ")} img`;
      // The flag and its value quoted as one word.
      const last = row[row.length - 1];
      const words = last.startsWith("-") ? [`'${last}'`, `"${last}"`] : [];
      const whole = words.map((w) => `run ${[...row.slice(0, -1).map(quoted), w].join(" ")} img`).join("; ");
      // The flag quoted as its own word, before a quoted or bare value.
      const own = ["'", '"']
        .map((q) => `run ${row.map((a, j) => (j < row.length - 1 ? `${q}${a}${q}` : quoted(a))).join(" ")} img`)
        .join("; ");
      if (row.length > 1) saveLibraryMcp(`o${i}`, { transport: "stdio", command: "sh", args: ["-c", own], env: {} });
      saveLibraryMcp(`q${i}`, { transport: "stdio", command: "sh", args: ["-c", whole], env: {} });
      saveLibraryMcp(`a${i}`, { transport: "stdio", command: "run", args: row, env: {} });
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      saveLibraryMcp(`c${i}`, { transport: "stdio", command: line, args: [], env: {} });
      for (const n of [`a${i}`, `s${i}`, `c${i}`, `q${i}`, ...(row.length > 1 ? [`o${i}`] : [])]) {
        if (/madeup|sekrit/.test(await everything(`mcp:${n}`))) leaked.push(`${n[0]} ${JSON.stringify(row)}`);
      }
    }
    expect(leaked).toEqual([]);
  }, 60_000);

  it("hides bearer, user and password flag values", async () => {
    syntheticClaudeHome({});
    const v = "madeupsekrit";
    const rows: string[][] = [
      ["--bearer", v],
      [`--bearer=${v}`],
      ["--oauth2-bearer", v],
      [`--oauth2-bearer=${v}`],
      ["-p", v],
      [`-p${v}`],
      [`-p=${v}`],
      ["-u", `bob:${v}`],
      [`-ubob:${v}`],
      [`-u=bob:${v}`],
      ["-su", `bob:${v}`],
      ["--user", `bob:${v}`],
      [`--user=bob:${v}`],
      ["-U", `bob:${v}`],
      ["--proxy-user", `bob:${v}`],
      [`--http-header=Authorization: Bearer ${v}`],
      [`--headers={"Authorization":"Basic ${v}"}`],
      ["--auth-header", `Bearer ${v}`],
    ];
    const quoted = (a: string): string => (/[ "{]/.test(a) ? `'${a}'` : a);
    const leaked: string[] = [];
    for (const [i, row] of rows.entries()) {
      const line = `run ${row.map(quoted).join(" ")} img`;
      const own = ["'", '"'].map((q) => `run ${row.map((a) => (a.includes('"') ? `'${a}'` : `${q}${a}${q}`)).join(" ")} img`).join("; ");
      saveLibraryMcp(`a${i}`, { transport: "stdio", command: "run", args: row, env: {} });
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      saveLibraryMcp(`q${i}`, { transport: "stdio", command: "sh", args: ["-c", own], env: {} });
      saveLibraryMcp(`c${i}`, { transport: "stdio", command: line, args: [], env: {} });
      for (const n of [`a${i}`, `s${i}`, `q${i}`, `c${i}`]) {
        if (/madeup|sekrit/.test(await everything(`mcp:${n}`))) leaked.push(`${n[0]} ${JSON.stringify(row)}`);
      }
    }
    expect(leaked).toEqual([]);
  }, 60_000);

  it("hides the whole of a credential however it is quoted or schemed", async () => {
    syntheticClaudeHome({});
    const shell = [
      String.raw`run -H "Authorization: ApiKey madeup1" h`,
      String.raw`run --auth='Authorization: Digest username=x, response=madeup2' h`,
      String.raw`run --h="Authorization: AWS4-HMAC-SHA256 Credential=madeup3, Signature=madeup4" h`,
      String.raw`run "-pab\"madeup5" h`,
      String.raw`run '-ubob:ab'\''madeup6' h`,
      String.raw`run -p \"ab madeup7\" h`,
      String.raw`run --user \'bob:ab madeup8\' h`,
      String.raw`run -u "bob:ab\"cd madeup9" h`,
    ];
    const args = [
      "--http-header=Authorization: ApiKey madeup10",
      "--x=Authorization: madeup11",
      "-u",
      "bob:ab://madeup12",
      "--user=bob:madeup13://x",
    ];
    const leaked: string[] = [];
    for (const [i, line] of shell.entries()) {
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      if (/madeup/.test(await everything(`mcp:s${i}`))) leaked.push(line);
    }
    saveLibraryMcp("a", { transport: "stdio", command: "run", args, env: {} });
    for (const found of (await everything("mcp:a")).match(/madeup\d+/g) ?? []) leaked.push(found);
    expect(leaked).toEqual([]);
  });

  it("hides an Authorization value past separators", async () => {
    syntheticClaudeHome({});
    const sas = "SharedAccessSignature sr=h&sig=madeup1&se=2;madeup2|madeup3<madeup4>{madeup5}";
    const lines = [`run --h="Authorization: ${sas}" h`, `run 'Authorization: ${sas}'`, String.raw`run \"Authorization: ` + sas + String.raw`\" h`];
    saveLibraryMcp("a", { transport: "stdio", command: "run", args: [`--header-line=Authorization: ${sas}`, `Authorization=Custom a"b madeup6`], env: {} });
    const leaked: string[] = [];
    for (const found of (await everything("mcp:a")).match(/madeup\d/g) ?? []) leaked.push(found);
    for (const [i, line] of lines.entries()) {
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      if (/madeup/.test(await everything(`mcp:s${i}`))) leaked.push(line);
    }
    expect(leaked).toEqual([]);
  });

  it("hides everything after an Authorization name, however it is wrapped", async () => {
    syntheticClaudeHome({});
    const v = "madeup1&madeup2;madeup3|madeup4";
    const args = [
      `http.extraHeader=Authorization: X ${v}`,
      `http.https://h.test/.extraHeader=Authorization: ${v}`,
      `{"Authorization":"X ${v}"}`,
      `{"Authorization": "${v}", "a": 1}`,
    ];
    const lines = [`run '--header-x=Authorization: X ${v}' h`, `run --d='{"Authorization":"${v}"}' h`, `run "Authorization": "${v}"`];
    const leaked: string[] = [];
    saveLibraryMcp("a", { transport: "stdio", command: "run", args, env: {} });
    for (const found of (await everything("mcp:a")).match(/madeup\d/g) ?? []) leaked.push(found);
    for (const [i, line] of lines.entries()) {
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      if (/madeup/.test(await everything(`mcp:s${i}`))) leaked.push(line);
    }
    expect(leaked).toEqual([]);
  });

  it("hides what follows a bearer token in the same Authorization value", async () => {
    syntheticClaudeHome({});
    const value = "Authorization: Bearer madeup1&madeup2;madeup3|madeup4";
    saveLibraryMcp("a", { transport: "stdio", command: "run", args: [`--x=${value}`, value], env: {} });
    saveLibraryMcp("s", { transport: "stdio", command: "sh", args: ["-c", `run "${value}" h; run --d='${value}' h`], env: {} });
    expect((await everything("mcp:a")) + (await everything("mcp:s"))).not.toMatch(/madeup/);
  });

  it("hides a header value given apart from its name, and other bearer spellings", async () => {
    syntheticClaudeHome({});
    const rows: string[][] = [
      ["--oauth2Bearer", "madeup1"],
      ["--oauth2Bearer=madeup2"],
      ["--headers", "Authorization", "madeup3"],
      ["-H", "Authorization", "Basic madeup4"],
      ["--headers", "X-API-Key", "madeup5"],
      ["--header", "Authorization:", "Bearer", "madeup6"],
      ["Authorization:", "madeup7"],
      ["Authorization: Bearer", "madeup8"],
    ];
    const leaked: string[] = [];
    for (const [i, row] of rows.entries()) {
      saveLibraryMcp(`a${i}`, { transport: "stdio", command: "run", args: row, env: {} });
      if (/madeup/.test(await everything(`mcp:a${i}`))) leaked.push(row.join(" | "));
    }
    const lines = [
      "run --oauth2Bearer madeup1",
      "run --headers Authorization madeup3",
      "run --headers X-API-Key madeup13",
      `run -H Authorization "Basic abc madeup16&madeup17;x"`,
      "run -H X-API-Key abc'madeup18'",
      "run -H \\\n X-API-Key \\\n madeup19",
      "run '--bearer' \\\n madeup20",
      "run '-p' \\\n madeup21",
      "run --bearer=\\\n madeup22",
      "run --user=\\\n bob:madeup23",
      "run -H 'X-Auth-Token' madeup14",
      "run --bearer abc\\\nmadeup15",
      "run --bearer \\\n  madeup9",
      "run -p \\\n  madeup10",
      "run -u \\\n  bob:madeup11",
      "run --user \\\r\n  bob:madeup12",
    ];
    for (const [i, line] of lines.entries()) {
      saveLibraryMcp(`s${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      if (/madeup/.test(await everything(`mcp:s${i}`))) leaked.push(line);
    }
    expect(leaked).toEqual([]);
  });

  it("hides a key given as the user name, with no password or a stand-in one", async () => {
    syntheticClaudeHome({});
    const key = "a1B2c3D4e5F6g7H8i9J0";
    saveLibraryMcp("k", { transport: "stdio", command: "curl", args: ["-u", `${key}:`, `--user=${key}:x-oauth-basic`, "-u", "bob:"], env: {} });
    expect((await info("mcp:k")).mcp?.args).toEqual(["-u", "<redacted>:", "--user=<redacted>:<redacted>", "-u", "bob:"]);
  });

  it.each([
    ["npx", ["-p", "some-pkg"]],
    ["npx", ["-y", "-p", "@org/pkg@1.2.3", "server"]],
    ["docker", ["run", "--rm", "-i", "-u", "1000:1000", "img"]],
    ["docker", ["run", "-p", "8080:80", "-p", "127.0.0.1:8080:80", "-p", "8080:80/tcp", "-u", "1000:1000", "img"]],
  ] as const)("shows %s %j in arguments, commands and simple shell lines", async (command, args) => {
    syntheticClaudeHome({});
    const line = [command, ...args].join(" ");
    saveLibraryMcp("direct", { transport: "stdio", command, args: [...args], env: {} });
    saveLibraryMcp("flat", { transport: "stdio", command: line, args: [], env: {} });
    saveLibraryMcp("shell", { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
    expect((await info("mcp:direct")).mcp?.args).toEqual(args);
    expect((await runCli(["info", "mcp:direct"])).stdout).toContain(line);
    expect((await info("mcp:flat")).mcp?.command).toBe(line);
    expect((await info("mcp:shell")).mcp?.args).toEqual(["-c", line]);
  });

  it("keeps ambiguous values and options passed to another program hidden", async () => {
    syntheticClaudeHome({});
    // A shell argument that starts with a credential flag still gets the full argument scrub.
    saveLibraryMcp("attached", { transport: "stdio", command: "sh", args: ["-c", "--bearer=first madeup"], env: {} });
    expect(await everything("mcp:attached")).not.toContain("madeup");

    const cases = [
      ["mysql", "-pmadeupsecret", "-p", "some-pkg", "-p", "8080:80"],
      ["curl", "-u", "1000:1000", "--bearer", "some-pkg"],
      ["docker", "login", "-p", "8080:80"],
      ["docker", "run", "-p", "madeup:80", "-u", "bob:madeup", "img"],
      ["docker", "run", "-u", "1000:1000madeup", "img"],
      ["docker", "run", "-p", "8080:80/madeup", "img"],
      ["docker", "run", "-p", "80:80", "img", "--bearer", "8080:80"],
      ["docker", "run", "img", "mysql", "-p", "8080:80", "-u", "1000:1000"],
      ["npx", "--", "server", "-p", "some-pkg"],
      ["npx", "-p", "ok-pkg", "server", "-p", "some-pkg", "--bearer", "madeup"],
      ["npx", "-p", "bob:madeup"],
      ["npx", "-pmadeup"],
    ];
    for (const [i, [command, ...args]] of cases.entries()) {
      const line = [command, ...args].join(" ");
      saveLibraryMcp(`direct${i}`, { transport: "stdio", command, args, env: {} });
      saveLibraryMcp(`shell${i}`, { transport: "stdio", command: "sh", args: ["-c", line], env: {} });
      const output = (await everything(`mcp:direct${i}`)) + (await everything(`mcp:shell${i}`));
      expect(output, line).not.toMatch(/madeup|some-pkg|8080:80|1000:1000/);
      expect(readLibraryMcp(`direct${i}`)).toMatchObject({ command, args });
    }
  });

  it("keeps ports, user names, references and bare flags readable", async () => {
    syntheticClaudeHome({});
    const args = ["-p", "8080", "-p5432", "-u", "bob", "--user=bob:${PW}", "--bearer", "${TOKEN}", "-p", "--verbose", "-u", "bob:madeupsekrit"];
    saveLibraryMcp("k", { transport: "stdio", command: "run -p 22 -u bob:madeupsekrit h", args, env: {} });
    const m = (await info("mcp:k")).mcp!;
    expect(m.args).toEqual([...args.slice(0, -1), "bob:<redacted>"]);
    expect(m.command).toBe("run -p 22 -u bob:<redacted> h");
    expect(readLibraryMcp("k")).toMatchObject({ args });
  });

  it("aligns its help lines", async () => {
    expect((await runCli(["--help"])).stdout).toContain("note <kind:name> [--json]   Set your note");
  });
});
