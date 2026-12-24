/**
 * Makes drawn nodes match freshly built ones, keeping every node it can, so
 * that hover, focus and CSS transitions survive a redraw. Elements pair up by
 * tag and `data-key`, in order. No listeners live on the built nodes.
 */

const keyOf = (node: ChildNode): string =>
  node.nodeType === 1 ? `${node.nodeName} ${(node as Element).getAttribute("data-key") ?? ""}` : node.nodeName;

function patchElement(old: Element, next: Element): void {
  // Marked with the same version of its content: the children stay as they are.
  const version = next.getAttribute("data-same");
  const same = version !== null && old.getAttribute("data-same") === version;
  for (const name of old.getAttributeNames()) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const name of next.getAttributeNames()) {
    const value = next.getAttribute(name)!;
    if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  }
  if (!same) patchChildren(old, [...next.childNodes]);
}

export function patchChildren(parent: Node, next: ChildNode[]): void {
  const pool = new Map<string, ChildNode[]>();
  for (const node of parent.childNodes) {
    const key = keyOf(node);
    const same = pool.get(key);
    if (same === undefined) pool.set(key, [node]);
    else same.push(node);
  }
  // Each list is taken from its end: a long text's page has thousands alike.
  for (const same of pool.values()) same.reverse();
  const nodes = next.map((built) => {
    const old = pool.get(keyOf(built))?.pop();
    if (old === undefined) return built;
    if (old.nodeType === 1) patchElement(old as Element, built as Element);
    else if ((old as Text).data !== (built as Text).data) (old as Text).data = (built as Text).data;
    return old;
  });
  // What has no partner goes first, so that the nodes which stay are not moved past it.
  for (const left of pool.values()) for (const node of left) node.remove();
  nodes.forEach((node, at) => {
    if (parent.childNodes[at] !== node) parent.insertBefore(node, parent.childNodes[at] ?? null);
  });
}
