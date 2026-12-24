import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type JobDone, type JobProgress } from "./api";
import { lastUsed, trend, Usage, type UsageJson } from "./usage";

const answer = (uses: number, extra: Partial<UsageJson> = {}): UsageJson => ({
  state: "ok",
  updatedAt: "2026-12-24T09:00:00.000Z",
  busy: false,
  logs: { read: 2, total: 2 },
  items: [{ kind: "skills", name: "x", uses, usesInSuits: 1, lastUsed: "2026-12-23", outputTokens: 5, days: [["2026-12-23", uses]] }],
  ...extra,
});

let now: number;
let saved: () => Promise<unknown>;
let starts: number;
let finish: (end: Omit<JobDone, "id">) => void;
let report: (read: number, total: number) => void;
let changed: number;
let start: () => Promise<number>;

function make(): Usage {
  return new Usage({
    saved: () => saved(),
    start: () => start(),
    progress: (id: number, run: (e: JobProgress) => void) => void (report = (read, total) => run({ id, read, total })),
    done: (id: number, run: (e: JobDone) => void) => void (finish = (end) => run({ id, ...end })),
    changed: () => void changed++,
    now: () => now,
  });
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  now = 1_000_000;
  starts = changed = 0;
  saved = async () => answer(3);
  start = async () => ++starts;
});

describe("the usage refresh", () => {
  it("shows the saved numbers while the refresh runs, marked as counting", async () => {
    const usage = make();
    expect(usage.of("skills", "x")).toMatchObject({ item: undefined, counting: undefined, counted: false });
    usage.begin();
    await settle();
    expect(starts).toBe(1);
    expect(usage.of("skills", "x")).toMatchObject({ item: { uses: 3 }, counting: "Still counting…" });
    report(1, 4);
    expect(usage.of("skills", "x").counting).toBe("Still counting… 1 of 4 logs");
    finish({ value: answer(7) });
    expect(usage.of("skills", "x")).toMatchObject({ item: { uses: 7 }, counting: undefined, counted: true });
    expect(changed).toBeGreaterThanOrEqual(3);
  });

  it("tells items of one name and two kinds apart", async () => {
    const usage = make();
    usage.begin();
    await settle();
    expect(usage.of("commands", "x").item).toBeUndefined();
  });

  it("starts once, and on focus only ten minutes after the last start", async () => {
    const usage = make();
    usage.focus();
    await settle();
    expect(starts).toBe(0);
    usage.begin();
    usage.begin();
    await settle();
    finish({ value: answer(3) });
    now += 10 * 60_000 - 1;
    usage.focus();
    await settle();
    expect(starts).toBe(1);
    now += 1;
    usage.focus();
    await settle();
    expect(starts).toBe(2);
  });

  it("never runs two refreshes at once", async () => {
    const usage = make();
    usage.begin();
    await settle();
    now += 60 * 60_000;
    usage.focus();
    await settle();
    expect(starts).toBe(1);
  });

  it("shows the saved numbers after a failed refresh, and can try again", async () => {
    const usage = make();
    usage.begin();
    await settle();
    saved = async () => answer(4);
    finish({ error: "boom" });
    await settle();
    expect(usage.of("skills", "x")).toMatchObject({ item: { uses: 4 }, counting: "Could not count" });
    now += 10 * 60_000;
    usage.focus();
    await settle();
    expect(starts).toBe(2);
    finish({ value: answer(5) });
    expect(usage.of("skills", "x").counting).toBeUndefined();
  });

  it("keeps what it has when the start and the reads fail", async () => {
    saved = async () => {
      throw new Error("no");
    };
    start = async () => {
      throw new Error("no");
    };
    const usage = make();
    usage.begin();
    await settle();
    expect(usage.of("skills", "x")).toMatchObject({ item: undefined, counting: "Could not count", counted: false });
  });

  it("takes a busy answer as it is, without waiting for it to clear", async () => {
    const usage = make();
    usage.begin();
    await settle();
    finish({ value: answer(9, { busy: true }) });
    expect(usage.of("skills", "x")).toMatchObject({ item: { uses: 9 }, counting: "Another count is running" });
    now += 10 * 60_000;
    usage.focus();
    await settle();
    finish({ value: answer(9) });
    expect(usage.of("skills", "x").counting).toBeUndefined();
  });

  it("counts a finished refresh that found nothing", async () => {
    saved = async () => answer(0, { updatedAt: null, items: [] });
    const usage = make();
    usage.begin();
    await settle();
    expect(usage.of("skills", "x").counted).toBe(false);
    finish({ value: answer(0, { updatedAt: null, items: [] }) });
    expect(usage.of("skills", "x").counted).toBe(true);
  });
});

describe("the dates", () => {
  const today = new Date(2026, 11, 24, 15, 0);

  it("puts days with a use on a calendar of the last 30", () => {
    const days = trend(
      [
        ["2026-09-01", 9],
        ["2026-11-24", 8],
        ["2026-11-25", 2],
        ["2026-12-01", 3],
        ["2026-12-24", 5],
      ],
      today,
    );
    expect(days).toHaveLength(30);
    expect(days[0]).toBe(2);
    expect(days[6]).toBe(3);
    expect(days[29]).toBe(5);
    expect(days.reduce((a, b) => a + b)).toBe(10);
  });

  // CI runs in UTC, where no clock changes and this would prove nothing.
  it("keeps the calendar across a clock change", () => {
    vi.stubEnv("TZ", "Europe/London");
    onTestFinished(() => void vi.unstubAllEnvs());
    expect(new Date(2026, 2, 28).getTimezoneOffset()).not.toBe(new Date(2026, 3, 1).getTimezoneOffset());
    const days = trend([["2026-03-28", 1]], new Date(2026, 3, 1, 0, 30));
    expect(days[25]).toBe(1);
  });

  it("says when something was last used", () => {
    expect(lastUsed("2026-12-24", today)).toBe("Today");
    expect(lastUsed("2026-12-23", today)).toBe("Yesterday");
    expect(lastUsed("2026-12-10", today)).toBe("14 days ago");
    expect(lastUsed("2026-03-05", today)).toBe("5 Mar 2026");
  });
});
