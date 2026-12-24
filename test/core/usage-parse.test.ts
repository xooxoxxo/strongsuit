// Every log line here is invented by hand from the line shapes; none is copied from a real log.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readLog, type LogCounts, type LogState } from "../../src/core/usage/parse.js";
import { useTempHome } from "./helpers.js";

const home = useTempHome();

const AT = "2026-03-10T12:00:00.000Z";
const day = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const DAY = day(AT);

type Block = { type: string; [k: string]: unknown };
const use = (id: string, name: string, input: unknown = {}): Block => ({ type: "tool_use", id, name, input });

function reply(
  requestId: string,
  tokens: number,
  extra: { skill?: string; server?: string; content?: Block[]; timestamp?: string } = {},
): string {
  return JSON.stringify({
    type: "assistant",
    requestId,
    timestamp: extra.timestamp ?? AT,
    ...(extra.skill !== undefined && { attributionSkill: extra.skill }),
    ...(extra.server !== undefined && { attributionMcpServer: extra.server }),
    message: { role: "assistant", content: extra.content ?? [{ type: "text", text: "made up" }], usage: { output_tokens: tokens } },
  });
}

const user = (content: unknown, timestamp = AT): string =>
  JSON.stringify({ type: "user", timestamp, message: { role: "user", content } });

const log = (): string => path.join(home(), "session.jsonl");
const write = (...lines: string[]): void => fs.writeFileSync(log(), lines.map((l) => `${l}\n`).join(""));
const append = (text: string): void => fs.appendFileSync(log(), text);
const read = (from: LogState = { offset: 0 }) => readLog(log(), from);

/** Sums two reads, as the index will. */
function add(a: LogCounts, b: LogCounts): LogCounts {
  const out: LogCounts = structuredClone(a);
  for (const [key, days] of Object.entries(b))
    for (const [d, [uses, tokens]] of Object.entries(days)) {
      const cell = ((out[key] ??= {})[d] ??= [0, 0]);
      cell[0] += uses;
      cell[1] += tokens;
    }
  return out;
}

describe("readLog", () => {
  it("one reply in four lines counts once", async () => {
    write(
      reply("r1", 5, { skill: "tdd" }),
      reply("r1", 5, { skill: "tdd", content: [use("t1", "Skill", { skill: "brainstorming", args: "x" })] }),
      reply("r1", 40, { skill: "tdd", content: [use("t2", "Agent", { subagent_type: "Explore" })] }),
      reply("r1", 40, { skill: "tdd", content: [use("t3", "mcp__claude_ai_Context7__query-docs")] }),
      // the same tool_use id again, and an Agent without a type
      reply("r1", 40, { skill: "tdd", content: [use("t2", "Agent", { subagent_type: "Explore" }), use("t4", "Task", {})] }),
    );

    const { counts, state } = await read();

    expect(counts).toEqual({
      "skills:tdd": { [DAY]: [0, 40] },
      "skills:brainstorming": { [DAY]: [1, 0] },
      "agents:Explore": { [DAY]: [1, 0] },
      "mcp:claude_ai_Context7": { [DAY]: [1, 0] },
    });
    expect(state).toEqual({ offset: fs.statSync(log()).size, last: { id: "r1", tokens: { "skills:tdd": 40 } } });
  });

  it("counts each requestId once even when replies interleave", async () => {
    write(reply("r1", 10, { skill: "tdd" }), reply("r2", 7, { skill: "tdd" }), reply("r1", 10, { skill: "tdd" }));
    expect((await read()).counts).toEqual({ "skills:tdd": { [DAY]: [0, 17] } });
  });

  it("a reply split over two reads counts once", async () => {
    write(reply("r1", 10, { skill: "tdd" }));
    const first = await read();
    append(`${user("made up")}\n${reply("r1", 25, { skill: "tdd" })}\n`);
    const second = await read(first.state);

    expect(add(first.counts, second.counts)).toEqual({ "skills:tdd": { [DAY]: [0, 25] } });
    expect(second.state.last).toEqual({ id: "r1", tokens: { "skills:tdd": 25 } });

    const third = await read(second.state);
    expect(third).toEqual({ state: second.state, counts: {} });
  });

  it("a half-written line is counted on the next read", async () => {
    write(reply("r1", 1, { skill: "tdd" }));
    const end = fs.statSync(log()).size;
    const line = Buffer.from(`${reply("r2", 3, { skill: "yazım" })}\n`);
    const cut = line.indexOf(Buffer.from("ı")) + 1; // inside a two-byte character
    fs.appendFileSync(log(), line.subarray(0, cut));

    const first = await read();
    expect(first.state.offset).toBe(end);
    expect(first.counts).toEqual({ "skills:tdd": { [DAY]: [0, 1] } });

    fs.appendFileSync(log(), line.subarray(cut));
    const second = await read(first.state);
    expect(second.counts).toEqual({ "skills:yazım": { [DAY]: [0, 3] } });
    expect(second.state.offset).toBe(fs.statSync(log()).size);
  });

  it("reads a line that spans many chunks", async () => {
    const long = [{ type: "text", text: "ü".repeat(300_000) }];
    write(reply("r1", 2, { skill: "tdd", content: long }), reply("r2", 3, { skill: "tdd" }));
    const { counts, state } = await read();
    expect(counts).toEqual({ "skills:tdd": { [DAY]: [0, 5] } });
    expect(state.offset).toBe(fs.statSync(log()).size);
  });

  it("a reply with a skill and a server counts for both", async () => {
    write(reply("r1", 12, { skill: "tdd", server: "plugin:playwright:playwright" }), reply("r2", 4, { server: "claude.ai Context7" }));
    expect((await read()).counts).toEqual({
      "skills:tdd": { [DAY]: [0, 12] },
      "mcp:plugin_playwright_playwright": { [DAY]: [0, 12] },
      "mcp:claude_ai_Context7": { [DAY]: [0, 4] },
    });
  });

  it("a server name over 128 characters is not a name", async () => {
    const most = "s".repeat(128);
    const over = "o".repeat(129);
    write(
      reply("r1", 3, { server: over, content: [use("t1", `mcp__${over}__go`)] }),
      reply("r2", 4, { server: most, content: [use("t2", `mcp__${most}__go`)] }),
    );
    expect((await read()).counts).toEqual({ [`mcp:${most}`]: { [DAY]: [1, 4] } });
  });

  it("suit-abc:tdd is tdd and other:tdd is nothing", async () => {
    write(
      reply("r1", 8, { skill: "suit-abc:tdd", content: [use("t1", "Skill", { skill: "suit-abc:tdd" })] }),
      reply("r2", 9, { skill: "other:tdd", content: [use("t2", "Skill", { skill: "other:tdd" })] }),
      reply("r3", 0, { content: [use("t3", "Task", { subagent_type: "suit-abc:scout" }), use("t4", "Agent", { subagent_type: "other:scout" })] }),
      user("<command-name>/suit-abc:ship</command-name>"),
      user("<command-name>/other:ship</command-name>"),
    );
    expect((await read()).counts).toEqual({
      "skills:tdd": { [DAY]: [1, 8] },
      "agents:scout": { [DAY]: [1, 0] },
      "commands:ship": { [DAY]: [1, 0] },
    });
  });

  it("counts one use per typed command line", async () => {
    write(
      user("<command-name>/clear</command-name>\n<command-message>clear</command-message>"),
      user("<command-message>review</command-message>"),
      user("<command-message>review</command-message>\n<command-name>/review</command-name>"),
      user("please explain <command-name>/nope</command-name>"),
      user([{ type: "tool_result", content: "<command-name>/nope</command-name>" }]),
    );
    expect((await read()).counts).toEqual({
      "commands:clear": { [DAY]: [1, 0] },
      "commands:review": { [DAY]: [2, 0] },
    });
  });

  it("files a count under the local day of its line", async () => {
    const early = "2026-03-08T00:30:00.000Z";
    const late = "2026-03-08T23:30:00.000Z"; // one of the two is another day in every zone but UTC
    write(reply("r1", 1, { skill: "tdd", timestamp: early }), reply("r2", 2, { skill: "tdd", timestamp: late }));
    const expected: LogCounts = add({ "skills:tdd": { [day(early)]: [0, 1] } }, { "skills:tdd": { [day(late)]: [0, 2] } });
    expect((await read()).counts).toEqual(expected);
  });

  it("garbage and unknown lines are skipped", async () => {
    write(
      'not json "tool_use"',
      '"tool_use"',
      'null',
      '{"type":"assistant","note":"tool_use"}',
      "",
      JSON.stringify({ type: "summary", summary: "<command-name>" }),
      reply("r0", 5, { skill: "tdd", timestamp: "never" }),
      reply("r1", -5, { skill: "tdd" }),
      reply("r2", 3, { skill: "a sentence, not a name", content: [null as unknown as Block, use("t1", "Skill", { skill: 7 })] }),
      user("<command-name>/not a name</command-name>"),
      reply("r3", 6, { skill: "tdd" }),
    );
    const { counts, state } = await read();
    expect(counts).toEqual({ "skills:tdd": { [DAY]: [0, 6] } });
    expect(state.offset).toBe(fs.statSync(log()).size);
  });
});
