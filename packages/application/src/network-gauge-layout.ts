import { limits, networkPortAnchor, networkProbeEndpoint, type NetworkProject } from '@hyd/domain';
import { fixedBoxes, gaugeBox, networkArrangementLabelOffsets } from './network-arrangement-labels.js';
import { networkComponentNameBox } from './network-layout-assemblies.js';
import { networkEndpointPosition } from './network-routing.js';
import { compactTreePath, distance, required, segments, type Box, type Point } from './network-tree-geometry.js';

type Placement = NonNullable<NetworkProject['layout']['probes']>[number];
type Direction = { readonly dx: number; readonly dy: number };
type Tap = Point & Direction;
type Paths = ReadonlyMap<string, readonly Point[]>;
const connector = 64 * 0.68;
const overlap = (a: Box, b: Box, gap: number) =>
  a.left < b.right + gap && a.right + gap > b.left && a.top < b.bottom + gap && a.bottom + gap > b.top;
const bounds = (a: Point, b: Point): Box => ({
  left: Math.min(a.x, b.x),
  right: Math.max(a.x, b.x),
  top: Math.min(a.y, b.y),
  bottom: Math.max(a.y, b.y),
});
const along = (line: Box) => line.right - line.left + line.bottom - line.top;
const inside = ({ x, y }: Point) => Math.max(Math.abs(x), Math.abs(y)) <= limits.canvasCoordinate;

export function attachedGaugeIds(project: NetworkProject) {
  return new Set((project.controlProbes ?? []).filter((p) => networkProbeEndpoint(project, p)).map((p) => p.id));
}

/** Only the working hydraulic drawing omits the attached dials. Unconnected gauges stay fixed. */
export function withoutAttachedGauges(project: NetworkProject, ids: ReadonlySet<string>): NetworkProject {
  if (!ids.size) return project;
  return {
    ...project,
    controlProbes: (project.controlProbes ?? []).filter((g) => !ids.has(g.id)),
    layout: { ...project.layout, probes: (project.layout.probes ?? []).filter((p) => !ids.has(p.probeId)) },
  };
}

function locateTap(project: NetworkProject, probeId: string): Tap | null {
  const probe = project.controlProbes?.find((p) => p.id === probeId);
  const end = probe && networkProbeEndpoint(project, probe);
  if (!end) return null;
  if (end.kind === 'node') {
    const p = networkEndpointPosition(project, end);
    return p && { ...p, dx: 0, dy: 0 };
  }
  const c = project.design.components.find((c) => c.id === end.componentId);
  const p = project.layout.components.find((p) => p.componentId === end.componentId);
  return c && p ? networkPortAnchor(c, p, end.portId) : null;
}

// A tap on a port must approach from outside the symbol. Nodes can be approached on any free side.
const nodeSides: Direction[] = [
  { dx: 0, dy: -1 },
  { dx: -1, dy: 0 },
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
];
function lead(center: Point, tap: Tap, dir: Direction, reach: number) {
  const start = { x: center.x, y: center.y + connector };
  const elbow = { x: tap.x + dir.dx * reach, y: tap.y + dir.dy * reach };
  if (start.y + 14 > elbow.y || (dir.dx && (center.x - tap.x) * dir.dx < reach)) {
    const turn = { x: start.x, y: start.y + 20 };
    if (dir.dx) return compactTreePath([start, turn, { x: elbow.x, y: turn.y }, elbow, tap]);
    return compactTreePath([start, turn, { x: tap.x, y: turn.y }, tap]);
  }
  if (dir.dx) return compactTreePath([start, { x: start.x, y: tap.y }, tap]);
  return compactTreePath([start, { x: start.x, y: elbow.y }, elbow, tap]);
}

function routeCost(path: readonly Point[], solid: readonly Box[], lines: readonly Box[]) {
  let score = (path.length - 2) * 15;
  for (const { from, to } of segments(path)) {
    const line = bounds(from, to);
    score += along(line);
    // Ignore the immediate terminal of the measured component or node.
    const last = to === path.at(-1);
    const length = along(line);
    const trimmed =
      last && length > 12
        ? bounds(from, { x: to.x + ((from.x - to.x) * 12) / length, y: to.y + ((from.y - to.y) * 12) / length })
        : line;
    for (const box of solid) if (overlap(trimmed, box, 2)) score += 600;
    for (const other of lines) {
      if (!overlap(trimmed, other, 3)) continue;
      const parallel = (line.left === line.right) === (other.left === other.right);
      score += parallel ? 220 : 55;
    }
  }
  return score;
}

function chooseGauge(project: NetworkProject, probeId: string, tap: Tap, solid: readonly Box[], lines: readonly Box[]) {
  let best: { score: number; placement: Placement; box: Box; path: Point[] } | undefined;
  const sides = tap.dx || tap.dy ? [tap] : nodeSides;
  const footprint = gaugeBox(project, { probeId, x: 0, y: 0 });
  const labelWidth = footprint.right;
  function consider(x: number, y: number, side: Direction, reach: number) {
    const center = { x, y };
    if (x === tap.x && side.dy > 0) return;
    if (best && distance(center, tap) - connector >= best.score) return;
    const box = { left: x - labelWidth, right: x + labelWidth, top: y + footprint.top, bottom: y + footprint.bottom };
    if (
      !inside({ x: box.left, y: box.top }) ||
      !inside({ x: box.right, y: box.bottom }) ||
      solid.some((b) => overlap(box, b, 12)) ||
      lines.some((b) => overlap(box, b, 10))
    )
      return;
    const path = lead(center, tap, side, reach);
    if (!path.every(inside)) return;
    // With no interior points the renderer uses its automatic vertical connector.
    if (path.length === 2 && tap.y - center.y < connector + 24) return;
    const end = required(path.at(-2));
    if ((end.x - tap.x) * side.dx + (end.y - tap.y) * side.dy < 14) return;
    if (
      segments(path)
        .slice(1)
        .some((s) => overlap(bounds(s.from, s.to), box, 1))
    )
      return;
    const score = routeCost(path, solid, lines);
    if (!best || score < best.score) {
      const points = path.slice(1, -1).map(({ x, y }) => ({ x, y }));
      best = { score, placement: { probeId, x, y, ...(points.length ? { signalPoints: points } : {}) }, box, path };
    }
  }
  // Search from the tap. Short drops suit bottom ports, taller offsets clear the actuator and adjacent text.
  for (const side of sides) {
    for (const offset of [0, 64, 88, 112, 144, 184, 208, 232, 264, 296, 380]) {
      for (const sign of offset ? [-1, 1] : [1]) {
        const x = tap.x + sign * offset;
        for (const rise of [84, 52, 116, 156, 200, 260, 336, -24, -84, -152]) {
          consider(x, tap.y - rise, side, 24);
          if (side.dy && offset && rise > 76) consider(x, tap.y - rise, side, 48);
        }
      }
    }
  }
  // Dense banks may exhaust the local slots. Expand in rows around the tap, never reuse the old, possibly distant coordinates.
  if (!best) {
    for (let ring = 1; ring <= 10 && !best; ring++) {
      for (let i = -ring; i <= ring; i++)
        for (const sign of [-1, 1])
          for (const side of sides) {
            const w = 2 * labelWidth + 22;
            consider(tap.x + i * w, tap.y - 84 + sign * ring * 128, side, 24);
            consider(tap.x + sign * ring * w, tap.y - 84 + i * 128, side, 24);
          }
    }
  }
  return best;
}

/** The finished circuit, captions, controllers and earlier gauges are immutable obstacles. */
export function arrangeGauges(
  source: NetworkProject,
  drawing: NetworkProject,
  paths: Paths,
): readonly Placement[] | null {
  const original = source.layout.probes ?? [];
  const ids = attachedGaugeIds(source);
  if (!ids.size) return original;
  const fixed = { ...drawing, layout: { ...drawing.layout, probes: original.filter((p) => !ids.has(p.probeId)) } };
  const solid = fixedBoxes(fixed);
  const offsets = networkArrangementLabelOffsets(fixed);
  const components = new Map(drawing.design.components.map((c) => [c.id, c]));
  for (const p of drawing.layout.components)
    solid.push(networkComponentNameBox(required(components.get(p.componentId)), p, offsets.get(p.componentId)));
  const lines: Box[] = [];
  function reserve(path: readonly Point[]) {
    for (const { from, to } of segments(path)) lines.push(bounds(from, to));
  }
  for (const path of paths.values()) reserve(path);
  const result: Placement[] = [];
  for (const p of original) {
    if (!ids.has(p.probeId)) {
      result.push(p);
      continue;
    }
    const tap = locateTap(drawing, p.probeId);
    if (!tap) return null;
    const choice = chooseGauge(drawing, p.probeId, tap, solid, lines);
    if (!choice) return null;
    result.push(choice.placement);
    solid.push(choice.box);
    reserve(choice.path);
  }
  return result;
}

export function changedGaugeIds(before: NetworkProject, after: NetworkProject): string[] {
  const original = before.layout.probes ?? [];
  return (after.layout.probes ?? [])
    .filter((p, i) => {
      const old = original[i];
      return (
        p.probeId !== old?.probeId ||
        p.x !== old.x ||
        p.y !== old.y ||
        JSON.stringify(p.signalPoints) !== JSON.stringify(old.signalPoints)
      );
    })
    .map((p) => p.probeId);
}
