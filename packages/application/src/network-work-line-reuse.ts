import type { NetworkEndpoint, NetworkProject } from '@hyd/domain';
import type { DrawingSegment } from './network-routing.js';
import { compactTreePath, distance, required, samePoint, type Point } from './network-tree-geometry.js';

type Port = Extract<NetworkEndpoint, { kind: 'port' }>;
interface WorkNet {
  readonly id: string;
  readonly ends: readonly Port[];
  readonly connectionIds: readonly string[];
  readonly nodeIds: readonly string[];
}
interface Section {
  readonly net: WorkNet;
  readonly from: Port;
  readonly key: string;
}
interface LineTemplate {
  offsets?: readonly Point[];
}
interface WorkLine {
  readonly upstream: string;
  readonly primary: boolean;
  readonly template: LineTemplate;
}
const isThrottle = (type: string | undefined) => type === 'throttle' || type === 'one-way-throttle';

/** Only reorder complete valve/actuator work branches. The relative order of all
 * other oil nets and their original slots is preserved. Templates live for one trial. */
export function planWorkLineReuse<T extends WorkNet>(
  nets: T[],
  project: NetworkProject,
  types: ReadonlyMap<string, string>,
): ReadonlyMap<string, WorkLine> | undefined {
  const valves = project.layout.components.filter((p) => types.get(p.componentId) === 'valve');
  if (valves.length < 2) return;
  const ports = new Map<string, Map<string, { net: T; peer: Port }>>();
  for (const net of nets) {
    if (net.ends.length !== 2 || net.connectionIds.length !== 1 || net.nodeIds.length) continue;
    for (const [i, end] of net.ends.entries()) {
      const entries = ports.get(end.componentId) ?? new Map<string, { net: T; peer: Port }>();
      entries.set(end.portId, { net, peer: required(net.ends[1 - i]) });
      ports.set(end.componentId, entries);
    }
  }
  const side = (valve: string, port: string) => {
    const first = ports.get(valve)?.get(port);
    if (!first) return;
    const sections: Section[] = [];
    let from: Port = { kind: 'port', componentId: valve, portId: port },
      next = first;
    if (isThrottle(types.get(next.peer.componentId))) {
      const throttle = next.peer,
        entry = throttle.portId;
      if (entry !== 'A' && entry !== 'B') return;
      sections.push({
        net: next.net,
        from,
        key: port + '-valve-' + types.get(throttle.componentId) + '-' + entry,
      });
      from = { ...throttle, portId: entry === 'A' ? 'B' : 'A' };
      const exit = ports.get(from.componentId)?.get(from.portId);
      if (!exit) return;
      next = exit;
    }
    const end = next.peer,
      type = types.get(end.componentId);
    if ((type !== 'cylinder' && type !== 'motor') || (end.portId !== 'A' && end.portId !== 'B')) return;
    sections.push({
      net: next.net,
      from,
      key: [port, types.get(from.componentId), from.portId, 'actuator', end.portId].join('-'),
    });
    return { sections, end, type };
  };
  const branches = valves.flatMap((p) => {
    const a = side(p.componentId, 'A'),
      b = side(p.componentId, 'B');
    if (!a || !b || a.end.componentId !== b.end.componentId || a.end.portId === b.end.portId) return [];
    const sections = [...a.sections, ...b.sections];
    // Direct A/B shapes adapt between motor and cylinder exits. A series device
    // adds a second span whose exit geometry depends on the actuator family.
    const family = JSON.stringify([sections.length === 2 ? 'direct' : a.type, ...sections.map((s) => s.key)]);
    return [{ p, motor: a.type === 'motor', family, sections }];
  });
  if (branches.length < 2) return;
  branches.sort(
    (a, b) =>
      Number(b.motor) - Number(a.motor) ||
      a.p.x - b.p.x ||
      a.p.y - b.p.y ||
      a.p.componentId.localeCompare(b.p.componentId),
  );
  // One family uses one representative; heterogeneous wiring uses one per
  // repeated family when multiple families recur. Uncovered lines use ordinary search.
  const groups = new Map<string, typeof branches>();
  for (const branch of branches) {
    const group = groups.get(branch.family);
    if (group) group.push(branch);
    else groups.set(branch.family, [branch]);
  }
  let selected = [...groups.values()].filter((group) => group.length > 1);
  if (groups.size > 1 && selected.length < 2) {
    // One representative can also cover individual A/B spans of unlike branches.
    // Pick it by how many follower spans match, before doing any route search.
    const counts = new Map<string, number>();
    for (const branch of branches)
      for (const section of branch.sections) counts.set(section.key, (counts.get(section.key) ?? 0) + 1);
    let donor = required(branches[0]),
      bestCoverage = 0;
    for (const branch of branches) {
      const coverage = branch.sections.reduce((sum, section) => sum + required(counts.get(section.key)) - 1, 0);
      if (coverage > bestCoverage) {
        donor = branch;
        bestCoverage = coverage;
      }
    }
    if (!bestCoverage) return;
    selected = [[donor, ...branches.filter((b) => b !== donor)]];
  }
  const work = new Map<string, WorkLine>();
  const indices = new Map(nets.map((net, i) => [net.id, i]));
  for (const group of selected) {
    const templates = new Map<string, LineTemplate>();
    const positions: number[] = [];
    for (const branch of group) {
      const primary = branch === group[0];
      for (const section of branch.sections) {
        const template = primary ? {} : templates.get(section.key);
        if (!template) continue;
        if (primary) templates.set(section.key, template);
        work.set(section.net.id, { upstream: section.from.componentId, primary, template });
        positions.push(required(indices.get(section.net.id)));
      }
    }
    // Move the donor ahead of its own followers only. Other nets keep their slots.
    positions.sort((a, b) => a - b);
    const ordered = positions.map((i) => required(nets[i]));
    ordered.sort((a, b) => Number(required(work.get(b.id)).primary) - Number(required(work.get(a.id)).primary));
    positions.forEach((position, i) => {
      nets[position] = required(ordered[i]);
    });
  }
  return work.size ? work : undefined;
}

export function rememberWorkLine(slot: WorkLine, points: readonly Point[], forward: boolean): void {
  if (!slot.primary) return;
  const path = compactTreePath(forward ? points : [...points].reverse());
  if (path.length < 2 || path.length > 4) return;
  const start = required(path[0]);
  slot.template.offsets = path.map((p) => ({ x: p.x - start.x, y: p.y - start.y }));
}

function mapAxis(offset: number, span: number, start: number, end: number): number {
  if (offset === 0) return start;
  if (offset === span) return end;
  return span === 0 ? start + offset : start + (offset * (end - start)) / span;
}

function conflicts(p: Point, q: Point, other: DrawingSegment): boolean {
  const { from, to } = other,
    vertical = p.x === q.x;
  const fixed = vertical ? 'x' : 'y',
    along = vertical ? 'y' : 'x';
  const overlaps = (a: number, b: number, c: number, d: number) =>
    Math.max(Math.min(a, b), Math.min(c, d)) <= Math.min(Math.max(a, b), Math.max(c, d));
  if (vertical === (from.x === to.x)) {
    return Math.abs(p[fixed] - from[fixed]) < 4 && overlaps(p[along], q[along], from[along], to[along]);
  }
  return overlaps(p[fixed], p[fixed], from[fixed], to[fixed]) && overlaps(p[along], q[along], from[along], from[along]);
}

export function reuseWorkLine(
  slot: WorkLine,
  source: Point,
  target: Point,
  forward: boolean,
  clear: (a: Point, b: Point) => boolean,
  occupied: readonly DrawingSegment[],
): readonly Point[] | undefined {
  const shape = slot.template.offsets;
  if (slot.primary || !shape) return;
  const a = forward ? source : target,
    b = forward ? target : source;
  const accept = (points: readonly Point[]) => {
    const path = compactTreePath(points);
    if (path.length < 2 || path.length > 4) return;
    let length = 0;
    for (let i = 1; i < path.length; i++) {
      const p = required(path[i - 1]),
        q = required(path[i]);
      if ((p.x !== q.x && p.y !== q.y) || !clear(p, q) || occupied.some((line) => conflicts(p, q, line))) return;
      length += distance(p, q);
    }
    if (length <= distance(a, b) + 1e-8) return forward ? path : path.reverse();
  };
  const span = required(shape.at(-1));
  const mapped = shape.map((p) => ({ x: mapAxis(p.x, span.x, a.x, b.x), y: mapAxis(p.y, span.y, a.y, b.y) }));
  const last = required(mapped.at(-1));
  if (samePoint(last, b)) return accept(mapped);
  // A straight donor line can require a perpendicular lead on either end.
  const path = accept([...mapped, b]);
  if (path) return path;
  const shifted = mapped.map((p) => ({ x: p.x + (b.x - last.x), y: p.y + (b.y - last.y) }));
  shifted[shifted.length - 1] = b;
  return accept([a, ...shifted]);
}
