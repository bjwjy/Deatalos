import type { NetworkProject } from '@hyd/domain';
import { annotationBoxes } from './network-layout-assemblies.js';
import { crossingWeight } from './network-trunk-quality.js';
import {
  distance,
  onSegment,
  pointKey,
  required,
  type Point,
  type Track,
  type TreeGeometry,
} from './network-tree-geometry.js';
import {
  indexNetTracks,
  localScope,
  scoreInteractions,
  type NetTracks,
  type Interactions,
} from './network-tree-incremental.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';

export interface NetworkRoutingScore {
  readonly valid: boolean;
  readonly length: number;
  readonly bends: number;
  readonly longestLine: number;
  readonly longLines: number;
  readonly crossings: number;
  readonly overlap: number;
  readonly foreignTouches: number;
  readonly near: number;
  readonly annotationCollisions: number;
  readonly positionDistance: number;
  readonly terms: {
    readonly length: number;
    readonly bends: number;
    readonly crossings: number;
    readonly near: number;
    readonly position: number;
  };
  readonly score: number;
}

interface VisibleLine {
  length: number;
  bends: number;
}
function physicalPorts(project: NetworkProject, geometry: TreeGeometry) {
  return new Set(
    project.design.connections
      .flatMap((e) => [e.from, e.to])
      .filter((e) => e.kind === 'port')
      .flatMap((e) => {
        const p = geometry.position(project, e);
        return p ? [pointKey(p)] : [];
      }),
  );
}
/** Stop at physical ports and tee junctions, never at redundant drawing vertices. */
function netLines(own: readonly Track[], physical: ReadonlySet<string>) {
  const lines: VisibleLine[] = [];
  const points = new Map<string, Point>(),
    adjacency = new Map<string, Set<string>>();
  for (const { from, to } of own) {
    points.set(pointKey(from), from);
    points.set(pointKey(to), to);
  }
  const allPoints = [...points.values()];
  const byX = new Map<number, Point[]>(),
    byY = new Map<number, Point[]>();
  for (const [id, p] of points) {
    adjacency.set(id, new Set());
    if (own.length <= 8) continue;
    const col = byX.get(p.x),
      row = byY.get(p.y);
    if (col) col.push(p);
    else byX.set(p.x, [p]);
    if (row) row.push(p);
    else byY.set(p.y, [p]);
  }
  for (const { from, to } of own) {
    const aligned = own.length <= 8 ? allPoints : required(from.x === to.x ? byX.get(from.x) : byY.get(from.y));
    const cuts = aligned.filter((p) => onSegment(p, from, to)).sort((a, b) => distance(from, a) - distance(from, b));
    for (let i = 1; i < cuts.length; i++) {
      const a = pointKey(required(cuts[i - 1])),
        b = pointKey(required(cuts[i]));
      if (a === b) continue;
      required(adjacency.get(a)).add(b);
      required(adjacency.get(b)).add(a);
    }
  }
  const stop = (id: string) => required(adjacency.get(id)).size !== 2 || physical.has(id),
    visited = new Set<string>();
  const edgeKey = (a: string, b: string) => [a, b].sort().join('|');
  for (const start of [...points.keys()].sort((a, b) => Number(stop(b)) - Number(stop(a))))
    for (const first of required(adjacency.get(start))) {
      if (visited.has(edgeKey(start, first))) continue;
      let previous = start,
        current = first,
        length = 0,
        bends = 0,
        direction = 0;
      for (;;) {
        visited.add(edgeKey(previous, current));
        const a = required(points.get(previous)),
          b = required(points.get(current));
        length += distance(a, b);
        const d = a.x === b.x ? 2 : 1;
        if (direction && d !== direction) bends++;
        direction = d;
        if (stop(current)) break;
        const next = [...required(adjacency.get(current))].find((id) => !visited.has(edgeKey(current, id)));
        if (!next) break;
        previous = current;
        current = next;
      }
      lines.push({ length, bends });
    }
  return lines;
}
function allLines(
  groups: ReadonlyMap<string, NetTracks>,
  physical: ReadonlySet<string>,
  reuse?: { lines: ReadonlyMap<string, VisibleLine[]>; changed: ReadonlySet<string> },
) {
  const result = new Map<string, VisibleLine[]>();
  for (const [id, g] of groups)
    result.set(id, reuse && !reuse.changed.has(id) ? required(reuse.lines.get(id)) : netLines(g.tracks, physical));
  return result;
}
/** Verify the amount above the long-run threshold only when a complete
 * alternative would increase the number of long runs. Shared trunks count once. */
export function excessRunLength(drawing: HydraulicTreeDrawing, geometry: TreeGeometry) {
  const lines = [...allLines(indexNetTracks(drawing.tracks), physicalPorts(drawing.project, geometry)).values()].flat();
  return {
    count: lines.length,
    excess: lines.reduce((sum, line) => sum + Math.max(0, line.length - longRunThreshold), 0),
  };
}
const longRunThreshold = 400;
// Interpolate the whole-line multiplier only inside the transition window.
function tierWeight(value: number, low: number, high: number, from: number, to: number): number {
  if (value <= low) return from;
  if (value >= high) return to;
  return from + ((value - low) / (high - low)) * (to - from);
}

function fixedMetrics(project: NetworkProject, geometry: TreeGeometry) {
  const boxes = geometry.obstacles(project),
    labels = annotationBoxes(project);
  const intersects = (a: { left: number; right: number; top: number; bottom: number }, b: typeof a) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  let annotationCollisions = 0;
  for (const [i, a] of labels.entries()) {
    for (const b of boxes) if (a.id !== b.id && intersects(a, b)) annotationCollisions++;
    for (const b of labels.slice(i + 1)) if (intersects(a, b)) annotationCollisions++;
  }
  const pairs = new Set<string>();
  let positionDistance = 0;
  for (const { from, to } of project.design.connections) {
    if (from.kind !== 'port' || to.kind !== 'port' || from.componentId === to.componentId) continue;
    const key = [from.componentId, to.componentId].sort().join('|');
    if (pairs.has(key)) continue;
    pairs.add(key);
    const a = required(boxes.find((b) => b.id === from.componentId)),
      b = required(boxes.find((b) => b.id === to.componentId));
    const gap = Math.max(0, a.left - b.right, b.left - a.right) + Math.max(0, a.top - b.bottom, b.top - a.bottom);
    positionDistance += gap * (gap <= 40 ? 0.25 : gap <= 120 ? 1 : 3);
  }
  const count = project.design.components.filter((c) => c.typeId !== 'controller').length;
  const bodiesClear = !boxes.some((a, i) => boxes.slice(i + 1).some((b) => intersects(a, b)));
  return { count, bodiesClear, positionDistance, annotationCollisions, crossingCost: crossingWeight(project) };
}
interface ScoreState {
  drawing: HydraulicTreeDrawing;
  geometry: TreeGeometry;
  physical: ReadonlySet<string>;
  fixed: ReturnType<typeof fixedMetrics>;
  groups: ReadonlyMap<string, NetTracks>;
  lines: ReadonlyMap<string, VisibleLine[]>;
  interactions: Interactions;
}
// Geometry and pair data die with their immutable drawing. A report retaining
// a numeric score alone must not keep the whole project alive.
const scores = new WeakMap<HydraulicTreeDrawing, { metrics: NetworkRoutingScore; state: ScoreState }>();
function total(state: ScoreState): NetworkRoutingScore {
  const { count, bodiesClear, positionDistance, annotationCollisions } = state.fixed;
  const { crossings, near, overlap: foreignOverlap, foreignTouches } = state.interactions;
  const lines = [...state.lines.values()].flat();
  const effective = lines.reduce((sum, line) => {
    const weight = line.length < 85 ? tierWeight(line.length, 65, 85, 0.5, 1) : tierWeight(line.length, 360, 440, 1, 4);
    return sum + line.length * weight;
  }, 0);
  const average = count ? effective / count : 0,
    pricedAverage = average * tierWeight(average, 180, 220, 0.25, 1);
  const length = lines.reduce((sum, l) => sum + l.length, 0),
    bends = lines.reduce((sum, l) => sum + l.bends, 0);
  const lengthCost = 16 * (pricedAverage / 100) ** 2;
  const terms = {
    length: lengthCost,
    bends: 0.5 * bends ** 2,
    crossings: state.fixed.crossingCost * crossings ** 2,
    near: (near / 40) ** 2,
    position: Math.min(count ? 0.5 * (positionDistance / count / 20) ** 2 : 0, 0.15 * lengthCost),
  };
  return {
    valid: count > 0 && bodiesClear && foreignOverlap === 0 && foreignTouches === 0,
    length,
    bends,
    longestLine: Math.max(0, ...lines.map((l) => l.length)),
    longLines: lines.filter((l) => l.length > longRunThreshold).length,
    crossings,
    overlap: foreignOverlap,
    foreignTouches,
    near,
    annotationCollisions,
    positionDistance,
    terms,
    score: Object.values(terms).reduce((a, b) => a + b, 0),
  };
}

/** Score foreign contacts and all original price terms. Callback-based repair
 * inspections may permit shared terminals and must not seed ordinary edits. */
export function scoreHydraulicTree(
  drawing: HydraulicTreeDrawing,
  geometry: TreeGeometry,
  sharedTerminal?: (point: Point, a: string, b: string) => boolean,
  conflict?: (point: Point, a: string, b: string) => void,
): NetworkRoutingScore {
  const groups = indexNetTracks(drawing.tracks);
  return fullScore(drawing, geometry, groups, sharedTerminal, conflict);
}
function fullScore(
  drawing: HydraulicTreeDrawing,
  geometry: TreeGeometry,
  groups: ReadonlyMap<string, NetTracks>,
  sharedTerminal?: (point: Point, a: string, b: string) => boolean,
  conflict?: (point: Point, a: string, b: string) => void,
) {
  const physical = physicalPorts(drawing.project, geometry);
  const state = {
    drawing,
    geometry,
    physical,
    groups,
    fixed: fixedMetrics(drawing.project, geometry),
    lines: allLines(groups, physical),
    interactions: scoreInteractions(drawing.tracks, groups, sharedTerminal, conflict),
  };
  const result = total(state);
  if (result.valid && !sharedTerminal && !conflict) scores.set(drawing, { metrics: result, state });
  return result;
}

/** Reprice a local edit to an immutable drawing. The exact baseline and
 * geometry provider identify the physical ports, station spacing and labels. */
export function scoreTreeChange(
  before: HydraulicTreeDrawing,
  metrics: NetworkRoutingScore,
  after: HydraulicTreeDrawing,
  geometry: TreeGeometry,
  onMode?: (mode: 'incremental' | 'full') => void,
): NetworkRoutingScore {
  const remembered = scores.get(before);
  const base = remembered && remembered.metrics === metrics ? remembered.state : undefined;
  const groups = indexNetTracks(after.tracks);
  const scope =
    base && base.drawing === before && base.geometry === geometry && before.project === after.project
      ? localScope(base.groups, groups, after.tracks.length)
      : undefined;
  if (!base || !scope) {
    onMode?.('full');
    return fullScore(after, geometry, groups);
  }
  onMode?.('incremental');
  const state = {
    ...base,
    drawing: after,
    groups,
    lines: allLines(groups, base.physical, { lines: base.lines, changed: scope.changed }),
    interactions: scoreInteractions(after.tracks, groups, undefined, undefined, { previous: base.interactions, scope }),
  };
  const result = total(state);
  if (result.valid) scores.set(after, { metrics: result, state });
  return result;
}
