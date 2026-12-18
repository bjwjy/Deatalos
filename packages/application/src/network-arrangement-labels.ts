import { connectionGraph } from '@hyd/engine';
import {
  isNetworkActuatorType,
  networkComponentBounds,
  networkDefinition,
  networkPortLabelBounds,
  networkProbeName,
  networkTextLayout,
  type NetworkProject,
} from '@hyd/domain';
import { annotationBoxes, networkComponentNameTextWidth, offsetNameBox } from './network-layout-assemblies.js';
import { networkTreeGeometry } from './network-routing.js';
import { drawingSegmentClear } from './network-routing-axis-index.js';
import { readArrangementLabelRows, readTreeRoutes } from './network-routing-cache.js';
import { required, type Box, type Point } from './network-tree-geometry.js';

export type ArrangementLabelOffsets = readonly { readonly componentId: string; readonly dx: number }[];
type Paths = ReadonlyMap<string, readonly Point[]>;
type NameBox = Box & { readonly id: string };
const overlap = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const crosses = (points: readonly Point[], box: Box) => {
  const obstacle = [box];
  return points.some((point, i) => i > 0 && !drawingSegmentClear(required(points[i - 1]), point, obstacle));
};
export function fixedBoxes(project: NetworkProject): Box[] {
  return [...fixedCircuitBoxes(project), ...fixedAnnotationBoxes(project)];
}
export function fixedCircuitBoxes(project: NetworkProject): Box[] {
  const components = new Map(project.design.components.map((c) => [c.id, c]));
  const boxes = project.layout.components.flatMap((p) => {
    const component = required(components.get(p.componentId));
    const body = networkComponentBounds(component, p);
    const parts = body ? [body] : [];
    // Upright port letters leave usable space between their extents and the moving valve body.
    for (const port of networkDefinition(component.definition.id, component.definition.version)?.ports ?? []) {
      const label = networkPortLabelBounds(component, p, port.id);
      if (label) parts.push(label);
    }
    return parts;
  });
  return [...boxes, ...junctionBoxes(project, true)];
}
export function junctionBoxes(project: NetworkProject, includeDots: boolean): Box[] {
  const boxes: Box[] = [];
  const nodes = new Map(project.design.nodes.map((n) => [n.id, n]));
  for (const p of project.layout.nodes) {
    const name = nodes.get(p.nodeId)?.label ?? '';
    if (includeDots) boxes.push({ left: p.x - 10, right: p.x + 10, top: p.y - 10, bottom: p.y + 10 });
    if (name) {
      const width = networkComponentNameTextWidth(name);
      boxes.push({ left: p.x + 13, right: p.x + 13 + width, top: p.y - 12, bottom: p.y + 9 });
    }
  }
  return boxes;
}
/** Include the upright name, compact dial and lower connection. Reserve extra room for a disconnected status. */
export function gaugeBox(project: NetworkProject, p: Point & { readonly probeId: string }): Box {
  const g = project.controlProbes?.find((g) => g.id === p.probeId);
  const name = g ? networkProbeName(project, g) : '';
  const half = Math.max(34, Math.min(32, name.length) * 6, Math.ceil(networkComponentNameTextWidth(name) / 2) + 3);
  return { left: p.x - half, right: p.x + half, top: p.y - 49, bottom: p.y + (g?.port || g?.nodeId ? 54 : 69) };
}
export function fixedAnnotationBoxes(project: NetworkProject): Box[] {
  const boxes: Box[] = [];
  for (const t of project.layout.texts ?? [])
    boxes.push({ left: t.x, right: t.x + t.width, top: t.y, bottom: t.y + networkTextLayout(t).height });
  for (const p of project.layout.probes ?? []) boxes.push(gaugeBox(project, p));
  return boxes;
}

function clearName(
  next: NameBox,
  positions: ReadonlyMap<string, NameBox>,
  obstacles: readonly Box[],
  paths: Paths,
): boolean {
  if (obstacles.some((other) => overlap(next, other))) return false;
  for (const other of positions.values()) if (other.id !== next.id && overlap(next, other)) return false;
  for (const points of paths.values()) if (crosses(points, next)) return false;
  return true;
}
const valveSteps = [0, 24, 48] as const;
function nameOffset(box: NameBox, step: number, side: number): number {
  return side * ((box.right - box.left) / 2 + 6 + step);
}

/** Keep the name at the same baseline. Try the nearest clear side with a six-unit gap. */
function placeNames(
  project: NetworkProject,
  paths: Paths,
  names: readonly NameBox[],
  ids: ReadonlySet<string>,
  stored?: ReadonlyMap<string, number>,
): ArrangementLabelOffsets | null {
  const obstacles = fixedBoxes(project),
    positions = new Map(names.map((b) => [b.id, b])),
    offsets = [];
  if (stored) {
    const valves = new Set(project.design.components.filter((c) => c.typeId === 'valve').map((c) => c.id));
    for (const [id, dx] of stored) {
      const box = positions.get(id);
      if (!box || !(valves.has(id) ? valveSteps : [0]).some((step) => Math.abs(dx) === nameOffset(box, step, 1)))
        return null;
      positions.set(id, offsetNameBox(box, dx));
    }
    const safe = new Map(stored);
    const original = new Map(names.map((box) => [box.id, box]));
    const fallback: NameBox[] = [];
    for (const id of ids) {
      if (clearName(required(positions.get(id)), positions, obstacles, paths)) continue;
      safe.delete(id);
      fallback.push(required(original.get(id)));
    }
    // Restoring an obstructed name can cover another still-shifted caption.
    // Each restored box is examined once; independent captions keep their saved positions.
    for (const box of fallback) {
      for (const id of safe.keys()) {
        if (!overlap(box, required(positions.get(id)))) continue;
        safe.delete(id);
        fallback.push(required(original.get(id)));
      }
    }
    return [...safe].map(([componentId, dx]) => ({ componentId, dx }));
  }
  for (const id of [...ids].sort()) {
    const box = positions.get(id);
    if (!box) return null;
    const distance = (box.right - box.left) / 2 + 6;
    const choices = [distance, -distance];
    const dx = choices.find((offset) => {
      if (Math.abs(offset) !== distance) return false;
      const next = offsetNameBox(box, offset);
      return clearName(next, positions, obstacles, paths);
    });
    if (dx === undefined) return null;
    positions.set(id, offsetNameBox(box, dx));
    offsets.push({ componentId: id, dx });
  }
  return offsets;
}

/** A refined route can move only its own endpoint name, and only to a fully clear box. */
export function chooseArrangementLabelOffsets(
  project: NetworkProject,
  previous: Paths,
  proposed: Paths,
): ArrangementLabelOffsets | null {
  const names = annotationBoxes(project);
  const added = new Map<NameBox, Set<string>>();
  for (const e of project.design.connections) {
    const before = required(previous.get(e.id)),
      after = required(proposed.get(e.id));
    if (before.length === after.length && before.every((p, i) => p.x === after[i]?.x && p.y === after[i]?.y)) continue;
    for (const box of names) {
      if (!crosses(after, box) || crosses(before, box)) continue;
      const edges = added.get(box);
      if (edges) edges.add(e.id);
      else added.set(box, new Set([e.id]));
    }
  }
  if (!added.size) return [];
  const graph = connectionGraph(project);
  if (!graph.ok) return null;
  const nets = new Map(graph.value.nets.flatMap((net) => net.connectionIds.map((id) => [id, net] as const)));
  const affected = new Set<string>();
  for (const [box, ids] of added) {
    // Several engineering edges can depict the very same visible section of oil line.
    for (const net of new Set([...ids].map((id) => nets.get(id)))) {
      if (!net) return null;
      if (net.connectionIds.some((id) => crosses(required(previous.get(id)), box))) continue;
      if (!net.terminals.some((t) => t.kind === 'component' && t.ownerId === box.id)) return null;
      affected.add(box.id);
    }
  }
  return affected.size ? placeNames(project, proposed, names, affected) : [];
}

/** Clear just the actuator caption belonging to the work lines being refined. */
export function clearWorkLineActuatorName(
  project: NetworkProject,
  paths: Paths,
  lineIds: readonly string[],
  actuatorId: string,
  existing: ArrangementLabelOffsets,
  context?: {
    readonly names: readonly NameBox[];
    readonly positions: ReadonlyMap<string, NameBox>;
    readonly obstacles: readonly Box[];
  },
): ArrangementLabelOffsets | null {
  const component = project.design.components.find((c) => c.id === actuatorId);
  if (!component || !isNetworkActuatorType(component.typeId)) return null;
  const offsets = new Map(existing.map(({ componentId, dx }) => [componentId, dx]));
  const names = context?.names ?? annotationBoxes(project);
  const target = required(names.find((n) => n.id === actuatorId));
  const current = context?.positions.get(actuatorId) ?? offsetNameBox(target, offsets.get(actuatorId) ?? 0);
  if (!lineIds.some((id) => crosses(required(paths.get(id)), current))) return existing;
  const positions =
    context?.positions ?? new Map(names.map((box) => [box.id, offsetNameBox(box, offsets.get(box.id) ?? 0)]));
  const obstacles = context?.obstacles ?? fixedBoxes(project);
  for (const side of [1, -1]) {
    const dx = nameOffset(target, 0, side);
    if (!clearName(offsetNameBox(target, dx), positions, obstacles, paths)) continue;
    offsets.set(actuatorId, dx);
    return [...offsets].map(([componentId, dx]) => ({ componentId, dx }));
  }
  return null;
}

/** A valve caption crossed by its own port lead can be read outside that lead.
 * Prefer a common side and distance for the row, stopping at the first fully clear option. */
export function arrangeValveNames(
  project: NetworkProject,
  paths: Paths,
  existing: ArrangementLabelOffsets,
  previous: ReadonlyMap<string, number> = new Map(),
): ArrangementLabelOffsets {
  const valves = new Set(project.design.components.filter((c) => c.typeId === 'valve').map((c) => c.id));
  if (!valves.size && !previous.size) return existing;
  const names = annotationBoxes(project),
    positions = new Map(names.map((box) => [box.id, box]));
  const offsets = new Map(existing.map((o) => [o.componentId, o.dx]));
  for (const [id, dx] of offsets) {
    const box = positions.get(id);
    if (box) positions.set(id, offsetNameBox(box, dx));
  }
  let obstacles: Box[] | undefined;
  // A new work-line refinement may reuse a previous, still-clear pump caption.
  for (const [id, dx] of previous) {
    if (offsets.has(id)) continue;
    const box = positions.get(id);
    if (!box || !(valves.has(id) ? valveSteps : [0]).some((step) => Math.abs(dx) === nameOffset(box, step, 1)))
      continue;
    const next = offsetNameBox(box, dx);
    obstacles ??= fixedBoxes(project);
    if (clearName(next, positions, obstacles, paths)) {
      offsets.set(id, dx);
      positions.set(id, next);
    }
  }
  const dirty = new Set<string>();
  for (const edge of project.design.connections) {
    const points = paths.get(edge.id);
    if (!points) continue;
    for (const end of [edge.from, edge.to]) {
      if (
        end.kind !== 'port' ||
        !valves.has(end.componentId) ||
        offsets.has(end.componentId) ||
        dirty.has(end.componentId)
      )
        continue;
      if (crosses(points, required(positions.get(end.componentId)))) dirty.add(end.componentId);
    }
  }
  if (!dirty.size)
    return offsets.size === existing.length ? existing : [...offsets].map(([componentId, dx]) => ({ componentId, dx }));
  const rows = new Map<number, NameBox[]>();
  for (const box of names)
    if (dirty.has(box.id)) {
      const row = rows.get(box.top);
      if (row) row.push(box);
      else rows.set(box.top, [box]);
    }
  obstacles ??= fixedBoxes(project);
  for (const row of rows.values()) {
    row.sort((a, b) => a.left - b.left || a.id.localeCompare(b.id));
    let best: ArrangementLabelOffsets = [];
    for (const step of valveSteps) {
      for (const side of [1, -1]) {
        const trial = new Map(positions),
          moved = [];
        for (const box of row) {
          const dx = nameOffset(box, step, side),
            next = offsetNameBox(box, dx);
          if (!clearName(next, trial, obstacles, paths)) continue;
          trial.set(box.id, next);
          moved.push({ componentId: box.id, dx });
        }
        if (moved.length > best.length) best = moved;
        if (best.length === row.length) break;
      }
      if (best.length === row.length) break;
    }
    for (const { componentId, dx } of best) {
      positions.set(componentId, offsetNameBox(required(positions.get(componentId)), dx));
      offsets.set(componentId, dx);
    }
    // Keep the shared row position, then give remaining captions an individually clear side.
    for (const box of row) {
      if (offsets.has(box.id)) continue;
      for (const step of valveSteps) {
        const dx = [nameOffset(box, step, 1), nameOffset(box, step, -1)].find((value) =>
          clearName(offsetNameBox(box, value), positions, obstacles, paths),
        );
        if (dx === undefined) continue;
        positions.set(box.id, offsetNameBox(box, dx));
        offsets.set(box.id, dx);
        break;
      }
    }
  }
  return [...offsets].map(([componentId, dx]) => ({ componentId, dx }));
}

const verified = new WeakMap<NetworkProject, ArrangementLabelOffsets>();
function readOffsets(project: NetworkProject): ArrangementLabelOffsets {
  const rows = readArrangementLabelRows(project);
  if (!Array.isArray(rows)) return [];
  const offsets = new Map<string, number>();
  for (const raw of rows as readonly unknown[]) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('componentId' in raw) ||
      typeof raw.componentId !== 'string' ||
      !('dx' in raw) ||
      typeof raw.dx !== 'number' ||
      !Number.isFinite(raw.dx) ||
      offsets.has(raw.componentId)
    )
      return [];
    offsets.set(raw.componentId, raw.dx);
  }
  const paths = readTreeRoutes(project, networkTreeGeometry);
  if (!paths || paths.size !== project.design.connections.length) return [];
  return placeNames(project, paths, annotationBoxes(project), new Set(offsets.keys()), offsets) ?? [];
}

/** Derived drawing metadata is optional; stale, malformed or obstructed offsets are ignored. */
export function networkArrangementLabelOffsets(project: NetworkProject): ReadonlyMap<string, number> {
  let offsets = verified.get(project);
  if (!offsets) {
    offsets = readOffsets(project);
    if (Object.isFrozen(project)) verified.set(project, offsets);
  }
  return new Map(offsets.map((o) => [o.componentId, o.dx]));
}
