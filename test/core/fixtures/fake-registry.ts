/**
 * A fake npm registry and PyPI index for the real resolver (`defaultResolver`
 * with `run`/`fetch`/`pathEnv`): no network, no npm, no uv. Tests change
 * `latest` and `deps` between calls to make a later install differ.
 *
 * - npm: `npm install` writes `node_modules/<name>/package.json` (the top
 *   level gets `bin: {<base>: "cli.js"}`) and a `package-lock.json` for the
 *   requested package plus `deps`. An exact request installs that version;
 *   anything else (`latest`, a range) installs `latest[name]`.
 * - pypi: `uv pip compile` writes `requirements.txt` the same way, `uv venv`
 *   links the venv python, `uv pip install` writes the top-level program.
 * - Every name@version has its own integrity (npm) or hash (pypi), and is
 *   published at `published[name@version]` (default: well past the cutoff).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type { Fetcher, Runner } from "../../../src/core/deps/resolve.js";
import { makeWritableRecursive } from "../../../src/core/publish.js";

export const OLD = "2020-01-01T00:00:00.000Z";

export interface FakeRegistry {
  /** What a non-exact request installs, per top-level name. */
  latest: Record<string, string>;
  /** Transitive packages every install adds: name → version. */
  deps: Record<string, string>;
  /** name@version → publish time; OLD when absent. */
  published: Record<string, string>;
  /** Every tool call: `[bin, ...args]`. */
  calls: string[][];
  run: Runner;
  fetch: Fetcher;
  /** A dir with an executable `python3`, for `pathEnv`. */
  pythonDir: string;
}

export const npmIntegrity = (id: string): string => `sha512-${createHash("sha512").update(id).digest("base64")}`;
const pypiHex = (id: string): string => createHash("sha256").update(id).digest("hex");

const EXACT = /^\d+(\.\d+)*$/;

/** Numeric dotted-version order. */
function cmp(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export function fakeRegistry(init: Partial<Pick<FakeRegistry, "latest" | "deps" | "published">> = {}): FakeRegistry {
  const pythonDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-py-")));
  fs.writeFileSync(path.join(pythonDir, "python3"), "#!/bin/sh\n");
  fs.chmodSync(path.join(pythonDir, "python3"), 0o755);
  onTestFinished(() => {
    makeWritableRecursive(pythonDir);
    fs.rmSync(pythonDir, { recursive: true, force: true });
  });

  const reg: FakeRegistry = {
    latest: { ...init.latest },
    deps: { ...init.deps },
    published: { ...init.published },
    calls: [],
    pythonDir,
    run: () => ({ status: 2, stdout: "", stderr: "" }),
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  };
  const timeOf = (name: string, version: string): string => reg.published[`${name}@${version}`] ?? OLD;
  /** Every version installed so far, per name: the packument lists them. */
  const known = new Map<string, Set<string>>();
  /**
   * The installed set for requested `name → spec`. A non-exact request takes
   * the highest version up to `latest[name]` published at or before `before`.
   */
  const installSet = (requested: Record<string, string>, before?: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [name, spec] of Object.entries(requested)) {
      let v: string | undefined = spec;
      if (!EXACT.test(spec)) {
        const top = reg.latest[name];
        if (top === undefined) throw new Error(`fake registry: no latest for ${name}`);
        const all = new Set([top, ...(known.get(name) ?? [])]);
        for (const id of Object.keys(reg.published)) if (id.startsWith(`${name}@`)) all.add(id.slice(name.length + 1));
        v = [...all]
          .filter((x) => cmp(x, top) <= 0 && (before === undefined || Date.parse(timeOf(name, x)) <= Date.parse(before)))
          .sort(cmp)
          .pop();
        if (v === undefined) return {};
      }
      out[name] = v;
    }
    const set = { ...reg.deps, ...out };
    for (const [n, v] of Object.entries(set)) known.set(n, (known.get(n) ?? new Set()).add(v));
    return set;
  };

  reg.run = (bin, args, opts) => {
    reg.calls.push([bin, ...args]);
    if (bin === "npm" && args[0] === "install") {
      const prefix = args[args.indexOf("--prefix") + 1];
      const root = JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8")) as { dependencies: Record<string, string> };
      const top = Object.keys(root.dependencies);
      const before = args.find((a) => a.startsWith("--before="))?.slice("--before=".length);
      const set = installSet(root.dependencies, before);
      if (Object.keys(set).length === 0) return { status: 1, stdout: "", stderr: "npm error code ETARGET" };
      const packages: Record<string, unknown> = { "": { dependencies: root.dependencies } };
      for (const [name, version] of Object.entries(set)) {
        const dir = path.join(prefix, "node_modules", name);
        fs.mkdirSync(dir, { recursive: true });
        const manifest: Record<string, unknown> = { name, version };
        if (top.includes(name)) {
          manifest.bin = { [name.split("/").pop()!]: "cli.js" };
          fs.writeFileSync(path.join(dir, "cli.js"), `#!/usr/bin/env node\n// ${name}@${version}\n`);
        }
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
        packages[`node_modules/${name}`] = { version, integrity: npmIntegrity(`${name}@${version}`) };
      }
      fs.writeFileSync(path.join(prefix, "package-lock.json"), JSON.stringify({ name: "x", lockfileVersion: 3, packages }));
      return { status: 0, stdout: "", stderr: "" };
    }
    if (bin === "uv") {
      const at = (p: string) => path.resolve(opts!.cwd!, p);
      if (args[0] === "pip" && args[1] === "compile") {
        const requested: Record<string, string> = {};
        for (const line of fs.readFileSync(at("requirements.in"), "utf8").split("\n")) {
          const m = /^([A-Za-z0-9._-]+)(?:\[[^\]]*\])?(?:==(.+)|(.*))$/.exec(line.trim());
          if (m) requested[m[1]] = m[2] ?? (m[3] || "latest");
        }
        const before = args.find((a) => a.startsWith("--exclude-newer="))?.slice("--exclude-newer=".length);
        const set = installSet(requested, before);
        if (Object.keys(set).length === 0) return { status: 1, stdout: "", stderr: "no solution" };
        const text = Object.entries(set)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([n, v]) => `${n}==${v} \\\n    --hash=sha256:${pypiHex(`${n}@${v}`)}\n`)
          .join("");
        fs.writeFileSync(at(args[args.indexOf("--output-file") + 1]), text);
        fs.writeFileSync(at("top.txt"), Object.keys(requested).join("\n"));
      } else if (args[0] === "venv") {
        const venv = at(args[1]);
        fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
        fs.symlinkSync(args[args.indexOf("--python") + 1], path.join(venv, "bin", "python"));
      } else if (args[0] === "pip" && args[1] === "install") {
        const venvBin = path.dirname(at(args[args.indexOf("--python") + 1]));
        for (const n of fs.readFileSync(at("top.txt"), "utf8").split("\n")) fs.writeFileSync(path.join(venvBin, n), "#!/bin/sh\n");
        fs.rmSync(at("top.txt"));
      } else {
        return { status: 2, stdout: "", stderr: "unexpected" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 2, stdout: "", stderr: "unexpected" };
  };

  reg.fetch = async (url) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const pypi = /^https:\/\/pypi\.org\/pypi\/([^/]+)\/([^/]+)\/json$/.exec(url);
    if (pypi) {
      const [, name, version] = pypi;
      return ok({ urls: [{ packagetype: "bdist_wheel", digests: { sha256: pypiHex(`${name}@${version}`) }, upload_time_iso_8601: timeOf(name, version) }] });
    }
    const name = decodeURIComponent(url.slice("https://registry.npmjs.org/".length));
    const versions = new Set<string>(known.get(name) ?? []);
    for (const id of Object.keys(reg.published)) if (id.startsWith(`${name}@`)) versions.add(id.slice(name.length + 1));
    const time: Record<string, string> = {};
    const docs: Record<string, unknown> = {};
    for (const v of versions) {
      time[v] = timeOf(name, v);
      docs[v] = { dist: { integrity: npmIntegrity(`${name}@${v}`) } };
    }
    return ok({ time, versions: docs });
  };
  return reg;
}
