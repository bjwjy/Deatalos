import { isNetworkActuatorType, networkTextLayout, type NetworkProject } from '@hyd/domain';
import { drawingSegmentClear } from './network-routing-axis-index.js';
import {
  distance,
  onSegment,
  pointKey,
  required,
  samePoint,
  type Box,
  type Point,
  type TreeGeometry,
} from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';
import type { NetworkRoutingScore } from './network-tree-score.js';

type Paths = HydraulicTreeDrawing['paths'];

type CircuitEdge = NetworkProject['design']['connections'][number];
export interface WorkingLine {
  readonly edge: CircuitEdge;
  readonly actuator: string;
  readonly actuatorPort: string;
  readonly points: readonly Point[]; // Ordered from the working valve to its actuator.
  readonly reversed: boolean;
}

export function staggeredWorkLinePairs(project: NetworkProject, paths: Paths) {
  const types = new Map(project.design.components.map((c) => [c.id, c.typeId]));
  const valves = new Map<string, Map<string, WorkingLine | null>>();
  for (const edge of project.design.connections) {
    const { from, to } = edge;
    if (edge.kind !== 'ideal' || from.kind !== 'port' || to.kind !== 'port') continue;
    const reversed = types.get(to.componentId) === 'valve';
    const [valve, unit] = reversed ? ([to, from] as const) : ([from, to] as const);
    const type = types.get(unit.componentId),
      points = paths.get(edge.id);
    if (
      types.get(valve.componentId) !== 'valve' ||
      !type ||
      !isNetworkActuatorType(type) ||
      !['A', 'B'].includes(valve.portId) ||
      !['A', 'B'].includes(unit.portId) ||
      !points
    )
      continue;
    const ports = valves.get(valve.componentId) ?? new Map<string, WorkingLine | null>();
    ports.set(
      valve.portId,
      ports.has(valve.portId)
        ? null
        : {
            edge,
            actuator: unit.componentId,
            actuatorPort: unit.portId,
            points: reversed ? [...points].reverse() : points,
            reversed,
          },
    );
    valves.set(valve.componentId, ports);
  }
  const pairs: { a: WorkingLine; b: WorkingLine; axis: 'x' | 'y' }[] = [];
  for (const ports of valves.values()) {
    const a = ports.get('A'),
      b = ports.get('B');
    if (!a || !b || a.actuator !== b.actuator || a.actuatorPort === b.actuatorPort) continue;
    const p = a.points,
      q = b.points;
    if ((p.length !== 4 && p.length !== 5) || q.length !== p.length) continue;
    const start = required(p[0]),
      other = required(q[0]),
      bend = required(p[1]);
    const axis = start.x === bend.x ? 'y' : 'x',
      across = axis === 'x' ? 'y' : 'x';
    if (start[across] === other[across] || bend[axis] === required(q[1])[axis]) continue;
    // Pull only two matching, mirrored arms into level. Match every point of the
    // actuator end as well (including a horizontal motor's short side lead).
    const mirror = start[across] + other[across];
    const mirrored = p.every((point, i) => {
      const peer = required(q[i]);
      return (
        Math.abs(point[across] + peer[across] - mirror) < 1e-8 && (i === 1 || i === 2 || point[axis] === peer[axis])
      );
    });
    if (mirrored && required(q[1])[axis] === required(q[2])[axis] && bend[axis] === required(p[2])[axis])
      pairs.push({ a, b, axis });
  }
  return pairs;
}
export function hasStaggeredWorkLines(project: NetworkProject, paths: Paths): boolean {
  return staggeredWorkLinePairs(project, paths).length > 0;
}

/** Both existing port leads must point along the prospective straight line.
 * A necessary dogleg around another component is not a reason to run another search. */
export function hasOpenPortDetour(project: NetworkProject, paths: Paths, geometry: TreeGeometry): boolean {
  let boxes: ReturnType<TreeGeometry['obstacles']> | undefined;
  for (const { id, from, to } of project.design.connections) {
    if (from.kind !== 'port' || to.kind !== 'port') continue;
    const points = paths.get(id);
    if (!points || points.length < 4) continue;
    const start = required(points[0]),
      end = required(points.at(-1));
    if (samePoint(start, end) || (start.x !== end.x && start.y !== end.y)) continue;
    if (!onSegment(required(points[1]), start, end) || !onSegment(required(points.at(-2)), start, end)) continue;
    if (!points.some((p) => !onSegment(p, start, end))) continue;
    boxes ??= geometry.obstacles(project);
    if (
      geometry.clear(
        start,
        end,
        boxes.filter((b) => b.id !== from.componentId && b.id !== to.componentId),
      )
    )
      return true;
  }
  return false;
}

/** Tree paths are compact (real corners and endpoints). Shared jogs are visible only once. */
export function readability({ project, paths }: HydraulicTreeDrawing) {
  const component = new Map(project.design.components.map((c) => [c.id, c.typeId]));
  const shortJogs = new Set<string>(),
    families = new Map<string, Map<string, number>>();
  for (const { id, from, to } of project.design.connections) {
    const points = required(paths.get(id));
    for (let i = 1; i < points.length - 2; i++) {
      const a = required(points[i]),
        b = required(points[i + 1]);
      if (distance(a, b) <= 12) shortJogs.add([pointKey(a), pointKey(b)].sort().join('|'));
    }
    if (from.kind !== 'port' || to.kind !== 'port') continue;
    const reversed = component.get(to.componentId) === 'valve';
    const [valve, actuator] = reversed ? ([to, from] as const) : ([from, to] as const);
    const type = required(component.get(actuator.componentId));
    if (component.get(valve.componentId) !== 'valve' || !isNetworkActuatorType(type)) continue;
    const workLine = reversed ? [...points].reverse() : points;
    const start = required(workLine[0]),
      end = required(workLine.at(-1));
    const key = JSON.stringify([type, valve.portId, actuator.portId, end.x - start.x, end.y - start.y]);
    const family = families.get(key) ?? new Map<string, number>();
    const pattern = JSON.stringify(workLine.map((p) => [p.x - start.x, p.y - start.y]));
    family.set(pattern, (family.get(pattern) ?? 0) + 1);
    families.set(key, family);
  }
  let exceptions = 0;
  // Both drawings use the same component positions and endpoints and thus the same comparison families.
  for (const family of families.values()) {
    const counts = [...family.values()];
    exceptions += counts.reduce((sum, n) => sum + n, 0) - Math.max(...counts);
  }
  return { shortJogs: shortJogs.size, exceptions };
}

function crossesBox(points: readonly Point[], box: Box): boolean {
  const boxes = [box];
  return points.some((point, i) => i > 0 && !drawingSegmentClear(required(points[i - 1]), point, boxes));
}

export function addsTextCrossing(project: NetworkProject, previous: Paths, proposed: Paths): boolean {
  const textBoxes = (project.layout.texts ?? []).map((t) => ({
    left: t.x,
    right: t.x + t.width,
    top: t.y,
    bottom: t.y + networkTextLayout(t).height,
  }));
  if (!textBoxes.length) return false;
  for (const { id } of project.design.connections) {
    const next = required(proposed.get(id)),
      before = required(previous.get(id));
    if (next.length === before.length && next.every((p, i) => samePoint(p, required(before[i])))) continue;
    if (textBoxes.some((box) => crossesBox(next, box) && !crossesBox(before, box))) return true;
  }
  return false;
}

const qualityMeasures = [
  'length',
  'bends',
  'crossings',
  'near',
  'longestLine',
  'longLines',
  'annotationCollisions',
  'positionDistance',
  'score',
] as const;
type ScoredDrawing = { readonly drawing: HydraulicTreeDrawing; readonly metrics: NetworkRoutingScore };
export function improvesReadability(before: ScoredDrawing, next: ScoredDrawing, geometryImproved = false): boolean {
  if (!next.metrics.valid || qualityMeasures.some((k) => next.metrics[k] > before.metrics[k] + 1e-8)) return false;
  const a = readability(before.drawing),
    b = readability(next.drawing);
  if (b.shortJogs > a.shortJogs || b.exceptions > a.exceptions) return false;
  const better =
    geometryImproved ||
    b.shortJogs < a.shortJogs ||
    b.exceptions < a.exceptions ||
    qualityMeasures.some((k) => next.metrics[k] < before.metrics[k] - 1e-8);
  return better && !addsTextCrossing(before.drawing.project, before.drawing.paths, next.drawing.paths);
}
