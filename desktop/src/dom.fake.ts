/**
 * Enough of the DOM for render and patch tests: no package gives us one. Only
 * what `render.ts` and `patch.ts` use. Every change to a node is logged.
 */

export const changes: FakeNode[] = [];

export class FakeNode {
  childNodes: FakeNode[] = [];
  parent: FakeNode | undefined;
  private readonly attrs = new Map<string, string>();
  private text: string;
  scrollTop = 0;
  scrollLeft = 0;
  readonly style = {
    setProperty: (name: string, value: string) => this.setAttribute("style", `${name}: ${value};`),
  };

  hidden = false;
  readonly classList = {
    toggle: (name: string, on: boolean) => {
      const names = new Set((this.getAttribute("class") ?? "").split(" ").filter((n) => n !== ""));
      if (on) names.add(name);
      else names.delete(name);
      this.setAttribute("class", [...names].join(" "));
    },
  };
  get parentElement(): FakeNode | null {
    return this.parent ?? null;
  }
  addEventListener(): void {}
  /** Only the `[attribute="value"]` selector. */
  querySelector(selector: string): FakeNode | null {
    const [, name = "", value] = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector) ?? [];
    return this.all().find((n) => n.getAttribute(name) === value) ?? null;
  }

  constructor(readonly nodeName: string, data = "") {
    this.text = data;
  }

  get nodeType(): number {
    return this.nodeName === "#text" ? 3 : 1;
  }
  get data(): string {
    return this.text;
  }
  set data(value: string) {
    this.text = value;
    changes.push(this);
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    changes.push(this);
  }
  removeAttribute(name: string): void {
    if (this.attrs.delete(name)) changes.push(this);
  }

  get dataset(): Record<string, string> {
    const camel = (name: string) => name.slice(5).replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
    return Object.fromEntries([...this.attrs].filter(([n]) => n.startsWith("data-")).map(([n, v]) => [camel(n), v]));
  }
  /** Only the `[attribute]` selector. */
  closest(selector: string): FakeNode | null {
    return this.hasAttribute(selector.slice(1, -1)) ? this : (this.parent?.closest(selector) ?? null);
  }

  /** Set on the node that stands for the document. */
  root = false;
  get isConnected(): boolean {
    return this.root || (this.parent?.isConnected ?? false);
  }

  get tabIndex(): number {
    return Number(this.getAttribute("tabindex") ?? -1);
  }
  // As in a browser: a write is a mutation, also of the value already there.
  set tabIndex(value: number) {
    this.setAttribute("tabindex", String(value));
  }

  insertBefore(node: FakeNode, before: FakeNode | null): void {
    node.remove();
    const at = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(at, 0, node);
    node.parent = this;
    changes.push(this);
  }
  append(...children: (FakeNode | string)[]): void {
    for (const c of children) this.insertBefore(typeof c === "string" ? new FakeNode("#text", c) : c, null);
  }
  // As in a browser: a focused node that leaves its place, even to be put back, loses focus.
  remove(): void {
    const parent = this.parent;
    if (parent === undefined) return;
    if (fakeDocument.activeElement !== null && this.contains(fakeDocument.activeElement)) fakeDocument.activeElement = null;
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
    this.parent = undefined;
    changes.push(parent);
  }
  replaceChildren(...children: (FakeNode | string)[]): void {
    for (const c of [...this.childNodes]) c.remove();
    this.append(...children);
  }

  /** Every element under this one. */
  all(): FakeNode[] {
    return this.childNodes.filter((c) => c.nodeType === 1).flatMap((c) => [c, ...c.all()]);
  }
  /** Only the `[attribute]` selector. */
  querySelectorAll(selector: string): FakeNode[] {
    const name = selector.slice(1, -1);
    return this.all().filter((n) => n.hasAttribute(name));
  }
  contains(other: FakeNode): boolean {
    return other === this || this.childNodes.some((c) => c.contains(other));
  }
  scrollTo(left: number, top: number): void {
    this.scrollLeft = left;
    this.scrollTop = top;
  }
  focus(): void {
    fakeDocument.activeElement = this;
  }
}

export const fakeDocument = {
  activeElement: null as FakeNode | null,
  createElement: (tag: string) => new FakeNode(tag.toUpperCase()),
  createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
};
