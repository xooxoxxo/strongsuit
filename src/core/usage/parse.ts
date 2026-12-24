// Counts uses and output tokens in one Claude Code session log. A log is a
// private conversation: only item names leave this file, never its text.
import fs from "node:fs";

export interface LogState {
  /** Bytes read: just past the last complete line. */
  offset: number;
  /** The last requestId seen, with the output tokens already counted per key. */
  last?: { id: string; tokens: Record<string, number> };
}
/** "skills:tdd" → day (local, YYYY-MM-DD) → [uses, output tokens] */
export type LogCounts = Record<string, Record<string, [number, number]>>;

/** A line without one of these holds nothing to count, and is not parsed. */
const MARKERS = ['"tool_use"', '"attributionSkill"', '"attributionMcpServer"', "<command-name>", "<command-message>"].map((m) =>
  Buffer.from(m),
);

/** Anything else is not a name, and could be text from the conversation. */
const NAME = /^[\p{L}\p{N}_.-]{1,128}$/u;

/** `name` or `suit-<id>:name` → `name`; another plugin's `plugin:name` → nothing. */
function itemName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.replace(/^suit-[^:]+:/, "");
  return NAME.test(name) ? name : undefined;
}

/**
 * The server as tool names write it: `attributionMcpServer` says
 * "claude.ai Context7" or "plugin:a:b", tools say `claude_ai_Context7`, `plugin_a_b`.
 */
function serverKey(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw === "" || raw.length > 128) return undefined;
  return `mcp:${raw.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function toolKey(name: unknown, input: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  if (name === "Skill") {
    const skill = itemName(args.skill);
    return skill && `skills:${skill}`;
  }
  if (name === "Agent" || name === "Task") {
    const agent = itemName(args.subagent_type);
    return agent && `agents:${agent}`;
  }
  const server = /^mcp__(.+?)__/.exec(name);
  return server ? serverKey(server[1]) : undefined;
}

function commandKey(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined;
  if (!content.startsWith("<command-name>") && !content.startsWith("<command-message>")) return undefined;
  const tag = /<command-name>([^<]*)<\/command-name>/.exec(content) ?? /^<command-message>([^<]*)<\/command-message>/.exec(content);
  const command = itemName(tag?.[1]?.replace(/^\//, ""));
  return command && `commands:${command}`;
}

function localDay(timestamp: unknown): string | undefined {
  if (typeof timestamp !== "string") return undefined;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return undefined;
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Complete lines from byte `start`, without their newline; an unfinished last line is not yielded. */
async function* lines(file: string, start: number): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  for await (const chunk of fs.createReadStream(file, { start }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
      const tail = chunk.subarray(from, nl);
      yield parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts = [];
      from = nl + 1;
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  }
}

/** What the complete lines after `from.offset` add to the counts. */
export async function readLog(file: string, from: LogState): Promise<{ state: LogState; counts: LogCounts }> {
  const counts: LogCounts = {};
  const toolIds = new Set<string>();
  /** requestId → output tokens counted per key. */
  const replies = new Map<string, Record<string, number>>();
  if (from.last) replies.set(from.last.id, { ...from.last.tokens });
  let lastId = from.last?.id;
  let offset = from.offset;

  const add = (key: string, day: string, uses: number, tokens: number): void => {
    const cell = ((counts[key] ??= {})[day] ??= [0, 0]);
    cell[0] += uses;
    cell[1] += tokens;
  };

  const count = (line: any): void => {
    const day = localDay(line?.timestamp);
    if (!day) return;
    if (line.type === "user") {
      const key = commandKey(line.message?.content);
      if (key) add(key, day, 1, 0);
      return;
    }
    if (line.type !== "assistant") return;

    const content: unknown = line.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type !== "tool_use" || typeof block.id !== "string" || toolIds.has(block.id)) continue;
      toolIds.add(block.id);
      const key = toolKey(block.name, block.input);
      if (key) add(key, day, 1, 0);
    }

    if (typeof line.requestId !== "string") return;
    lastId = line.requestId as string;
    let counted = replies.get(lastId);
    if (!counted) replies.set(lastId, (counted = {}));
    const tokens: unknown = line.message?.usage?.output_tokens;
    if (typeof tokens !== "number" || !Number.isFinite(tokens)) return;
    const skill = itemName(line.attributionSkill);
    for (const key of [skill && `skills:${skill}`, serverKey(line.attributionMcpServer)]) {
      if (!key) continue;
      // Only what is above the value already counted, so a requestId counts its largest once.
      const more = tokens - (counted[key] ?? 0);
      if (more <= 0) continue;
      counted[key] = tokens;
      add(key, day, 0, more);
    }
  };

  for await (const bytes of lines(file, from.offset)) {
    offset += bytes.length + 1;
    if (!MARKERS.some((m) => bytes.includes(m))) continue;
    let line: unknown;
    try {
      line = JSON.parse(bytes.toString("utf8"));
    } catch {
      continue; // A bad line is skipped. The error quotes the line, so it goes no further.
    }
    count(line);
  }

  const last = lastId === undefined ? undefined : { id: lastId, tokens: replies.get(lastId) ?? {} };
  return { state: { offset, ...(last && { last }) }, counts };
}
