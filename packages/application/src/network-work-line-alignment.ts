import { connectionGraph } from '@hyd/engine';
import { clearWorkLineActuatorName, fixedBoxes } from './network-arrangement-labels.js';
import { annotationBoxes, offsetNameBox } from './network-layout-assemblies.js';
import { validTreePath } from './network-routing-cache.js';
import { improvesReadability, staggeredWorkLinePairs, type WorkingLine } from './network-routing-readability.js';
import type { OptimizedNetworkDrawing } from './network-routing-optimization.js';
import { scoreHydraulicTree } from './network-tree-score.js';
import { required, segments, type Point, type Track, type Box, type TreeGeometry } from './network-tree-geometry.js';
import type { DrawingSegment } from './network-routing.js';

function closeSegments(a: DrawingSegment, b: DrawingSegment) {
  const gap = (axis: 'x' | 'y') =>
    Math.max(
      Math.min(a.from[axis], a.to[axis]) - Math.max(b.from[axis], b.to[axis]),
      Math.min(b.from[axis], b.to[axis]) - Math.max(a.from[axis], a.to[axis]),
    );
  // The scorer uses four drawing units for foreign proximity. Include corners.
  return gap('x') < 4 && gap('y') < 4;
}
/** Limit the length hidden by each individual label or obstacle, even when an
 * old route already crosses it. Boundary-only contact has zero interior length. */
function lengthInside(points: readonly Point[], box: Box): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const a = required(points[i - 1]),
      b = required(points[i]);
    if (a.x === b.x) {
      if (a.x > box.left && a.x < box.right)
        length += Math.max(0, Math.min(box.bottom, Math.max(a.y, b.y)) - Math.max(box.top, Math.min(a.y, b.y)));
    } else if (a.y > box.top && a.y < box.bottom) {
      length += Math.max(0, Math.min(box.right, Math.max(a.x, b.x)) - Math.max(box.left, Math.min(a.x, b.x)));
    }
  }
  return length;
}
function moveElbows(line: WorkingLine, axis: 'x' | 'y', level: number): readonly Point[] | null {
  const { points } = line,
    bend = required(points[1])[axis],
    start = required(points[0])[axis],
    far = required(points[3])[axis];
  if (Math.sign(level - start) !== Math.sign(bend - start) || Math.sign(far - level) !== Math.sign(far - bend))
    return null;
  const moved = points.map((p, i) => (i === 1 || i === 2 ? { ...p, [axis]: level } : p));
  return line.reversed ? moved.reverse() : moved;
}

/** One bounded edit per mirrored valve/actuator pair. Each work line must own its
 * entire ideal net, so replacing its tracks cannot detach another connection. */
export function alignWorkLinePairs(best: OptimizedNetworkDrawing, geometry: TreeGeometry): OptimizedNetworkDrawing {
  const { project } = best.drawing,
    pairs = staggeredWorkLinePairs(project, best.drawing.paths);
  if (!pairs.length) return best;
  const graph = connectionGraph(project);
  if (!graph.ok) return best;
  const ownNet = new Map(
    graph.value.nets
      .filter((n) => n.connectionIds.length === 1 && n.nodeIds.length === 0)
      .map((n) => [required(n.connectionIds[0]), n.id]),
  );
  const byNet = new Map<string, Track[]>();
  for (const track of best.drawing.tracks) {
    const group = byNet.get(track.netId) ?? [];
    group.push(track);
    byNet.set(track.netId, group);
  }
  let offsets = best.labelOffsets ?? [];
  const dx = new Map(offsets.map((o) => [o.componentId, o.dx]));
  const names = annotationBoxes(project);
  const namePositions = new Map(names.map((box) => [box.id, offsetNameBox(box, dx.get(box.id) ?? 0)]));
  const obstacles = fixedBoxes(project);
  const bodies = geometry.obstacles(project),
    paths = new Map(best.drawing.paths);
  let changed = false;
  for (const { a, b, axis } of pairs) {
    const aNet = ownNet.get(a.edge.id),
      bNet = ownNet.get(b.edge.id);
    if (!aNet || !bNet || aNet === bNet) continue;
    const aLevel = required(a.points[1])[axis],
      bLevel = required(b.points[1])[axis],
      start = required(a.points[0])[axis];
    // Start near the center, leaving room at both ends. An existing level moves just one arm.
    const levels = [
      (aLevel + bLevel) / 2,
      ...[aLevel, bLevel].sort((x, y) => Math.abs(x - start) - Math.abs(y - start)),
    ];
    // Each candidate lies inside the two polylines' combined extent. Restrict exact checks
    // to this local window once per pair, even for long repeated valve banks.
    const points = [...a.points, ...b.points];
    const left = Math.min(...points.map((p) => p.x)) - 4,
      right = Math.max(...points.map((p) => p.x)) + 4;
    const top = Math.min(...points.map((p) => p.y)) - 4,
      bottom = Math.max(...points.map((p) => p.y)) + 4;
    const actuatorName = required(namePositions.get(a.actuator));
    const moveName = lengthInside(a.points, actuatorName) > 0 || lengthInside(b.points, actuatorName) > 0;
    // The pair may move only its own already-obstructed caption, and only to a fully clear position.
    const protectedBoxes = [
      ...obstacles,
      ...[...namePositions.values()].filter((name) => !(moveName && name.id === a.actuator)),
    ];
    const localBoxes = protectedBoxes.filter(
      (r) => r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom,
    );
    const occupied: Track[] = [];
    for (const tracks of byNet.values())
      for (const track of tracks) {
        if (
          Math.max(track.from.x, track.to.x) >= left &&
          Math.min(track.from.x, track.to.x) <= right &&
          Math.max(track.from.y, track.to.y) >= top &&
          Math.min(track.from.y, track.to.y) <= bottom
        )
          occupied.push(track);
      }
    for (const level of levels) {
      const changes: { id: string; net: string; points: readonly Point[]; tracks: Track[] }[] = [];
      for (const [line, net] of [
        [a, aNet],
        [b, bNet],
      ] as const) {
        if (required(line.points[1])[axis] === level) continue;
        const before = required(paths.get(line.edge.id)),
          next = moveElbows(line, axis, level);
        if (
          !next ||
          !validTreePath(project, geometry, bodies, line.edge, next) ||
          localBoxes.some((box) => lengthInside(next, box) > lengthInside(before, box) + 1e-8)
        )
          break;
        const tracks = segments(next).map((s) => ({ ...s, netId: net }));
        const tooClose = tracks.some((s) => occupied.some((t) => t.netId !== net && closeSegments(s, t)));
        if (tooClose) break;
        changes.push({ id: line.edge.id, net, points: next, tracks });
      }
      if (changes.length !== Number(aLevel !== level) + Number(bLevel !== level)) continue;
      if (
        changes.length === 2 &&
        required(changes[0]).tracks.some((s) => required(changes[1]).tracks.some((t) => closeSegments(s, t)))
      )
        continue;
      if (moveName) {
        const proposed = new Map(paths);
        for (const change of changes) proposed.set(change.id, change.points);
        const nextOffsets = clearWorkLineActuatorName(project, proposed, [a.edge.id, b.edge.id], a.actuator, offsets, {
          names,
          positions: namePositions,
          obstacles,
        });
        if (!nextOffsets) continue;
        if (nextOffsets !== offsets) {
          offsets = nextOffsets;
          const shifted = offsets.find((o) => o.componentId === a.actuator);
          if (shifted)
            namePositions.set(a.actuator, offsetNameBox(required(names.find((n) => n.id === a.actuator)), shifted.dx));
        }
      }
      for (const change of changes) {
        paths.set(change.id, change.points);
        byNet.set(change.net, change.tracks);
      }
      changed = true;
      break;
    }
  }
  if (!changed) return best;
  const drawing = { ...best.drawing, paths, tracks: [...byNet.values()].flat() };
  const next = { ...best, labelOffsets: offsets, drawing, metrics: scoreHydraulicTree(drawing, geometry) };
  return improvesReadability(best, next, true) ? next : best;
}
