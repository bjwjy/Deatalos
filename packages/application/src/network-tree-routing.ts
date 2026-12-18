import { connectionGraph } from '@hyd/engine';
import { diagnostic, networkPortAnchor, type NetworkEndpoint, type NetworkProject, type Result } from '@hyd/domain';
import { planWorkLineReuse, rememberWorkLine, reuseWorkLine } from './network-work-line-reuse.js';
import { drawingSegmentClear, indexDrawingObstacles } from './network-routing-axis-index.js';
import { shortestTreeAttachment, type TreeSearchPolicy } from './network-tree-search.js';
import {
  compactTreePath,
  distance,
  onSegment,
  pointKey,
  projected,
  required,
  samePoint,
  segments,
  treeGraph,
  treePath,
  type Point,
  type Track,
  type TreeGeometry,
  type Box,
} from './network-tree-geometry.js';

export interface HydraulicTreeDrawing {
  readonly project: NetworkProject;
  readonly paths: ReadonlyMap<string, readonly Point[]>;
  readonly tracks: readonly Track[];
  readonly netByConnection?: ReadonlyMap<string, string>;
  readonly searches: number;
  readonly expanded: number;
}
const fail = (message: string): Result<never> => ({
  ok: false,
  diagnostics: [diagnostic('ROUTE_BLOCKED', '/layout/routes', message)],
});

/** Foreign corners and T contacts block attachment; an ordinary straight crossing remains legal. */
function foreignObstacles(tracks: readonly Track[]): Box[] {
  const points = new Map(
    tracks.flatMap(
      ({ from, to, netId }) =>
        [
          [netId + ':' + pointKey(from), { p: from, netId }],
          [netId + ':' + pointKey(to), { p: to, netId }],
        ] as const,
    ),
  );
  return [...points.values()]
    .filter(({ p, netId }) => {
      const directions = new Set<string>();
      for (const t of tracks.filter((t) => t.netId === netId && onSegment(p, t.from, t.to)))
        for (const q of [t.from, t.to]) {
          if (q.x < p.x) directions.add('L');
          if (q.x > p.x) directions.add('R');
          if (q.y < p.y) directions.add('U');
          if (q.y > p.y) directions.add('D');
        }
      const order = [...directions].sort().join('');
      return order !== 'LR' && order !== 'DU';
    })
    .map(({ p: { x, y } }) => ({ left: x - 1, right: x + 1, top: y - 1, bottom: y + 1 }));
}
type Terminal = { readonly end: NetworkEndpoint; readonly p: Point; readonly exit: Point };
export function portTerminal(
  project: NetworkProject,
  end: NetworkEndpoint,
  geometry: TreeGeometry,
  minimumLead = 0,
): Terminal | null {
  const p = geometry.position(project, end);
  if (!p) return null;
  if (end.kind === 'node') return { end, p, exit: p };
  const c = project.design.components.find((c) => c.id === end.componentId),
    at = project.layout.components.find((at) => at.componentId === end.componentId),
    anchor = c && at && networkPortAnchor(c, at, end.portId),
    box = geometry.obstacles(project).find((b) => b.id === end.componentId);
  if (!anchor || !box) return null;
  const lead = (edge: number, port: number, sign: number) =>
    minimumLead > 0 && (edge - port) * sign < minimumLead ? port + sign * minimumLead : edge;
  return {
    end,
    p,
    exit: {
      x: anchor.dx < 0 ? lead(box.left, p.x, -1) : anchor.dx > 0 ? lead(box.right, p.x, 1) : p.x,
      y: anchor.dy < 0 ? lead(box.top, p.y, -1) : anchor.dy > 0 ? lead(box.bottom, p.y, 1) : p.y,
    },
  };
}

/** Obstacle-aware Prim heuristic with multi-goal A* to the entire same-net tree.
 * Nets come only from ideal connections; no search crosses a component pressure boundary.
 * Existing engineering edges are preserved, each recovers its unique path through this tree.
 * Search budgets bound one run; no global-minimum guarantee. */
export function routeHydraulicTrees(
  project: NetworkProject,
  geometry: TreeGeometry,
  options: {
    readonly reverse?: boolean;
    readonly centralRoot?: boolean;
    readonly compiledGraphs?: WeakMap<NetworkProject, ReturnType<typeof connectionGraph>>;
    readonly junctions: 'preserve' | 'follow' | 'branch';
    readonly searchPolicy?: TreeSearchPolicy;
    readonly buses?: readonly { readonly connectionIds: ReadonlySet<string>; readonly y: number }[];
    readonly busPortLead?: number;
  },
): Result<HydraulicTreeDrawing> {
  if (
    project.design.connections.some((e) => e.kind !== 'ideal') ||
    project.layout.routes.some((r) => r.mode === 'manual')
  )
    return fail('同网树布线仅处理自动理想连接；物理管和手动路径由原布线流程保留。');
  if (project.design.components.length > 160 || project.design.nodes.length > 256)
    return fail('同网树布线超过资源预算。');
  const graph = options.compiledGraphs?.get(project) ?? connectionGraph(project);
  if (!graph.ok) return graph;
  options.compiledGraphs?.set(project, graph);
  const boxes = geometry.obstacles(project),
    types = new Map(project.design.components.map((c) => [c.id, c.typeId]));
  const terminalGeometry = { ...geometry, obstacles: () => boxes };
  const nets = graph.value.nets.map((net) => ({
    ...net,
    ends: net.terminals
      .filter((t) => t.kind === 'component')
      .map((t) => ({ kind: 'port' as const, componentId: t.ownerId, portId: t.portId })),
  }));
  nets.sort((a, b) => (options.reverse ? -1 : 1) * (a.ends.length - b.ends.length) || a.id.localeCompare(b.id));
  const work = geometry.clear === drawingSegmentClear ? planWorkLineReuse(nets, project, types) : undefined;
  const paths = new Map<string, readonly Point[]>(),
    netByConnection = new Map<string, string>(),
    nodes = new Map(project.layout.nodes.map((n) => [n.nodeId, n])),
    occupied: Track[] = [];
  // Each completed net contributes fixed corner and junction obstacles to later nets.
  const completedNetBoxes: Box[] = [];
  let indexedTracks = 0;
  let searches = 0,
    expanded = 0;
  for (const net of nets) {
    if (!net.connectionIds.length) continue;
    const bus = options.buses?.find((b) => net.connectionIds.some((id) => b.connectionIds.has(id)));
    const slot = bus ? undefined : work?.get(net.id);
    const terminals: Terminal[] = [];
    for (const end of net.ends) {
      const lead = bus && types.get(end.componentId) === 'valve' ? options.busPortLead : undefined;
      const terminal = portTerminal(project, end, terminalGeometry, lead);
      if (!terminal) return fail('油口缺少注册几何。');
      terminals.push(terminal);
    }
    if (!terminals.length) return fail('同网缺少物理油口：' + net.id);
    const priority = (t: Terminal) =>
      t.end.kind === 'port'
        ? types.get(t.end.componentId) === 'tank'
          ? 0
          : types.get(t.end.componentId) === 'pump'
            ? 1
            : 2
        : 3;
    terminals.sort(
      (a, b) =>
        priority(a) - priority(b) ||
        a.p.x - b.p.x ||
        a.p.y - b.p.y ||
        JSON.stringify(a.end).localeCompare(JSON.stringify(b.end)),
    );
    if (options.centralRoot && terminals.length > 2) {
      // Start a multi-port net at the terminal with the least total
      // rectilinear distance to its peers. Keep stable ties.
      const cost = new Map(terminals.map((t) => [t, terminals.reduce((v, s) => v + distance(t.exit, s.exit), 0)]));
      terminals.sort((a, b) => required(cost.get(a)) - required(cost.get(b)));
    }
    const root = required(terminals[0]),
      pending = terminals.slice(1),
      tracks = segments([root.p, root.exit]).filter(({ from, to }) => !samePoint(from, to));
    for (const box of foreignObstacles(occupied.slice(indexedTracks))) completedNetBoxes.push(box);
    indexedTracks = occupied.length;
    const blocked = [...boxes, ...completedNetBoxes];
    const clearAttachment = geometry.clear === drawingSegmentClear ? indexDrawingObstacles(blocked) : geometry.clear;
    for (const t of terminals)
      if (
        !geometry.clear(
          t.p,
          t.exit,
          boxes.filter((b) => t.end.kind !== 'port' || b.id !== t.end.componentId),
        )
      )
        return fail('油口出口被遮挡：' + JSON.stringify(t.end));
    if (bus) {
      const left = { x: Math.min(...terminals.map((t) => t.exit.x)), y: bus.y },
        right = { x: Math.max(...terminals.map((t) => t.exit.x)), y: bus.y };
      if (!geometry.clear(left, right, blocked)) return fail('共用主干受阻：' + net.id);
      const tap = { x: root.exit.x, y: bus.y };
      searches++;
      const link = shortestTreeAttachment(root.exit, [{ from: tap, to: tap }], blocked, occupied, {
        clear: clearAttachment,
        ...options.searchPolicy,
      });
      expanded += link.expanded ?? 0;
      if (!link.ok) return fail('主干入口受阻：' + net.id);
      tracks.push(...segments(link.points));
      if (!samePoint(left, right)) tracks.push({ from: left, to: right });
    }
    // The outlet lead is unavoidable in the final price of this terminal.
    // Keep the existing visitation order so equal-cost choices stay deterministic.
    const policy = options.searchPolicy;
    const nonnegative =
      (policy?.bendCost ?? 24) >= 0 && (policy?.crossingCost ?? 512) >= 0 && (policy?.nearWeight ?? 2) >= 0;
    const attach = (items: Terminal[]): boolean => {
      while (items.length) {
        const targetTracks = tracks.length ? tracks : [{ from: root.exit, to: root.exit }];
        const candidates = items
          .map((t) => ({
            t,
            lower: Math.min(...targetTracks.map((line) => distance(t.exit, projected(t.exit, line)))),
          }))
          .sort((a, b) => a.lower - b.lower);
        let selected: { t: Terminal; points: readonly Point[]; cost: number } | null = null;
        for (const { t, lower } of candidates) {
          if (selected && lower >= selected.cost) break;
          const lead = distance(t.p, t.exit);
          if (selected && nonnegative && !slot?.primary && lower + lead >= selected.cost) continue;
          searches++;
          const result = shortestTreeAttachment(t.exit, targetTracks, blocked, occupied, {
            clear: clearAttachment,
            // The primary work line also seeds the paired line. Do not prune that side effect.
            costLimit: selected && nonnegative && !slot?.primary ? selected.cost - lead : Infinity,
            direction: samePoint(t.p, t.exit) ? 0 : t.p.x === t.exit.x ? 2 : 1,
            ...options.searchPolicy,
          });
          expanded += result.expanded ?? 0;
          if (!result.ok) continue;
          if (slot?.primary && t.end.kind === 'port' && samePoint(required(result.points.at(-1)), root.exit))
            rememberWorkLine(slot, result.points, t.end.componentId === slot.upstream);
          const cost = result.cost + lead,
            points = compactTreePath([t.p, ...result.points]);
          if (!selected || cost < selected.cost) selected = { t, points, cost };
        }
        if (!selected) return false;
        tracks.push(...segments(selected.points));
        items.splice(items.indexOf(selected.t), 1);
      }
      return true;
    };
    const other = pending[0];
    const reused =
      slot && other?.end.kind === 'port'
        ? reuseWorkLine(
            slot,
            other.exit,
            root.exit,
            other.end.componentId === slot.upstream,
            (a, b) => clearAttachment(a, b, blocked),
            occupied,
          )
        : undefined;
    if (other && reused) tracks.push(...segments(compactTreePath([other.p, ...reused])));
    else if (!attach(pending)) return fail('找不到同网接力路径：' + net.id);
    if (options.junctions === 'preserve') {
      const pendingNodes: Terminal[] = [];
      for (const nodeId of net.nodeIds) {
        const node = nodes.get(nodeId);
        if (!node) return fail('节点缺少布局：' + nodeId);
        if (!tracks.some((t) => onSegment(node, t.from, t.to)))
          pendingNodes.push({ end: { kind: 'node', nodeId }, p: node, exit: node });
      }
      if (!attach(pendingNodes)) return fail('保留节点的位置无法接入同网：' + net.id);
    } else if (options.junctions === 'follow') {
      for (const nodeId of net.nodeIds) {
        const before = nodes.get(nodeId);
        if (!before) return fail('节点缺少布局：' + nodeId);
        const possible = tracks
          .map((line) => projected(before, line))
          .filter((q) => !terminals.some(({ p }) => samePoint(p, q)) && geometry.clear(q, q, boxes));
        possible.sort((a, b) => distance(before, a) - distance(before, b) || a.x - b.x || a.y - b.y);
        const p = possible[0];
        if (!p) return fail('节点没有可用的同网位置：' + nodeId);
        nodes.set(nodeId, { ...before, ...p });
      }
    }
    const anchors = terminals.map((t) => t.p);
    if (options.junctions !== 'branch') for (const id of net.nodeIds) anchors.push(required(nodes.get(id)));
    const tree = treeGraph(tracks, anchors);
    // A three-port station return has one hydraulic junction. Locate it
    // on the actual tree before deriving paths for the engineering edges.
    if (options.junctions === 'branch' && net.nodeIds.length) {
      const id = required(net.nodeIds[0]),
        node = nodes.get(id);
      const forks = [...tree.adjacency].filter(([, links]) => links.size === 3);
      const point = forks.length === 1 ? tree.points.get(required(forks[0])[0]) : undefined;
      if (
        !node ||
        net.nodeIds.length !== 1 ||
        terminals.length !== 3 ||
        !point ||
        anchors.some((a) => samePoint(a, point)) ||
        !geometry.clear(point, point, boxes)
      )
        return fail('未找到唯一的回油分岔点。');
      nodes.set(id, { ...node, ...point });
    }
    const endpointKey = (end: NetworkEndpoint): string | null => {
      const p = end.kind === 'port' ? geometry.position(project, end) : nodes.get(end.nodeId);
      return p ? pointKey(p) : null;
    };
    for (const id of net.connectionIds) {
      const edge = required(project.design.connections.find((e) => e.id === id)),
        a = endpointKey(edge.from),
        b = endpointKey(edge.to);
      const points = a && b ? treePath(tree, a, b) : null;
      if (!points || points.length < 2) return fail('同网路径断开或退化：' + id);
      paths.set(id, points);
      netByConnection.set(id, net.id);
    }
    for (const [id, links] of tree.adjacency)
      for (const peer of links)
        if (id < peer)
          occupied.push({ netId: net.id, from: required(tree.points.get(id)), to: required(tree.points.get(peer)) });
  }
  return {
    ok: true,
    value: {
      project: {
        ...project,
        layout: { ...project.layout, nodes: project.layout.nodes.map((n) => required(nodes.get(n.nodeId))) },
      },
      paths,
      tracks: occupied,
      netByConnection,
      searches,
      expanded,
    },
  };
}
