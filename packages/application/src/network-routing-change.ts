import { limits, type NetworkProject } from '@hyd/domain';
import { validTreePath } from './network-routing-cache.js';
import {
  pointKey,
  required,
  samePoint,
  segments,
  treeGraph,
  treePath,
  type Point,
  type Track,
  type TreeGeometry,
} from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';
import type { DrawingSegment } from './network-routing.js';

type Paths = HydraulicTreeDrawing['paths'];
// Identity is sufficient only inside one immutable planning request. Nothing
// from this optimization is valid for an imported cache or a later document.
export function fixedDrawing(before: HydraulicTreeDrawing, project: NetworkProject) {
  return before.project === project;
}
function sameRoute(a: readonly Point[], b: readonly Point[]) {
  return a === b || (a.length === b.length && a.every((p, i) => samePoint(p, required(b[i]))));
}
// Collapse coincident intervals before building a multi-tap tree. Terminals
// and real branch intersections are restored by treeGraph.
function union(lines: readonly DrawingSegment[]) {
  const axes = new Map<string, { vertical: boolean; axis: number; ranges: [number, number][] }>();
  for (const { from: a, to: b } of lines) {
    const vertical = a.x === b.x,
      axis = vertical ? a.x : a.y,
      key = (vertical ? 'v' : 'h') + axis;
    const lane = axes.get(key) ?? { vertical, axis, ranges: [] as [number, number][] };
    const u = vertical ? a.y : a.x,
      v = vertical ? b.y : b.x;
    lane.ranges.push([Math.min(u, v), Math.max(u, v)]);
    axes.set(key, lane);
  }
  const out: DrawingSegment[] = [];
  for (const { vertical, axis, ranges } of axes.values()) {
    const xy = (v: number) => (vertical ? { x: axis, y: v } : { x: v, y: axis });
    ranges.sort((a, b) => a[0] - b[0]);
    let [lo, hi] = required(ranges[0]);
    for (let i = 1; i < ranges.length; i++) {
      const [a, b] = required(ranges[i]);
      if (a > hi) {
        out.push({ from: xy(lo), to: xy(hi) });
        lo = a;
      }
      hi = Math.max(hi, b);
    }
    out.push({ from: xy(lo), to: xy(hi) });
  }
  return out;
}
function depart(p: readonly Point[], end: boolean) {
  const a = required(end ? p.at(-1) : p[0]),
    b = required(end ? p.at(-2) : p[1]);
  return Math.sign(b.x - a.x) + ',' + Math.sign(b.y - a.y);
}
/** Keep all original tracks on untouched oil nets. A changed tee invalidates its
 * entire oil net, even the paths whose endpoints did not move. Reject loops
 * and ambiguous unions instead of keeping a different shortest tree. */
export function changedDrawing(
  before: HydraulicTreeDrawing,
  project: NetworkProject,
  paths: Paths,
): HydraulicTreeDrawing | undefined {
  const ids = before.netByConnection;
  if (!ids || paths.size !== project.design.connections.length || project.design !== before.project.design) return;
  const reuse = fixedDrawing(before, project);
  const affected = new Set<string>(),
    groups = new Map<string, (readonly Point[])[]>();
  for (const edge of project.design.connections) {
    const path = paths.get(edge.id),
      old = before.paths.get(edge.id),
      id = ids.get(edge.id);
    if (!path || path.length < 2 || !old || old.length < 2 || id === undefined) return;
    if (!sameRoute(path, old)) {
      if (
        (edge.from.kind === 'port' && depart(path, false) !== depart(old, false)) ||
        (edge.to.kind === 'port' && depart(path, true) !== depart(old, true))
      )
        return;
      affected.add(id);
    }
    const group = groups.get(id) ?? [];
    group.push(path);
    groups.set(id, group);
  }
  if (!affected.size) return;
  // A compact engineering path omits collinear vertices at port leads.
  // They delimit the original proximity measurements. Preserve these cuts
  // even when a moved placement requires rebuilding an unchanged oil net.
  const cuts = new Map<string, Track[]>();
  const tracks: Track[] = [];
  for (const t of before.tracks) {
    if (affected.has(t.netId)) continue;
    if (reuse) tracks.push(t);
    else {
      // Restore the original interleaving and direction after rechecking
      // every edge. Floating-point totals depend on traversal order.
      const prior = cuts.get(t.netId) ?? [];
      prior.push(t);
      cuts.set(t.netId, prior);
      tracks.push({ ...t });
    }
  }
  for (const netId of [...cuts.keys(), ...affected]) {
    const group = required(groups.get(netId));
    const spans = group.flatMap(segments);
    if (spans.some(({ from, to }) => samePoint(from, to) || (from.x !== to.x && from.y !== to.y))) return;
    const anchors = group.flatMap((p) => [required(p[0]), required(p.at(-1))]);
    const prior = cuts.get(netId);
    if (prior) for (const t of prior) anchors.push(t.from, t.to);
    const tree = treeGraph(group.length > 1 ? union(spans) : spans, anchors);
    for (const path of group) {
      const match = treePath(tree, pointKey(required(path[0])), pointKey(required(path.at(-1))));
      if (!match || !sameRoute(match, path)) return;
    }
    if (prior) {
      let degrees = 0;
      for (const links of tree.adjacency.values()) degrees += links.size;
      if (degrees !== 2 * prior.length || prior.some((t) => !tree.adjacency.get(pointKey(t.from))?.has(pointKey(t.to))))
        return;
      continue;
    }
    for (const [a, links] of tree.adjacency)
      for (const b of links)
        if (a < b) tracks.push({ netId, from: required(tree.points.get(a)), to: required(tree.points.get(b)) });
  }
  return { ...before, project, paths, tracks };
}

/** This is an inner-loop check on a trusted generated drawing. The persisted
 * result still passes the independent complete readTreeRoutes check. */
export function validChangedPaths(before: HydraulicTreeDrawing, next: HydraulicTreeDrawing, geometry: TreeGeometry) {
  const fixed = fixedDrawing(before, next.project);
  const boxes = geometry.obstacles(next.project);
  if (next.paths.size !== next.project.design.connections.length) return false;
  for (const edge of next.project.design.connections) {
    const path = next.paths.get(edge.id);
    if (!path || path.length < 2 || path.length > 4096) return false;
    if (fixed && path === before.paths.get(edge.id)) continue;
    if (
      path.some(
        (p) =>
          !Number.isFinite(p.x) ||
          !Number.isFinite(p.y) ||
          Math.abs(p.x) > limits.canvasCoordinate ||
          Math.abs(p.y) > limits.canvasCoordinate,
      ) ||
      !validTreePath(next.project, geometry, boxes, edge, path)
    )
      return false;
  }
  return true;
}

export function changedTracks(before: HydraulicTreeDrawing, next: HydraulicTreeDrawing) {
  if (!fixedDrawing(before, next.project)) return;
  const old = new Set<Track>(before.tracks),
    fresh = new Set<Track>(next.tracks);
  const removed = before.tracks.filter((t) => !fresh.has(t)),
    added = next.tracks.filter((t) => !old.has(t));
  if (removed.length + added.length >= next.tracks.length) return;
  return [...removed, ...added];
}
