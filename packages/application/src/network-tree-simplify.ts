import type { NetworkConnection } from '@hyd/domain';
import { fixedBoxes } from './network-arrangement-labels.js';
import { branchNet } from './network-branch-geometry.js';
import { annotationBoxes, offsetNameBox } from './network-layout-assemblies.js';
import { validTreePath } from './network-routing-cache.js';
import type { OptimizedNetworkDrawing } from './network-routing-optimization.js';
import { improvesReadability } from './network-routing-readability.js';
import type { DrawingSegment } from './network-routing.js';
import {
  lengthInside,
  compactTreePath,
  distance,
  onSegment,
  pointKey,
  required,
  samePoint,
  segments,
  treeGraph,
  treePath,
  type Box,
  type DrawingTree,
  type Point,
  type Track,
  type TreeGeometry,
} from './network-tree-geometry.js';
import { scoreTreeChange } from './network-tree-score.js';

/** Do not create a new same-net branch, geometric loop, or shared segment. */
function touchesInterior(a: DrawingSegment, b: DrawingSegment, first: Point, last: Point) {
  const x = Math.max(Math.min(a.from.x, a.to.x), Math.min(b.from.x, b.to.x));
  const y = Math.max(Math.min(a.from.y, a.to.y), Math.min(b.from.y, b.to.y));
  const right = Math.min(Math.max(a.from.x, a.to.x), Math.max(b.from.x, b.to.x));
  const bottom = Math.min(Math.max(a.from.y, a.to.y), Math.max(b.from.y, b.to.y));
  if (x > right || y > bottom) return false;
  return x < right || y < bottom || (!samePoint({ x, y }, first) && !samePoint({ x, y }, last));
}

function visibleBranches(tree: DrawingTree, terminals: ReadonlySet<string>) {
  const stop = (id: string) => terminals.has(id) || tree.adjacency.get(id)?.size !== 2;
  const visited = new Set<string>(),
    result: Point[][] = [];
  for (const [id, peers] of tree.adjacency) {
    if (!stop(id)) continue;
    for (const peer of peers) {
      let prev = id,
        next = peer;
      const path = [required(tree.points.get(id))];
      while (true) {
        const key = prev < next ? prev + '|' + next : next + '|' + prev;
        if (visited.has(key)) break;
        visited.add(key);
        path.push(required(tree.points.get(next)));
        if (stop(next)) {
          const points = compactTreePath(path);
          if (points.length >= 4) result.push(points);
          break;
        }
        const onward = required([...required(tree.adjacency.get(next))].find((p) => p !== prev));
        prev = next;
        next = onward;
      }
    }
  }
  return result;
}

/** Slide only an unbranched middle run. All engineering paths sharing the
 * two elbows are changed together. Never translate a port, a tee or a node. */
export function slideParallelRun(
  best: OptimizedNetworkDrawing,
  middle: Track,
  offset: number,
  geometry: TreeGeometry,
): OptimizedNetworkDrawing | undefined {
  const { drawing } = best,
    { from, to, netId } = middle;
  const own = drawing.tracks.filter((t) => t.netId === netId && t !== middle);
  const neighbour = (p: Point) => {
    const incident = own.filter((t) => onSegment(p, t.from, t.to));
    if (incident.length !== 1) return undefined;
    const edge = required(incident[0]);
    const far = samePoint(p, edge.from) ? edge.to : samePoint(p, edge.to) ? edge.from : undefined;
    if (!far || (from.x === to.x) === (p.x === far.x)) return undefined;
    return { edge, far };
  };
  const left = neighbour(from),
    right = neighbour(to);
  if (!left || !right) return undefined;
  const axis = from.x === to.x ? 'x' : 'y';
  const a = { ...from, [axis]: from[axis] + offset },
    b = { ...to, [axis]: to[axis] + offset };
  // Opposing arms keep their length sum. Leave enough straight line before
  // the next stop to distinguish a corner from a port or a branch dot.
  if (
    (left.far[axis] - a[axis]) * (right.far[axis] - b[axis]) >= 0 ||
    (left.far[axis] - from[axis]) * (left.far[axis] - a[axis]) <= 0 ||
    (right.far[axis] - to[axis]) * (right.far[axis] - b[axis]) <= 0 ||
    distance(left.far, a) < 12 ||
    distance(right.far, b) < 12
  )
    return undefined;
  const moved = segments([left.far, a, b, right.far]).map((t) => ({ ...t, netId }));
  const fixed = drawing.tracks.filter((t) => t !== middle && t !== left.edge && t !== right.edge);
  if (moved.some((s) => fixed.some((t) => t.netId === netId && touchesInterior(s, t, left.far, right.far))))
    return undefined;
  const paths = new Map(drawing.paths);
  let changed = false;
  for (const [id, path] of drawing.paths) {
    const i = path.findIndex((q) => samePoint(q, from)),
      j = path.findIndex((q) => samePoint(q, to));
    if (i < 0 && j < 0) continue;
    if (i <= 0 || j <= 0 || i === path.length - 1 || j === path.length - 1 || Math.abs(i - j) !== 1) return undefined;
    const next = path.slice();
    next[i] = a;
    next[j] = b;
    changed = true;
    paths.set(id, next);
  }
  if (!changed) return undefined;
  const updated = { ...drawing, paths, tracks: [...fixed, ...moved] };
  return {
    ...best,
    drawing: updated,
    metrics: scoreTreeChange(drawing, best.metrics, updated, geometry),
    method: best.method + ':slide',
  };
}
interface Shortcut {
  original: readonly Point[];
  replacement: readonly Point[];
  remaining: readonly Track[];
  savedBends: number;
  savedLength: number;
}
function shortcuts(branches: readonly Point[][], tracks: readonly Track[]): Shortcut[] {
  const options: Shortcut[] = [];
  for (const original of branches) {
    const from = required(original[0]),
      to = required(original.at(-1)),
      before = segments(original);
    const remaining = tracks.filter(
      (t) => !before.some((s) => onSegment(t.from, s.from, s.to) && onSegment(t.to, s.from, s.to)),
    );
    const mids =
      from.x === to.x || from.y === to.y
        ? [to]
        : [
            { x: from.x, y: to.y },
            { x: to.x, y: from.y },
          ];
    for (const mid of mids) {
      const replacement = compactTreePath([from, mid, to]);
      if (segments(replacement).some((s) => remaining.some((t) => touchesInterior(s, t, from, to)))) continue;
      options.push({
        original,
        replacement,
        remaining,
        savedBends: original.length - replacement.length,
        savedLength: before.reduce((n, s) => n + distance(s.from, s.to), 0) - distance(from, to),
      });
    }
  }
  return options.sort((a, b) => b.savedBends - a.savedBends || b.savedLength - a.savedLength);
}
function samePath(a: readonly Point[], b: readonly Point[]) {
  return a.length === b.length && a.every((p, i) => samePoint(p, required(b[i])));
}

/** Try a direct or single-elbow replacement between two fixed stops of a tank return tree.
 * Small drawings get at most four full scores; the untouched physical nets retain their tracks. */
export function simplifyTreeReturn(best: OptimizedNetworkDrawing, geometry: TreeGeometry): OptimizedNetworkDrawing {
  const { drawing } = best,
    { project } = drawing;
  if (
    !best.metrics.valid ||
    project.design.connections.length > 96 ||
    drawing.tracks.length > 384 ||
    project.design.connections.some((e) => e.kind !== 'ideal') ||
    project.layout.routes.some((r) => r.mode === 'manual')
  )
    return best;
  const tanks = project.design.components.filter((c) => c.typeId === 'tank');
  const seen = new Set<string>();
  let guards: Box[] | undefined,
    bodies: ReturnType<TreeGeometry['obstacles']> | undefined,
    scores = 0;
  for (const tank of tanks) {
    const end = { kind: 'port' as const, componentId: tank.id, portId: 'T' },
      port = geometry.position(project, end);
    if (!port) continue;
    const netId = drawing.tracks.find((t) => onSegment(port, t.from, t.to))?.netId;
    if (!netId || seen.has(netId)) continue;
    seen.add(netId);
    const ids = branchNet(project, end);
    const edges = project.design.connections.filter((e) => ids.has(e.id));
    if (edges.length < 2) continue;
    const anchors = edges.flatMap((e) => {
      const p = required(drawing.paths.get(e.id));
      return [required(p[0]), required(p.at(-1))];
    });
    const own = drawing.tracks.filter((t) => t.netId === netId),
      others = drawing.tracks.filter((t) => t.netId !== netId);
    const tree = treeGraph(own, anchors);
    const branches = visibleBranches(tree, new Set(anchors.map(pointKey)));
    if (!branches.length) continue;
    // The production tree has one geometric path per design connection. Discard
    // ambiguous imported routes before changing their shared geometry.
    const recover = (graph: DrawingTree, e: NetworkConnection) => {
      const p = required(drawing.paths.get(e.id));
      return treePath(graph, pointKey(required(p[0])), pointKey(required(p.at(-1))));
    };
    if (edges.some((e) => !samePath(recover(tree, e) ?? [], required(drawing.paths.get(e.id))))) continue;
    // Split tracks at the actual stops, even if a cached route omitted collinear vertices.
    const tracks: Track[] = [];
    for (const [id, peers] of tree.adjacency)
      for (const peer of peers)
        if (id < peer) tracks.push({ netId, from: required(tree.points.get(id)), to: required(tree.points.get(peer)) });
    const stops = [
      ...anchors,
      ...[...tree.adjacency].filter(([, peers]) => peers.size >= 3).map(([id]) => required(tree.points.get(id))),
    ];
    // An engineering polyline may pass straight through a physical tee. Its port lead ends there.
    const lead = (port: Point, bend: Point) =>
      stops.reduce((nearest, p) => (!samePoint(p, port) && onSegment(p, port, nearest) ? p : nearest), bend);
    for (const trial of shortcuts(branches, tracks)) {
      if (!guards) {
        const dx = new Map(best.labelOffsets?.map((o) => [o.componentId, o.dx]));
        guards = [...fixedBoxes(project), ...annotationBoxes(project).map((b) => offsetNameBox(b, dx.get(b.id) ?? 0))];
      }
      if (guards.some((box) => lengthInside(trial.replacement, box) > lengthInside(trial.original, box) + 1e-8))
        continue;
      const edited = [...trial.remaining, ...segments(trial.replacement).map((s) => ({ ...s, netId }))];
      const nextTree = treeGraph(edited, anchors),
        paths = new Map(drawing.paths);
      bodies ??= geometry.obstacles(project);
      let valid = true;
      for (const edge of edges) {
        const next = recover(nextTree, edge),
          old = required(paths.get(edge.id));
        if (!next) {
          valid = false;
          break;
        }
        if (samePath(old, next)) continue;
        // A port's initial exit direction and the entire old clear lead remain usable.
        if (
          (edge.from.kind === 'port' &&
            !onSegment(lead(required(old[0]), required(old[1])), required(next[0]), required(next[1]))) ||
          (edge.to.kind === 'port' &&
            !onSegment(
              lead(required(old.at(-1)), required(old.at(-2))),
              required(next.at(-1)),
              required(next.at(-2)),
            )) ||
          !validTreePath(project, geometry, bodies, edge, next)
        ) {
          valid = false;
          break;
        }
        paths.set(edge.id, next);
      }
      // Verify every owner before returning: a traversed shared trunk must be
      // changed coherently in all its engineering edges, or none.
      if (!valid) continue;
      const updated = { ...drawing, paths, tracks: [...others, ...edited] };
      const candidate = {
        ...best,
        drawing: updated,
        metrics: scoreTreeChange(drawing, best.metrics, updated, geometry),
      };
      if (improvesReadability(best, candidate)) return candidate;
      if (++scores >= 4) return best;
    }
  }
  return best;
}
