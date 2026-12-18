import { isNetworkActuatorType, networkPortAnchor, type NetworkConnection, type NetworkProject } from '@hyd/domain';
import { annotationBoxes } from './network-layout-assemblies.js';
import { compactTreePath, required, type Point, type TreeGeometry } from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';

type Paths = HydraulicTreeDrawing['paths'];
type RailPort = 'P' | 'T';
interface Feed {
  id: string;
  fromValve: boolean;
  port: Point;
  level: number;
}
interface Column {
  id: string;
  actuator?: string;
  feeds: Partial<Record<RailPort, Feed>>;
  work: Map<string, { id: string; port: string }>;
}
interface CompleteColumn extends Column {
  actuator: string;
  feeds: Record<RailPort, Feed>;
}
function complete(c: Column): c is CompleteColumn {
  return !!(
    c.actuator &&
    c.feeds.P &&
    c.feeds.T &&
    c.work.size === 2 &&
    c.work.get('A')?.port !== c.work.get('B')?.port
  );
}

// Trace ports, not component labels or connection order. Only rebuild a pair of existing level rails
// serving independent four-port directional valves, with one two-port load in each column.
function parallelStation({ project, paths }: HydraulicTreeDrawing) {
  const { components, connections } = project.design;
  const valves = components.filter((c) => c.typeId === 'valve'),
    pumps = components.filter((c) => c.typeId === 'pump'),
    tanks = components.filter((c) => c.typeId === 'tank');
  if (
    pumps.length !== 1 ||
    tanks.length !== 1 ||
    valves.length < 2 ||
    components.length !== 2 + 2 * valves.length ||
    connections.length !== 1 + 4 * valves.length ||
    project.layout.nodes.length ||
    project.layout.texts?.length ||
    project.layout.probes?.length ||
    project.layout.routes.some((r) => r.mode === 'manual')
  )
    return undefined;
  const pump = required(pumps[0]),
    tank = required(tanks[0]);
  const columns = new Map<string, Column>(valves.map((v) => [v.id, { id: v.id, work: new Map(), feeds: {} }]));
  const loads = new Set(components.filter((c) => isNetworkActuatorType(c.typeId)).map((c) => c.id));
  let intake: NetworkConnection | undefined;
  for (const e of connections) {
    if (e.kind !== 'ideal' || e.from.kind !== 'port' || e.to.kind !== 'port') return undefined;
    const a = e.from,
      b = e.to;
    const col = columns.get(a.componentId) ?? columns.get(b.componentId);
    if (!col) {
      const [s, t] = a.componentId === pump.id ? [a, b] : [b, a];
      if (intake || s.componentId !== pump.id || s.portId !== 'S' || t.componentId !== tank.id || t.portId !== 'T')
        return undefined;
      intake = e;
      continue;
    }
    const fromValve = a.componentId === col.id,
      v = fromValve ? a : b,
      other = fromValve ? b : a;
    if (other.componentId === pump.id || other.componentId === tank.id) {
      const key: RailPort = other.componentId === pump.id ? 'P' : 'T';
      const path = paths.get(e.id);
      if (v.portId !== key || other.portId !== key || col.feeds[key] || !path || path.length < 3) return undefined;
      const start = fromValve ? 0 : path.length - 1,
        dir = fromValve ? 1 : -1;
      const port = required(path[start]),
        corner = required(path[start + dir]),
        next = required(path[start + 2 * dir]);
      if (port.x !== corner.x || corner.y <= port.y || corner.y !== next.y) return undefined;
      col.feeds[key] = { id: e.id, fromValve, port, level: corner.y };
    } else {
      if (
        !loads.has(other.componentId) ||
        (col.actuator && col.actuator !== other.componentId) ||
        (v.portId !== 'A' && v.portId !== 'B') ||
        (other.portId !== 'A' && other.portId !== 'B') ||
        col.work.has(v.portId) ||
        !paths.has(e.id)
      )
        return undefined;
      col.actuator = other.componentId;
      col.work.set(v.portId, { id: e.id, port: other.portId });
    }
  }
  const row = [...columns.values()];
  if (!intake || !row.every(complete) || new Set(row.map((c) => c.actuator)).size !== row.length) return undefined;
  const first = required(row[0]).feeds;
  if (
    first.T.level - first.P.level !== 40 ||
    row.some(
      ({ feeds: { P, T } }) =>
        P.level !== first.P.level ||
        T.level !== first.T.level ||
        P.port.y !== first.P.port.y ||
        P.port.y !== T.port.y ||
        P.port.x >= T.port.x,
    )
  )
    return undefined;
  return { pump, tank, intake, row: row.sort((a, b) => a.feeds.P.port.x - b.feeds.P.port.x) };
}

const point = (x: number, y: number): Point => ({ x, y });

/** Compact independent columns and lift the two continuous rails together. A single station return
 * joins below the pump. The caller compares this candidate against the actual incumbent. */
export function compactParallelRails(
  drawing: HydraulicTreeDrawing,
  geometry: TreeGeometry,
): { project: NetworkProject; paths: Paths } | undefined {
  const station = parallelStation(drawing);
  if (!station) return undefined;
  const { project, paths } = drawing,
    { row, pump, tank, intake } = station,
    first = required(row[0]).feeds;
  const positions = new Map(project.layout.components.map((c) => [c.componentId, c]));
  const source = networkPortAnchor(pump, required(positions.get(pump.id)), 'P');
  const suction = networkPortAnchor(pump, required(positions.get(pump.id)), 'S');
  const drain = networkPortAnchor(tank, required(positions.get(tank.id)), 'T');
  if (
    !source ||
    !suction ||
    !drain ||
    source.dy !== -1 ||
    suction.dy !== 1 ||
    drain.dy !== -1 ||
    source.x !== suction.x ||
    source.y >= suction.y
  )
    return undefined;
  const valves = new Set(row.map((c) => c.id));
  const names = annotationBoxes(project).filter((b) => valves.has(b.id));
  const rise = Math.floor(
    Math.min(24, first.P.level - Math.max(...names.map((b) => b.bottom)) - 12, first.P.level - first.P.port.y - 40),
  );
  if (rise <= 0) return undefined;
  const boxes = new Map(geometry.obstacles(project).map((b) => [b.id, b]));
  const frames = row.map((c) => {
    const v = required(boxes.get(c.id)),
      load = required(boxes.get(c.actuator));
    return { left: Math.min(v.left, load.left), right: Math.max(v.right, load.right) };
  });
  const gap = Math.min(...frames.slice(1).map((b, i) => b.left - required(frames[i]).right));
  const pack = Math.min(24, Math.floor(gap - 24));
  if (pack < 0) return undefined;
  const supplyY = first.P.level - rise,
    returnY = first.T.level - rise,
    side = source.x !== drain.x;
  const py = returnY + (side ? 36 : 44),
    sy = py + suction.y - source.y,
    ty = sy + (side ? 48 : 100),
    join = sy + (side ? 12 : 32);
  const deltas = new Map<string, Point>([
    [pump.id, point(0, py - source.y)],
    [tank.id, point(0, ty - drain.y)],
  ]);
  const output = new Map(paths);
  const intakePath = compactTreePath([
    point(source.x, sy),
    point(source.x, join),
    point(drain.x, join),
    point(drain.x, ty),
  ]);
  output.set(
    intake.id,
    intake.from.kind === 'port' && intake.from.componentId === pump.id ? intakePath : intakePath.reverse(),
  );
  for (const [i, c] of row.entries()) {
    const dx = pack * ((row.length - 1) / 2 - i);
    if (dx) {
      deltas.set(c.id, point(dx, 0));
      deltas.set(c.actuator, point(dx, 0));
      for (const { id } of c.work.values())
        output.set(
          id,
          required(paths.get(id)).map((p) => point(p.x + dx, p.y)),
        );
    }
    for (const key of ['P', 'T'] as const) {
      const feed = c.feeds[key],
        x = feed.port.x + dx,
        start = point(x, feed.port.y);
      const rx = side ? drain.x : source.x - 56;
      const updated = compactTreePath(
        key === 'P'
          ? [start, point(x, supplyY), point(source.x, supplyY), point(source.x, py)]
          : [start, point(x, returnY), point(rx, returnY), point(rx, join), point(drain.x, join), point(drain.x, ty)],
      );
      output.set(feed.id, feed.fromValve ? updated : updated.reverse());
    }
  }
  const moved = {
    ...project,
    layout: {
      ...project.layout,
      components: project.layout.components.map((c) => {
        const d = deltas.get(c.componentId);
        return d ? { ...c, x: c.x + d.x, y: c.y + d.y } : c;
      }),
    },
  };
  const bounds = geometry.obstacles(moved);
  if (
    bounds.some((a, i) =>
      bounds.slice(i + 1).some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
    )
  )
    return undefined;
  return { project: moved, paths: output };
}
