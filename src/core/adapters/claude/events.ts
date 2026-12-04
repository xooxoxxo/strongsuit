import type { PortableHookEvent } from "../../manifest/hooks.js";
import { versionRow } from "../versions.js";

/** Each portable hook event under the Claude event it compiles to. */
export const CLAUDE_EVENTS: Record<PortableHookEvent, string> = {
  session_start: "SessionStart",
  prompt_submit: "UserPromptSubmit",
  pre_tool_use: "PreToolUse",
  post_tool_use: "PostToolUse",
  stop: "Stop",
  session_end: "SessionEnd",
};

/**
 * Claude Code's native hook events, checked separately from the six portable
 * events (`PORTABLE_HOOK_EVENTS`).
 *
 * Copied from the lifecycle table of the Claude Code hooks reference,
 * https://code.claude.com/docs/en/hooks, read 2026-12-04 for Claude Code
 * 2.1.336, in the order the page lists them.
 */
export const CLAUDE_NATIVE_EVENTS: readonly string[] = [
  "SessionStart",
  "Setup",
  "UserPromptSubmit",
  "UserPromptExpansion",
  "PreSkillShellCommand",
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Notification",
  "MessageDisplay",
  "SubagentStart",
  "SubagentStop",
  "TaskCreated",
  "TaskCompleted",
  "Stop",
  "StopFailure",
  "TeammateIdle",
  "InstructionsLoaded",
  "ConfigChange",
  "CwdChanged",
  "DirectoryAdded",
  "FileChanged",
  "WorktreeCreate",
  "WorktreeRemove",
  "PreCompact",
  "PostCompact",
  "PreModelSwitch",
  "PostModelSwitch",
  "Elicitation",
  "ElicitationResult",
  "SessionEnd",
];

/** The Claude version the list was checked against: the `claude` row in versions.ts. */
export const CLAUDE_EVENTS_VERSION = versionRow("claude").version;
