/**
 * The usage numbers: what is saved, and the one refresh that may be running.
 * Nothing here waits in line with the writes, and what is shown never waits for
 * the refresh: `busy` can stay on after a killed one, and `updatedAt` stays
 * when there was nothing new.
 */

import { type JobDone, type JobProgress } from "./api";

export type UsageKind = "skills" | "commands" | "agents" | "mcp";

export interface UsageItem {
  kind: UsageKind;
  name: string;
  uses: number;
  usesInSuits: number;
  /** YYYY-MM-DD, local. */
  lastUsed: string;
  /** Skills and MCP servers only. */
  outputTokens?: number;
  /** The last 30 days with a use, which need not be the last 30 days. */
  days: [string, number][];
}

/** `suit usage --json`, as far as the app reads it. */
export interface UsageJson {
  state: "ok";
  updatedAt: string | null;
  busy: boolean;
  logs: { read: number; total: number };
  items: UsageItem[];
}

/** What there is to show about one item. */
export interface UsageNow {
  item: UsageItem | undefined;
  /** The logs have been read at some time: no `item` means no use. */
  counted: boolean;
  /** What to say about the count itself: ours runs or failed, or another one runs. */
  counting: string | undefined;
}

export interface UsageDeps {
  /** `suit usage`: what is saved. */
  saved(): Promise<unknown>;
  /** Starts `usage --refresh` and gives the job's id. */
  start(): Promise<number>;
  /** `onJobProgress`, called before `done`. */
  progress(id: number, run: (event: JobProgress) => void): void;
  done(id: number, run: (event: JobDone) => void): void;
  changed(): void;
  now(): number;
}

const AGAIN_MS = 10 * 60_000;

export class Usage {
  private data: UsageJson | undefined;
  private refreshed = false;
  private running: string | undefined;
  /** Our last refresh failed, or did not start. */
  private failed = false;
  /** The last answer said that another count holds the lock. */
  private busy = false;
  private started: number | undefined;

  constructor(private readonly deps: UsageDeps) {}

  /** Once, when there is a grid to look at. */
  begin(): void {
    if (this.started !== undefined) return;
    this.started = this.deps.now();
    void this.read().then(() => this.refresh());
  }

  /** The window has the focus again. */
  focus(): void {
    if (this.started !== undefined && this.deps.now() - this.started >= AGAIN_MS) void this.refresh();
  }

  of(kind: string, name: string): UsageNow {
    const item = this.data?.items.find((i) => i.kind === kind && i.name === name);
    const counted = this.refreshed || (this.data !== undefined && (this.data.updatedAt !== null || this.data.items.length > 0));
    const said = this.failed ? "Could not count" : this.busy ? "Another count is running" : undefined;
    return { item, counted, counting: this.running ?? said };
  }

  private async read(): Promise<void> {
    try {
      this.take(await this.deps.saved());
    } catch {
      // What is held stays.
    }
  }

  private take(answer: unknown): void {
    const usage = answer as UsageJson | undefined;
    if (usage?.state !== "ok") return;
    this.data = usage;
    this.busy = usage.busy;
    this.deps.changed();
  }

  private async refresh(): Promise<void> {
    if (this.running !== undefined) return;
    this.started = this.deps.now();
    this.running = "Still counting…";
    this.deps.changed();
    try {
      const id = await this.deps.start();
      this.deps.progress(id, ({ read, total }) => {
        if (total === 0) return;
        const n = (x: number) => x.toLocaleString("en-US");
        this.running = `Still counting… ${n(read)} of ${n(total)} logs`;
        this.deps.changed();
      });
      this.deps.done(id, ({ value }) => {
        this.running = undefined;
        const usage = value as UsageJson | undefined;
        this.failed = usage?.state !== "ok";
        if (usage?.state === "ok") {
          this.refreshed ||= !usage.busy;
          this.take(usage);
        } else {
          this.deps.changed();
          void this.read();
        }
      });
    } catch {
      this.running = undefined;
      this.failed = true;
      this.deps.changed();
    }
  }
}

const dayOf = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The uses on each of the last 30 days, today last. */
export function trend(days: [string, number][], today: Date): number[] {
  const uses = new Map(days);
  return Array.from({ length: 30 }, (_, i) => uses.get(dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29 + i))) ?? 0);
}

export function lastUsed(day: string, today: Date): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const then = new Date(year, month - 1, date);
  // Rounded: a day with a clock change is not 24 hours.
  const ago = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - then.getTime()) / 86_400_000);
  if (ago <= 0) return "Today";
  if (ago === 1) return "Yesterday";
  if (ago <= 30) return `${ago} days ago`;
  return then.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
