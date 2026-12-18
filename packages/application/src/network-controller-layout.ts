import { limits, networkComponentPresentationBounds, type NetworkProject } from '@hyd/domain';
import {
  fixedCircuitBoxes,
  fixedAnnotationBoxes,
  networkArrangementLabelOffsets,
} from './network-arrangement-labels.js';
import { networkComponentNameBox } from './network-layout-assemblies.js';
import { required, type Box, type Point } from './network-tree-geometry.js';

const sideGap = 56;
const stackGap = 24;

function circuitBounds(project: NetworkProject, paths: Iterable<readonly Point[]>): Box {
  const names = networkArrangementLabelOffsets(project);
  const components = new Map(project.design.components.map((c) => [c.id, c]));
  const boxes = fixedCircuitBoxes(project);
  for (const p of project.layout.components)
    boxes.push(networkComponentNameBox(required(components.get(p.componentId)), p, names.get(p.componentId)));
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const b of boxes) {
    left = Math.min(left, b.left);
    right = Math.max(right, b.right);
    top = Math.min(top, b.top);
    bottom = Math.max(bottom, b.bottom);
  }
  for (const path of paths)
    for (const p of path) {
      left = Math.min(left, p.x);
      right = Math.max(right, p.x);
      top = Math.min(top, p.y);
      bottom = Math.max(bottom, p.y);
    }
  return { left, right, top, bottom };
}

/** A distant note must not pull the controller away from the circuit. Only
 * annotations actually blocking a candidate column push it outwards. */
function sideOrigin(frame: Box, top: number, width: number, height: number, annotations: Box[]) {
  let right = Math.ceil(frame.right + sideGap),
    left = Math.floor(frame.left - sideGap - width);
  const blockers = annotations.filter((b) => b.bottom + stackGap > top && b.top < top + height + stackGap);
  for (const b of blockers.sort((a, b) => a.left - b.left))
    if (right < b.right + stackGap && right + width + stackGap > b.left) right = Math.ceil(b.right + stackGap);
  for (const b of blockers.sort((a, b) => b.right - a.right))
    if (left < b.right + stackGap && left + width + stackGap > b.left) left = Math.floor(b.left - width - stackGap);
  const canRight = right + width <= limits.canvasCoordinate;
  const canLeft = left >= -limits.canvasCoordinate;
  if (!canLeft && !canRight) return null;
  return canRight && (!canLeft || right - frame.right <= frame.left - left - width + 1) ? right : left;
}

/** Use the finished drawing, including valve name offsets and outer pipe bends.
 * Only x/y change and the original component order survives the merge. */
export function dockControllers(
  source: NetworkProject,
  circuit: NetworkProject,
  ids: ReadonlySet<string>,
  paths: Iterable<readonly Point[]>,
): NetworkProject | null {
  const frame = circuitBounds(circuit, paths);
  const placements = new Map(circuit.layout.components.map((p) => [p.componentId, p]));
  const original = new Map(source.layout.components.map((p) => [p.componentId, p]));
  const items = source.design.components
    .filter((c) => ids.has(c.id))
    .map((c) => {
      const p = required(original.get(c.id));
      const local = { ...p, x: 0, y: 0 };
      const body = required(networkComponentPresentationBounds(c, local) ?? undefined);
      const name = networkComponentNameBox(c, local);
      return {
        p,
        halfWidth: Math.ceil(Math.max(body.right, -body.left, name.right)),
        above: Math.ceil(-body.top),
        below: Math.ceil(name.bottom),
      };
    });
  const halfWidth = Math.max(...items.map((i) => i.halfWidth));
  // Keep small groups in a column. For a large controller bank, distribute
  // items evenly instead of stretching a short circuit over the entire canvas.
  const rowStep = items.reduce((sum, i) => sum + i.above + i.below + stackGap, 0) / items.length;
  const capacity = Math.max(
    3,
    Math.ceil(Math.sqrt(items.length)),
    Math.floor((frame.bottom - frame.top + stackGap) / rowStep),
  );
  const columns = Math.ceil(items.length / capacity);
  const rows = Math.ceil(items.length / columns);
  const columnStep = 2 * halfWidth + stackGap;
  const width = columns * columnStep - stackGap;
  // A rotated or enlarged symbol should consume space only in its own row.
  const rowHeights = Array.from({ length: rows }, () => 0);
  for (const [index, item] of items.entries()) {
    const row = index % rows;
    rowHeights[row] = Math.max(required(rowHeights[row]), item.above + item.below);
  }
  let height = -stackGap;
  const rowTops = rowHeights.map((size) => {
    const start = height + stackGap;
    height = start + size;
    return start;
  });
  const center = frame.top + (frame.bottom - frame.top) * 0.4;
  const top = Math.max(
    -limits.canvasCoordinate,
    Math.min(Math.round(center - height / 2), limits.canvasCoordinate - height),
  );
  const left = sideOrigin(frame, top, width, height, fixedAnnotationBoxes(circuit));
  if (left === null) return null;
  for (const [index, { p, above, below }] of items.entries()) {
    const column = Math.floor(index / rows);
    const x = left + halfWidth + column * columnStep;
    const row = index % rows;
    const inset = Math.round((required(rowHeights[row]) - above - below) / 2);
    const y = top + required(rowTops[row]) + inset + above;
    placements.set(p.componentId, { ...p, x, y });
  }
  return {
    ...source,
    layout: {
      ...circuit.layout,
      components: source.layout.components.map((p) => required(placements.get(p.componentId))),
    },
  };
}
