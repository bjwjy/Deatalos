import { onSegment, pointKey, required, samePoint, type Track, type Point } from './network-tree-geometry.js';

export interface NetTracks {
  tracks: Track[];
  indices: number[];
}
export function indexNetTracks(tracks: readonly Track[]) {
  const nets = new Map<string, NetTracks>();
  for (const [i, t] of tracks.entries()) {
    let net = nets.get(t.netId);
    if (!net) {
      net = { tracks: [], indices: [] };
      nets.set(t.netId, net);
    }
    net.tracks.push(t);
    net.indices.push(i);
  }
  return nets;
}

interface PairCost {
  i: number;
  j: number;
  near: number;
  overlap: number;
}
interface Contact {
  a: string;
  b: string;
  crossing: boolean;
}
export interface Interactions {
  costs: PairCost[];
  contacts: Contact[];
  near: number;
  overlap: number;
  crossings: number;
  foreignTouches: number;
}
export interface LocalScope {
  changed: Set<string>;
  oldToNew: Map<number, number>;
}
// Ordinals also protect reused results when otherwise identical tracks were
// re-created, interleaved in a different global order, or split at new points.
export function localScope(
  before: ReadonlyMap<string, NetTracks>,
  after: ReadonlyMap<string, NetTracks>,
  size: number,
): LocalScope | undefined {
  const changed = new Set<string>();
  let affected = 0;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id),
      next = after.get(id);
    if (
      old &&
      next &&
      old.tracks.length === next.tracks.length &&
      old.tracks.every((t, i) => {
        const peer = required(next.tracks[i]);
        return t === peer || (samePoint(t.from, peer.from) && samePoint(t.to, peer.to));
      })
    )
      continue;
    changed.add(id);
    affected += Math.max(old?.tracks.length ?? 0, next?.tracks.length ?? 0);
    if (changed.size > 4 || affected > Math.max(12, size * 0.4)) return undefined;
  }
  const oldToNew = new Map<number, number>();
  for (const [id, net] of before)
    if (!changed.has(id)) {
      const next = required(after.get(id));
      net.indices.forEach((previous, i) => oldToNew.set(previous, required(next.indices[i])));
    }
  return { changed, oldToNew };
}
const overlap = (a: number, b: number, c: number, d: number) =>
  Math.max(0, Math.min(Math.max(a, b), Math.max(c, d)) - Math.max(Math.min(a, b), Math.min(c, d)));
function nearLength(a: Track, b: Track): number {
  const av = a.from.x === a.to.x,
    bv = b.from.x === b.to.x;
  const axis = av ? a.from.x : a.from.y,
    other = bv ? b.from.x : b.from.y;
  const low = av ? Math.min(a.from.y, a.to.y) : Math.min(a.from.x, a.to.x),
    high = av ? Math.max(a.from.y, a.to.y) : Math.max(a.from.x, a.to.x);
  const bLow = bv ? Math.min(b.from.y, b.to.y) : Math.min(b.from.x, b.to.x),
    bHigh = bv ? Math.max(b.from.y, b.to.y) : Math.max(b.from.x, b.to.x);
  if (av === bv) {
    const gap = Math.abs(axis - other);
    return gap > 0 && gap < 4 ? overlap(low, high, bLow, bHigh) : 0;
  }
  return Math.max(bLow - axis, axis - bHigh, 0) < 4 ? overlap(low, high, other - 4, other + 4) : 0;
}

export function scoreInteractions(
  tracks: readonly Track[],
  nets: ReadonlyMap<string, NetTracks>,
  sharedTerminal?: (point: Point, a: string, b: string) => boolean,
  conflict?: (point: Point, a: string, b: string) => void,
  reuse?: { previous: Interactions; scope: LocalScope },
): Interactions {
  const costs: PairCost[] = [],
    classified: Contact[] = [];
  if (reuse) {
    const { scope, previous } = reuse;
    for (const c of previous.costs) {
      const i = scope.oldToNew.get(c.i),
        j = scope.oldToNew.get(c.j);
      if (i !== undefined && j !== undefined) costs.push({ ...c, i: Math.min(i, j), j: Math.max(i, j) });
    }
    for (const c of previous.contacts) if (!scope.changed.has(c.a) && !scope.changed.has(c.b)) classified.push(c);
  }
  const contacts = new Map<string, { p: Point; a: string; b: string }>();
  const examine = (i: number, j: number) => {
    const a = required(tracks[i]),
      b = required(tracks[j]);
    if (a.netId === b.netId) return;
    // Both nearLength directions are zero when the bounding boxes are this far apart.
    if (
      Math.max(a.from.x, a.to.x) + 4 <= Math.min(b.from.x, b.to.x) ||
      Math.max(b.from.x, b.to.x) + 4 <= Math.min(a.from.x, a.to.x) ||
      Math.max(a.from.y, a.to.y) + 4 <= Math.min(b.from.y, b.to.y) ||
      Math.max(b.from.y, b.to.y) + 4 <= Math.min(a.from.y, a.to.y)
    )
      return;
    const near = (nearLength(a, b) + nearLength(b, a)) / 2;
    let overlap = 0;
    if (near) costs.push({ i, j, near, overlap });
    const av = a.from.x === a.to.x,
      bv = b.from.x === b.to.x;
    let p: Point;
    if (av === bv) {
      const axis = av ? 'x' : 'y',
        along = av ? 'y' : 'x';
      if (a.from[axis] !== b.from[axis]) return;
      const lo = Math.max(Math.min(a.from[along], a.to[along]), Math.min(b.from[along], b.to[along]));
      const hi = Math.min(Math.max(a.from[along], a.to[along]), Math.max(b.from[along], b.to[along]));
      overlap = Math.max(0, hi - lo);
      if (overlap) costs.push({ i, j, near: 0, overlap });
      if (hi > lo && conflict) {
        const mid = (lo + hi) / 2;
        conflict(av ? { x: a.from.x, y: mid } : { x: mid, y: a.from.y }, a.netId, b.netId);
      }
      if (hi < lo) return;
      p = av ? { x: a.from.x, y: lo } : { x: lo, y: a.from.y };
    } else {
      const [v, h] = av ? [a, b] : [b, a];
      p = { x: v.from.x, y: h.from.y };
      if (!onSegment(p, v.from, v.to) || !onSegment(p, h.from, h.to)) return;
    }
    const ids = [a.netId, b.netId].sort();
    contacts.set(pointKey(p) + '|' + ids.join('|'), { p, a: a.netId, b: b.netId });
  };

  const active = reuse ? tracks.flatMap((t, i) => (reuse.scope.changed.has(t.netId) ? [i] : [])) : [];
  for (let i = 0; i < tracks.length; i++) {
    if (!reuse || reuse.scope.changed.has(required(tracks[i]).netId))
      for (let j = i + 1; j < tracks.length; j++) examine(i, j);
    else for (const j of active) if (j > i) examine(i, j);
  }
  const directions = (p: Point, netId: string) => {
    const out = new Set<string>();
    for (const t of required(nets.get(netId)).tracks)
      if (onSegment(p, t.from, t.to))
        for (const q of [t.from, t.to]) {
          if (q.x < p.x) out.add('L');
          if (q.x > p.x) out.add('R');
          if (q.y < p.y) out.add('U');
          if (q.y > p.y) out.add('D');
        }
    return [...out].sort().join('');
  };
  for (const { p, a, b } of contacts.values()) {
    if (sharedTerminal?.(p, a, b)) continue;
    const da = directions(p, a),
      db = directions(p, b);
    const crossing = (da === 'LR' && db === 'DU') || (db === 'LR' && da === 'DU');
    classified.push({ a, b, crossing });
    if (!crossing) conflict?.(p, a, b);
  }

  // Restore the original global (i,j) addition order, even after an edited
  // net moved to the end of the array. Fractional near distances stay exact.
  if (reuse) costs.sort((a, b) => a.i - b.i || a.j - b.j);
  let near = 0,
    overlap = 0,
    crossings = 0;
  for (const cost of costs) {
    near += cost.near;
    overlap += cost.overlap;
  }
  for (const c of classified) if (c.crossing) crossings++;
  return { costs, contacts: classified, near, overlap, crossings, foreignTouches: classified.length - crossings };
}
