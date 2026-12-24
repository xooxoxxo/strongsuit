/** The small line icons, drawn as SVG nodes. */

const PATHS = {
  Skills: "M12 2 22 8 12 14 2 8Z M2 12l10 6 10-6 M2 16l10 6 10-6",
  Commands: "M3 5l7 7-7 7 M12 19h9",
  Agents: "M5 6h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2z M12 6V2 M8.5 11v3 M15.5 11v3 M1 11v4 M23 11v4",
  Rules: "M5 3h14v18H5z M9 8h6 M9 12h6 M9 16h3",
  "MCP servers": "M12 8v4 M6 16v-4h12v4 M9 2h6v6H9z M3 16h6v6H3z M15 16h6v6h-6z",
  "New skills": "M10 4Q11 12 19 13 11 14 10 22 9 14 1 13 9 12 10 4Z M19 2v6 M16 5h6",
  check: "M4 12.5 9.5 18 20 6.5",
  down: "M6 9l6 6 6-6",
  right: "M9 6l6 6-6 6",
  inherit: "M5 3v9a3 3 0 0 0 3 3h12 M14 9l6 6-6 6",
  lock: "M6 10h12a1.5 1.5 0 011.5 1.5v8A1.5 1.5 0 0118 21H6a1.5 1.5 0 01-1.5-1.5v-8A1.5 1.5 0 016 10Z M7.5 10V7a4.5 4.5 0 019 0v3 M12 14v3",
  warn: "M10.4 4.1a1.85 1.85 0 0 1 3.2 0l8.4 14.5A1.6 1.6 0 0 1 20.6 21H3.4A1.6 1.6 0 0 1 2 18.6Z M12 9v5 M12 17.5v.1",
  more: "M4.6 12h.2 M12 12h.2 M19.4 12h.2",
  sort: "M8 5v14 M4 9l4-4 4 4 M16 19V5 M12 15l4 4 4-4",
  up: "M6 15l6-6 6 6",
  left: "M15 5l-7 7 7 7",
  back: "M20 12H4 M10 6l-6 6 6 6",
  close: "M6 6l12 12 M18 6 6 18",
  expand: "M9 4H4v5 M15 4h5v5 M4 15v5h5 M20 15v5h-5 M4 4l6 6 M20 20l-6-6",
  dock: "M3 4h18v16H3z M14 4v16",
  doc: "M6 3h8l5 5v13H6z M14 3v5h5 M9 13h7 M9 17h7",
  edit: "M4 20l4-1L19 8l-3-3L5 16z M14 7l3 3",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v5 M14 11v5",
  folder: "M3 6h6l2 2h10v11H3z",
  suit: "M4 5l5-3 3 4 3-4 5 3-1 16H5z M8 3l4 10 4-10",
} as const;

export type IconName = keyof typeof PATHS;

const SVG = "http://www.w3.org/2000/svg";

export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  const width = name === "more" ? "3.6" : name === "check" ? "2.8" : "1.75";
  for (const [key, value] of Object.entries({
    class: `ic ${name === "inherit" ? "inherit" : ""}`,
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": width,
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
    "aria-hidden": "true",
  }))
    svg.setAttribute(key, value);
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}
