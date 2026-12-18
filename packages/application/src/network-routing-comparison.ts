import type { NetworkRoutingScore } from './network-tree-score.js';
import type { Box, Track } from './network-tree-geometry.js';

export interface DrawingQuality {
  readonly metrics: NetworkRoutingScore;
  readonly spacing: { horizontal: number; vertical: number; tight: number };
  readonly runs?: { count: number; excess: number };
  readonly shortJogs: number;
  readonly exceptions: number;
  readonly staggered: number;
  readonly names: { count: number; weighted: number };
  readonly ports: { count: number; length: number };
}

// A name has four units of horizontal padding. Approaching its border
// continuously reduces the charge. Along a label, the same span can cover more characters.
export function nameImpact(track: Track, box: Box, length: number) {
  const vertical = track.from.x === track.to.x;
  const depth = vertical
    ? Math.min(track.from.x - box.left, box.right - track.from.x)
    : Math.min(track.from.y - box.top, box.bottom - track.from.y);
  const fraction = Math.min(1, Math.max(0, depth / 4));
  return length * fraction * (vertical ? 1 : 1.5);
}

/** Rates use a fixed incumbent, never the number of components or a running
 * allowance accumulated from earlier candidates. A short jog is a defect
 * between bends, so its exposure is the number of bends on the drawing. */
export function regressionLimits(m: Pick<NetworkRoutingScore, 'crossings' | 'bends'>, runs = 0) {
  return {
    crossings: Math.min(3, Math.floor(m.crossings / 10)),
    bends: Math.min(6, Math.floor(m.bends / 20)),
    longLines: Math.min(3, Math.floor((runs * 3) / 100)),
    shortJogs: Math.min(3, Math.floor((m.bends * 3) / 100)),
  };
}

const epsilon = 1e-8;
// Use a bounded, dimensionless difference. Floors keep a lone short step
// from having the same influence as a long series of them.
function change(a: number, b: number, floor = 1) {
  return (a - b) / Math.max(floor, a, b);
}
/** Compare two complete routes. The primary search cost is deliberately not
 * added again. A trade requires both a clear gain and a bounded downside. */
export function compareRouteQuality(
  a: DrawingQuality,
  b: DrawingQuality,
  caps = regressionLimits(a.metrics, a.runs?.count),
  trunk?: { readonly regular: boolean; readonly bonus: number; readonly allow: boolean },
) {
  const x = a.metrics,
    y = b.metrics;

  const spacing = (q: DrawingQuality) => 3 * q.spacing.horizontal + q.spacing.vertical;
  const score =
    (trunk?.bonus ?? 0) +
    (trunk?.regular ? 10 : 25) * change(x.crossings, y.crossings) +
    20 * change(x.length, y.length) +
    15 * change(x.bends, y.bends) +
    12 * change(spacing(a), spacing(b), 144) +
    4 * change(x.longestLine, y.longestLine) +
    4 * change(x.longLines, y.longLines, 3) +
    4 * change(a.names.weighted, b.names.weighted, 42) +
    4 * change(a.ports.length, b.ports.length, 24) +
    5 * change(a.shortJogs, b.shortJogs, Math.max(3, x.bends / 10)) +
    4 * change(a.staggered, b.staggered, 2) +
    3 * change(a.exceptions, b.exceptions, 2);
  if (
    trunk?.allow === false ||
    !y.valid ||
    y.annotationCollisions > x.annotationCollisions ||
    b.spacing.tight > a.spacing.tight + epsilon ||
    (x.crossings === 0 && y.crossings > 0) ||
    y.length > x.length * 1.05 + epsilon ||
    y.longestLine > x.longestLine * 1.1 + epsilon ||
    (y.longLines > x.longLines &&
      (!a.runs || !b.runs || b.runs.excess >= a.runs.excess - epsilon || y.longestLine >= x.longestLine - epsilon)) ||
    b.spacing.horizontal > a.spacing.horizontal * 1.1 + epsilon ||
    b.spacing.vertical > a.spacing.vertical * 1.1 + epsilon ||
    b.ports.count > a.ports.count ||
    b.ports.length > a.ports.length + epsilon ||
    b.names.count > a.names.count ||
    b.names.weighted > a.names.weighted * 1.1 + epsilon ||
    b.exceptions > a.exceptions ||
    b.staggered > a.staggered
  )
    return false;
  if (
    y.crossings - x.crossings > caps.crossings ||
    y.bends - x.bends > caps.bends ||
    y.longLines - x.longLines > caps.longLines ||
    b.shortJogs - a.shortJogs > caps.shortJogs
  )
    return false;
  const trade =
    y.crossings > x.crossings ||
    y.bends > x.bends ||
    y.length > x.length + epsilon ||
    y.longestLine > x.longestLine + epsilon ||
    y.longLines > x.longLines ||
    b.shortJogs > a.shortJogs ||
    b.names.weighted > a.names.weighted + epsilon ||
    b.spacing.horizontal > a.spacing.horizontal + epsilon ||
    b.spacing.vertical > a.spacing.vertical + epsilon;
  return score > (trade ? 3 : epsilon);
}
