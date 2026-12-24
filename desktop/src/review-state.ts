/**
 * Where a review stands. The rule here: nothing is approved unseen or
 * unanswered. No DOM.
 */

import { plain } from "./markdown";

/** `src/core/review/plan-json.ts`. */
export interface PlanEntry {
  key: string;
  type: "file" | "mcp" | "hook" | "xhook" | "x" | "permissions" | "settings" | "manifest";
  change: "new" | "changed" | "removed";
  risk: string;
  reason: string;
  text: string;
  previousText?: string;
  /** False: a no ends the review. */
  optional: boolean;
  refusedBefore?: true;
  leftOutBefore?: true;
  hasScripts?: true;
}

export interface Reason {
  key: string;
  reason: string;
}

export interface ReviewPlanJson {
  state: "ok";
  suit: string;
  origin: string;
  fingerprint: string;
  parentsFirst: string[];
  waiting: PlanEntry[];
  automatic: PlanEntry[];
  blockers: Reason[];
  leftOut: Reason[];
  warnings: string[];
}

export interface Ready {
  name: "ready" | "sending";
  plan: ReviewPlanJson;
  /** By key. An entry that is not in it is not answered. */
  answers: Map<string, boolean>;
  /** The entry whose text is on screen. */
  selected: string | undefined;
}

export type Phase =
  | { name: "planning"; progress?: { read: number; total: number } }
  | Ready
  | { name: "done"; plan: ReviewPlanJson; approved: PlanEntry[]; automatic: PlanEntry[]; leftOut: Reason[]; warnings: string[] }
  | { name: "refused"; plan: ReviewPlanJson; reasons: Reason[] }
  | { name: "declined"; plan: ReviewPlanJson; key: string }
  | { name: "error"; message: string };

const FIRST = new Set<PlanEntry["type"]>(["mcp", "hook", "xhook", "permissions"]);

export interface EntryGroup {
  title: string;
  entries: PlanEntry[];
}

/** The plan's entries in the order they are listed. */
export function groups(plan: ReviewPlanJson): EntryGroup[] {
  return [
    { title: "MCP servers, hooks and permissions", entries: plan.waiting.filter((e) => FIRST.has(e.type)) },
    { title: "Other changes", entries: plan.waiting.filter((e) => !FIRST.has(e.type)) },
    { title: "Approved automatically", entries: plan.automatic },
  ].filter((g) => g.entries.length > 0);
}

const FILE_WORDS: Record<string, string> = { skills: "Skill", commands: "Command", agents: "Agent", rules: "Rule" };

/** What an entry is called. Its key is untrusted: the name comes back spelled out. */
export function describeEntry(e: PlanEntry): { word: string; name: string } {
  const at = e.key.indexOf(":");
  const kind = e.key.slice(0, Math.max(at, 0));
  const name = plain(e.key.slice(at + 1));
  switch (e.type) {
    case "file":
      return { word: FILE_WORDS[kind] ?? "Item", name: kind === "commands" ? `/${name}` : name };
    case "mcp":
      return { word: "MCP server", name };
    case "hook":
      return { word: "Hook", name };
    case "xhook":
      return { word: "Native hook", name };
    case "x":
      return { word: "Settings for one tool", name };
    case "permissions":
      return { word: "Permissions", name: "Permissions" };
    case "settings":
      return { word: "Settings", name: "Session settings" };
    default:
      return { word: "Suit", name: "Extends and model" };
  }
}

type AnswerDoc =
  | { state: "updated" | "current"; approved?: string[]; inactive?: Reason[]; warnings?: string[] }
  | { state: "changed"; message?: string }
  | { state: "refused"; refused?: string[]; reasons?: Reason[] };

const messageIn = (value: unknown): string => {
  const { message } = (value ?? {}) as { message?: unknown };
  return typeof message === "string" ? message : "suit answered in a way this app does not know.";
};

export class ReviewState {
  /** The suit being planned or shown: `target`, or a suit it extends. */
  suit: string;
  phase: Phase = { name: "planning" };
  /** Why the plan is being read again. */
  notice: string | undefined;
  /** An answer is for the plan asked for last, or for nothing. */
  private token = 0;
  private closed = false;
  /** Suits it extends that have had their review. */
  private readonly reviewed = new Set<string>();

  constructor(readonly target: string) {
    this.suit = target;
  }

  get ready(): Ready | undefined {
    return this.phase.name === "ready" || this.phase.name === "sending" ? this.phase : undefined;
  }

  /** The answers are on their way: nothing here can change. */
  get busy(): boolean {
    return this.phase.name === "sending";
  }

  get blocked(): boolean {
    return (this.ready?.plan.blockers.length ?? 0) > 0;
  }

  /** A new plan is asked for. Its answer is taken only with this token. */
  begin(): number {
    this.phase = { name: "planning" };
    return ++this.token;
  }

  /** Whether an answer with this token still counts. */
  wants(token: number): boolean {
    return !this.closed && token === this.token && this.phase.name === "planning";
  }

  progress(token: number, read: number, total: number): void {
    if (this.wants(token)) this.phase = { name: "planning", progress: { read, total } };
  }

  /** `plan`: a suit it extends comes first, so ask for that one's plan now. */
  planned(token: number, value: unknown): "shown" | "plan" | "ignored" {
    if (!this.wants(token)) return "ignored";
    const plan = value as ReviewPlanJson;
    if (plan?.state !== "ok") {
      this.phase = { name: "error", message: messageIn(value) };
      return "shown";
    }
    const parent = plan.parentsFirst.find((p) => p !== this.suit && p !== this.target && !this.reviewed.has(p));
    if (parent !== undefined) {
      this.suit = parent;
      this.phase = { name: "planning" };
      return "plan";
    }
    const selected = groups(plan)[0]?.entries[0]?.key;
    this.phase = { name: "ready", plan, answers: new Map(), selected };
    return "shown";
  }

  failed(token: number, message: string): void {
    if (this.wants(token)) this.phase = { name: "error", message };
  }

  select(key: string): void {
    const at = this.phase;
    if (at.name !== "ready") return;
    if ([...at.plan.waiting, ...at.plan.automatic].some((e) => e.key === key)) at.selected = key;
  }

  /** An answer for the entry on screen. A no that can't be a leaving out ends the review. */
  answer(key: string, yes: boolean): void {
    const at = this.phase;
    if (at.name !== "ready" || this.blocked || at.selected !== key) return;
    const entry = at.plan.waiting.find((e) => e.key === key);
    if (entry === undefined) return;
    if (!yes && !entry.optional) this.phase = { name: "declined", plan: at.plan, key };
    else at.answers.set(key, yes);
  }

  /** Waiting entries with no answer. */
  remaining(): number {
    const at = this.ready;
    return at === undefined ? 0 : at.plan.waiting.filter((e) => !at.answers.has(e.key)).length;
  }

  canFinish(): boolean {
    return this.phase.name === "ready" && !this.blocked && this.remaining() === 0;
  }

  /** What to send, once. */
  finish(): { suit: string; input: string } | undefined {
    const at = this.phase;
    if (at.name !== "ready" || !this.canFinish()) return undefined;
    const answers = Object.fromEntries(at.plan.waiting.map((e) => [e.key, at.answers.get(e.key) === true]));
    this.notice = undefined;
    this.phase = { ...at, name: "sending" };
    return { suit: this.suit, input: JSON.stringify({ fingerprint: at.plan.fingerprint, answers }) };
  }

  /** `plan`: what is there changed, so it is read again, with no answer kept. */
  answered(value: unknown): "shown" | "plan" | "ignored" {
    const at = this.phase;
    if (this.closed || at.name !== "sending") return "ignored";
    const doc = value as AnswerDoc;
    const { plan } = at;
    if (doc?.state === "changed") {
      const why = doc.message === undefined ? "" : ` (${doc.message})`;
      this.notice = `What was listed has changed, so it is read again and your answers were dropped.${why}`;
      this.phase = { name: "planning" };
      return "plan";
    }
    if (doc?.state === "refused") {
      this.phase = { name: "refused", plan, reasons: doc.reasons ?? (doc.refused ?? []).map((key) => ({ key, reason: "" })) };
    } else if (doc?.state === "updated" || doc?.state === "current") {
      const leftOut = doc.inactive ?? [];
      const out = new Set(leftOut.map((i) => i.key));
      const yes = new Set(doc.approved ?? []);
      this.phase = {
        name: "done",
        plan,
        approved: plan.waiting.filter((e) => yes.has(e.key) && !out.has(e.key)),
        automatic: plan.automatic.filter((e) => !out.has(e.key)),
        leftOut,
        warnings: doc.warnings ?? [],
      };
    } else this.phase = { name: "error", message: messageIn(value) };
    return "shown";
  }

  sendFailed(message: string): void {
    if (!this.closed && this.phase.name === "sending") this.phase = { name: "error", message };
  }

  /** The suit to go on with once this one, which `target` extends, is done. */
  get upcoming(): string | undefined {
    return this.phase.name === "done" && this.suit !== this.target ? this.target : undefined;
  }

  /** On to `target` again, which may name the next suit to do first. */
  next(): boolean {
    if (this.upcoming === undefined) return false;
    this.reviewed.add(this.suit);
    this.suit = this.target;
    this.notice = undefined;
    this.phase = { name: "planning" };
    return true;
  }

  /** `false` while the answers are on their way: the screen stays. */
  close(): boolean {
    if (this.busy) return false;
    this.closed = true;
    return true;
  }
}
