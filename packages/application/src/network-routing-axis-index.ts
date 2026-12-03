import type { DrawingObstacle, DrawingPoint } from './network-routing.js';

/** A routing pass repeatedly visits the same grid lines. Build each candidate list
 * on first use and discard it along with its fixed geometry. */
export function axisCandidates<T>(
  items: readonly T[],
  intersects: (item: T, vertical: boolean, axis: number) => boolean,
): (vertical: boolean, axis: number) => readonly T[] {
  const rows = new Map<number, T[]>(),
    columns = new Map<number, T[]>();
  return (vertical, axis) => {
    const index = vertical ? columns : rows;
    let matches = index.get(axis);
    if (!matches) {
      matches = items.filter((item) => intersects(item, vertical, axis));
      index.set(axis, matches);
    }
    return matches;
  };
}

export function drawingSegmentClear(
  a: DrawingPoint,
  b: DrawingPoint,
  obstacles: readonly Omit<DrawingObstacle, 'id'>[],
): boolean {
  if (a.x !== b.x && a.y !== b.y) return false;
  return !obstacles.some((r) =>
    a.x === b.x
      ? a.x > r.left && a.x < r.right && Math.max(a.y, b.y) > r.top && Math.min(a.y, b.y) < r.bottom
      : a.y > r.top && a.y < r.bottom && Math.max(a.x, b.x) > r.left && Math.min(a.x, b.x) < r.right,
  );
}
export function indexDrawingObstacles(obstacles: readonly Omit<DrawingObstacle, 'id'>[]) {
  const candidates = axisCandidates(obstacles, (box, vertical, axis) =>
    vertical ? axis > box.left && axis < box.right : axis > box.top && axis < box.bottom,
  );
  return (a: DrawingPoint, b: DrawingPoint): boolean => {
    const vertical = a.x === b.x;
    return drawingSegmentClear(a, b, candidates(vertical, vertical ? a.x : a.y));
  };
}
