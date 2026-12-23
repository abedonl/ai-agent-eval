export const BH_NODE_W = 152;
export const BH_NODE_H = 50;
export const BH_ROW_H = 74;
export const BH_COL_W = 196;
/** Horizontal padding between the node border and its text. */
export const BH_PAD_X = 9;
/** Font size of the title line inside a node. */
export const BH_TITLE_FS = 11.5;
/** Font size of the "01 · 操作" code line inside a node. */
export const BH_CODE_FS = 9.5;
/** Width actually available for text inside a node. */
export const BH_TEXT_W = BH_NODE_W - BH_PAD_X * 2;

/**
 * Orthogonal left-to-right layout for the live behaviour tree.
 * Depth becomes a column; each leaf branch gets its own row and parents sit
 * between their children. Kept in a standalone module so the layout can be
 * unit-tested without a browser DOM.
 */
export function behaviorLayout(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map();
  for (const node of nodes) {
    if (!node.parent_id || !byId.has(node.parent_id)) continue;
    const list = children.get(node.parent_id) ?? [];
    list.push(node);
    children.set(node.parent_id, list);
  }

  const depth = new Map();
  const resolveDepth = (node, seen = new Set()) => {
    if (depth.has(node.id)) return depth.get(node.id);
    if (seen.has(node.id)) return 0;
    seen.add(node.id);
    const value = node.parent_id && byId.has(node.parent_id)
      ? resolveDepth(byId.get(node.parent_id), seen) + 1
      : 0;
    depth.set(node.id, value);
    return value;
  };

  const row = new Map();
  let nextRow = 0;
  const place = (node, seen = new Set()) => {
    if (row.has(node.id) || seen.has(node.id)) return;
    seen.add(node.id);
    const kids = (children.get(node.id) ?? []).filter((kid) => !seen.has(kid.id));
    if (!kids.length) {
      row.set(node.id, nextRow++);
      return;
    }
    for (const kid of kids) place(kid, seen);
    const rows = kids.map((kid) => row.get(kid.id) ?? 0);
    // Averaging nested child rows produces fractions (233.42), which land the
    // label on a half pixel and blur it. Round to whole rows here.
    row.set(node.id, Math.round((rows[0] + rows[rows.length - 1]) / 2));
  };

  for (const node of nodes) resolveDepth(node);
  const roots = nodes.filter((node) => !node.parent_id || !byId.has(node.parent_id));
  for (const root of roots) place(root, new Set());
  for (const node of nodes) if (!row.has(node.id)) place(node, new Set());

  // Two nodes on the same depth must never share a row, or their boxes overlap.
  // Rounding the parent rows above can create such a collision, so spread them.
  const byDepth = new Map();
  for (const node of nodes) {
    const d = depth.get(node.id) ?? 0;
    byDepth.set(d, [...(byDepth.get(d) ?? []), node]);
  }
  const finalRow = new Map();
  for (const group of byDepth.values()) {
    group.sort((a, b) => (row.get(a.id) ?? 0) - (row.get(b.id) ?? 0) || a.id.localeCompare(b.id));
    let previous = -Infinity;
    for (const node of group) {
      let value = row.get(node.id) ?? 0;
      if (value <= previous) value = previous + 1;
      finalRow.set(node.id, value);
      previous = value;
    }
  }

  const placed = nodes.map((node) => ({
    node,
    x: (depth.get(node.id) ?? 0) * BH_COL_W,
    y: (finalRow.get(node.id) ?? 0) * BH_ROW_H + 12,
  }));
  return {
    placed,
    width: Math.max(BH_NODE_W + 32, ...placed.map((item) => item.x + BH_NODE_W + 32)),
    height: Math.max(BH_NODE_H + 24, ...placed.map((item) => item.y + BH_NODE_H + 24)),
  };
}
