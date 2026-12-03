import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import { hookOccurrenceIds } from "../../src/core/manifest/hooks.js";
import { parseMcpMap } from "../../src/core/manifest/mcp.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import {
  findLiteralSecrets,
  MissingSecretError,
  parseSecretRefs,
  redact,
  resolveSecretValue,
  secretPolicy,
  TOKEN_PATTERN,
} from "../../src/core/manifest/secrets.js";
import { ManifestError } from "../../src/core/manifest/types.js";

const v2m = (raw: Record<string, unknown>) => parseManifestV2({ version: 2, name: "s", ...raw }, "f");

describe("secrets (brief)", () => {
  it("parses refs and rejects malformed ones at manifest parse", () => {
    expect(parseSecretRefs("Bearer ${GH_TOKEN}")).toEqual([{ kind: "env", name: "GH_TOKEN" }]);
    expect(parseSecretRefs("${keychain:github/me}")).toEqual([{ kind: "keychain", service: "github", account: "me" }]);
    for (const bad of [{ env: { A: "${}" } }, { args: ["${keychain:}"] }])
      expect(() => parseManifestV2({ version: 2, name: "s", mcp: { a: { command: "x", ...bad } } }, "f")).toThrow(ManifestError);
  });
  it("key-name rule, including a mixed literal", () => {
    const m = v2m({ mcp: { gh: { command: "x", env: { GITHUB_TOKEN: "abc", LOG_LEVEL: "debug", API_KEY: "${K}", MIX_TOKEN: "abc${K}" } } } });
    expect(findLiteralSecrets(m).map((s) => s.path)).toEqual(["mcp.gh.env.GITHUB_TOKEN", "mcp.gh.env.MIX_TOKEN"]);
  });
  it("finds secrets in args, url userinfo, short header values, hooks and x blocks (Review Focus 3)", () => {
    const m = v2m({
      mcp: { a: { command: "x", args: ["--token", "ghp_abcdefghijklmnopqrstuvwxyz0123"] },
             b: { type: "http", url: "https://u:p4ss@h/mcp", headers: { "X-Api-Key": "k1" } } },
      hooks: [{ event: "stop", command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstu' h" }],
      "x-codex": { mcp_servers: { c: { env: { SECRET: "s3" } } } } });
    expect(findLiteralSecrets(m).map((s) => [s.path, s.owner])).toEqual([
      ["mcp.a.args[1]", "mcp:a"], ["mcp.b.url", "mcp:b"], ["mcp.b.headers.X-Api-Key", "mcp:b"],
      ["hooks[0].command", expect.stringMatching(/^hook:/)], ["x-codex.mcp_servers.c.env.SECRET", "x:codex"]]);
  });
  it("local: warns by path and inactivates the owner; never echoes the value", () => {
    const p = secretPolicy("local", [{ path: "mcp.gh.env.T", owner: "mcp:gh", reason: "key-name" }]);
    expect(p.errors).toEqual([]);
    expect(p.inactive).toEqual([{ key: "mcp:gh", reason: expect.stringContaining("mcp.gh.env.T") }]);
  });
  it("remote and unknown error", () => expect(secretPolicy("unknown", [{ path: "p", owner: "mcp:a", reason: "key-name" }]).errors).toHaveLength(1));
  it("redact replaces values", () => expect(JSON.stringify(redact(v2m({ mcp: { gh: { command: "x", env: { T_TOKEN: "abc" } } } }), [{ path: "mcp.gh.env.T_TOKEN", owner: "mcp:gh", reason: "key-name" }]))).not.toContain("abc"));
  it("resolves refs; a missing ref is named, values are not", () => {
    const r = { env: (n: string) => (n === "T" ? "abc" : undefined), keychain: () => undefined };
    expect(resolveSecretValue("Bearer ${T}", r)).toBe("Bearer abc");
    expect(() => resolveSecretValue("${T} ${U}", r)).toThrow(/U/);
    expect(() => resolveSecretValue("${T} ${U}", r)).not.toThrow(/abc/);
  });
});

describe("parseSecretRefs", () => {
  it("returns every ref in order; a keychain ref without account omits it", () => {
    expect(parseSecretRefs("plain")).toEqual([]);
    expect(parseSecretRefs("$HOME and $ alone")).toEqual([]);
    expect(parseSecretRefs("${A}:${keychain:svc}")).toEqual([
      { kind: "env", name: "A" },
      { kind: "keychain", service: "svc" },
    ]);
    expect("account" in parseSecretRefs("${keychain:svc}")[0]).toBe(false);
  });

  it("throws on empty, unterminated, bad env names and bad keychain refs", () => {
    for (const bad of ["${}", "${OPEN", "${1BAD}", "${A-B}", "${keychain:}", "${keychain:/acct}", "${keychain:svc/}", "${a${B}}", "${ A }"]) {
      expect(() => parseSecretRefs(bad), bad).toThrow();
    }
  });

  it("a malformed ref error names the field path and never echoes the value", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    for (const doc of [
      { a: { command: "x", args: [`${token} \${}`] } },
      { a: { command: "x", env: { K: `${token}\${OPEN` } } },
      { a: { type: "http", url: `https://h/${token}/\${1X}`, headers: {} } },
      { a: { type: "http", url: "https://h", headers: { H: `${token} \${keychain:}` } } },
    ]) {
      try {
        parseMcpMap(doc, "f");
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ManifestError);
        expect((e as ManifestError).message).toMatch(/mcp\.a\.(args\[0\]|env\.K|url|headers\.H)/);
        expect((e as ManifestError).message).not.toContain(token);
      }
    }
  });

  it("rejects a malformed ref in a hook command at manifest parse, naming the field", () => {
    try {
      v2m({ hooks: [{ event: "stop", command: "echo ok" }, { event: "stop", command: "run sk-abcdefghijklmnopqrstu ${}" }] });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestError);
      expect((e as ManifestError).field).toBe("hooks[1].command");
      expect((e as ManifestError).message).not.toContain("sk-abcdefghijklmnopqrstu");
    }
    expect(v2m({ hooks: [{ event: "stop", command: "notify ${keychain:slack/bot}" }] }).hooks).toHaveLength(1);
  });
});

describe("url refs (carried from Task 4 review)", () => {
  it("accepts a url that is entirely one ref, and a ref after a literal scheme", () => {
    expect(parseMcpMap({ a: { type: "http", url: "${MCP_URL}" } }, "f").a).toEqual({ transport: "http", url: "${MCP_URL}", headers: {} });
    expect(parseMcpMap({ a: { type: "sse", url: "${keychain:svc}" } }, "f").a.transport).toBe("sse");
    expect(parseMcpMap({ a: { type: "ws", url: "${WS_URL}" } }, "f").a.transport).toBe("ws");
    expect(parseMcpMap({ a: { type: "http", url: "https://${HOST}/mcp" } }, "f").a.transport).toBe("http");
  });

  it("still refuses a literal non-http(s) scheme and a schemeless literal", () => {
    expect(() => parseMcpMap({ a: { type: "http", url: "ftp://${HOST}/mcp" } }, "f")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseMcpMap({ a: { type: "http", url: "h/${P}" } }, "f")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseMcpMap({ a: { type: "ws", url: "https://${H}" } }, "f")).toThrow(/ws:\/\/ or wss:\/\//);
  });
});

describe("TOKEN_PATTERN", () => {
  it("matches the known token forms and not ordinary text", () => {
    for (const t of [
      "ghp_abcdefghijklmnopqrstuvwxyz0123",
      "sk-abcdefghijklmnopqrstu",
      "github_pat_11ABCDEFG0123456789_abcdefghijk",
      "xoxb-1234567890-abcdefghij",
      "AKIAIOSFODNN7EXAMPLE",
      "AIzaSyA-abcdefghijklmnopqrstuvwxyz01234",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefghijk",
    ]) {
      expect(TOKEN_PATTERN.test(`x ${t} y`), t).toBe(true);
    }
    for (const t of ["task-abcdefghijklmnopqrstuvwxyz", "ghp_short", "npx -y @scope/server@1.2.3", "sk-short"]) {
      expect(TOKEN_PATTERN.test(t), t).toBe(false);
    }
  });
});

describe("findLiteralSecrets", () => {
  it("returns nothing for a clean manifest using refs everywhere", () => {
    const m = v2m({
      mcp: {
        a: { command: "npx", args: ["-y", "srv@1.0.0", "--token", "${T}", "--api-key=${keychain:k}"], env: { GH_TOKEN: "${GH_TOKEN}", LOG_LEVEL: "debug" } },
        b: { type: "http", url: "https://${U}:${P}@h/mcp?token=${T}", headers: { Authorization: "Bearer ${T}", "X-Api-Key": "${keychain:k/me}" } },
      },
      hooks: [{ event: "stop", command: "notify --token ${T}" }],
      "x-codex": { model_reasoning_effort: "high", mcp_servers: { c: { env: { SECRET: "${S}" } } } },
    });
    expect(findLiteralSecrets(m)).toEqual([]);
  });

  it("reports the reason and uses the manifest name as the hook layer", () => {
    const m = v2m({
      mcp: { a: { type: "http", url: "https://u:pw@h/mcp" }, b: { command: "x", args: ["sk-abcdefghijklmnopqrstu"] } },
      hooks: [{ event: "stop", command: "echo ok" }, { event: "stop", command: "x AKIAIOSFODNN7EXAMPLE" }],
    });
    const ids = hookOccurrenceIds("s", m.hooks);
    expect(findLiteralSecrets(m)).toEqual([
      { path: "mcp.a.url", owner: "mcp:a", reason: "url-userinfo" },
      { path: "mcp.b.args[0]", owner: "mcp:b", reason: "token-pattern" },
      { path: "hooks[1].command", owner: `hook:${ids[1]}`, reason: "token-pattern" },
    ]);
  });

  it("catches a short credential after a secret-named flag, in a url query and in an env assignment", () => {
    const m = v2m({
      mcp: {
        a: { command: "x", args: ["--api-key", "k1", "--key-file", "/etc/k"] },
        b: { command: "x", args: ["--password=hunter2"] },
        c: { type: "http", url: "https://h/mcp?api_key=k2&mode=x" },
      },
      hooks: [{ event: "stop", command: "GITHUB_TOKEN=abc gh api /user" }, { event: "stop", command: "curl --token abc h" }],
    });
    expect(findLiteralSecrets(m).map((s) => [s.path, s.reason])).toEqual([
      ["mcp.a.args[1]", "key-name"],
      ["mcp.b.args[0]", "key-name"],
      ["mcp.c.url", "key-name"],
      ["hooks[0].command", "key-name"],
      ["hooks[1].command", "key-name"],
    ]);
  });

  it("scans nested arrays and numbers under secret-named keys in x blocks", () => {
    const m = v2m({
      "x-claude": { settings: { env: { DB_PASSWORD: 1234 }, list: [{ auth: "lit" }, "ok"] } },
      "x-agy": { cookie: "${C}" },
    });
    expect(findLiteralSecrets(m)).toEqual([
      { path: "x-claude.settings.env.DB_PASSWORD", owner: "x:claude", reason: "key-name" },
      { path: "x-claude.settings.list[0].auth", owner: "x:claude", reason: "key-name" },
    ]);
  });
});

describe("secretPolicy", () => {
  const found = [
    { path: "mcp.gh.env.T", owner: "mcp:gh", reason: "key-name" as const },
    { path: "mcp.gh.args[0]", owner: "mcp:gh", reason: "token-pattern" as const },
    { path: "x-codex.env.S", owner: "x:codex", reason: "key-name" as const },
  ];

  it("local: one warning per path, one inactive entry per owner with the exact reason text", () => {
    const p = secretPolicy("local", found);
    expect(p.errors).toEqual([]);
    expect(p.warnings).toHaveLength(3);
    expect(p.warnings[0]).toContain("mcp.gh.env.T");
    expect(p.inactive).toEqual([
      { key: "mcp:gh", reason: "literal secret in mcp.gh.env.T, mcp.gh.args[0]; use ${ENV} or ${keychain:…}" },
      { key: "x:codex", reason: "literal secret in x-codex.env.S; use ${ENV} or ${keychain:…}" },
    ]);
  });

  it("remote: an error per path, no warnings, nothing inactive; nothing found means nothing", () => {
    const p = secretPolicy("remote", found);
    expect(p.errors).toHaveLength(3);
    expect(p.errors[2]).toContain("x-codex.env.S");
    expect(p.warnings).toEqual([]);
    expect(p.inactive).toEqual([]);
    expect(secretPolicy("local", [])).toEqual({ errors: [], warnings: [], inactive: [] });
  });
});

describe("redact", () => {
  it("replaces each found value with <redacted>, keeps the rest, and does not mutate its input", () => {
    const m = v2m({
      description: "d",
      mcp: { a: { command: "x", args: ["--token", "ghp_abcdefghijklmnopqrstuvwxyz0123"], env: { K: "v" } } },
      hooks: [{ event: "stop", command: "x sk-abcdefghijklmnopqrstu" }],
      "x-codex": { env: { SECRET: "s3" } },
    });
    const before = canonicalJson(m);
    const out = redact(m, findLiteralSecrets(m));
    expect(canonicalJson(m)).toBe(before);
    expect(out).not.toBe(m);
    expect(out.mcp.a).toEqual({ transport: "stdio", command: "x", args: ["--token", "<redacted>"], env: { K: "v" } });
    expect(out.hooks[0].command).toBe("<redacted>");
    expect(out.x.codex).toEqual({ env: { SECRET: "<redacted>" } });
    expect(out.description).toBe("d");
    expect(Object.getPrototypeOf(out.mcp)).toBeNull();
    expect("model" in out).toBe(false);
    expect(canonicalJson(out)).not.toMatch(/ghp_|sk-|s3/);
  });

  it("with nothing found returns an equal copy", () => {
    const m = v2m({ mcp: { a: { command: "x" } } });
    const out = redact(m, []);
    expect(out).not.toBe(m);
    expect(canonicalJson(out)).toBe(canonicalJson(m));
  });
});

describe("resolveSecretValue", () => {
  it("resolves env and keychain refs, passing the account", () => {
    const seen: [string, string | undefined][] = [];
    const r = {
      env: (n: string) => (n === "HOST" ? "h" : undefined),
      keychain: (s: string, a?: string) => {
        seen.push([s, a]);
        return "pw$&";
      },
    };
    expect(resolveSecretValue("https://${HOST}/?k=${keychain:svc/me}&j=${keychain:svc}", r)).toBe("https://h/?k=pw$&&j=pw$&");
    expect(seen).toEqual([["svc", "me"], ["svc", undefined]]);
    expect(resolveSecretValue("no refs", r)).toBe("no refs");
  });

  it("names every missing ref in a MissingSecretError", () => {
    const r = { env: () => undefined, keychain: () => undefined };
    try {
      resolveSecretValue("${A} ${keychain:svc/acct}", r);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MissingSecretError);
      expect((e as MissingSecretError).refs).toEqual(["${A}", "${keychain:svc/acct}"]);
    }
  });
});

describe("fix round 1: false positives and header literals", () => {
  it("a boolean flag named like a secret does not take the next flag or a shell operator as its value", () => {
    const m = v2m({
      mcp: {
        a: { command: "x", args: ["--no-auth", "--port", "3000"] },
        b: { command: "x", args: ["--disable-auth --port 3000"] },
      },
      hooks: [{ event: "stop", command: "gh auth login --with-token < ~/.tok" }, { event: "stop", command: "x --disable-auth --port 3000" }],
    });
    expect(findLiteralSecrets(m)).toEqual([]);
    expect(findLiteralSecrets(v2m({ hooks: [{ event: "stop", command: "x --no-auth --token abc" }] })).map((s) => s.path)).toEqual([
      "hooks[0].command",
    ]);
  });

  it("numbers are flagged only when the key's last word is a secret word", () => {
    const m = v2m({ "x-codex": { model_auto_compact_token_limit: 100000, tool_output_token_limit: 5, env: { DB_PASSWORD: 1 } } });
    expect(findLiteralSecrets(m).map((s) => s.path)).toEqual(["x-codex.env.DB_PASSWORD"]);
  });

  it("keys ending in ENV/VAR/FILE/PATH/METHOD/STORE/LIMIT, and env_key, are not secret keys", () => {
    const m = v2m({
      mcp: { a: { command: "x", env: { TOKEN_FILE: "/path", KEY_PATH: "/k" } } },
      "x-codex": {
        model_providers: { p: { env_key: "OPENAI_API_KEY" } },
        mcp_servers: { s: { bearer_token_env_var: "GH_TOKEN" } },
        preferred_auth_method: "chatgpt",
        mcp_oauth_credentials_store: "keyring",
        model_auto_compact_token_limit: "100",
      },
    });
    expect(findLiteralSecrets(m)).toEqual([]);
  });

  it("camelCase and run-together secret keys are secret keys", () => {
    const m = v2m({ "x-claude": { apiKey: "a", accessToken: "b", clientSecret: "c", apikey: "d", APIKEY: "e", authToken: "f", passwd: "g", APIKey: "h" } });
    expect(findLiteralSecrets(m).map((s) => [s.path, s.reason])).toEqual(
      ["apiKey", "accessToken", "clientSecret", "apikey", "APIKEY", "authToken", "passwd", "APIKey"].map((k) => [`x-claude.${k}`, "key-name"]),
    );
  });

  it("only a url that is exactly one ref skips the scheme check", () => {
    expect(parseMcpMap({ a: { type: "http", url: "${MCP_URL}" } }, "f").a.transport).toBe("http");
    expect(() => parseMcpMap({ a: { type: "http", url: "${HOST}/mcp" } }, "f")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseMcpMap({ a: { type: "ws", url: "${A}${B}" } }, "f")).toThrow(/ws:\/\/ or wss:\/\//);
  });

  it("header-form literals inside strings use the key-name rule; a ref header stays clean", () => {
    const m = v2m({
      mcp: { a: { command: "x", args: ["-H", "Authorization: Bearer abc"] } },
      hooks: [
        { event: "stop", command: "curl -H 'X-Api-Key: k1' h" },
        { event: "stop", command: "curl -H 'Authorization: Bearer ${T}' -H 'Content-Type: application/json' h" },
        { event: "stop", command: 'curl -H "Authorization: Basic ${keychain:svc}" h' },
      ],
    });
    expect(findLiteralSecrets(m).map((s) => [s.path, s.reason])).toEqual([
      ["mcp.a.args[1]", "key-name"],
      ["hooks[0].command", "key-name"],
    ]);
  });

  it("token pattern ignores ref names; a run-together query key is caught", () => {
    expect(findLiteralSecrets(v2m({ mcp: { a: { command: "x", env: { LOG: "${ghp_abcdefghijklmnopqrstuvwxyz0123}" } } } }))).toEqual([]);
    expect(findLiteralSecrets(v2m({ mcp: { a: { type: "http", url: "https://h/mcp?apikey=k3" } } }))).toEqual([
      { path: "mcp.a.url", owner: "mcp:a", reason: "key-name" },
    ]);
  });
});
