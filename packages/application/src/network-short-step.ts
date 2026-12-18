import { fixedBoxes, type ArrangementLabelOffsets } from './network-arrangement-labels.js';
import { annotationBoxes, offsetNameBox } from './network-layout-assemblies.js';
import { validTreePath } from './network-routing-cache.js';
import {
  distance,
  lengthInside,
  required,
  samePoint,
  type Box,
  type Point,
  type TreeGeometry,
} from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';
import type { DrawingSegment } from './network-routing.js';

type Step = readonly [Point, Point, Point, Point];
interface Option {
  id: string;
  index: number;
  run: Step;
  axis: 'x' | 'y';
  short: number;
  long: number;
  firstShort: boolean;
}

// Geometry outside the three segments must meet the edit only at its two unchanged ends.
// Applies to every engineering owner, including another path on the same physical oil net.
function touchesFixed(run: Step, fixed: readonly DrawingSegment[]) {
  for (let i = 1; i < run.length; i++) {
    const a = required(run[i - 1]),
      b = required(run[i]);
    for (const { from: c, to: d } of fixed) {
      const x = Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)),
        y = Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
      const right = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)),
        bottom = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
      if (x > right || y > bottom) continue;
      if (x < right || y < bottom || (!samePoint({ x, y }, run[0]) && !samePoint({ x, y }, run[3]))) return true;
    }
  }
  return false;
}
function shortSteps(paths: HydraulicTreeDrawing['paths']) {
  const options: Option[] = [];
  for (const [id, path] of paths) {
    for (let i = 0; i + 3 < path.length; i++) {
      const a = required(path[i]),
        b = required(path[i + 1]),
        c = required(path[i + 2]),
        d = required(path[i + 3]);
      const axis = b.y === c.y ? 'y' : 'x',
        along = axis === 'x' ? 'y' : 'x';
      if (
        a[along] !== b[along] ||
        c[along] !== d[along] ||
        b[axis] !== c[axis] ||
        (a[axis] - b[axis]) * (d[axis] - b[axis]) >= 0
      )
        continue;
      const left = distance(a, b),
        right = distance(c, d),
        short = Math.min(left, right),
        long = Math.max(left, right);
      if (short < 4 || short >= 12 || short + long < 24 || distance(b, c) > 112) continue;
      options.push({ id, index: i, axis, run: [a, b, c, d], short, long, firstShort: left < right });
    }
  }
  return options.sort((a, b) => a.short - b.short || a.long - b.long).slice(0, 12);
}
function labelClearance(path: Step, nearby: readonly { box: Box; oldLength: number }[]) {
  let cleared = 0,
    saved = 0;
  for (const { box, oldLength } of nearby) {
    const length = lengthInside(path, box);
    if (length > oldLength + 1e-8) return undefined;
    if (length === 0 && oldLength > 0) cleared++;
    saved += oldLength - length;
  }
  return { cleared, saved };
}

/** Move two elbows on one exclusive engineering path. Preserve the old port direction and at least
 * twelve units on each new leg. Return a candidate for the caller's full geometric and quality checks. */
export function localShortStep(
  { project, paths, tracks }: HydraulicTreeDrawing,
  geometry: TreeGeometry,
  labelOffsets: ArrangementLabelOffsets = [],
): HydraulicTreeDrawing['paths'] | undefined {
  if (
    project.design.connections.length > 96 ||
    tracks.length > 384 ||
    project.design.connections.some((e) => e.kind !== 'ideal') ||
    project.layout.routes.some((r) => r.mode === 'manual')
  )
    return undefined;
  const options = shortSteps(paths);
  if (!options.length) return undefined;
  const dx = new Map(labelOffsets.map((o) => [o.componentId, o.dx]));
  const guards = [...fixedBoxes(project), ...annotationBoxes(project).map((b) => offsetNameBox(b, dx.get(b.id) ?? 0))];
  const obstacles = geometry.obstacles(project),
    owners = new Map(project.design.connections.map((e) => [e.id, e]));
  const spans = [...paths].flatMap(([owner, ps]) =>
    ps.slice(1).map((to, index) => ({ owner, index, from: required(ps[index]), to })),
  );
  let best: { id: string; line: Point[]; cleared: number; saved: number; shift: number } | undefined;
  for (const { id, index, axis, run, short, long, firstShort } of options) {
    const [a, b, c, d] = run,
      total = short + long;
    const left = Math.min(a.x, b.x, c.x, d.x),
      right = Math.max(a.x, b.x, c.x, d.x),
      top = Math.min(a.y, b.y, c.y, d.y),
      bottom = Math.max(a.y, b.y, c.y, d.y);
    const fixed = spans.filter(
      (s) =>
        (s.owner !== id || s.index < index || s.index >= index + 3) &&
        Math.min(s.from.x, s.to.x) <= right &&
        Math.max(s.from.x, s.to.x) >= left &&
        Math.min(s.from.y, s.to.y) <= bottom &&
        Math.max(s.from.y, s.to.y) >= top,
    );
    if (touchesFixed(run, fixed)) continue;
    const nearby = guards
      .filter((g) => g.left <= right && g.right >= left && g.top <= bottom && g.bottom >= top)
      .map((box) => ({ box, oldLength: lengthInside(run, box) }));
    for (const target of new Set([12, 24, total - 12, total - 24, Math.round(total / 2)])) {
      const shift = target - short;
      if (shift <= 0 || shift > 36 || target < 12 || total - target < 12) continue;
      const anchor = firstShort ? a : d,
        at = b[axis] + Math.sign(b[axis] - anchor[axis]) * shift;
      const next: Step = [a, { ...b, [axis]: at }, { ...c, [axis]: at }, d];
      const rank = labelClearance(next, nearby);
      if (!rank || touchesFixed(next, fixed)) continue;
      if (
        best &&
        (rank.cleared < best.cleared ||
          (rank.cleared === best.cleared &&
            (rank.saved < best.saved || (rank.saved === best.saved && shift >= best.shift))))
      )
        continue;
      const line = required(paths.get(id)).slice();
      line[index + 1] = next[1];
      line[index + 2] = next[2];
      if (validTreePath(project, geometry, obstacles, required(owners.get(id)), line))
        best = { id, line, ...rank, shift };
    }
  }
  return best ? new Map(paths).set(best.id, best.line) : undefined;
}
