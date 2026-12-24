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
import { cmdSessions } from "./commands/core/sessions.js";
import { cmdEdit } from "./commands/core/edit.js";
import { cmdDelete, cmdRename } from "./commands/core/rename-delete.js";
import { cmdLibrary } from "./commands/core/library.js";
import { cmdLibraryRemove } from "./commands/core/library-remove.js";
import { cmdInfo } from "./commands/core/info.js";
import { cmdNote } from "./commands/core/note.js";
import { cmdDescribe } from "./commands/core/describe.js";
import { cmdList } from "./commands/core/list.js";
import { cmdUsage } from "./commands/core/usage.js";
import { cmdImport, FILE_KINDS, isFileKind } from "./commands/core/import.js";
import { cmdPrune } from "./commands/core/prune.js";
import { cmdMigrate } from "./commands/core/migrate.js";
import { err, EXIT, message, out } from "./commands/core/format.js";
import { escapeText } from "./core/review/plan.js";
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
    $ suit <command> [args] [flags]

  ${chalk.bold("Suits")}
    new <suit> [--skills a,b] [--json]   Create a suit (a skill only in ~/.claude/skills is copied into the library)
    rename <from> <to> [--json]   Rename a suit; refused when another suit extends it
    delete <suit> [--json]      Remove a suit, keeping its MCP servers in the library; refused when another suit extends it
    import <path> [--as name] [--kind k]   Copy a skill dir (or a commands/agents/rules .md) into the library
    show <suit> [--json]        Components, review state, pins and what was left out
    list [--json]               Every suit with its origin and review state
    library [--json]            Every library item, skills only in ~/.claude/skills, and MCP servers, with the suits naming them
    library remove <kind:name> [--json]   Delete from the library; refused while a suit has it
    info <kind:name> [--json]   One item: files, main text, suits and notes; never a server's env or header values
    note <kind:name> [--json]   Set your note on an item from stdin; empty removes it
    describe <suit> [--json]    Set a suit's description from stdin; empty removes it
    edit <suit> [--add kind:name]... [--remove kind:name]... [--from suit] [--copy name] [--json]   Add or remove skills, commands, agents, rules or mcp servers
    status [--json]             The sessions 'suit run' started in this directory
    usage [--refresh] [--json]  How often skills, commands, agents and MCP servers were used (Claude Code logs)
    sessions [--suit <s>] [--json]   Every launched session, newest first, and whether it is running
    review <suit> [--plan]      Review a suit's changes and approve or refuse them (--plan: only list them, as JSON)
    review <suit> --answer --json   Review with an app's yes/no answers to that list, read from stdin
    run <suit> [harness] [-- <args>]   Launch one session wearing the suit (claude by default, or codex; reviews what changed first)
    resume [session-id]         Resume a suit-launched conversation in the suit it was born with
    prune [--dry-run]           Remove cached builds and package copies nothing needs any more
    migrate [--dry-run]         Copy the legacy suits, library and claudemd fragments here (~/.claude is untouched)
    completion <shell>          Print shell completion (bash or zsh)

  ${chalk.bold("Legacy (work on ~/.claude/strongsuit and ~/.claude)")}
    init                        One-time: adopt existing skills into the library (backup taken first)
    restore                     Put the active skills dir back to its pre-init state
    legacy-migrate              Relocate a legacy skillsets/agentsuit root to strongsuit
    install <source> [--yes]    Fetch a remote suit (owner/repo[@ref], URL, dir) through quarantine + review
    sync <suit>                 Re-fetch an installed suit; changed components blocked until re-reviewed
    adopt [--to <suit>]         Library skills that arrived via other installers (marketplace, npx skills)
    sets                        Show defined suits and which one (if any) is active
    tailor <suit> [flags]       Edit a legacy suit: interactive picker, or --skills a,b / --add x --remove y
    up <suit>                   Atomically activate all entries in a suit manifest, globally
    off                         Deactivate all managed entries
    enable/disable <skill>      One-off toggle without changing any suit
    legacy-show <suit>          Legacy manifest: every component, active state, dangling entries flagged
    legacy-status [--short]     Worn suit, this folder's .suitrc, attention items
    legacy-list                 Every skill in the legacy library and whether it's active
    legacy-import <path> [--as name]   Copy a skill folder into the legacy library
    use <set> = up    ·    add/remove <set> <skill> = tailor --add/--remove

  ${chalk.bold("Flags")}
    --json                    review/show/list/library/info/edit/note/describe/new/rename/delete/status/sessions/usage: print one JSON document
    --refresh                 usage: read what is new in the session logs first
    --no-input                Never ask: what needs an answer waits (run/resume/review) or fails
    --dry-run                 prune: list what would go, remove nothing; migrate: print the plan, write nothing
    --skills a,b,c            new: the suit's skills; tailor: replace the skill list (validated, no prompt)
    --as <name>               import: the name in the library
    --suit <suit>             sessions: only those wearing this suit
    --kind <kind>             import: skills (default), commands, agents or rules
    --continue                run: resume the latest suit-launched session here
    --strict                  run: a convenience warning is an error
    --allow-degraded-security <digest>   run: launch with exactly these security losses
    --allow-untested          run: launch on an untested claude version
    --update                  review: re-resolve floating packages
    --allow-young-deps        review: accept packages younger than 5 days
    --yes                     Approve reviewed components except code-executing ones
    --approve-code-execution  Legacy: also approve hooks and other code-executing components
    --add a,b / --remove c    tailor: merge changes into the skill list; edit: repeat the flag, one kind:name each
    --from <suit>             edit: the suit an --add mcp:<name> copies the server from (default: the library)
    --copy <name>             edit: the library copy an --add mcp:<name> takes (<name>-from-<suit>)
    --project                 Legacy: operate on ./.claude/* instead of ~/.claude/*

  ${chalk.bold("Examples")}
    $ suit new coding --skills docx,pptx
    $ suit review coding
    $ suit run coding -- -p "draft"   # one session wears the suit
    $ suit prune --dry-run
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
        plan: { type: "boolean", default: false },
        answer: { type: "boolean", default: false },
        project: { type: "boolean", default: false },
        as: { type: "string" },
        suit: { type: "string" },
        kind: { type: "string" },
        yes: { type: "boolean", default: false },
        approveCodeExecution: { type: "boolean", default: false },
        continue: { type: "boolean", default: false },
        skills: { type: "string" },
        add: { type: "string", isMultiple: true },
        remove: { type: "string", isMultiple: true },
        from: { type: "string" },
        copy: { type: "string" },
        to: { type: "string" },
        short: { type: "boolean", default: false },
        dryRun: { type: "boolean", default: false },
        refresh: { type: "boolean", default: false },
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
  // Legacy commands ask through inquirer when stdin is a terminal; --no-input turns that off.
  const legacyInput = noInput ? { interactive: false } : {};
  // Legacy commands report failure through process.exitCode: start clean, and
  // hand the code back (bin.ts sets it) rather than leave it set in this process.
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  let legacyCode: typeof process.exitCode;

  try {
    switch (command) {
      case "migrate":
        return cmdMigrate({ dryRun: cli.flags.dryRun });
      case "legacy-migrate":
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
      case "library":
        if (args[0] === undefined) return await cmdLibrary({ json: cli.flags.json });
        if (args[0] !== "remove") {
          err(`unknown command 'library ${escapeText(args[0])}'; see 'suit --help'`);
          return EXIT.usage;
        }
        requireArg(args[1], "kind:name");
        return await cmdLibraryRemove(args[1], { json: cli.flags.json, extra: args.slice(2) });
      case "info":
        requireArg(args[0], "kind:name");
        return await cmdInfo(args[0], { json: cli.flags.json });
      case "note":
        requireArg(args[0], "kind:name");
        return await cmdNote(args[0], { json: cli.flags.json });
      case "describe":
        requireArg(args[0], "suit name");
        return await cmdDescribe(args[0], { json: cli.flags.json });
      case "edit":
        requireArg(args[0], "suit name");
        return await cmdEdit(args[0], {
          add: cli.flags.add ?? [],
          remove: cli.flags.remove ?? [],
          ...(cli.flags.from === undefined ? {} : { from: cli.flags.from }),
          ...(cli.flags.copy === undefined ? {} : { copy: cli.flags.copy }),
          json: cli.flags.json,
        });
      case "prune":
        return cmdPrune({ dryRun: cli.flags.dryRun });
      case "usage":
        return await cmdUsage({ refresh: cli.flags.refresh, json: cli.flags.json });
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
      case "sessions":
        return await cmdSessions({ json: cli.flags.json, ...(cli.flags.suit === undefined ? {} : { suit: cli.flags.suit }) });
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
        return await cmdNew(args[0], { ...(skills === undefined ? {} : { skills }), json: cli.flags.json });
      }
      case "rename":
        requireArg(args[0], "suit name");
        requireArg(args[1], "new suit name");
        return await cmdRename(args[0], args[1], { json: cli.flags.json });
      case "delete":
        requireArg(args[0], "suit name");
        return await cmdDelete(args[0], { json: cli.flags.json });
      case "tailor":
        requireArg(args[0], "suit name");
        await runTailor(args[0], {
          skills: splitList(cli.flags.skills),
          add: splitList(cli.flags.add?.join(",")) ?? [],
          remove: splitList(cli.flags.remove?.join(",")) ?? [],
          ...legacyInput,
        });
        break;
      case "install":
        requireArg(args[0], "source");
        await runInstall(args[0], scope, {
          as: cli.flags.as,
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
          ...legacyInput,
        });
        break;
      case "sync":
        requireArg(args[0], "suit name");
        await runSync(args[0], scope, {
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
          ...legacyInput,
        });
        break;
      case "run":
        return await cmdRun(args[0], args[1], passthrough, { ...launchFlags, continue: cli.flags.continue });
      case "resume":
        return await cmdResume(args[0], passthrough, launchFlags);
      case "review":
        return await cmdReview(args[0], {
          plan: cli.flags.plan,
          answer: cli.flags.answer,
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
          ...legacyInput,
        });
        break;
      case "use":
        // Backward compat: 'use' is an alias for 'up'
        requireArg(args[0], "set/suit name");
        await runUp(args[0], scope, {
          yes: cli.flags.yes,
          approveCodeExecution: cli.flags.approveCodeExecution,
          ...legacyInput,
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
      case undefined:
        out(cli.help);
        return EXIT.ok;
      default:
        err(`unknown command '${escapeText(command)}'; see 'suit --help'`);
        return EXIT.usage;
    }
  } catch (e) {
    // Each line escaped; a legacy command's own line breaks stay.
    err(chalk.red(message(e).split("\n").map(escapeText).join("\n")));
    return e instanceof MissingArgError ? EXIT.usage : EXIT.error;
  } finally {
    legacyCode = process.exitCode;
    process.exitCode = priorExitCode;
  }
  return typeof legacyCode === "number" ? legacyCode : EXIT.ok;
}
