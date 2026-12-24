import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const listeners = new Map<string, (event: { payload: unknown }) => void>();
const listen = vi.fn(async (name: string, run: (event: { payload: unknown }) => void) => {
  listeners.set(name, run);
  return () => {};
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

const emit = (name: string, payload: unknown) => listeners.get(name)!({ payload });

let api: typeof import("./api");
beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  listen.mockImplementation(async (name, run) => {
    listeners.set(name, run);
    return () => {};
  });
  listeners.clear();
  api = await import("./api");
});

describe("commands", () => {
  it("pass their arguments to Rust", async () => {
    await api.suit(["list"]);
    await api.suit(["describe", "s"], "text");
    await api.cancelJob(3);
    await api.openLink("https://example.com");
    expect(invoke.mock.calls).toEqual([
      ["suit", { args: ["list"], input: undefined }],
      ["suit", { args: ["describe", "s"], input: "text" }],
      ["cancel_job", { id: 3 }],
      ["open_link", { url: "https://example.com" }],
    ]);
  });
});

describe("jobs", () => {
  it("listens before the job starts", async () => {
    invoke.mockImplementation(async () => {
      expect([...listeners.keys()].sort()).toEqual(["job-done", "job-progress"]);
      return 1;
    });
    expect(await api.startJob(["usage", "--refresh"])).toBe(1);
    await api.startJob(["usage", "--refresh"]);
    expect(listen).toHaveBeenCalledTimes(2);
  });

  it("gives a job's events to those who asked for that id", async () => {
    invoke.mockResolvedValue(1);
    await api.startJob(["usage", "--refresh"]);
    const progress = vi.fn();
    const done = vi.fn();
    api.onJobProgress(1, progress);
    api.onJobDone(1, done);
    emit("job-progress", { id: 2, read: 9, total: 9 });
    emit("job-progress", { id: 1, read: 1, total: 3 });
    emit("job-done", { id: 2, value: "other" });
    emit("job-done", { id: 1, value: "mine" });
    expect(progress.mock.calls).toEqual([[{ id: 1, read: 1, total: 3 }]]);
    expect(done.mock.calls).toEqual([[{ id: 1, value: "mine" }]]);
  });

  it("keeps what came before the caller knew the id", async () => {
    invoke.mockImplementation(async () => {
      emit("job-progress", { id: 1, read: 1, total: 3 });
      emit("job-progress", { id: 1, read: 2, total: 3 });
      emit("job-done", { id: 1, error: "no suit" });
      return 1;
    });
    const id = await api.startJob(["review", "s", "--plan"]);
    const seen: unknown[] = [];
    api.onJobProgress(id, (e) => seen.push(e));
    api.onJobDone(id, (e) => seen.push(e));
    expect(seen).toEqual([
      { id: 1, read: 2, total: 3 },
      { id: 1, error: "no suit" },
    ]);
  });

  it("ends a job once: nothing is replayed or delivered after its end", async () => {
    invoke.mockResolvedValue(1);
    await api.startJob(["usage", "--refresh"]);
    emit("job-progress", { id: 1, read: 1, total: 3 });
    emit("job-done", { id: 1, value: 1 });
    const progress = vi.fn();
    const done = vi.fn();
    api.onJobDone(1, done);
    api.onJobProgress(1, progress);
    emit("job-progress", { id: 1, read: 2, total: 3 });
    emit("job-done", { id: 1, value: 2 });
    expect(done).toHaveBeenCalledTimes(1);
    expect(progress).not.toHaveBeenCalled();
  });
});

describe("a failed listen", () => {
  it("is tried again by the next job", async () => {
    invoke.mockResolvedValue(1);
    listen.mockRejectedValueOnce(new Error("no events"));
    await expect(api.startJob(["usage", "--refresh"])).rejects.toThrow("no events");
    expect(invoke).not.toHaveBeenCalled();
    expect(await api.startJob(["usage", "--refresh"])).toBe(1);
    expect([...listeners.keys()].sort()).toEqual(["job-done", "job-progress"]);
  });
});
