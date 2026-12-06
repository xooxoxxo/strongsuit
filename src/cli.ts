import meow from "meow";
import chalk from "chalk";
import { runList } from "./commands/list.js";
import { runSets } from "./commands/sets.js";
import { runNew } from "./commands/new.js";
import { runTailor } from "./commands/tailor.js";
import { runShow } from "./commands/show.js";
import { runAdopt } from "./commands/adopt.js";
import { runStatus } from "./commands/status.js";
import { runUse } from "./commands/use.js";
import { runUp, runOff } from "./commands/up.js";
import { runEnable, runDisable } from "./commands/toggle.js";
import { runInit } from "./commands/init.js";
import { runImport } from "./commands/add-remove.js";
import { runCompletion } from "./commands/completion.js";
import { runMigrate } from "./commands/migrate.js";
import { runRestore } from "./commands/restore.js";
import { runInstall } from "./commands/install.js";
import { runSync } from "./commands/sync.js";
import { cmdResume, cmdRun, type ResumeFlags } from "./commands/core/run.js";
import { cmdReview } from "./commands/core/review.js";
import { cmdNew } from "./commands/core/new.js";
import { cmdShow } from "./commands/core/show.js";
import { cmdStatus } from "./commands/core/status.js";
import { cmdList } from "./commands/core/list.js";
import { cmdImport, FILE_KINDS, isFileKind } from "./commands/core/import.js";
import { err, EXIT, message, out } from "./commands/core/format.js";
import type { Scope } from "./activate.js";

export { EXIT };

function splitList(value: string | undefined): string[] | undefined {
  return value
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

class MissingArgError extends Error {}

function requireArg(value: string | undefined, label: string): asserts value is string {
  if (!value) throw new MissingArgError(`Missing required argument: ${label}`);
}

const HELP = `
  ${chalk.bold("Usage")}
    $ suit <command> [args] [--project]

  ${chalk.bold("Suits")}
    new <suit> [--skills a,b]   Create a suit (a skill only in ~/.claude/skills is copied into the library)
    import <path> [--as name] [--kind k]   Copy a skill dir (or a commands/agents/rules .md) into the library
    show <suit> [--json]        Components, review state, pins and what was left out
    list [--json]               Every suit with its origin and review state
    status [--json]             The sessions 'suit run' started in this directory

  ${chalk.bold("The closet")} — what you own
    install <source> [--yes]    Fetch a remote suit (owner/repo[@ref], URL, dir) through quarantine + review
    adopt [--to <suit>]         Library skills that arrived via other installers (marketplace, npx skills)
    sets                        Show defined suits and which one (if any) is active

  ${chalk.bold("Wear globally")} — your default outfit, every new session
    up <suit>                   Atomically activate all entries in a suit manifest
    off                         Deactivate all managed entries
    sync <suit>                 Re-fetch an installed suit; changed components blocked until re-reviewed
    enable/disable <skill>      One-off toggle without changing any suit

  ${chalk.bold("Wear for one session")} — one meeting, nothing global changes
    run <suit> [-- <args>]      Launch one Claude session wearing the suit (reviews what changed first)
    resume [session-id]         Resume a suit-launched conversation in the suit it was born with
    review <suit>               Review a suit's changes and approve or refuse them

  ${chalk.bold("Safety")}
    init                        One-time: adopt existing skills into the library (backup taken first)
    restore                     Put the active skills dir back to its pre-init state
    migrate                     Relocate a legacy skillsets/agentsuit root to strongsuit
    completion <shell>          Print shell completion (bash or zsh)

  ${chalk.bold("Legacy")} (work on ~/.claude/strongsuit)
    tailor <suit> [flags]       Edit a legacy suit: interactive picker, or --skills a,b / --add x --remove y
    legacy-show <suit>          Legacy manifest: every component, active state, dangling entries flagged
    legacy-status [--short]     Worn suit, this folder's .suitrc, attention items
    legacy-list                 Every skill in the legacy library and whether it's active
    legacy-import <path> [--as name]   Copy a skill folder into the legacy library
    use <set> = up    ·    add/remove <set> <skill> = tailor --add/--remove

  ${chalk.bold("Flags")}
    --project     Legacy commands: operate on ./.claude/* instead of ~/.claude/*
    --skills a,b,c            new: the suit's skills; tailor: replace the skill list (validated, no prompt)
    --add a,b / --remove c    tailor: merge changes into the skill list
    --as <name>               import: the name in the library
    --kind <kind>             import: skills (default), commands, agents or rules
    --yes                     Approve reviewed remote components except code-executing ones
    --approve-code-execution  Also approve hooks and other code-executing components
    --continue                run: resume the latest suit-launched session here
    --no-input                run/resume/review: never ask; what needs you waits
    --strict                  run: a convenience warning is an error
    --allow-degraded-security <digest>   run: launch with exactly these security losses
    --allow-untested          run: launch on an untested claude version
    --update                  review: re-resolve floating packages
    --allow-young-deps        review: accept packages younger than 5 days
    --json                    review/show/list/status: print one JSON document

  ${chalk.bold("Examples")}
    $ suit init
    $ suit new coding --skills docx,pptx
    $ suit up coding                  # default outfit
    $ suit run writing -- -p "draft"  # one session only
    $ suit review coding
  `;

/**
 * The CLI (plan Task 14). `src/bin.ts` runs it; tests call it in-process.
 * Everything after a literal `--` is passed through verbatim to claude
 * (`suit run`, `suit resume`) and hidden from meow so its flags are not
 * parsed as ours. Returns the exit code; never exits the process.
 */
export async function main(argv: string[]): Promise<number> {
  const ddIndex = argv.indexOf("--");
  const passthrough = ddIndex === -1 ? [] : argv.slice(ddIndex + 1);
  const ownArgv = ddIndex === -1 ? argv : argv.slice(0, ddIndex);

  const cli = meow(
    HELP,
    {
      importMeta: import.meta,
      argv: ownArgv,
      autoHelp: false,
      autoVersion: false,
      flags: {
        help: { type: "boolean", default: false },
        version: { type: "boolean", default: false },
        input: { type: "boolean", default: true },
        strict: { type: "boolean", default: false },
        allowDegradedSecurity: { type: "string" },
        allowUntested: { type: "boolean", default: false },
        update: { type: "boolean", default: false },
        allowYoungDeps: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        project: { type: "boolean", default: false },
        as: { type: "string" },
        kind: { type: "string" },
        yes: { type: "boolean", default: false },
        approveCodeExecution: { type: "boolean", default: false },
        continue: { type: "boolean", default: false },
        skills: { type: "string" },
        add: { type: "string" },
        remove: { type: "string" },
        to: { type: "string" },
        short: { type: "boolean", default: false },
      },
    }
  );

  const scope: Scope = cli.flags.project ? "project" : "user";
  const [command, ...args] = cli.input;

  if (cli.flags.version) {
    out(cli.pkg.version ?? "");
    return EXIT.ok;
  }
  if (cli.flags.help) {
    out(cli.help);
    return EXIT.ok;
  }
  const noInput = !cli.flags.input;
  // run and resume take the same launch flags (ruling R42): the blocked hint names them.
  const launchFlags: ResumeFlags = { noInput, strict: cli.flags.strict, allowUntested: cli.flags.allowUntested };
  if (cli.flags.allowDegradedSecurity !== undefined) launchFlags.allowDegradedSecurity = cli.flags.allowDegradedSecurity;

  try {
    switch (command) {
      case "migrate":
        runMigrate();
        break;
      case "init":
        runInit(scope);
        break;
      case "restore":
        runRestore(scope);
        break;
      case "list":
        return await cmdList({ json: cli.flags.json });
      case "legacy-list":
        runList(scope);
        break;
      case "sets":
        runSets(scope);
        break;
      case "adopt":
        await runAdopt(scope, { to: cli.flags.to });
        break;
      case "status":
        if (cli.flags.short) {
          err("--short moved: suit legacy-status --short");
          return EXIT.usage;
        }
        return await cmdStatus({ json: cli.flags.json });
      case "legacy-status":
        runStatus(scope, { short: cli.flags.short });
        break;
      case "show":
        requireArg(args[0], "suit name");
        return await cmdShow(args[0], { json: cli.flags.json });
      case "legacy-show":
        requireArg(args[0], "suit name");
        runShow(args[0], scope);
        break;
      case "new": {
        requireArg(args[0], "suit name");
        const skills = splitList(cli.flags.skills);
        return await cmdNew(args[0], skills === undefined ? {} : { skills });
      }
      case "tailor":
        requireArg(args[0], "suit name");
        await runTailor(args[0], {
          skills: splitList(cli.flags.skills),
          add: splitList(cli.flags.add) ?? [],
          remove: splitList(cli.flags.remove) ?? [],
        });
        break;
      case "install":
        requireArg(args[0], "source");
        await runInstall(args[0], scope, {
          as: cli.flags.as,
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
        });
        break;
      case "sync":
        requireArg(args[0], "suit name");
        await runSync(args[0], scope, {
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
        });
        break;
      case "run":
        return await cmdRun(args[0], passthrough, { ...launchFlags, continue: cli.flags.continue });
      case "resume":
        return await cmdResume(args[0], passthrough, launchFlags);
      case "review":
        if (args[0] === undefined) {
          err("name a suit: suit review <suit>");
          return EXIT.usage;
        }
        return await cmdReview(args[0], {
          update: cli.flags.update,
          yes: cli.flags.yes,
          allowYoungDeps: cli.flags.allowYoungDeps,
          noInput,
          json: cli.flags.json,
        });
      case "up":
        requireArg(args[0], "suit name");
        await runUp(args[0], scope, {
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
        });
        break;
      case "use":
        // Backward compat: 'use' is an alias for 'up'
        requireArg(args[0], "set/suit name");
        await runUp(args[0], scope, {
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
        });
        break;
      case "off":
        await runOff(scope);
        break;
      case "enable":
        requireArg(args[0], "skill name");
        runEnable(args[0], scope);
        break;
      case "disable":
        requireArg(args[0], "skill name");
        runDisable(args[0], scope);
        break;
      case "add":
        requireArg(args[0], "suit name");
        requireArg(args[1], "skill name");
        await runTailor(args[0], { add: [args[1]] });
        break;
      case "remove":
        requireArg(args[0], "suit name");
        requireArg(args[1], "skill name");
        await runTailor(args[0], { remove: [args[1]] });
        break;
      case "import": {
        requireArg(args[0], "path");
        const kind = cli.flags.kind ?? "skills";
        if (!isFileKind(kind)) {
          err(`--kind must be one of ${FILE_KINDS.join(", ")}`);
          return EXIT.usage;
        }
        return cmdImport(args[0], cli.flags.as === undefined ? { kind } : { as: cli.flags.as, kind });
      }
      case "legacy-import":
        requireArg(args[0], "path");
        runImport(args[0], cli.flags.as);
        break;
      case "completion":
        requireArg(args[0], "shell");
        return runCompletion(args[0], args[1]);
      default:
        out(cli.help);
        return command === undefined ? EXIT.ok : EXIT.usage;
    }
  } catch (e) {
    err(chalk.red(message(e)));
    return e instanceof MissingArgError ? EXIT.usage : EXIT.error;
  }
  return typeof process.exitCode === "number" ? process.exitCode : EXIT.ok;
}
