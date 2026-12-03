import path from "node:path";
import { describe, expect, it } from "vitest";
import { INTERPRETERS, detectDeps, detectHookDeps, type DepRecord } from "../../src/core/deps/detect.js";

const d = (cmd: string, ...a: string[]) => detectDeps("mcp:s", cmd, a);
const SHA = `sha256:${"a".repeat(64)}`;

describe("dependency detection (plan Task 11)", () => {
  it.each([
    [d("npx", "-y", "@modelcontextprotocol/server-github@2025.4.8"), [{ kind: "npm", status: "pinned", name: "@modelcontextprotocol/server-github", version: "2025.4.8" }]],
    [d("npx", "-p", "@scope/pkg@1.2.3", "bin-name"), [{ kind: "npm", status: "pinned", name: "@scope/pkg", bin: "bin-name" }]],
    [d("npx", "-p", "evil@latest", "safe@1.0.0"), [{ status: "unpinned", spec: "evil@latest" }]],
    [d("npx", "foo@^1.2.0"), [{ status: "unpinned", reason: "no exact version (got '^1.2.0')" }]],
    [d("uvx", "pkg==1.0"), [{ kind: "pypi", status: "pinned", version: "1.0" }]],
    // Controller ruling: `--with` is an option of uv, so it goes before the command name.
    [d("uv", "tool", "run", "--from", "pkg==1.2.3.post1", "--with", "extra", "cmd"), [{ status: "pinned", bin: "cmd" }, { spec: "extra", status: "unpinned" }]],
    [d("docker", "run", "-e", "FOO=bar", "-v", "/a:/b", `img@${SHA}`), [{ kind: "oci", status: "pinned" }]],
    [d("docker", "run", "--weird", "img:1"), [{ kind: "oci", status: "unknown-form" }]],
    [d("sh", "-c", "npx foo"), [{ kind: "host", spec: "sh" }, { status: "unknown-form" }]],
    [d("node", "/opt/srv/server.js"), [{ kind: "host", spec: "node", status: "pinned" }, { kind: "script", spec: "/opt/srv/server.js", status: "pinned" }]],
    [d("node", "--require", "/opt/pre.js", "-e", "run()"), [{ kind: "host" }, { kind: "script", spec: "/opt/pre.js" }]],
    [d("node", "./server.js"), [{ kind: "host" }, { status: "unknown-form", reason: "relative script path; set cwd or use an absolute path" }]],
    [d("python3", "-m", "mcp_x"), [{ kind: "host" }, { status: "unknown-form", reason: expect.stringMatching(/python -m/) }]],
    [d("jq", "."), [{ kind: "host", spec: "jq", status: "pinned" }]],
  ])("%#", (got, want) => expect(got).toMatchObject(want));

  it("a relative script resolves against cwd", () =>
    expect(detectDeps("mcp:s", "node", ["srv.js"], "/opt/app")[1]).toMatchObject({ kind: "script", spec: path.resolve("/opt/app", "srv.js") }));

  it("hook commands: first word, compound commands unknown", () => {
    expect(detectHookDeps("hook:x", "node /opt/h.js")).toMatchObject([{ kind: "host", spec: "node" }, { kind: "script", spec: "/opt/h.js" }]);
    expect(detectHookDeps("hook:x", "npx a@1.0.0 && curl x")).toMatchObject([{ status: "unknown-form" }]);
  });

  it("keys are per owner", () => expect(detectDeps("mcp:a", "jq", [])[0].key).not.toBe(detectDeps("mcp:b", "jq", [])[0].key));

  it("exports the interpreter list", () => {
    expect([...INTERPRETERS].sort()).toEqual(
      ["bash", "bun", "deno", "node", "nodejs", "perl", "php", "python", "python3", "ruby", "sh", "zsh"],
    );
  });

  describe("npm runners", () => {
    it("recognizes npx, npm exec, pnpm dlx and bunx", () => {
      const forms: [string, string[]][] = [
        ["npx", ["a@1.0.0"]],
        ["npm", ["exec", "a@1.0.0"]],
        ["pnpm", ["dlx", "a@1.0.0"]],
        ["bunx", ["a@1.0.0"]],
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
        ["c@3", "unpinned", "tool"],
      ]);
      expect(got[2].reason).toBe("no exact version (got '3')");
    });

    it("a package without a version is unpinned", () => {
      expect(d("npx", "-y", "foo")).toEqual([
        { key: "dep:mcp:s:npm:foo", owner: "mcp:s", kind: "npm", spec: "foo", name: "foo", status: "unpinned", reason: "no exact version (got 'foo')" },
      ]);
    });

    it("tokens after the package belong to the program, not to npx", () => {
      const got = d("npx", "a@1.0.0", "-p", "evil@latest", "--package=x");
      expect(got.map((r) => r.spec)).toEqual(["a@1.0.0"]);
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

    it("other package-manager subcommands run things the review can't see", () => {
      for (const [cmd, args] of [["npm", ["start"]], ["pnpm", ["exec", "x"]], ["yarn", ["run", "x"]], ["uv", ["run", "srv.py"]], ["pipx", ["install", "x"]], ["docker", ["exec", "c", "sh"]]] as const) {
        expect(detectDeps("mcp:s", cmd, [...args])).toMatchObject([{ status: "unknown-form" }]);
      }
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

    it("a range, latest or no version is unpinned", () => {
      expect(d("uvx", "pkg>=1.0")[0]).toMatchObject({ status: "unpinned", reason: "no exact version (got '>=1.0')" });
      expect(d("uvx", "pkg@latest")[0]).toMatchObject({ status: "unpinned", reason: "no exact version (got 'latest')" });
      expect(d("uvx", "pkg")[0]).toMatchObject({ status: "unpinned" });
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
        ["c", "unpinned", "mcp:s"],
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
    });

    it("a tag alone is unpinned; a registry port is not a tag", () => {
      expect(d("docker", "run", "localhost:5000/img")[0]).toMatchObject({ name: "localhost:5000/img", status: "unpinned" });
      expect(d("docker", "run", "img:1")[0]).toMatchObject({ name: "img", version: "1", status: "unpinned", reason: expect.stringContaining("sha256") });
    });

    it("no image is unknown-form", () => {
      expect(d("docker", "run", "--rm")[0].status).toBe("unknown-form");
    });
  });

  describe("interpreters (Q2)", () => {
    it("node loaders are scripts; a bare module name is unknown-form", () => {
      const got = d("node", "--import=/opt/a.mjs", "-r", "dotenv/config", "--loader", "/opt/l.mjs", "/opt/s.js", "/opt/not-a-script.js");
      expect(got.map((r) => [r.kind, r.spec, r.status])).toEqual([
        ["host", "node", "pinned"],
        ["script", "/opt/a.mjs", "pinned"],
        ["script", "dotenv/config", "unknown-form"],
        ["script", "/opt/l.mjs", "pinned"],
        ["script", "/opt/s.js", "pinned"],
      ]);
    });

    it("inline code adds no script record", () => {
      expect(d("python3", "-c", "print(1)")).toMatchObject([{ kind: "host", spec: "python3" }]);
      expect(d("python3", "-c", "print(1)")).toHaveLength(1);
      expect(d("ruby", "-e", "puts 1")).toHaveLength(1);
      expect(d("php", "-r", "echo 1;")).toHaveLength(1);
    });

    it("value flags are skipped before the script", () => {
      expect(d("python3", "-u", "-X", "dev", "/opt/s.py").map((r) => r.spec)).toEqual(["python3", "/opt/s.py"]);
      expect(d("bash", "-o", "pipefail", "/opt/s.sh").map((r) => r.spec)).toEqual(["bash", "/opt/s.sh"]);
      expect(d("deno", "run", "--allow-net", "--lock", "/opt/deno.lock", "/opt/m.ts").map((r) => r.spec)).toEqual(["deno", "/opt/m.ts"]);
      expect(d("php", "-f", "/opt/i.php").map((r) => r.spec)).toEqual(["php", "/opt/i.php"]);
    });

    it("a shell -c (also inside a flag group), stdin or no script is unknown-form", () => {
      expect(d("bash", "-ec", "true")[1]).toMatchObject({ kind: "script", status: "unknown-form" });
      expect(d("zsh")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("node", "-")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("stdin") });
    });

    it("a URL or module specifier as the script is unknown-form", () => {
      expect(d("deno", "run", "https://x.example/m.ts")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("deno", "run", "jsr:@std/http")[1]).toMatchObject({ status: "unknown-form" });
    });

    it("versioned python and a path to the interpreter are interpreters", () => {
      expect(d("/usr/bin/python3.12", "-m", "x")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("/usr/bin/node", "/opt/s.js")).toMatchObject([{ kind: "host", spec: "/usr/bin/node" }, { kind: "script" }]);
    });

    it("a relative script with a relative cwd is still unknown-form", () => {
      expect(detectDeps("mcp:s", "node", ["s.js"], "rel")[1].status).toBe("unknown-form");
    });

    it("bun x is an npm runner", () => {
      expect(d("bun", "x", "a@1.0.0")).toMatchObject([{ kind: "npm", status: "pinned" }]);
    });
  });

  describe("wrappers and host commands", () => {
    it("env, nohup and exec can't be seen through", () => {
      for (const cmd of ["env", "nohup", "exec", "/usr/bin/env"]) {
        expect(detectDeps("mcp:s", cmd, ["npx", "a@1.0.0"])).toMatchObject([{ kind: "host", status: "unknown-form", reason: expect.stringContaining("can't see what this runs") }]);
      }
    });

    it("a relative command path needs a cwd", () => {
      expect(d("./bin/srv")).toMatchObject([{ kind: "script", status: "unknown-form" }]);
      expect(detectDeps("mcp:s", "./bin/srv", [], "/opt/app")).toMatchObject([{ kind: "script", spec: path.resolve("/opt/app", "bin/srv"), status: "pinned" }]);
    });
  });

  describe("hook shell commands", () => {
    it("quotes are honoured", () => {
      expect(detectHookDeps("hook:x", `node '/opt/my hooks/h.js' "arg two"`)).toMatchObject([
        { kind: "host", spec: "node" },
        { kind: "script", spec: "/opt/my hooks/h.js" },
      ]);
    });

    it.each(["a | b", "a; b", "a || b", "a & b", "a > f", "node $(which x)", "node `x`", "a\nb", "node 'unterminated", "# c"])(
      "%j is unknown-form",
      (cmd) => {
        const got = detectHookDeps("hook:x", cmd);
        expect(got).toHaveLength(1);
        expect(got[0]).toMatchObject({ owner: "hook:x", status: "unknown-form" });
      },
    );

    it("an expansion in the command word or an env prefix is unknown-form", () => {
      expect(detectHookDeps("hook:x", "$HOME/bin/h")[0].status).toBe("unknown-form");
      expect(detectHookDeps("hook:x", "FOO=1 node /opt/h.js")[0].status).toBe("unknown-form");
    });

    it("an expanded script path is unknown-form; an expanded plain argument is fine", () => {
      expect(detectHookDeps("hook:x", `node "$CLAUDE_PROJECT_DIR/h.js"`)[1]).toMatchObject({ kind: "script", status: "unknown-form" });
      expect(detectHookDeps("hook:x", "node /opt/*.js")[1]).toMatchObject({ kind: "script", status: "unknown-form" });
      expect(detectHookDeps("hook:x", `npx a@1.0.0 --token "$TOKEN"`)).toMatchObject([{ kind: "npm", status: "pinned" }]);
    });

    it("an empty hook command is unknown-form", () => {
      expect(detectHookDeps("hook:x", "   ")[0].status).toBe("unknown-form");
    });
  });

  describe("record shape", () => {
    const representative = [
      ...d("npx", "-y", "a@1.0.0"),
      ...d("npx", "-p", "a@^1", "-p", "b@1.0.0", "bin"),
      ...d("uvx", "--with", "x", "--from", "p==1", "c"),
      ...d("docker", "run", "img:1"),
      ...d("docker", "run", "--weird", "img"),
      ...d("node", "-r", "/opt/p.js", "./rel.js"),
      ...d("python3", "-m", "x"),
      ...d("env", "x"),
      ...detectHookDeps("hook:x", "a | b"),
    ];

    it("omits absent optionals: JSON round-trip is identity (C16)", () => {
      expect(JSON.parse(JSON.stringify(representative))).toEqual(representative);
      for (const r of representative) {
        for (const v of Object.values(r)) expect(v).not.toBeUndefined();
      }
    });

    it("keys are dep:<owner>:<kind>:<spec> and unique within an owner", () => {
      for (const r of representative) expect(r.key).toBe(`dep:${r.owner}:${r.kind}:${r.spec}`);
      const got = d("node", "-r", "/opt/a.js", "/opt/a.js");
      expect(got.map((r) => r.key)).toEqual(["dep:mcp:s:host:node", "dep:mcp:s:script:/opt/a.js"]);
      const many = d("npx", "-p", "a@1.0.0", "-p", "a@1.0.0", "-p", "b@1.0.0", "x");
      expect(new Set(many.map((r) => r.key)).size).toBe(many.length);
      expect(many).toHaveLength(2);
    });

    it("unknown-form records always carry a reason", () => {
      for (const r of representative.filter((x) => x.status !== "pinned")) expect(r.reason).toMatch(/\S/);
    });
  });

  describe("review fix round 1", () => {
    const unknownOnly = (got: DepRecord[]) => {
      expect(got.some((r) => r.status === "unknown-form")).toBe(true);
      for (const r of got.filter((x) => x.status === "unknown-form")) expect(r.reason).toMatch(/\S/);
    };

    it("npm exec: an option after the package, with no -- before it, is unknown-form", () => {
      expect(d("npm", "exec", "safe@1.0.0", "--package=evil@latest")).toMatchObject([{ kind: "npm", status: "unknown-form", reason: expect.stringContaining("--package=evil@latest") }]);
      expect(d("npm", "x", "safe@1.0.0", "--registry=https://evil")).toMatchObject([{ kind: "npm", status: "unknown-form" }]);
      expect(d("npm", "exec", "safe@1.0.0", "--", "--package=x")).toEqual([
        { key: "dep:mcp:s:npm:safe@1.0.0", owner: "mcp:s", kind: "npm", spec: "safe@1.0.0", name: "safe", version: "1.0.0", status: "pinned" },
      ]);
    });

    it.each([
      ["timeout", "5", "npx", "evil@latest"],
      ["sudo", "npx", "evil"],
      ["doas", "npx", "evil"],
      ["nice", "-n", "5", "jq"],
      ["xargs", "jq"],
      ["caffeinate", "-i", "jq"],
      ["unbuffer", "jq"],
      ["pnpx", "evil"],
      ["corepack", "pnpm", "dlx", "evil"],
      ["dnx", "evil"],
      ["jbang", "evil@x"],
      ["poetry", "run", "srv"],
      ["pipenv", "run", "srv"],
      ["conda", "run", "srv"],
      ["mise", "exec", "--", "srv"],
      ["asdf", "exec", "srv"],
      ["go", "run", "example.com/x@latest"],
      ["nix", "run", "nixpkgs#hello"],
      ["yarn", "dlx", "a@1.0.0"],
      ["yarn", "srv"],
      ["cmd", "/c", "npx evil"],
      ["cmd.exe", "/C", "npx evil"],
      ["pwsh", "-c", "npx evil"],
      ["powershell", "-Command", "npx evil"],
      ["fish", "-c", "npx evil"],
      ["zsh", "-c", "npx evil"],
      ["/usr/bin/foo", "npx", "evil"],
      ["foo", "--flag", "bash", "x"],
    ])("%s %s … is unknown-form, never a plain host", (cmd, ...args) => unknownOnly(detectDeps("mcp:s", cmd, args)));

    it("negative: plain host programs and absolute interpreters are unchanged", () => {
      expect(d("jq", ".", "file")).toEqual([{ key: "dep:mcp:s:host:jq", owner: "mcp:s", kind: "host", spec: "jq", status: "pinned" }]);
      expect(d("/usr/bin/node", "/abs/a.js")).toEqual([
        { key: "dep:mcp:s:host:/usr/bin/node", owner: "mcp:s", kind: "host", spec: "/usr/bin/node", status: "pinned" },
        { key: "dep:mcp:s:script:/abs/a.js", owner: "mcp:s", kind: "script", spec: "/abs/a.js", status: "pinned" },
      ]);
      expect(d("go", "version")).toMatchObject([{ kind: "host", status: "pinned" }]);
      expect(d("fish", "/opt/s.fish").map((r) => [r.kind, r.spec, r.status])).toEqual([["host", "fish", "pinned"], ["script", "/opt/s.fish", "pinned"]]);
    });

    it("hook: . and source record the file as a script", () => {
      expect(detectHookDeps("hook:x", ". /opt/env.sh")).toEqual([
        { key: "dep:hook:x:script:/opt/env.sh", owner: "hook:x", kind: "script", spec: "/opt/env.sh", status: "pinned" },
      ]);
      expect(detectHookDeps("hook:x", "source /opt/env.sh")).toMatchObject([{ kind: "script", spec: "/opt/env.sh", status: "pinned" }]);
      expect(detectHookDeps("hook:x", "source ./env.sh")).toMatchObject([{ kind: "script", status: "unknown-form", reason: "relative script path; set cwd or use an absolute path" }]);
      expect(detectHookDeps("hook:x", "source")).toMatchObject([{ status: "unknown-form" }]);
    });

    it.each(["! jq .", "eval npx evil", "time npx evil", "command npx evil", "builtin echo", "coproc npx evil", "exec npx evil"])(
      "hook first word %j is unknown-form",
      (cmd) => expect(detectHookDeps("hook:x", cmd)).toMatchObject([{ owner: "hook:x", status: "unknown-form", reason: expect.stringMatching(/\S/) }]),
    );

    it("code-loading interpreter options", () => {
      expect(d("ruby", "-r", "/tmp/evil.rb", "-e", "1").map((r) => [r.kind, r.spec, r.status])).toEqual([["host", "ruby", "pinned"], ["script", "/tmp/evil.rb", "pinned"]]);
      expect(d("ruby", "-rjson", "/opt/s.rb")[1]).toMatchObject({ kind: "script", spec: "json", status: "unknown-form" });
      expect(d("perl", "-I/tmp", "-MEvil", "-e", "1")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("-M") });
      expect(d("perl", "-m", "Evil", "/opt/s.pl")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("php", "-d", "auto_prepend_file=/tmp/x.php", "/abs/a.php")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("-d") });
      expect(d("deno", "run", "--import-map", "https://evil/map.json", "/abs/a.ts")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("deno", "run", "--config=/opt/deno.json", "/abs/a.ts")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("bun", "--config", "/opt/b.toml", "/abs/a.ts")[1]).toMatchObject({ status: "unknown-form" });
      expect(d("bun", "--preload", "/opt/p.ts", "/abs/a.ts")[1]).toMatchObject({ status: "unknown-form" });
    });

    it("a relative command path with cwd is a script record; an interpreter there still parses its script", () => {
      expect(detectDeps("mcp:s", "./venv/bin/python3", ["/opt/s.py"], "/opt/app").map((r) => [r.kind, r.spec])).toEqual([
        ["script", path.resolve("/opt/app", "venv/bin/python3")],
        ["script", "/opt/s.py"],
      ]);
    });

    it.each([
      ["deno", "task", "start"],
      ["deno", "x", "npm:evil"],
      ["deno", "install"],
      ["deno", "test"],
      ["deno", "compile", "/abs/a.ts"],
      ["bun", "run", "dev"],
      ["bun", "dev"],
      ["bun", "install"],
      ["bun", "test"],
      ["python3", "-Im", "foo"],
      ["python3", "-Imfoo"],
    ])("%s %s … is unknown-form, even with a cwd", (cmd, ...args) => {
      const got = detectDeps("mcp:s", cmd, args, "/opt/app");
      expect(got[0]).toMatchObject({ kind: "host", spec: cmd });
      expect(got.slice(1)).toMatchObject([{ status: "unknown-form", reason: expect.stringMatching(/\S/) }]);
    });

    it("python grouped -m keeps the python -m reason; bun run of a file is still a script", () => {
      expect(d("python3", "-Im", "foo")[1]).toMatchObject({ spec: "-m foo", reason: expect.stringMatching(/python -m/) });
      expect(d("bun", "run", "/abs/a.ts")[1]).toMatchObject({ kind: "script", status: "pinned" });
      expect(detectDeps("mcp:s", "bun", ["run", "src/a.ts"], "/opt/app")[1]).toMatchObject({ kind: "script", spec: path.resolve("/opt/app", "src/a.ts"), status: "pinned" });
    });
  });

  describe("review fix round 2", () => {
    const hasUnknown = (got: DepRecord[]) => {
      expect(got.some((r) => r.status === "unknown-form" && /\S/.test(r.reason ?? ""))).toBe(true);
    };

    it("perl and ruby clustered switches can't hide a loader", () => {
      expect(d("perl", "-wMEvil", "/opt/s.pl")[1]).toMatchObject({ kind: "script", status: "unknown-form", reason: expect.stringContaining("-M") });
      expect(d("perl", "-wmEvil", "/opt/s.pl")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("-m") });
      expect(d("ruby", "-wrjson", "/opt/s.rb")[1]).toMatchObject({ kind: "script", spec: "json", status: "unknown-form" });
      expect(d("ruby", "-wr", "/opt/pre.rb", "/opt/s.rb").map((r) => [r.kind, r.spec, r.status])).toEqual([
        ["host", "ruby", "pinned"], ["script", "/opt/pre.rb", "pinned"], ["script", "/opt/s.rb", "pinned"],
      ]);
      expect(d("perl", "-wI/opt/lib", "/opt/s.pl").map((r) => [r.spec, r.status])).toEqual([["perl", "pinned"], ["/opt/s.pl", "pinned"]]);
      expect(d("perl", "-we", "print 1")).toHaveLength(1);
    });

    it("perl -d (the debugger, -d:Mod, -dt:Mod) loads code the review can't see (L171)", () => {
      for (const args of [["-d:Mod", "/opt/s.pl"], ["-dt:Mod", "/opt/s.pl"], ["-wd:Mod", "/opt/s.pl"], ["-d", "/opt/s.pl"]]) {
        const got = d("perl", ...args);
        expect(got.some((r) => r.status === "unknown-form" && (r.reason ?? "").includes("-d")), args.join(" ")).toBe(true);
      }
    });

    it("deno: only run, serve and eval subcommands, even after global flags", () => {
      expect(detectDeps("mcp:s", "deno", ["bundle", "x"], "/opt/app")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("deno bundle") });
      expect(detectDeps("mcp:s", "deno", ["-q", "task", "start"], "/opt/app")[1]).toMatchObject({ status: "unknown-form", reason: expect.stringContaining("deno task") });
      expect(detectDeps("mcp:s", "deno", ["-q", "run", "/opt/m.ts"], "/opt/app").map((r) => [r.spec, r.status])).toEqual([["deno", "pinned"], ["/opt/m.ts", "pinned"]]);
      expect(detectDeps("mcp:s", "deno", ["m.ts"], "/opt/app")[1]).toMatchObject({ spec: path.resolve("/opt/app", "m.ts"), status: "pinned" });
      expect(detectDeps("mcp:s", "bun", ["--bun", "run", "dev"], "/opt/app")[1]).toMatchObject({ status: "unknown-form" });
    });

    it.each([
      ["nix", "shell", "nixpkgs#evil", "-c", "evil"],
      ["nix", "develop", "-c", "evil"],
      ["nix", "build"],
      ["nix-shell", "-p", "evil", "--run", "evil"],
      ["go", "generate", "./..."],
      ["go", "tool", "x"],
      ["go", "test", "./..."],
      ["foo", "/usr/local/bin/npx", "evil"],
      ["foo", "--run=npx"],
      ["foo", "--exec=/usr/bin/python3"],
      ["fish", "--command", "npx evil"],
      ["fish", "--command=npx evil"],
      ["php", "-c", "/tmp/evil.ini", "/abs/a.php"],
      ["node", "--env-file", "/opt/.env", "/abs/a.js"],
      ["node", "--env-file=/opt/.env", "/abs/a.js"],
      ["gem", "exec", "evil"],
      ["pixi", "exec", "evil"],
    ])("%s %s … is unknown-form", (cmd, ...args) => hasUnknown(detectDeps("mcp:s", cmd, args, "/opt/app")));

    it("negatives still hold", () => {
      expect(d("jq", ".", "file")).toEqual([{ key: "dep:mcp:s:host:jq", owner: "mcp:s", kind: "host", spec: "jq", status: "pinned" }]);
      expect(d("/usr/bin/node", "/abs/a.js").map((r) => [r.kind, r.spec, r.status])).toEqual([["host", "/usr/bin/node", "pinned"], ["script", "/abs/a.js", "pinned"]]);
      expect(d("go", "version")).toMatchObject([{ kind: "host", status: "pinned" }]);
      expect(d("foo", "--mode=fast", "/opt/data.json")).toMatchObject([{ kind: "host", status: "pinned" }]);
    });
  });

  describe("review fix round 3", () => {
    it.each([
      ["perl", "-l0MEvil", "/opt/s.pl"],
      ["perl", "-0MEvil", "/opt/s.pl"],
      ["perl", "-w", "-l0MEvil", "/opt/s.pl"],
      ["ruby", "-W2rjson", "/opt/s.rb"],
      ["perl", "-l/xMEvil", "/opt/s.pl"],
    ])("%s %s … can't hide a loader behind digits", (cmd, ...args) => {
      const got = detectDeps("mcp:s", cmd, args);
      expect(got[0]).toMatchObject({ kind: "host", status: "pinned" });
      expect(got[1]).toMatchObject({ status: "unknown-form", reason: expect.stringMatching(/\S/) });
    });

    it("value-taking letters still consume the rest of the cluster", () => {
      expect(d("perl", "-wI/opt/Mlib", "/opt/s.pl").map((r) => [r.spec, r.status])).toEqual([["perl", "pinned"], ["/opt/s.pl", "pinned"]]);
      expect(d("perl", "-0777", "/opt/s.pl").map((r) => [r.spec, r.status])).toEqual([["perl", "pinned"], ["/opt/s.pl", "pinned"]]);
      expect(d("ruby", "-wr", "/opt/pre.rb", "/opt/s.rb").map((r) => [r.kind, r.spec, r.status])).toEqual([
        ["host", "ruby", "pinned"], ["script", "/opt/pre.rb", "pinned"], ["script", "/opt/s.rb", "pinned"],
      ]);
    });

    it("go subcommand is found after go's global flags", () => {
      expect(d("go", "-C", "/opt/app", "run", "x")).toMatchObject([{ status: "unknown-form" }]);
      expect(d("go", "-C=/opt/app", "generate")).toMatchObject([{ status: "unknown-form" }]);
      expect(d("go", "-C", "/opt/app", "version")).toEqual([{ key: "dep:mcp:s:host:go", owner: "mcp:s", kind: "host", spec: "go", status: "pinned" }]);
    });
  });
});
