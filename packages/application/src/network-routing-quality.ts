import { networkDefinition, networkPortLabelBounds, parseNetworkProject, type NetworkProject } from '@hyd/domain';
import { branchAlternative } from './network-branch-alternative.js';
import {
  arrangeValveNames,
  networkArrangementLabelOffsets,
  fixedAnnotationBoxes,
  junctionBoxes,
} from './network-arrangement-labels.js';
import { annotationBoxes, offsetNameBox } from './network-layout-assemblies.js';
import { compareRouteQuality, nameImpact } from './network-routing-comparison.js';
import {
  addsTextCrossing,
  improvesReadability,
  readability,
  staggeredWorkLinePairs,
} from './network-routing-readability.js';
import type { OptimizedNetworkDrawing } from './network-routing-optimization.js';
import { changedTracks, validChangedPaths } from './network-routing-change.js';
import { trunkQuality, compareTrunks } from './network-trunk-quality.js';
import {
  distance,
  onSegment,
  required,
  segmentLengthInside,
  type Box,
  type TreeGeometry,
  type Track,
} from './network-tree-geometry.js';
import { routeHydraulicTrees, type HydraulicTreeDrawing } from './network-tree-routing.js';
import { excessRunLength, scoreHydraulicTree } from './network-tree-score.js';
import { simplifyTreeReturn, slideParallelRun } from './network-tree-simplify.js';

/** The tree contains each shared segment once. Count only the common projection
 * of parallel segments on different nets, independently of legal crossings. */
interface ClosePair {
  first: Track;
  second: Track;
  offset: number;
  priority: number;
}
export function parallelLengths(tracks: readonly Track[], pairs?: ClosePair[]) {
  let horizontal = 0,
    vertical = 0,
    tight = 0;
  for (let i = 0; i < tracks.length; i++) {
    const a = required(tracks[i]),
      v = a.from.x === a.to.x,
      axis = v ? 'x' : 'y',
      along = v ? 'y' : 'x';
    const low = Math.min(a.from[along], a.to[along]),
      high = Math.max(a.from[along], a.to[along]);
    for (let j = 0; j < i; j++) {
      const b = required(tracks[j]);
      if (a.netId === b.netId || b.from[axis] !== b.to[axis]) continue;
      const gap = Math.abs(a.from[axis] - b.from[axis]);
      if (gap >= 12 - 1e-8) continue;
      const overlap =
        Math.min(high, Math.max(b.from[along], b.to[along])) - Math.max(low, Math.min(b.from[along], b.to[along]));
      if (overlap <= 0) continue;
      if (pairs && overlap >= 24 && gap > 0)
        pairs.push({
          first: a,
          second: b,
          offset: Math.sign(a.from[axis] - b.from[axis]) * (16 - gap),
          priority: (v ? 1 : 3) * overlap,
        });
      if (v) vertical += overlap;
      else horizontal += overlap;
      if (gap < 4 - 1e-8) tight += overlap;
    }
  }
  return { horizontal, vertical, tight };
}

function nodeTails({ project, tracks }: HydraulicTreeDrawing) {
  return project.layout.nodes.filter((p) => {
    const directions = new Set<string>();
    for (const t of tracks)
      if (onSegment(p, t.from, t.to)) {
        for (const q of [t.from, t.to])
          if (p.x !== q.x || p.y !== q.y) directions.add(Math.sign(q.x - p.x) + ',' + Math.sign(q.y - p.y));
      }
    return directions.size < 2;
  }).length;
}

interface LabelMeasure {
  boxes: readonly Box[];
  lengths: number[];
  charges: number[];
}
export function obscured(
  result: OptimizedNetworkDrawing,
  source: NetworkProject | undefined,
  reuse?: { tracks: readonly Track[]; names: LabelMeasure; ports: LabelMeasure; fixed: LabelMeasure },
) {
  const { project, paths, tracks } = result.drawing;
  const offsets = source
    ? arrangeValveNames(project, paths, result.labelOffsets ?? [], networkArrangementLabelOffsets(source))
    : [];
  const dx = new Map(offsets.map((o) => [o.componentId, o.dx]));
  const names = annotationBoxes(project).map((b) => offsetNameBox(b, dx.get(b.id) ?? 0));
  const components = new Map(project.design.components.map((c) => [c.id, c]));
  const ports = project.layout.components.flatMap((q) => {
    const c = required(components.get(q.componentId));
    return (networkDefinition(c.definition.id, c.definition.version)?.ports ?? []).flatMap((port) => {
      const box = networkPortLabelBounds(c, q, port.id);
      return box ? [box] : [];
    });
  });
  function measure(boxes: readonly Box[], priceNames = false, old?: LabelMeasure) {
    let count = 0,
      length = 0,
      weighted = 0;
    const lengths: number[] = [],
      charges: number[] = [];
    for (const [i, box] of boxes.entries()) {
      const was = old?.boxes[i];
      let inside = 0,
        covered = 0;
      // Added and removed tracks both matter. A moved label is always
      // measured from scratch, even if its own ports have not moved.
      if (
        old &&
        was &&
        reuse &&
        was.left === box.left &&
        was.right === box.right &&
        was.top === box.top &&
        was.bottom === box.bottom &&
        !reuse.tracks.some((t) => segmentLengthInside(t.from, t.to, box) > 0)
      ) {
        inside = required(old.lengths[i]);
        covered = required(old.charges[i]);
      } else
        for (const t of tracks) {
          const n = segmentLengthInside(t.from, t.to, box);
          inside += n;
          if (priceNames && n > 0) covered += nameImpact(t, box, n);
        }
      charges.push(covered);
      // A touched name costs up to one more text height, continuously,
      // so barely entering a clear label is not charged a full new hit.
      if (priceNames) weighted += covered + Math.min(box.bottom - box.top, covered);
      lengths.push(inside);
      if (inside > 1e-8) {
        count++;
        length += inside;
      }
    }
    return { count, length, lengths, weighted, charges, boxes };
  }
  return {
    names: measure(names, true, reuse?.names),
    ports: measure(ports, false, reuse?.ports),
    fixed: measure([...junctionBoxes(project, false), ...fixedAnnotationBoxes(project)], false, reuse?.fixed),
  };
}

function shortensLead(before: HydraulicTreeDrawing, next: HydraulicTreeDrawing) {
  for (const edge of before.project.design.connections) {
    const a = required(before.paths.get(edge.id)),
      b = required(next.paths.get(edge.id));
    for (const first of [true, false]) {
      const end = first ? edge.from : edge.to;
      if (end.kind !== 'port') continue;
      const lead = (p: typeof a) =>
        first ? distance(required(p[0]), required(p[1])) : distance(required(p.at(-1)), required(p.at(-2)));
      if (lead(b) + 1e-8 < Math.min(lead(a), 12)) return true;
    }
  }
  return false;
}

/** Only a complete alternative can trade quality across the whole drawing.
 * Each local edit still has to improve the incumbent without any regression. */
export function preferred(
  before: OptimizedNetworkDrawing,
  next: OptimizedNetworkDrawing,
  source: NetworkProject | undefined,
  geometry: TreeGeometry,
  previous: ReturnType<typeof parallelLengths>,
  scope: 'grouped' | 'fixed' | 'local',
  allowTrade = false,
  trunk = compareTrunks(trunkQuality(before.drawing), trunkQuality(next.drawing)),
) {
  if (!next.metrics.valid || !trunk.allow) return false;
  const a = before.drawing,
    b = next.drawing,
    after = parallelLengths(b.tracks);
  if (!allowTrade) {
    const moreSpace = after.horizontal < previous.horizontal - 1e-8 || after.vertical < previous.vertical - 1e-8;
    if (
      after.horizontal > previous.horizontal + 1e-8 ||
      after.vertical > previous.vertical + 1e-8 ||
      after.tight > previous.tight + 1e-8 ||
      !improvesReadability(before, next, moreSpace || trunk.bonus > 1e-8)
    )
      return false;
  } else if (addsTextCrossing(a.project, a.paths, b.paths)) return false;
  if (nodeTails(b) > nodeTails(a) || (scope === 'fixed' && shortensLead(a, b))) return false;
  const staggered = new Set(staggeredWorkLinePairs(a.project, a.paths).map((p) => p.a.edge.id));
  const nextPairs = staggeredWorkLinePairs(b.project, b.paths);
  if (nextPairs.some((p) => !staggered.has(p.a.edge.id))) return false;
  if (!validChangedPaths(a, b, geometry)) return false;
  const orig = obscured(before, source),
    dirty = changedTracks(a, b),
    updated = obscured(next, source, dirty ? { ...orig, tracks: dirty } : undefined);
  // Both candidates preserve the component/port/node order. A fixed-position
  // edit must not exchange one obscured label for a different one. A branch
  // layout can change relative port geometry, but never trades user text.
  for (const key of ['names', 'ports', 'fixed'] as const) {
    if (scope === 'grouped' && key !== 'fixed') continue;
    const old = orig[key].lengths,
      fresh = updated[key].lengths;
    if (old.length !== fresh.length || fresh.some((n, i) => n > required(old[i]) + 1e-8)) return false;
  }
  if (!allowTrade)
    return (
      updated.names.count <= orig.names.count &&
      updated.names.length <= orig.names.length + 1e-8 &&
      updated.ports.count <= orig.ports.count &&
      updated.ports.length <= orig.ports.length + 1e-8
    );
  const checkLongRuns = next.metrics.longLines > before.metrics.longLines;
  return compareRouteQuality(
    {
      metrics: before.metrics,
      spacing: previous,
      ...(checkLongRuns ? { runs: excessRunLength(a, geometry) } : {}),
      ...readability(a),
      staggered: staggered.size,
      names: orig.names,
      ports: orig.ports,
    },
    {
      metrics: next.metrics,
      spacing: after,
      ...(checkLongRuns ? { runs: excessRunLength(b, geometry) } : {}),
      ...readability(b),
      staggered: nextPairs.length,
      names: updated.names,
      ports: updated.ports,
    },
    undefined,
    trunk,
  );
}

export function refineRouting(
  best: OptimizedNetworkDrawing,
  geometry: TreeGeometry,
  source: NetworkProject | undefined,
  placed: NetworkProject,
  policy: { crossingCost: number; reverse: boolean },
  usesBuses: boolean,
): OptimizedNetworkDrawing {
  const { project, tracks } = best.drawing;
  // Bound this optional pass independently of the primary router. Regular
  // multi-branch bus layouts retain the dedicated rail and lead policy.
  if (project.design.connections.length > 64 || tracks.length > 384 || project.layout.probes?.length) return best;
  const alternative = source && branchAlternative(source, placed);
  const fallback = best.method.endsWith(':avoid');
  if (!alternative && (fallback || usesBuses)) return best;
  const pairs: ClosePair[] = [];
  const before = parallelLengths(tracks, pairs);
  let trials = best.trials;
  const compact = alternative && parseNetworkProject(alternative);
  const grouped = compact?.ok ? compact.value : undefined;
  // Only pay for a second global search on a heavily crossed drawing.
  // Simpler runs can usually be separated by moving just two elbows.
  const dense = best.metrics.crossings >= 5 && best.metrics.crossings * 3 >= project.design.connections.length;
  let whole: OptimizedNetworkDrawing | undefined;
  if (grouped || (dense && !usesBuses && !fallback && before.horizontal + before.vertical >= 48)) {
    const r = routeHydraulicTrees(grouped ?? project, geometry, {
      junctions: grouped ? 'follow' : 'preserve',
      reverse: grouped ? false : policy.reverse,
      centralRoot: !!grouped,
      searchPolicy: { spacing: grouped ? 'branch' : 'directional', crossingCost: grouped ? 64 : policy.crossingCost },
    });
    trials++;
    if (r.ok) {
      whole = {
        drawing: r.value,
        metrics: scoreHydraulicTree(r.value, geometry),
        method: best.method + (grouped ? ':branches' : ':spacing'),
        trials,
      };
      // Preserve a previously dominant result. Comparing it to a hypothetical
      // local edit instead could sacrifice crossings for a single wider gap.
      if (preferred(best, whole, source, geometry, before, grouped ? 'grouped' : 'fixed')) return whole;
    }
  }
  // A new alternative must beat what the user would otherwise get, including
  // any safe local improvements. Apply the allowance once, never per elbow.
  const select = (incumbent: OptimizedNetworkDrawing) => {
    if (
      whole &&
      preferred(
        incumbent,
        whole,
        source,
        geometry,
        incumbent === best ? before : parallelLengths(incumbent.drawing.tracks),
        grouped ? 'grouped' : 'fixed',
        true,
      )
    )
      return { ...whole, trials };
    return { ...incumbent, trials };
  };
  if (!usesBuses && !fallback && pairs.length) {
    // A second lane can clear a port letter that obstructs the nearest lane.
    // Rebuild conflicts after each accepted change, never reuse stale tracks.
    let current = best,
      spacing = before;
    for (let pass = 0; pass < 2; pass++) {
      if (pass) {
        pairs.length = 0;
        spacing = parallelLengths(current.drawing.tracks, pairs);
      }
      const previous = current;
      search: for (const pair of pairs.sort((a, b) => b.priority - a.priority).slice(0, 4)) {
        for (const [line, offset] of [
          [pair.first, pair.offset],
          [pair.second, -pair.offset],
        ] as const) {
          for (const step of [offset, offset + 12 * Math.sign(offset)]) {
            const next = slideParallelRun(current, line, step, geometry);
            if (!next) continue;
            trials++;
            if (preferred(current, next, source, geometry, spacing, 'local')) {
              current = next;
              break search;
            }
          }
        }
      }
      if (current === previous) break;
    }
    if (current !== best) return select(current);
  }
  if (!fallback && !usesBuses && best.metrics.bends >= 12) {
    const local = simplifyTreeReturn(best, geometry);
    if (local !== best && preferred(best, local, source, geometry, before, 'local')) {
      trials++;
      return select({ ...local, method: best.method + ':return' });
    }
  }
  return select(best);
}
