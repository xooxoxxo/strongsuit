import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectDeps, detectHookDeps } from "../../src/core/deps/detect.js";
import { libraryDir, strongsuitHome } from "../../src/core/home.js";
import { commandNotes } from "../../src/core/launch-rules.js";
import { useTempHome } from "./helpers.js";

const d = (cmd: string, ...a: string[]) => detectDeps("mcp:s", cmd, a);
const SHA = `sha256:${"a".repeat(64)}`;
const shape = (got: { kind: string; spec: string; status: string }[]) => got.map(({ kind, spec, status }) => ({ kind, spec, status }));

describe("dependency detection (D5: the exact command)", () => {
  useTempHome();

  it.each([
    ["env", ["FOO=1", "node", "server.js"], [{ kind: "host", spec: "env", status: "pinned" }]],
    ["node", ["-r", "./a.js", "b.js"], [{ kind: "host", spec: "node", status: "pinned" }]],
    ["/opt/bin/srv", ["--x"], [{ kind: "host", spec: "/opt/bin/srv", status: "pinned" }]],
  ])("approves %s by its text and its program by path", (cmd, args, want) => {
    expect(shape(detectDeps("mcp:a", cmd, args))).toEqual(want);
  });

  it("still parses the fetched forms", () => {
    expect(detectDeps("mcp:fs", "npx", ["-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "/tmp"])[0]).toMatchObject({
      kind: "npm",
      name: "@modelcontextprotocol/server-filesystem",
      version: "2026.1.14",
      status: "pinned",
    });
  });

  it.each([
    ["sh", ["-c", "npx foo"]],
    ["bash", ["-ec", "true"]],
    ["python3", ["-m", "mcp_x"]],
    ["node", ["--require", "/opt/pre.js", "-e", "run()"]],
    ["timeout", ["5", "npx", "evil@latest"]],
    ["go", ["run", "example.com/x@latest"]],
    ["npm", ["start"]],
    ["uv", ["run", "srv.py"]],
    ["docker", ["exec", "c", "sh"]],
    ["deno", ["task", "x"]],
  ])("nothing past the first word is analysed: %s %j is one host record", (cmd, args) => {
    expect(shape(d(cmd, ...args))).toEqual([{ kind: "host", spec: cmd, status: "pinned" }]);
  });

  it("an absolute or ~/ program inside a suit tree has no record: the tree hash approves it", () => {
    const inTree = path.join(libraryDir(), "skills", "s", "bin", "srv.sh");
    expect(d(inTree, "--x")).toEqual([]);
    // Elsewhere in the library or the home: a host record, which resolve and the launch rules refuse.
    const lib = path.join(libraryDir(), "x.sh");
    expect(shape(d(lib))).toEqual([{ kind: "host", spec: lib, status: "pinned" }]);
    const home = path.join(strongsuitHome(), "bin", "x");
    expect(shape(d(home))).toEqual([{ kind: "host", spec: home, status: "pinned" }]);
    expect(shape(d("~/bin/srv"))).toEqual([{ kind: "host", spec: "~/bin/srv", status: "pinned" }]);
  });

  it("a relative program resolves against an absolute cwd, else it is unknown-form", () => {
    expect(shape(detectDeps("mcp:s", "./bin/srv", [], "/opt/app"))).toEqual([{ kind: "host", spec: path.resolve("/opt/app", "bin/srv"), status: "pinned" }]);
    expect(detectDeps("mcp:s", "./bin/srv", [], path.join(libraryDir(), "skills", "s"))).toEqual([]);
    expect(d("./bin/srv")).toMatchObject([{ kind: "host", status: "unknown-form", reason: "relative command path; set cwd or use an absolute path" }]);
    expect(detectDeps("mcp:s", "bin/srv", [], "rel")).toMatchObject([{ status: "unknown-form" }]);
  });

  it("a program path the launch rules can't place is unknown-form, naming why", () => {
    expect(d("/opt/a/../srv")).toMatchObject([{ kind: "host", status: "unknown-form", reason: expect.stringContaining("can't contain '..'") }]);
  });

  it("an empty command is unknown-form", () => {
    expect(d(" ")).toMatchObject([{ status: "unknown-form", reason: "empty command" }]);
  });

  it("keys are per owner", () => expect(detectDeps("mcp:a", "jq", [])[0].key).not.toBe(detectDeps("mcp:b", "jq", [])[0].key));

  describe("npm runners", () => {
    it("recognizes npx, npm exec, pnpm dlx, yarn dlx, bunx and bun x", () => {
      const forms: [string, string[]][] = [
        ["npx", ["a@1.0.0"]],
        ["npm", ["exec", "a@1.0.0"]],
        ["npm", ["x", "a@1.0.0"]],
        ["pnpm", ["dlx", "a@1.0.0"]],
        ["yarn", ["dlx", "a@1.0.0"]],
        ["bunx", ["a@1.0.0"]],
        ["bun", ["x", "a@1.0.0"]],
        ["/usr/local/bin/npx", ["a@1.0.0"]],
      ];
      for (const [cmd, args] of forms) {
        expect(detectDeps("mcp:s", cmd, args)).toEqual([
          { key: "dep:mcp:s:npm:a@1.0.0", owner: "mcp:s", kind: "npm", spec: "a@1.0.0", name: "a", version: "1.0.0", status: "pinned" },
        ]);
      }
    });

    it("every -p, --package and --package= value is a dependency; the positional is the bin", () => {
      const got = d("npx", "-p", "a@1.0.0", "--package", "@s/b@2.0.0-rc.1", "--package=c@3", "tool");
      expect(got.map((r) => [r.spec, r.status, r.bin])).toEqual([
        ["a@1.0.0", "pinned", "tool"],
        ["@s/b@2.0.0-rc.1", "pinned", "tool"],
        ["c@3", "floating", "tool"],
      ]);
    });

    it("a package without a version, @latest or a range is floating; review pins it (D2)", () => {
      expect(d("npx", "-y", "foo")).toEqual([
        { key: "dep:mcp:s:npm:foo", owner: "mcp:s", kind: "npm", spec: "foo", name: "foo", status: "floating", floating: true },
      ]);
      expect(d("npx", "foo@latest")).toEqual([
        { key: "dep:mcp:s:npm:foo@latest", owner: "mcp:s", kind: "npm", spec: "foo@latest", name: "foo", status: "floating", floating: true },
      ]);
      for (const range of ["^1", "~1.2.0", ">=1.0.0 <2", "1.x", "*", "1 - 2"]) {
        expect(d("npx", `@s/foo@${range}`)[0], range).toMatchObject({ name: "@s/foo", status: "floating", floating: true });
      }
    });

    it("another tag stays unpinned; an exact version stays pinned", () => {
      expect(d("npx", "foo@next")[0]).toMatchObject({ status: "unpinned", reason: "no exact version (got 'next')" });
      expect(d("npx", "foo@1.2.3")[0]).toMatchObject({ status: "pinned", version: "1.2.3" });
      expect(d("npx", "foo@1.2.3")[0].floating).toBeUndefined();
    });

    it("tokens after the package belong to the program, not to npx", () => {
      expect(d("npx", "a@1.0.0", "-p", "evil@latest", "--package=x").map((r) => r.spec)).toEqual(["a@1.0.0"]);
    });

    it("an option npx doesn't know (it may take a value) is unknown-form", () => {
      expect(d("npx", "--registry", "https://r.example", "a@1.0.0")).toMatchObject([
        { kind: "npm", status: "unknown-form", reason: expect.stringContaining("--registry") },
      ]);
      expect(d("npx", "-c", "echo hi")[0].status).toBe("unknown-form");
    });

    it("a non-registry spec, or no package at all, is unknown-form", () => {
      expect(d("npx", "github:evil/repo")[0]).toMatchObject({ kind: "npm", status: "unknown-form" });
      expect(d("npx", "-y")[0]).toMatchObject({ kind: "npm", status: "unknown-form" });
    });

    it("npm exec: an option after the package, with no -- before it, is unknown-form", () => {
      expect(d("npm", "exec", "safe@1.0.0", "--package=evil@latest")).toMatchObject([
        { kind: "npm", status: "unknown-form", reason: expect.stringContaining("--package=evil@latest") },
      ]);
      expect(d("npm", "x", "safe@1.0.0", "--registry=https://evil")).toMatchObject([{ kind: "npm", status: "unknown-form" }]);
      expect(d("npm", "exec", "safe@1.0.0", "--", "--package=x")).toEqual([
        { key: "dep:mcp:s:npm:safe@1.0.0", owner: "mcp:s", kind: "npm", spec: "safe@1.0.0", name: "safe", version: "1.0.0", status: "pinned" },
      ]);
    });
  });

  describe("pypi runners", () => {
    it("name@V and name==V are pinned with an exact PEP 440 version", () => {
      expect(d("uvx", "mcp-server-fetch@2025.1.17")).toEqual([
        { key: "dep:mcp:s:pypi:mcp-server-fetch@2025.1.17", owner: "mcp:s", kind: "pypi", spec: "mcp-server-fetch@2025.1.17", name: "mcp-server-fetch", version: "2025.1.17", status: "pinned" },
      ]);
      expect(d("pipx", "run", "pkg[extra]==1.0rc1")[0]).toMatchObject({ kind: "pypi", name: "pkg", version: "1.0rc1", status: "pinned" });
      expect(d("pipx", "run", "--spec", "pkg==2.0", "tool")[0]).toMatchObject({ spec: "pkg==2.0", bin: "tool", status: "pinned" });
    });

    it("a range, latest or no version is floating; review pins it (D2)", () => {
      expect(d("uvx", "pkg")).toEqual([
        { key: "dep:mcp:s:pypi:pkg", owner: "mcp:s", kind: "pypi", spec: "pkg", name: "pkg", status: "floating", floating: true },
      ]);
      expect(d("uvx", "pkg@latest")[0]).toMatchObject({ name: "pkg", status: "floating", floating: true });
      expect(d("uvx", "pkg>=1.0")[0]).toMatchObject({ name: "pkg", status: "floating", floating: true });
      expect(d("uvx", "pkg[x]>=1.0,<2")[0]).toMatchObject({ name: "pkg", status: "floating", floating: true });
      expect(d("uvx", "pkg==1.*")[0]).toMatchObject({ name: "pkg", status: "floating", floating: true });
      expect(d("uvx", "--from", "pkg", "tool")[0]).toMatchObject({ spec: "pkg", bin: "tool", status: "floating", floating: true });
    });

    it("extras with a newline or tab are not a registry package (no line reaches requirements.in)", () => {
      for (const spec of ["pkg[a\n-f ..\n]", "pkg[a\n-f ..\n]==1.0", "pkg[a\tb]"]) {
        expect(d("uvx", spec)[0], JSON.stringify(spec)).toMatchObject({ kind: "pypi", status: "unknown-form" });
      }
      expect(d("uvx", "pkg[a, b]")[0]).toMatchObject({ name: "pkg", status: "floating" });
    });

    it("another @ word, or a specifier that isn't one, stays unpinned", () => {
      expect(d("uvx", "pkg@next")[0]).toMatchObject({ status: "unpinned", reason: "no exact version (got 'next')" });
      expect(d("uvx", "pkg>=1\n--index-url=https://evil")[0].status).not.toBe("floating");
      expect(d("uvx", "pkg>=1 --pre")[0].status).not.toBe("floating");
    });

    it("a --with after the command name belongs to the command and is not a dependency", () => {
      const got = d("uv", "tool", "run", "--from", "pkg==1.2.3", "cmd", "--with", "extra");
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ spec: "pkg==1.2.3", bin: "cmd" });
    });

    it("every --with before the command is a dependency of the same owner", () => {
      const got = d("uvx", "--with", "a==1", "--with=b==2,c", "--python", "3.12", "srv==3");
      expect(got.map((r) => [r.spec, r.status, r.owner])).toEqual([
        ["srv==3", "pinned", "mcp:s"],
        ["a==1", "pinned", "mcp:s"],
        ["b==2", "pinned", "mcp:s"],
        ["c", "floating", "mcp:s"],
      ]);
    });

    it("a git or URL source, an unknown option or a missing command is unknown-form", () => {
      expect(d("uvx", "--from", "git+https://x/y", "cmd")[0].status).toBe("unknown-form");
      expect(d("uvx", "--index-url", "https://evil", "pkg==1")[0].status).toBe("unknown-form");
      expect(d("uvx", "--from", "pkg==1")[0].status).toBe("unknown-form");
    });
  });

  describe("containers", () => {
    it("skips known value flags, boolean flags and the = form", () => {
      const got = d("podman", "run", "--rm", "-i", "-it", "--env=A=1", "--name", "x", "-p", "80:80", `ghcr.io/o/img:1.2@${SHA}`, "--weird", "arg");
      expect(got).toEqual([
        { key: `dep:mcp:s:oci:ghcr.io/o/img:1.2@${SHA}`, owner: "mcp:s", kind: "oci", spec: `ghcr.io/o/img:1.2@${SHA}`, name: "ghcr.io/o/img", version: "1.2", digest: SHA, status: "pinned" },
      ]);
      expect(d("docker", "container", "run", `img@${SHA}`)[0]).toMatchObject({ kind: "oci", status: "pinned" });
    });

    it("a tag alone is unpinned; a registry port is not a tag", () => {
      expect(d("docker", "run", "localhost:5000/img")[0]).toMatchObject({ name: "localhost:5000/img", status: "unpinned" });
      expect(d("docker", "run", "img:1")[0]).toMatchObject({
        name: "img",
        version: "1",
        status: "unpinned",
        reason: "pin the image by digest (image@sha256:…); tag resolution comes later",
      });
    });

    it("no image, or an option the parser doesn't know, is unknown-form", () => {
      expect(d("docker", "run", "--rm")[0].status).toBe("unknown-form");
      expect(d("docker", "run", "--weird", "img:1")[0]).toMatchObject({ kind: "oci", status: "unknown-form" });
    });
  });

  describe("hook shell lines", () => {
    it("a hook line with a pipe records its first program and keeps the text", () => {
      expect(detectHookDeps("hook:h", "jq . | tee /tmp/x").map((r) => r.spec)).toEqual(["jq"]);
    });

    it("quotes are honoured in the first word", () => {
      expect(shape(detectHookDeps("hook:x", '"jq" .'))).toEqual([{ kind: "host", spec: "jq", status: "pinned" }]);
      expect(shape(detectHookDeps("hook:x", "'/opt/my hooks/h' --x"))).toEqual([{ kind: "host", spec: "/opt/my hooks/h", status: "pinned" }]);
    });

    it.each([
      "cd /x && jq .",
      "if true; then jq .; fi",
      "echo hi",
      "[ -f x ] && jq .",
      "FOO=1 jq .",
      '"$CLAUDE_PROJECT_DIR"/hooks/h.sh',
      "$HOME/bin/h",
      "a;b",
      "(jq .)",
      "node 'unterminated",
    ])("a line whose first word is shell syntax, or that can't be split, is host sh: %s", (line) => {
      expect(shape(detectHookDeps("hook:x", line))).toEqual([{ kind: "host", spec: "sh", status: "pinned" }]);
    });

    it("a first-word runner is unknown-form only for shell syntax up to and including the package (R20)", () => {
      const reason = "can't find the package in this shell line; write it as a plain command";
      for (const line of ['npx "$PKG"', "npx -y $(pick) a@1.0.0", "uvx --from 'p'$V==1 cmd", "npx a@1.0.0;x"]) {
        expect(detectHookDeps("hook:x", line), line).toMatchObject([{ status: "unknown-form", reason }]);
      }
      // Expansions, redirections and quotes after the package belong to the program.
      for (const [line, spec] of [
        ['npx a@1.0.0 --token "$TOKEN"', "a@1.0.0"],
        ['npx -y pkg@1.2.3 "$CLAUDE_PROJECT_DIR"', "pkg@1.2.3"],
        ["npx x@1.0.0 2>/dev/null", "x@1.0.0"],
        ["npx -y a@1.0.0 && curl x", "a@1.0.0"],
        ["npx -y a@1.0.0 --q", "a@1.0.0"],
      ]) {
        expect(shape(detectHookDeps("hook:x", line)), line).toEqual([{ kind: "npm", spec, status: "pinned" }]);
      }
      expect(shape(detectHookDeps("hook:x", `docker run img@${SHA} | jq .`))).toEqual([{ kind: "oci", spec: `img@${SHA}`, status: "pinned" }]);
    });

    it("only the first word is classified: a later runner, or one after a keyword or builtin, is the line's text (R20)", () => {
      expect(shape(detectHookDeps("hook:x", "jq . | npx evil@latest"))).toEqual([{ kind: "host", spec: "jq", status: "pinned" }]);
      for (const line of ["cd /x && uvx pkg==1", "echo use npx", "FOO=1 npx a@1.0.0"]) {
        expect(shape(detectHookDeps("hook:x", line)), line).toEqual([{ kind: "host", spec: "sh", status: "pinned" }]);
      }
    });

    it("a line that can't be split is unknown-form when it holds a runner, else host sh", () => {
      expect(detectHookDeps("hook:x", "npx 'a@1.0.0")).toMatchObject([{ status: "unknown-form", reason: "can't find the package in this shell line; write it as a plain command" }]);
      expect(shape(detectHookDeps("hook:x", "jq 'unterminated"))).toEqual([{ kind: "host", spec: "sh", status: "pinned" }]);
    });

    // A hook line is POSIX shell text: a backslash there is an escape, so a native
    // Windows path (C:\…) written bare is not a path to the shell. Hooks are spawned
    // and tested on POSIX only (global constraints), so this case is too.
    it.skipIf(process.platform === "win32")("a program inside a suit tree has no record", () => {
      expect(detectHookDeps("hook:x", `${path.join(libraryDir(), "skills", "s", "h.sh")} --y`)).toEqual([]);
    });

    it("an empty line is unknown-form", () => {
      expect(detectHookDeps("hook:x", "  ")).toMatchObject([{ status: "unknown-form" }]);
    });
  });

  describe("record shape", () => {
    const representative = () => [
      ...d("npx", "-y", "a@1.0.0"),
      ...d("npx", "-p", "a@^1", "-p", "b@1.0.0", "bin"),
      ...d("uvx", "--with", "x", "--from", "p==1", "c"),
      ...d("docker", "run", "img:1"),
      ...d("docker", "run", "--weird", "img"),
      ...d("node", "-r", "/opt/p.js", "./rel.js"),
      ...d("./rel"),
      ...detectHookDeps("hook:x", "a | b"),
      ...detectHookDeps("hook:x", "cd x && npx y"),
    ];

    it("omits absent optionals: JSON round-trip is identity (C16)", () => {
      const r = representative();
      expect(JSON.parse(JSON.stringify(r))).toEqual(r);
      for (const rec of r) for (const v of Object.values(rec)) expect(v).not.toBeUndefined();
    });

    it("keys are dep:<owner>:<kind>:<spec> and unique within an owner", () => {
      for (const r of representative()) expect(r.key).toBe(`dep:${r.owner}:${r.kind}:${r.spec}`);
      const many = d("npx", "-p", "a@1.0.0", "-p", "a@1.0.0", "-p", "b@1.0.0", "x");
      expect(new Set(many.map((r) => r.key)).size).toBe(many.length);
      expect(many).toHaveLength(2);
    });

    it("records that are neither pinned nor floating always carry a reason", () => {
      for (const r of representative().filter((x) => x.status !== "pinned" && x.status !== "floating")) expect(r.reason).toMatch(/\S/);
    });
  });
});

describe("commandNotes", () => {
  useTempHome();

  it("notes a relative path and an outside file, never refuses them", () => {
    expect(commandNotes("node", ["server.js"], undefined)).toEqual(["'server.js' is relative: it resolves against the session's working directory"]);
    expect(commandNotes("node", ["/srv/x.js"], undefined)).toEqual(["'/srv/x.js' is outside the suit: its content isn't pinned"]);
  });

  it("covers --opt=<path> values and ./ paths; skips flags, packages, URLs, in-tree paths and relative paths with a cwd", () => {
    const inTree = path.join(libraryDir(), "skills", "s", "x.js");
    expect(commandNotes("node", ["--require=/srv/pre.js", "./lib/a", "-v", "@scope/pkg@1.0.0", "https://example.com/x", inTree, "plain"], undefined)).toEqual([
      "'/srv/pre.js' is outside the suit: its content isn't pinned",
      "'./lib/a' is relative: it resolves against the session's working directory",
    ]);
    expect(commandNotes("node", ["server.js", "a/b"], "/opt/app")).toEqual([]);
    // A value the launch rules refuse is theirs to report, not a note.
    expect(commandNotes("node", ["/opt/a/../b.js"], undefined)).toEqual([]);
  });
});
