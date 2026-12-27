// Lays out a workflow graph (from the run's IR) for React Flow, and maps the engine's node
// rows onto it. Pure functions with no DOM, so they are unit-tested in Node.
//
// Layout: left to right. Within one level of the graph each node goes in the column after
// its latest dependency (longest path), in IR order within a column, and columns are
// centred vertically. `if`, `foreach` and `parallel` nodes are boxes that contain their
// branches as lanes (then and else, or the body), laid out the same way, recursively.
import type { GraphNode, NodeRow, NodeState } from '../../../shared/views';

export const SIZES = {
  nodeWidth: 224,
  nodeHeight: 64,
  gapX: 56,
  gapY: 20,
  pad: 16,
  header: 40,
  laneHeader: 22,
  laneGap: 12,
  emptyLane: 36,
} as const;

export interface LaneBox {
  label: string;
  /** Relative to the container. */
  y: number;
  height: number;
}

export interface PlacedNode {
  /** Unique: the path of container ids and lane labels, like `if#1/then/flagged`. */
  key: string;
  node: GraphNode;
  parentKey?: string;
  /** Relative to the parent container, or to the graph's origin. */
  x: number;
  y: number;
  width: number;
  height: number;
  lanes?: LaneBox[];
}

export interface PlacedEdge {
  key: string;
  source: string;
  target: string;
  /** `data` (uses the value) or `order` (only runs after). */
  kind: string;
}

export interface GraphLayout {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
}

const isContainer = (node: GraphNode): boolean => (node.branches?.length ?? 0) > 0;

interface Level {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
}

function layoutLevel(nodes: GraphNode[], prefix: string, parentKey: string | undefined, offsetX: number, offsetY: number): Level {
  const keyOf = (id: string): string => `${prefix}${id}`;
  const index = new Map(nodes.map((n, i) => [n.id, i]));

  // Sizes first: a container's size depends on its contents.
  const inner = new Map<string, { width: number; height: number; children: PlacedNode[]; edges: PlacedEdge[]; lanes: LaneBox[] }>();
  for (const node of nodes) {
    if (!isContainer(node)) continue;
    const key = keyOf(node.id);
    const children: PlacedNode[] = [];
    const edges: PlacedEdge[] = [];
    const lanes: LaneBox[] = [];
    let y = SIZES.header;
    let width: number = SIZES.nodeWidth;
    for (const branch of node.branches ?? []) {
      const laneTop = y;
      y += SIZES.laneHeader;
      const level = layoutLevel(branch.nodes, `${key}/${branch.label}/`, key, SIZES.pad, y);
      children.push(...level.nodes);
      edges.push(...level.edges);
      const height = branch.nodes.length ? level.height : SIZES.emptyLane;
      y += height;
      lanes.push({ label: branch.label, y: laneTop, height: y - laneTop });
      width = Math.max(width, level.width);
      y += SIZES.laneGap;
    }
    inner.set(node.id, { width: width + 2 * SIZES.pad, height: y - SIZES.laneGap + SIZES.pad, children, edges, lanes });
  }
  const sizeOf = (node: GraphNode): { width: number; height: number } =>
    inner.get(node.id) ?? { width: SIZES.nodeWidth, height: SIZES.nodeHeight };

  // Columns by longest path over the dependencies inside this level.
  const column = new Map<string, number>();
  const visiting = new Set<string>();
  const columnOf = (node: GraphNode): number => {
    const known = column.get(node.id);
    if (known !== undefined) return known;
    if (visiting.has(node.id)) return 0; // a cycle cannot come from the compiler; do not loop on one
    visiting.add(node.id);
    let col = 0;
    for (const dep of node.deps) {
      const i = index.get(dep.node);
      if (i !== undefined) col = Math.max(col, columnOf(nodes[i]!) + 1);
    }
    visiting.delete(node.id);
    column.set(node.id, col);
    return col;
  };
  const columns: GraphNode[][] = [];
  for (const node of nodes) (columns[columnOf(node)] ??= []).push(node);

  const colWidths = columns.map((col) => Math.max(...col.map((n) => sizeOf(n).width)));
  const colHeights = columns.map((col) => col.reduce((h, n) => h + sizeOf(n).height, 0) + SIZES.gapY * (col.length - 1));
  const height = Math.max(0, ...colHeights);

  const placed: PlacedNode[] = [];
  const edges: PlacedEdge[] = [];
  let x = offsetX;
  columns.forEach((col, c) => {
    let y = offsetY + (height - colHeights[c]!) / 2;
    for (const node of col) {
      const size = sizeOf(node);
      const key = keyOf(node.id);
      const entry: PlacedNode = { key, node, x: x + (colWidths[c]! - size.width) / 2, y, width: size.width, height: size.height };
      if (parentKey !== undefined) entry.parentKey = parentKey;
      const box = inner.get(node.id);
      if (box) entry.lanes = box.lanes;
      placed.push(entry);
      // Children come after their container: React Flow needs parents first.
      if (box) {
        placed.push(...box.children);
        edges.push(...box.edges);
      }
      y += size.height + SIZES.gapY;
    }
    x += colWidths[c]! + SIZES.gapX;
  });
  for (const node of nodes) {
    for (const dep of node.deps) {
      if (!index.has(dep.node)) continue;
      const source = keyOf(dep.node);
      const target = keyOf(node.id);
      edges.push({ key: `${source}->${target}`, source, target, kind: dep.kind });
    }
  }
  const width = columns.length ? x - SIZES.gapX - offsetX : 0;
  return { nodes: placed, edges, width, height };
}

export function layoutGraph(nodes: GraphNode[]): GraphLayout {
  const level = layoutLevel(nodes, '', undefined, 0, 0);
  return { nodes: level.nodes, edges: level.edges, width: level.width, height: level.height };
}

// ---------------------------------------------------------------- node rows onto the graph

/** Nodes whose body runs once per item or pass: `for each`, and `loop until` (ael-ir/2). */
const repeats = (n: GraphNode): boolean => n.kind === 'foreach' || n.kind === 'loop';

/**
 * The graph key of the IR node a row belongs to, or null. A row's path is the node's id,
 * prefixed by `loop[i]/` for each `for each` or `loop until` pass it runs inside
 * (engine/src/ael/runtime/engine.py). `if`, `match` and `parallel` add no prefix. Rows of
 * sub-workflows (a prefix that is not a loop of this graph) belong to no node here.
 */
export function keyForPath(nodes: GraphNode[], path: string): string | null {
  const segments = path.split('/');
  const last = segments.pop()!;
  let level = nodes;
  let prefix = '';
  for (const segment of segments) {
    const match = /^(.+)\[(\d+)\]$/.exec(segment);
    if (!match) return null;
    const found = findNode(level, match[1]!, prefix, repeats);
    if (!found) return null;
    const body = found.node.branches?.find((b) => b.label === 'body');
    if (!body) return null;
    level = body.nodes;
    prefix = `${found.key}/body/`;
  }
  return findNode(level, last, prefix, () => true)?.key ?? null;
}

/** Searches one level, descending into if, match and parallel branches but not into loops. */
function findNode(nodes: GraphNode[], id: string, prefix: string, accept: (n: GraphNode) => boolean): { node: GraphNode; key: string } | null {
  for (const node of nodes) {
    const key = `${prefix}${node.id}`;
    if (node.id === id && accept(node)) return { node, key };
    if (repeats(node)) continue;
    for (const branch of node.branches ?? []) {
      const found = findNode(branch.nodes, id, `${key}/${branch.label}/`, accept);
      if (found) return found;
    }
  }
  return null;
}

/** When a node ran several times (in a loop), the state that matters most wins. */
const PRIORITY: NodeState[] = ['failed', 'waiting', 'running', 'pending', 'cancelled', 'succeeded', 'skipped'];

export interface NodeStatus {
  state: NodeState;
  rows: NodeRow[];
}

export function statusByKey(nodes: GraphNode[], rows: NodeRow[]): Map<string, NodeStatus> {
  const out = new Map<string, NodeStatus>();
  for (const row of rows) {
    const key = keyForPath(nodes, row.path);
    if (key === null) continue;
    const entry = out.get(key);
    if (!entry) {
      out.set(key, { state: row.state, rows: [row] });
      continue;
    }
    entry.rows.push(row);
    if (PRIORITY.indexOf(row.state) < PRIORITY.indexOf(entry.state)) entry.state = row.state;
  }
  return out;
}

/** Every node of the graph by key, containers included. */
export function nodesByKey(nodes: GraphNode[], prefix = '', out = new Map<string, GraphNode>()): Map<string, GraphNode> {
  for (const node of nodes) {
    const key = `${prefix}${node.id}`;
    out.set(key, node);
    for (const branch of node.branches ?? []) nodesByKey(branch.nodes, `${key}/${branch.label}/`, out);
  }
  return out;
}
