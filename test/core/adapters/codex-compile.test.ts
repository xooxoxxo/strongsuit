import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AmbientInventory, AmbientItem } from "../../../src/core/adapter.js";
import { CodexConfigError, codexConfigError, codexProfileName, materializeCodexHome } from "../../../src/core/adapters/codex/compile.js";
import { planDelivery } from "../../../src/core/adapters/codex/delivery.js";
import { codexAdapter } from "../../../src/core/adapters/codex/index.js";
import { codexCaps } from "../../../src/core/adapters/codex/probe.js";
import { LaunchRefusedError } from "../../../src/core/adapters/errors.js";
import { setBinaryResolver, setToolRunner, type ToolResult } from "../../../src/core/adapters/run-tool.js";
import type { CompileInput } from "../../../src/core/build.js";
import type { McpServerV2 } from "../../../src/core/manifest/types.js";
import { digestOf } from "../../../src/core/hash.js";
import { readToml } from "../../../src/core/toml.js";
import { builtFrom, compiledFor, inputOf, outsideDir, treeOf, useTempHome, writeLibraryFile, type LayerFixture } from "../helpers.js";

useTempHome();

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
  delete process.env.OPENAI_API_KEY;
});

const AV = codexAdapter().adapterVersion;
const CAPS = codexCaps("interactive");
/** Features every suit turns off (XO-521): ChatGPT connectors, install suggestions, MCP installs a skill asks for. */
const LOCKED = { apps: false, tool_suggest: false, skill_mcp_dependency_install: false };
const ALPHA = "---\nname: alpha\ndescription: Alpha skill\n---\nDo alpha.\n";

function inventory(items: AmbientItem[]): AmbientInventory {
  return { items, hash: digestOf(items) };
}

const ambientItem = (o: Partial<AmbientItem> & Pick<AmbientItem, "surface" | "name">): AmbientItem => ({
  source: "~/.codex",
  executable: false,
  hideable: true,
  builtin: false,
  ...o,
});

async function input(layers: Record<string, LayerFixture>, spec: string, over: Partial<Omit<CompileInput, "hash" | "launch">> = {}): Promise<CompileInput> {
  return inputOf(await builtFrom(layers, spec), { harness: "codex", harnessBinary: "codex", adapterVersion: AV, caps: CAPS, ...over });
}

const GOLDEN_YAML = [
  "skills: [alpha]",
  "rules: [style]",
  "mcp:",
  "  files: {command: node, args: [--stdio]}",
  "  docs: {type: http, url: 'https://docs.example.test/mcp', headers: {X-Team: red}}",
  "permissions: {filesystem: read-only, network: deny, shell: prompt, tool_deny: [WebFetch, mcp__files__rm]}",
].join("\n");

function golden(skill = ALPHA, id = "g"): Record<string, LayerFixture> {
  return { [id]: { yaml: `${GOLDEN_YAML}\n`, skills: { alpha: skill } } };
}

const AMBIENT = inventory([
  ambientItem({ surface: "skills", name: "theirs", hideBy: "skillsConfig:/home/u/.agents/skills/theirs/SKILL.md" }),
  ambientItem({ surface: "skills", name: "openai-docs", hideBy: "bundledSkills", builtin: true }),
  ambientItem({ surface: "mcp", name: "gh", hideBy: "mcpEnabled:gh", executable: true }),
  ambientItem({ surface: "skills", name: "plugin:p@m", hideBy: "pluginEnabled:p@m", executable: true }),
  ambientItem({ surface: "mcp", name: "p@m/srv", hideBy: "pluginEnabled:p@m:srv", executable: true }),
  ambientItem({ surface: "rules", name: "AGENTS.md", hideable: false }),
]);

function compiled(i: CompileInput) {
  return compiledFor(codexAdapter(), i);
}

function readFile(dir: string, rel: string): string {
  return fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8");
}

function profileDoc(dir: string, i: CompileInput): Record<string, unknown> {
  return readToml(path.join(dir, "home", `${codexProfileName(i)}.config.toml`));
}

/** Writes the rules library the golden suit uses. */
function writeRules(): void {
  writeLibraryFile("rules", "style", { "a.md": "Use short sentences.\n", "b.md": "No emojis." });
}

describe("codex compile", () => {
  it("golden: profile, skills, AGENTS.md and args; byte-stable across builds", async () => {
    writeRules();
    const i = await input(golden(), "g", { ambient: AMBIENT });
    const r = compiled(i);
    const profile = codexProfileName(i);
    expect(profile).toBe(i.hash.slice(0, 12));
    expect(r.args).toEqual(["-p", profile, "-s", "read-only"]);
    expect(r.env).toEqual({});

    const home = path.join(r.artifactDir, "home");
    expect(readFile(home, `${profile}.config.toml`).replaceAll(r.artifactDir, "<A>")).toMatchSnapshot();
    const agents = readFile(home, "AGENTS.md");
    expect(agents.startsWith("Use short sentences.\n\nNo emojis.\n\n<!-- strongsuit notice -->\n")).toBe(true);
    expect(readFile(home, "skills/alpha/SKILL.md")).toBe(ALPHA);
    // Copied, never linked.
    expect(fs.lstatSync(path.join(home, "skills", "alpha", "SKILL.md")).isSymbolicLink()).toBe(false);

    expect(treeOf(compiled(i).artifactDir)).toEqual(treeOf(r.artifactDir));
  });

  it("profile content: hides ambient items, keeps the suit's MCP servers, maps permissions", async () => {
    writeRules();
    const i = await input(golden(), "g", { ambient: AMBIENT, model: "gpt-5.4" });
    const doc = profileDoc(compiled(i).artifactDir, i);
    expect(doc.model).toBe("gpt-5.4");
    expect(doc.skills).toEqual({ config: [{ path: "/home/u/.agents/skills/theirs/SKILL.md", enabled: false }] });
    expect(doc.approval_policy).toBe("on-request");
    expect(doc.sandbox_workspace_write).toEqual({ network_access: false });
    expect(doc.developer_instructions).toBe("Use short sentences.\n\nNo emojis.\n");
    const servers = doc.mcp_servers as Record<string, Record<string, unknown>>;
    expect(servers.files).toMatchObject({ command: "/usr/bin/node", args: ["--stdio"], disabled_tools: ["rm"] });
    expect(servers.docs).toMatchObject({ url: "https://docs.example.test/mcp", http_headers: { "X-Team": "red" } });
    expect(servers.docs.disabled_tools).toBeUndefined();
    // A hidden server keeps a valid transport and is disabled.
    expect(servers.gh).toMatchObject({ enabled: false });
    expect(typeof servers.gh.command).toBe("string");
    expect(doc.plugins).toEqual({ "p@m": { enabled: false, mcp_servers: { srv: { enabled: false } } } });
  });

  it("permission mapping per axis", async () => {
    let n = 0;
    const one = async (permissions: string) => {
      const name = `p${n++}`;
      const i = await input({ [name]: { yaml: `permissions: ${permissions}\n`, skills: {} } }, name);
      const r = compiled(i);
      return { args: r.args.slice(2), doc: profileDoc(r.artifactDir, i) };
    };
    const full = await one("{filesystem: full, network: allow, shell: allow}");
    expect(full.args).toEqual(["-s", "danger-full-access"]);
    expect(full.doc.approval_policy).toBe("never");
    expect(full.doc.sandbox_workspace_write).toEqual({ network_access: true });
    const ws = await one("{filesystem: workspace-write, shell: deny}");
    expect(ws.args).toEqual(["-s", "workspace-write"]);
    expect(ws.doc.features).toEqual({ ...LOCKED, shell_tool: false });
    expect(ws.doc.approval_policy).toBeUndefined();
    // Web search is network access: a denied network turns it off (H2). No warn note stands in for the loss.
    expect(ws.doc.web_search).toBeUndefined();
    const denied = await one("{filesystem: workspace-write, network: deny}");
    expect(denied.doc.web_search).toBe("disabled");
    const allowed = await one("{network: allow}");
    expect(allowed.doc.web_search).toBeUndefined();
    const none = await one("{}");
    expect(none.args).toEqual([]);
    expect(none.doc.sandbox_workspace_write).toBeUndefined();
  });

  it.each([
    ["no permissions", "skills: []\n"],
    ["permissions that allow", "permissions: {filesystem: full, network: allow, shell: allow}\n"],
    ["inherit: ambient", "inherit: ambient\nskills: []\n"],
  ])("locks connectors, tool suggestions and skill MCP installs in every suit: %s (XO-521)", async (_n, yaml) => {
    const i = await input({ s: { yaml, skills: {} } }, "s", { ambient: AMBIENT });
    const doc = profileDoc(compiled(i).artifactDir, i);
    expect(doc.features).toEqual(LOCKED);
    // No update prompt in a generated home: it would offer `npm install -g` over a suit.
    expect(doc.check_for_update_on_startup).toBe(false);
  });

  it("headless never records an approval policy", async () => {
    const i = await input({ p: { yaml: "permissions: {shell: allow}\n", skills: {} } }, "p", { entryPoint: "headless", caps: codexCaps("headless") });
    expect(profileDoc(compiled(i).artifactDir, i).approval_policy).toBeUndefined();
  });

  it("no rules: AGENTS.md holds the notice only, and developer_instructions is absent", async () => {
    const i = await input({ s: { yaml: "skills: []\n", skills: {} } }, "s");
    const r = compiled(i);
    expect(readFile(path.join(r.artifactDir, "home"), "AGENTS.md").startsWith("<!-- strongsuit notice -->")).toBe(true);
    expect(profileDoc(r.artifactDir, i).developer_instructions).toBeUndefined();
  });

  it("inherit: ambient hides nothing", async () => {
    const i = await input({ s: { yaml: "inherit: ambient\nskills: []\n", skills: {} } }, "s", { ambient: AMBIENT });
    const r = compiled(i);
    const doc = profileDoc(r.artifactDir, i);
    expect(doc.skills).toBeUndefined();
    expect(doc.mcp_servers).toBeUndefined();
    expect(doc.plugins).toBeUndefined();
    expect(JSON.parse(readFile(path.join(r.artifactDir, "home"), "home.json"))).toMatchObject({ hideBundled: false, inheritAmbient: true });
  });

  describe("${…} values (XO-522)", () => {
    const yamlOf = (servers: string[]) => `mcp:\n${servers.map((x) => `  ${x}\n`).join("")}`;
    let k = 0;
    async function compileMcp(servers: string[]) {
      const id = `sec${k++}`;
      const i = await input({ [id]: { yaml: yamlOf(servers), skills: {} } }, id);
      const r = compiled(i);
      const doc = profileDoc(r.artifactDir, i) as { mcp_servers?: Record<string, Record<string, unknown>> };
      const delivery = JSON.parse(readFile(path.join(r.artifactDir, "home"), "delivery.json")) as { env: Record<string, string>; urls: Record<string, string> };
      return { r, i, servers: doc.mcp_servers ?? {}, delivery, notes: r.notes.filter((n) => n.code === "skipped").map((n) => n.message) };
    }

    it("a stdio env value holding a reference is delivered under the same name: env_vars, not env, and no value or reference in the profile", async () => {
      const { r, i, servers, delivery } = await compileMcp(["files: {command: node, env: {API_KEY: '${KEY_SRC}', MODE: plain}}"]);
      expect(servers.files).toMatchObject({ command: "/usr/bin/node", env: { MODE: "plain" }, env_vars: ["API_KEY"] });
      expect(delivery).toEqual({ env: { API_KEY: "${KEY_SRC}" }, urls: {} });
      expect(readFile(path.join(r.artifactDir, "home"), `${codexProfileName(i)}.config.toml`)).not.toContain("${");
      expect(JSON.parse(readFile(path.join(r.artifactDir, "home"), "home.json")).delivered).toEqual(["API_KEY"]);
    });

    it("a stdio server whose env is only references has no env table", async () => {
      const { servers } = await compileMcp(["files: {command: node, env: {A: '${A}'}}"]);
      expect(servers.files.env).toBeUndefined();
      expect(servers.files.env_vars).toEqual(["A"]);
    });

    it("two servers needing the same name for the same value share it; for another value the second is skipped with the note", async () => {
      const same = await compileMcp(["a: {command: node, env: {K: '${S}'}}", "b: {command: node, env: {K: '${S}'}}"]);
      expect(same.servers.a.env_vars).toEqual(["K"]);
      expect(same.servers.b.env_vars).toEqual(["K"]);
      expect(same.delivery.env).toEqual({ K: "${S}" });

      const clash = await compileMcp(["a: {command: node, env: {K: '${S}'}}", "b: {command: node, env: {K: '${T}', OTHER: '${U}'}}"]);
      expect(Object.keys(clash.servers)).toEqual(["a"]);
      expect(clash.delivery.env).toEqual({ K: "${S}" });
      expect(clash.notes).toEqual([expect.stringMatching(/^mcp:b: K is already delivered to another server for a different value/)]);
    });

    it("Authorization: Bearer <ref> goes through bearer_token_env_var; the token variable holds what follows 'Bearer '", async () => {
      const { servers, delivery } = await compileMcp(["docs: {type: http, url: 'https://x.test/mcp', headers: {authorization: 'Bearer ${TOK}', X-Team: red}}"]);
      expect(servers.docs).toEqual({ url: "https://x.test/mcp", http_headers: { "X-Team": "red" }, bearer_token_env_var: "STRONGSUIT_MCP_DOCS_TOKEN" });
      expect(delivery).toEqual({ env: { STRONGSUIT_MCP_DOCS_TOKEN: "${TOK}" }, urls: { docs: "https://x.test/mcp" } });
    });

    it("any other header holding a reference goes through env_http_headers under a generated name", async () => {
      const { servers, delivery } = await compileMcp([
        "my-docs: {type: http, url: 'https://x.test/mcp', headers: {X-Api-Key: '${K}', Authorization: 'Basic ${B}', X-Plain: yes}}",
      ]);
      expect(servers["my-docs"]).toEqual({
        url: "https://x.test/mcp",
        http_headers: { "X-Plain": "yes" },
        env_http_headers: { "X-Api-Key": "STRONGSUIT_MCP_MY_DOCS_HEADER_X_API_KEY", Authorization: "STRONGSUIT_MCP_MY_DOCS_HEADER_AUTHORIZATION" },
      });
      expect(delivery.env).toEqual({ STRONGSUIT_MCP_MY_DOCS_HEADER_X_API_KEY: "${K}", STRONGSUIT_MCP_MY_DOCS_HEADER_AUTHORIZATION: "Basic ${B}" });
    });

    it("servers whose names sanitize alike get distinct variables", async () => {
      const { servers, delivery } = await compileMcp([
        "a-b: {type: http, url: 'https://x.test/1', headers: {Authorization: 'Bearer ${T1}'}}",
        "a_b: {type: http, url: 'https://x.test/2', headers: {Authorization: 'Bearer ${T2}'}}",
      ]);
      expect(servers["a-b"].bearer_token_env_var).toBe("STRONGSUIT_MCP_A_B_TOKEN");
      expect(servers["a_b"].bearer_token_env_var).toBe("STRONGSUIT_MCP_A_B_TOKEN_2");
      expect(delivery.env).toEqual({ STRONGSUIT_MCP_A_B_TOKEN: "${T1}", STRONGSUIT_MCP_A_B_TOKEN_2: "${T2}" });
    });

    it("still skipped: a reference in command, args, cwd or url, and the sse and ws transports; a name codex owns", async () => {
      const skips = (m: Record<string, McpServerV2>) => [...planDelivery(m)].map(([n, p]) => [n, p.skip === undefined ? "ok" : "skip"]);
      const mk = (o: Partial<Extract<McpServerV2, { transport: "stdio" }>>): McpServerV2 => ({ transport: "stdio", command: "node", args: [], env: {}, ...o });
      expect(
        skips({
          cmd: mk({ command: "${C}" }),
          arg: mk({ args: ["--k=${K}"] }),
          cwd: mk({ cwd: "/x/${D}" }),
          url: { transport: "http", url: "https://x.test/${P}", headers: {} },
          sse: { transport: "sse", url: "https://x.test/s", headers: {} },
          ws: { transport: "ws", url: "wss://x.test/s", headers: {} },
          home: mk({ env: { CODEX_HOME: "${H}" } }),
          key: mk({ env: { OPENAI_API_KEY: "${H}" } }),
          path: mk({ env: { PATH: "${H}" } }),
          ours: mk({ env: { STRONGSUIT_X: "${H}" } }),
          ld: mk({ env: { LD_PRELOAD: "${H}" } }),
          proxy: mk({ env: { https_proxy: "${H}" } }),
          nodeopt: mk({ env: { NODE_OPTIONS: "${H}" } }),
          fine: mk({ env: { PLAIN: "x" } }),
        }),
      ).toEqual([["cmd", "skip"], ["arg", "skip"], ["cwd", "skip"], ["url", "skip"], ["sse", "skip"], ["ws", "skip"], ["home", "skip"], ["key", "skip"], ["path", "skip"], ["ours", "skip"], ["ld", "skip"], ["proxy", "skip"], ["nodeopt", "skip"], ["fine", "ok"]]);
    });

    it("nothing to deliver: an empty delivery file, no env_vars, and no shell policy in the base", async () => {
      const { servers, delivery, r } = await compileMcp(["files: {command: node, env: {MODE: plain}}"]);
      expect(delivery).toEqual({ env: {}, urls: {} });
      expect(servers.files.env_vars).toBeUndefined();
      expect(JSON.parse(readFile(path.join(r.artifactDir, "home"), "home.json")).delivered).toEqual([]);
    });

    it("assess: a server with env or header references launches; a clash is named as skipped; -c on the shell policy is refused when something is delivered", async () => {
      const m = async (servers: string[]) => {
        const id = `sec${k++}`;
        return builtFrom({ [id]: { yaml: yamlOf(servers), skills: {} } }, id);
      };
      const assess = async (servers: string[], args: string[] = []) =>
        codexAdapter().assess({ suit: await m(servers), caps: CAPS, ambient: inventory([]), args, cwd: outsideDir() });
      const ok = await assess(["a: {command: node, env: {K: '${S}'}}", "b: {command: node, env: {K: '${T}'}}"]);
      expect(ok.skipped.map((x) => x.key)).toEqual(["mcp:b"]);
      expect(ok.skipped[0].reason).toMatch(/K is already delivered/);

      const cfg = ["-c", "shell_environment_policy.exclude=[]"];
      const refused = await assess(["a: {command: node, env: {K: '${S}'}}"], cfg);
      expect(refused.losses).toEqual([expect.objectContaining({ code: "permission-unenforced", waivable: false, message: expect.stringContaining("shell_environment_policy") })]);
      // With nothing delivered the caller's own shell policy is theirs to set.
      expect((await assess(["a: {command: node}"], cfg)).losses).toEqual([]);
    });
  });

  it("a stdio server without a launch entry refuses to compile", async () => {
    const i = await input({ s: { yaml: "mcp: {files: {command: node}}\n", skills: {} } }, "s");
    const bare = { ...i, launch: {} };
    expect(() => codexAdapter().compile(bare, { writeDir: outsideDir(), finalDir: outsideDir() })).toThrow(/mcp:files has no launch entry/);
  });
});

describe("materializeCodexHome", () => {
  function userHome(files: Record<string, string>): string {
    const dir = outsideDir();
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    return dir;
  }

  let n = 0;
  async function artifact(skill = ALPHA): Promise<{ dir: string; profile: string }> {
    writeRules();
    const id = `g${n++}`;
    const i = await input(golden(skill, id), id, { ambient: AMBIENT });
    return { dir: compiled(i).artifactDir, profile: codexProfileName(i) };
  }

  it("writes the generated home: base config, profile, skills, AGENTS.md and the auth link", async () => {
    const { dir, profile } = await artifact();
    const cwd = path.join(outsideDir(), "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const user = userHome({
      "config.toml": [
        'model = "gpt-5.5"',
        'model_provider = "alpha"',
        'model_reasoning_effort = "high"',
        'notify = ["x"]',
        "[model_providers.alpha]",
        'base_url = "http://127.0.0.1:1"',
        "[mcp_servers.gh]",
        'command = "gh-mcp"',
        "[marketplaces.m]",
        'source = "https://m.example.test"',
        '[plugins."p@m"]',
        "enabled = true",
        `[projects.${JSON.stringify(cwd)}]`,
        'trust_level = "trusted"',
        '[projects."/elsewhere"]',
        'trust_level = "trusted"',
      ].join("\n"),
      "auth.json": '{"tokens":"secret"}',
    });
    const sessionHome = path.join(outsideDir(), "session");
    const home = materializeCodexHome({ artifactDir: dir, sessionHome, cwd, userCodexHome: user });
    expect(home).toBe(path.join(sessionHome, "codex-home"));

    expect(readToml(path.join(home, "config.toml"))).toEqual({
      model: "gpt-5.5",
      model_provider: "alpha",
      model_reasoning_effort: "high",
      model_providers: { alpha: { base_url: "http://127.0.0.1:1" } },
      marketplaces: { m: { source: "https://m.example.test" } },
      plugins: { "p@m": { enabled: true } },
      projects: { [cwd]: { trust_level: "trusted" } },
      skills: { bundled: { enabled: false } },
    });
    expect(fs.existsSync(path.join(home, `${profile}.config.toml`))).toBe(true);
    expect(fs.existsSync(path.join(home, "AGENTS.md"))).toBe(true);
    expect(fs.readFileSync(path.join(home, "skills", "alpha", "SKILL.md"), "utf8")).toBe(ALPHA);
    expect(fs.existsSync(path.join(home, "home.json"))).toBe(false);
    const auth = path.join(home, "auth.json");
    expect(fs.lstatSync(auth).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(auth)).toBe(fs.realpathSync(path.join(user, "auth.json")));
    expect(fs.readFileSync(path.join(home, "config.toml"), "utf8")).not.toContain("secret");
  });

  describe("keeping delivered values out of the shell tool (XO-522)", () => {
    let k = 0;
    async function delivering(): Promise<string> {
      const id = `dl${k++}`;
      const i = await input({ [id]: { yaml: "mcp:\n  files: {command: node, env: {API_KEY: '${SRC}'}}\n  docs: {type: http, url: 'https://x.test/mcp', headers: {Authorization: 'Bearer ${TOK}'}}\n", skills: {} } }, id);
      return compiled(i).artifactDir;
    }
    const base = (dir: string, userConfig: string): Record<string, unknown> => {
      const user = userHome({ "config.toml": userConfig, "auth.json": "{}" });
      const home = materializeCodexHome({ artifactDir: dir, sessionHome: path.join(outsideDir(), "s"), cwd: outsideDir(), userCodexHome: user });
      return readToml(path.join(home, "config.toml"));
    };
    const NAMES = ["API_KEY", "STRONGSUIT_MCP_DOCS_TOKEN"];

    it("with no policy of the owner's, adds an exact-name exclude list", async () => {
      expect(base(await delivering(), "").shell_environment_policy).toEqual({ exclude: NAMES });
    });

    it("with the owner's legacy exclude list, appends to it and keeps their other settings", async () => {
      const policy = base(await delivering(), '[shell_environment_policy]\ninherit = "core"\nexclude = ["OWNER_*", "api_key"]\n').shell_environment_policy;
      // `api_key` is already there (names match without regard to case): only the other is added.
      expect(policy).toEqual({ inherit: "core", exclude: ["OWNER_*", "api_key", "STRONGSUIT_MCP_DOCS_TOKEN"] });
    });

    it("with the owner's filters table, adds to it and writes no exclude list (0.173.0 forbids both)", async () => {
      const policy = base(await delivering(), '[shell_environment_policy.filters]\nOWNER_ONLY = "exclude"\nAPI_KEY = "include"\n').shell_environment_policy;
      expect(policy).toEqual({ filters: { OWNER_ONLY: "exclude", API_KEY: "exclude", STRONGSUIT_MCP_DOCS_TOKEN: "exclude" } });
    });

    it("the suit's profile holds no shell policy: a profile over the base would replace the owner's list", async () => {
      const dir = await delivering();
      const profile = fs.readdirSync(path.join(dir, "home")).find((f) => f.endsWith(".config.toml"))!;
      expect(readToml(path.join(dir, "home", profile)).shell_environment_policy).toBeUndefined();
    });

    it("with nothing delivered the owner's policy is carried as it is", async () => {
      const { dir } = await artifact();
      expect(base(dir, '[shell_environment_policy]\nexclude = ["X"]\n').shell_environment_policy).toEqual({ exclude: ["X"] });
      expect(base(dir, "").shell_environment_policy).toBeUndefined();
    });
  });

  it("is repeatable for resume: keeps sessions, replaces the profile and skills of an older revision", async () => {
    const a = await artifact();
    const user = userHome({ "auth.json": "{}" });
    const sessionHome = path.join(outsideDir(), "s");
    const cwd = outsideDir();
    const home = materializeCodexHome({ artifactDir: a.dir, sessionHome, cwd, userCodexHome: user });
    const rollout = path.join(home, "sessions", "2026", "12", "09", "rollout-x.jsonl");
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(rollout, "{}\n");
    const b = await artifact(ALPHA.replace("Do alpha", "Do alpha again"));
    expect(b.profile).not.toBe(a.profile);
    materializeCodexHome({ artifactDir: b.dir, sessionHome, cwd, userCodexHome: user });
    expect(fs.existsSync(path.join(home, `${a.profile}.config.toml`))).toBe(false);
    expect(fs.existsSync(path.join(home, `${b.profile}.config.toml`))).toBe(true);
    expect(fs.readFileSync(path.join(home, "skills", "alpha", "SKILL.md"), "utf8")).toContain("again");
    expect(fs.existsSync(rollout)).toBe(true);
    expect(fs.lstatSync(path.join(home, "auth.json")).isSymbolicLink()).toBe(true);
  });

  it("an auth.json link the system refuses (no Developer Mode) is a refused launch that names the way out, and nothing is copied (L4)", async () => {
    const { dir } = await artifact();
    const user = userHome({ "auth.json": '{"tokens":"secret"}' });
    const spy = vi.spyOn(fs, "symlinkSync").mockImplementation(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
    });
    try {
      const sessionHome = path.join(outsideDir(), "s");
      expect(() => materializeCodexHome({ artifactDir: dir, sessionHome, cwd: outsideDir(), userCodexHome: user })).toThrow(/Developer Mode.*OPENAI_API_KEY/s);
      expect(() => materializeCodexHome({ artifactDir: dir, sessionHome, cwd: outsideDir(), userCodexHome: user })).toThrow(LaunchRefusedError);
      expect(fs.existsSync(path.join(sessionHome, "codex-home", "auth.json"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a keyring login with a clear message", async () => {
    const { dir } = await artifact();
    const user = userHome({ "config.toml": 'cli_auth_credentials_store = "keyring"\n', "auth.json": "{}" });
    expect(() => materializeCodexHome({ artifactDir: dir, sessionHome: outsideDir(), cwd: outsideDir(), userCodexHome: user })).toThrow(
      /log in with file storage or set OPENAI_API_KEY/,
    );
  });

  it("refuses with no auth.json and no OPENAI_API_KEY; an API key goes ahead without a link", async () => {
    const { dir } = await artifact();
    const user = userHome({ "config.toml": 'model = "x"\n' });
    const args = { artifactDir: dir, sessionHome: path.join(outsideDir(), "s"), cwd: outsideDir(), userCodexHome: user };
    expect(() => materializeCodexHome(args)).toThrow(/log in with file storage or set OPENAI_API_KEY/);
    process.env.OPENAI_API_KEY = "sk-test-not-real";
    const home = materializeCodexHome(args);
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  });

  it("a malformed user config.toml is a typed error with file and line", async () => {
    const { dir } = await artifact();
    const user = userHome({ "config.toml": 'model = "x"\n[broken\n', "auth.json": "{}" });
    expect(() => materializeCodexHome({ artifactDir: dir, sessionHome: outsideDir(), cwd: outsideDir(), userCodexHome: user })).toThrow(/config\.toml:2/);
  });
});

describe("codex validate", () => {
  const FAKE = "/fake/codex";

  function stub(stderr: string): { calls: { args: string[]; home?: string }[] } {
    const calls: { args: string[]; home?: string }[] = [];
    setBinaryResolver((n) => (n === "codex" ? FAKE : undefined));
    setToolRunner((_bin, args, opts): ToolResult => {
      calls.push({ args, home: opts?.env?.CODEX_HOME });
      return { status: 1, stdout: "", stderr };
    });
    return { calls };
  }

  async function built() {
    writeRules();
    const i = await input(golden(), "g", { ambient: AMBIENT, harnessBinary: FAKE });
    return { i, r: compiled(i) };
  }

  it("runs `--strict-config -p <profile>` with CODEX_HOME at a generated home, and accepts a valid profile", async () => {
    const { i, r } = await built();
    const { calls } = stub("Error: stdin is not a terminal\n");
    const v = await codexAdapter().validate(r.artifactDir, { args: r.args, env: {}, notes: [] }, i);
    expect(v).toEqual({ kind: "native", ok: true, messages: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(["--strict-config", "-p", codexProfileName(i)]);
    expect(calls[0].home).toBeDefined();
    expect(fs.existsSync(calls[0].home!)).toBe(false);
  });

  it("a rejected field is reported with file and line", async () => {
    const { i, r } = await built();
    stub("Error loading config.toml:\n/tmp/h/abc.config.toml:3:1: unknown configuration field `oops`\n  |\n3 | oops = 1\n");
    const v = await codexAdapter().validate(r.artifactDir, { args: r.args, env: {}, notes: [] }, i);
    expect(v.ok).toBe(false);
    expect(v.messages[0]).toBe("abc.config.toml:3:1: unknown configuration field `oops`");
  });

  it("any other failure is a message, not a pass", async () => {
    const { i, r } = await built();
    stub("segfault\n");
    const v = await codexAdapter().validate(r.artifactDir, { args: r.args, env: {}, notes: [] }, i);
    expect(v.ok).toBe(false);
    expect(v.messages.join("\n")).toContain("segfault");
  });

  it("parses Codex's config error", () => {
    const e = codexConfigError("Error loading config.toml:\n/x/y/p.config.toml:12:5: unknown configuration field `a`\n");
    expect(e).toBeInstanceOf(CodexConfigError);
    expect(e).toMatchObject({ file: "/x/y/p.config.toml", line: 12, column: 5, reason: "unknown configuration field `a`" });
    expect(codexConfigError("Error: stdin is not a terminal")).toBeUndefined();
  });
});

describe("H1: tool_deny is enforced per entry or reported", () => {
  let n = 0;
  async function suitWith(permissions: string, extra = ""): Promise<CompileInput> {
    const id = `td${n++}`;
    return input({ [id]: { yaml: `${extra}mcp:\n  files: {command: node}\npermissions: ${permissions}\n`, skills: {} } }, id, {
      ambient: inventory([ambientItem({ surface: "mcp", name: "node_repl", hideBy: "mcpEnabled:node_repl", executable: true })]),
    });
  }
  const assess = (i: CompileInput) => codexAdapter().assess({ suit: i.suit, caps: CAPS, ambient: i.ambient, args: [], cwd: "." });

  it("a tool no Codex setting can deny is a loss that can be waived, one per entry", async () => {
    const l = (await assess(await suitWith("{tool_deny: [WebFetch, apply_patch]}"))).losses;
    expect(l.map((x) => [x.code, x.waivable])).toEqual([
      ["permission-unenforced", true],
      ["permission-unenforced", true],
    ]);
    expect(l[0].message).toContain("WebFetch");
    expect(l[1].message).toContain("apply_patch");
  });

  it("a tool of the suit's own server is enforced: no loss", async () => {
    expect((await assess(await suitWith("{tool_deny: [mcp__files__rm]}"))).losses).toEqual([]);
  });

  it("a tool of a server that isn't in the profile is a loss", async () => {
    const l = (await assess(await suitWith("{tool_deny: [mcp__ghost__x]}"))).losses;
    expect(l).toHaveLength(1);
    expect(l[0].message).toContain("mcp__ghost__x");
  });

  it("the owner's server: hidden when the suit is exclusive (nothing to deny), denied next to the owner's server under inherit: ambient", async () => {
    const hidden = await suitWith("{tool_deny: [mcp__node_repl__js]}");
    expect((await assess(hidden)).losses).toEqual([]);
    const kept = await suitWith("{tool_deny: [mcp__node_repl__js]}", "inherit: ambient\n");
    expect((await assess(kept)).losses).toEqual([]);
    // The profile is validated on its own and needs a transport, so the denial goes in the base next to the owner's server (see materialize).
    const r = compiled(kept);
    expect((profileDoc(r.artifactDir, kept).mcp_servers as Record<string, unknown> | undefined)?.node_repl).toBeUndefined();
    expect(JSON.parse(readFile(path.join(r.artifactDir, "home"), "home.json"))).toMatchObject({ ownerDenied: { node_repl: ["js"] } });
  });

  it("an owner server that stays visible and can't be denied is a loss", async () => {
    const i = await suitWith("{tool_deny: [mcp__node_repl__js]}");
    const unhideable = inventory([ambientItem({ surface: "mcp", name: "node_repl", executable: true, hideable: false })]);
    const l = codexAdapter().assess({ suit: i.suit, caps: CAPS, ambient: unhideable, args: [], cwd: "." }).losses;
    expect(l).toHaveLength(1);
  });
});

describe("H3: an untrusted directory is trusted nowhere in the generated home", () => {
  let k = 0;
  async function home(config: string, cwd: string): Promise<Record<string, unknown>> {
    writeRules();
    const id = `tr${k++}`;
    const i = await input(golden(ALPHA, id), id);
    const user = outsideDir();
    fs.writeFileSync(path.join(user, "auth.json"), "{}");
    fs.writeFileSync(path.join(user, "config.toml"), config);
    const h = materializeCodexHome({ artifactDir: compiled(i).artifactDir, sessionHome: path.join(outsideDir(), "s"), cwd, userCodexHome: user });
    return readToml(path.join(h, "config.toml")) as Record<string, unknown>;
  }

  it("writes trust_level = untrusted for the launch directory when the owner hasn't trusted it, so Codex never offers to trust it", async () => {
    const cwd = fs.realpathSync(outsideDir());
    const doc = await home('model = "x"\n', cwd);
    expect(doc.projects).toEqual({ [cwd]: { trust_level: "untrusted" } });
  });

  it("an ancestor the owner trusts is left alone", async () => {
    const root = fs.realpathSync(outsideDir());
    fs.mkdirSync(path.join(root, ".git"));
    const cwd = path.join(root, "pkg");
    fs.mkdirSync(cwd);
    const doc = await home(`[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`, cwd);
    expect(doc.projects).toEqual({ [root]: { trust_level: "trusted" } });
  });

  it("an untrusted repo marks the repo root and the launch directory", async () => {
    const root = fs.realpathSync(outsideDir());
    fs.mkdirSync(path.join(root, ".git"));
    const cwd = path.join(root, "pkg");
    fs.mkdirSync(cwd);
    const doc = await home("", cwd);
    expect(doc.projects).toEqual({ [root]: { trust_level: "untrusted" }, [cwd]: { trust_level: "untrusted" } });
  });
});

describe("H4: the owner's exec-policy rules and safety settings reach the generated home", () => {
  let k = 0;
  async function generated(files: Record<string, string>, sessionHome = path.join(outsideDir(), "s")): Promise<string> {
    writeRules();
    const id = `h4${k++}`;
    const i = await input(golden(ALPHA, id), id);
    const user = outsideDir();
    fs.writeFileSync(path.join(user, "auth.json"), "{}");
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(user, rel)), { recursive: true });
      fs.writeFileSync(path.join(user, rel), text);
    }
    return materializeCodexHome({ artifactDir: compiled(i).artifactDir, sessionHome, cwd: outsideDir(), userCodexHome: user });
  }
  const base = (home: string) => readToml(path.join(home, "config.toml")) as Record<string, unknown>;

  it("copies the .rules files: forbidden and prompt decisions still hold in a suit session", async () => {
    const rule = 'prefix_rule(pattern=["rm", "-rf"], decision="forbidden")\n';
    const home = await generated({ "rules/default.rules": rule, "rules/team.rules": "# team\n", "rules/readme.txt": "no" });
    expect(fs.readFileSync(path.join(home, "rules", "default.rules"), "utf8")).toBe(rule);
    expect(fs.readdirSync(path.join(home, "rules")).sort()).toEqual(["default.rules", "team.rules"]);
    // Copied, never linked.
    expect(fs.lstatSync(path.join(home, "rules", "default.rules")).isSymbolicLink()).toBe(false);
  });

  it("a rule the owner removed is gone on the next resume", async () => {
    const session = path.join(outsideDir(), "s");
    const first = await generated({ "rules/old.rules": "x\n" }, session);
    expect(fs.existsSync(path.join(first, "rules", "old.rules"))).toBe(true);
    const second = await generated({}, session);
    expect(fs.existsSync(path.join(second, "rules"))).toBe(false);
  });

  it("under inherit: ambient the base denies the tool on the owner's own server (H1)", async () => {
    writeRules();
    const i = await input({ ia: { yaml: "inherit: ambient\npermissions: {tool_deny: [mcp__node_repl__js, mcp__node_repl__eval]}\n", skills: {} } }, "ia", {
      ambient: inventory([ambientItem({ surface: "mcp", name: "node_repl", hideBy: "mcpEnabled:node_repl", executable: true })]),
    });
    const user = outsideDir();
    fs.writeFileSync(path.join(user, "auth.json"), "{}");
    fs.writeFileSync(path.join(user, "config.toml"), '[mcp_servers.node_repl]\ncommand = "repl"\n');
    const h = materializeCodexHome({ artifactDir: compiled(i).artifactDir, sessionHome: path.join(outsideDir(), "s"), cwd: outsideDir(), userCodexHome: user });
    expect((base(h).mcp_servers as Record<string, unknown>).node_repl).toEqual({ command: "repl", disabled_tools: ["eval", "js"] });
  });

  it("carries the owner's approval policy, sandbox mode and shell environment policy", async () => {
    const home = await generated({
      "config.toml": 'approval_policy = "untrusted"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "user"\n[shell_environment_policy]\ninherit = "core"\n',
    });
    expect(base(home)).toMatchObject({
      approval_policy: "untrusted",
      sandbox_mode: "workspace-write",
      approvals_reviewer: "user",
      shell_environment_policy: { inherit: "core" },
    });
  });

  it("carries nothing that widens: approval never, a full-access sandbox, another reviewer", async () => {
    const home = await generated({ "config.toml": 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\napprovals_reviewer = "auto_review"\n' });
    const doc = base(home);
    for (const key of ["approval_policy", "sandbox_mode", "approvals_reviewer"]) expect(doc[key]).toBeUndefined();
  });

  it("still leaves out the owner's notify, features and hooks", async () => {
    const home = await generated({ "config.toml": 'notify = ["x"]\n[features]\nhooks = true\n' });
    const doc = base(home);
    expect(doc.notify).toBeUndefined();
    expect(doc.features).toBeUndefined();
  });
});

describe("M1: a skill hidden by both its written and its real path", () => {
  it("writes one skills.config entry for each", async () => {
    const i = await input({ s: { yaml: "skills: []\n", skills: {} } }, "s", {
      ambient: inventory([ambientItem({ surface: "skills", name: "linked", hideBy: "skillsConfig:/h/.agents/skills/linked/SKILL.md\0/real/linked/SKILL.md" })]),
    });
    const doc = profileDoc(compiled(i).artifactDir, i);
    expect(doc.skills).toEqual({
      config: [
        { path: "/h/.agents/skills/linked/SKILL.md", enabled: false },
        { path: "/real/linked/SKILL.md", enabled: false },
      ],
    });
  });
});
