/** The tick grid as data: one row per item, one column per suit. No DOM here. */

export type FileKind = "skills" | "commands" | "agents" | "rules";
export type Kind = FileKind | "mcp";

/** `suit library --json`. */
export interface LibraryJson {
  items: { kind: FileKind; name: string; description?: string; state: "library" | "available"; suits: string[] }[];
  mcp: McpServer[];
}

export interface McpServer {
  name: string;
  suits: string[];
  inLibrary: boolean;
  /** Former copies of it kept in the library. */
  copies: { name: string; suit: string }[];
  /** Why the library's file can't be read. */
  error?: string;
}

/** One row of `suit list --json`. */
export interface ListRow {
  name: string;
  origin: string;
  review: string;
  state: "current" | "drifted" | "unreviewed" | "unavailable";
  extends: string[];
  readOnly: boolean;
  description?: string;
}

export type Cell = "own" | "inherited" | "none";

export interface Row {
  kind: Kind;
  name: string;
  description?: string;
  /** A skill in `~/.claude/skills` that is not in the library yet. */
  available: boolean;
  /** Per suit. An `own` cell of an `mcp` row is a suit the server can be copied from. */
  cells: Record<string, Cell>;
  /** Per inherited cell: the suit whose entry applies. */
  inheritedFrom: Record<string, string>;
  /** Suits whose tick of it is being decided. */
  pending?: string[];
}

export interface Column {
  name: string;
  state: ListRow["state"];
  origin: string;
  readOnly: boolean;
  /** A rename or delete of it is queued. */
  busy?: boolean;
  /** The suits it extends, as its manifest lists them. */
  parents: string[];
  description?: string;
}

export interface Group {
  title: string;
  rows: Row[];
}

export interface Grid {
  columns: Column[];
  groups: Group[];
}

export interface Query {
  text: string;
  /** A `Kind`, `"new"` (not in the library yet) or `"all"`. */
  kind?: string;
  hideUnused: boolean;
}

export const GROUP_TITLES = ["Skills", "Commands", "Agents", "Rules", "MCP servers", "New skills"] as const;

const KIND_TITLES: Record<Kind, (typeof GROUP_TITLES)[number]> = {
  skills: "Skills",
  commands: "Commands",
  agents: "Agents",
  rules: "Rules",
  mcp: "MCP servers",
};

/**
 * The layers under `name`, in the order the CLI applies them (`resolveLayers`:
 * depth-first through `extends`, parents first, each once). A missing parent or
 * a cycle is skipped here; the CLI reports those when the suit is used.
 */
function layersUnder(name: string, suits: Map<string, ListRow>): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  const visit = (layer: string): void => {
    const suit = suits.get(layer);
    if (suit === undefined || seen.has(layer)) return;
    seen.add(layer);
    suit.extends.forEach(visit);
    order.push(layer);
  };
  visit(name);
  return order.filter((layer) => layer !== name);
}

export function buildGrid(lib: LibraryJson, suits: ListRow[]): Grid {
  const byName = new Map(suits.map((s) => [s.name, s]));
  // Highest precedence first, so the first layer naming an item is the one that applies.
  const under = suits.map((s) => ({ name: s.name, layers: layersUnder(s.name, byName).reverse() }));

  const row = (kind: Kind, name: string, naming: string[], available: boolean, description?: string): Row => {
    const own = new Set(naming);
    const cells: [string, Cell][] = [];
    const from: [string, string][] = [];
    for (const suit of under) {
      const parent = own.has(suit.name) ? undefined : suit.layers.find((layer) => own.has(layer));
      if (parent !== undefined) from.push([suit.name, parent]);
      cells.push([suit.name, own.has(suit.name) ? "own" : parent !== undefined ? "inherited" : "none"]);
    }
    return {
      kind,
      name,
      ...(description === undefined ? {} : { description }),
      available,
      cells: Object.fromEntries(cells),
      inheritedFrom: Object.fromEntries(from),
    };
  };

  const rows = new Map<string, Row[]>(GROUP_TITLES.map((title) => [title, []]));
  for (const item of lib.items) {
    const available = item.state === "available";
    const title = available ? "New skills" : KIND_TITLES[item.kind];
    rows.get(title)!.push(row(item.kind, item.name, item.suits, available, item.description));
  }
  for (const server of lib.mcp) rows.get("MCP servers")!.push(row("mcp", server.name, server.suits, false));

  return {
    columns: suits.map((s) => ({
      name: s.name,
      state: s.state,
      origin: s.origin,
      readOnly: s.readOnly,
      parents: s.extends,
      ...(s.description === undefined ? {} : { description: s.description }),
    })),
    groups: GROUP_TITLES.map((title) => ({ title, rows: rows.get(title)! })).filter((g) => g.rows.length > 0),
  };
}

export function filterGrid(g: Grid, q: Query): Grid {
  const text = q.text.trim().toLowerCase();
  const kind = q.kind ?? "all";
  const keep = (r: Row): boolean =>
    (kind === "all" || (kind === "new" ? r.available : !r.available && r.kind === kind)) &&
    (r.name.toLowerCase().includes(text) || (r.description?.toLowerCase().includes(text) ?? false)) &&
    (!q.hideUnused || Object.values(r.cells).some((c) => c !== "none"));
  return {
    columns: g.columns,
    groups: g.groups.map((group) => ({ title: group.title, rows: group.rows.filter(keep) })).filter((group) => group.rows.length > 0),
  };
}
