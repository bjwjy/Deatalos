import type { NetworkConnection, NetworkEndpoint, NetworkProject, NetworkRoute } from '@hyd/domain';
import type { Point } from './network-cad.mjs';

export type TrimTrack = { edge: NetworkConnection; points: readonly Point[] };
const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const fromNode = (edge: NetworkConnection, id: string) => edge.from.kind === 'node' && edge.from.nodeId === id;

// Follow every incident ideal route from this node up to its first divergence.
// A vertex in one polyline may be in the middle of a segment in another.
export function sharedTail(id: string, tracks: readonly TrimTrack[]) {
  if (tracks.length < 2 || tracks.some((track) => track.edge.kind !== 'ideal')) return;
  const paths = tracks.map(({ edge, points }) => {
    const forward = fromNode(edge, id);
    const ordered = forward ? [...points] : [...points].reverse();
    return { edge, forward, points: ordered.filter((p, i) => !i || !same(p, ordered[i - 1]!)), index: 1 };
  });
  const start = paths[0]?.points[0];
  if (!start || paths.some((path) => !path.points[0] || !same(path.points[0], start))) return;
  let cursor = start,
    length = 0;
  const prefix = [start];
  while (paths.every((path) => path.index < path.points.length)) {
    const next = paths.map((path) => path.points[path.index]!);
    const dx = Math.sign(next[0]!.x - cursor.x),
      dy = Math.sign(next[0]!.y - cursor.y);
    if ((dx && dy) || next.some((p) => Math.sign(p.x - cursor.x) !== dx || Math.sign(p.y - cursor.y) !== dy)) break;
    const step = next.reduce((min, p) => Math.min(min, distance(cursor, p)), Infinity);
    cursor = { x: cursor.x + dx * step, y: cursor.y + dy * step };
    prefix.push(cursor);
    length += step;
    for (const path of paths) if (same(cursor, path.points[path.index]!)) path.index++;
  }
  if (!length) return;
  const complete = paths.filter((path) => path.index === path.points.length);
  if (complete.length > 1 || complete.length === paths.length) return;
  const end = complete[0];
  const existing = end && (end.forward ? end.edge.to : end.edge.from);
  const remaining = paths.filter((path) => path !== end);
  if (!existing && remaining.length < 2) return;
  return { id, prefix, length, existing, cut: cursor, consumed: end?.edge.id };
}
export type SharedTail = NonNullable<ReturnType<typeof sharedTail>>;

export function clipTrack(points: readonly Point[], start: number, end: number): Point[] {
  function skip(points: readonly Point[], length: number): Point[] {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!,
        b = points[i]!,
        span = distance(a, b);
      if (!span) continue;
      if (length < span)
        return [{ x: a.x + ((b.x - a.x) * length) / span, y: a.y + ((b.y - a.y) * length) / span }, ...points.slice(i)];
      length -= span;
    }
    return [];
  }
  return skip(skip(points, start).reverse(), end).reverse();
}

// Clip both ends on the original drawing, after excluding individually removed branches.
export function applySharedTails(
  project: NetworkProject,
  tracks: readonly TrimTrack[],
  tails: readonly SharedTail[],
): NetworkProject | undefined {
  const cuts = new Map(tails.map((tail) => [tail.id, tail]));
  const consumed = new Set(tails.map((tail) => tail.consumed));
  const nodes = project.design.nodes.filter((node) => !cuts.has(node.id));
  const positions = project.layout.nodes.filter((node) => !cuts.has(node.nodeId));
  const endpoints = new Map<string, NetworkEndpoint>();
  function rebind(tail: SharedTail): NetworkEndpoint {
    if (tail.existing) return tail.existing;
    const previous = endpoints.get(tail.id);
    if (previous) return previous;
    const id = 'j_' + crypto.randomUUID().replaceAll('-', '');
    nodes.push({ id, kind: 'ideal-hydraulic', label: '' });
    positions.push({ nodeId: id, ...tail.cut });
    const endpoint = { kind: 'node' as const, nodeId: id };
    endpoints.set(tail.id, endpoint);
    return endpoint;
  }
  const drawn = new Map(tracks.map((track) => [track.edge.id, track.points]));
  const connections: NetworkConnection[] = [];
  const replacements = new Map<string, NetworkRoute>();
  for (const edge of project.design.connections) {
    if (consumed.has(edge.id)) continue;
    const start = edge.from.kind === 'node' && cuts.get(edge.from.nodeId);
    const end = edge.to.kind === 'node' && cuts.get(edge.to.nodeId);
    if (!start && !end) {
      connections.push(edge);
      continue;
    }
    const rest = clipTrack(drawn.get(edge.id)!, start ? start.length : 0, end ? end.length : 0);
    if (rest.length < 2) return;
    const interior = rest.slice(1, -1),
      a = rest[0]!,
      b = rest.at(-1)!;
    if (!interior.length) interior.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    replacements.set(edge.id, { connectionId: edge.id, mode: 'manual', points: interior });
    connections.push({ ...edge, from: start ? rebind(start) : edge.from, to: end ? rebind(end) : edge.to });
  }
  const routes = project.layout.routes.filter(
    (route) => !consumed.has(route.connectionId) && !replacements.has(route.connectionId),
  );
  return {
    ...project,
    design: { ...project.design, nodes, connections },
    layout: { ...project.layout, nodes: positions, routes: [...routes, ...replacements.values()] },
  };
}
