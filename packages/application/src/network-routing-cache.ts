import { limits, networkTextLayout, type NetworkProject } from '@hyd/domain';
import { hasOpenPortDetour, hasStaggeredWorkLines } from './network-routing-readability.js';
import type { ArrangementLabelOffsets } from './network-arrangement-labels.js';
import { circuitWithoutControllers, controllerIds } from './network-layout-roles.js';
import { canonical } from './content.js';
import { samePoint, segments, type Point, type TreeGeometry } from './network-tree-geometry.js';

/** Optional drawing-only metadata. Old files need no migration; invalidated geometry uses the
 * legacy derived path until the next explicit routing command. Never read by the solver. */
export const networkTreeRouteCacheKey = 'metadata.org.deatalos.routing.c-assembly-v1';
function geometryKey(project: NetworkProject): string {
  return canonical({
    components: project.design.components,
    nodes: project.design.nodes,
    connections: project.design.connections,
    positions: project.layout.components,
    junctions: project.layout.nodes,
  });
}
/** Only explicit arrangement depends on drawing annotations. Pan, zoom and text edits
 * keep displaying the saved pipe paths even if their label clearance needs rechecking. */
function annotationGeometryKey(project: NetworkProject): string | undefined {
  const texts = project.layout.texts ?? [],
    probes = project.layout.probes ?? [];
  if (!texts.length && !probes.length) return undefined;
  return canonical({
    texts: texts.map((t) => [t.id, t.x, t.y, t.width, networkTextLayout(t).height]),
    probes: probes.map((p) => [p.probeId, p.x, p.y]),
  });
}
const previousArrangementPolicy = 'port-aware-series-v11';
const alignedPortPolicy = 'aligned-port-refinement-v12';
const arrangementPolicy = 'valve-name-clearance-v13';

/** A whole-circuit arrangement saves only the geometry that determined its
 * paths. Full keys still match older drawings and routing-only commands.
 * Both paths and names are checked against the actual, complete drawing. */
function matchesGeometry(project: NetworkProject, payload: Record<string, unknown>): boolean {
  if (payload.arrangementPolicy === arrangementPolicy) {
    const ids = controllerIds(project);
    if (ids.size && payload.geometryKey === geometryKey(circuitWithoutControllers(project, ids))) return true;
  }
  return payload.geometryKey === geometryKey(project);
}

export function saveTreeRoutes(
  project: NetworkProject,
  paths: ReadonlyMap<string, readonly Point[]>,
  purpose?: 'arrangement' | 'paste',
  labelOffsets?: ArrangementLabelOffsets,
): NetworkProject {
  const annotationKey = purpose === 'arrangement' ? annotationGeometryKey(project) : undefined;
  return {
    ...project,
    extensions: {
      ...project.extensions,
      [networkTreeRouteCacheKey]: {
        version: purpose === 'paste' && paths.size < project.design.connections.length ? 2 : 1,
        ...(purpose === 'arrangement' ? { arrangementPolicy } : {}),
        ...(purpose === 'arrangement' && labelOffsets?.length
          ? { labelOffsets: labelOffsets.map(({ componentId, dx }) => ({ componentId, dx })) }
          : {}),
        ...(annotationKey === undefined ? {} : { annotationKey }),
        geometryKey: geometryKey(project),
        paths: [...paths].map(([connectionId, points]) => ({
          connectionId,
          points: points.map(({ x, y }) => ({ x, y })),
        })),
      },
    },
  };
}
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Read only the optional presentation hint of a complete, current arrangement. */
export function readArrangementLabelRows(project: NetworkProject): unknown {
  const payload: unknown = project.extensions[networkTreeRouteCacheKey];
  if (
    !record(payload) ||
    payload.version !== 1 ||
    (payload.arrangementPolicy !== arrangementPolicy && payload.arrangementPolicy !== alignedPortPolicy) ||
    !Array.isArray(payload.labelOffsets) ||
    !payload.labelOffsets.length ||
    payload.labelOffsets.length > project.design.components.length ||
    !project.layout.routes.every((r) => r.mode === 'avoid') ||
    !matchesGeometry(project, payload)
  )
    return undefined;
  return payload.labelOffsets;
}
/** Repeating the same bounded search on its own output is a no-op until geometry or route modes change. */
export function reusableArrangement(
  project: NetworkProject,
  geometry: TreeGeometry,
): { paths: ReadonlyMap<string, readonly Point[]>; needsValveNames: boolean; refineWorkLines: boolean } | null {
  const payload: unknown = project.extensions[networkTreeRouteCacheKey];
  if (
    !record(payload) ||
    ![arrangementPolicy, alignedPortPolicy, previousArrangementPolicy].some((p) => p === payload.arrangementPolicy) ||
    !project.layout.routes.every((r) => r.mode === 'avoid')
  )
    return null;
  const paths = readTreeRoutes(project, geometry);
  if (!paths || paths.size !== project.design.connections.length) return null;
  if (payload.arrangementPolicy === previousArrangementPolicy) {
    if (project.design.connections.every((e) => e.kind === 'ideal') && hasOpenPortDetour(project, paths, geometry))
      return null;
  } else if (payload.annotationKey !== annotationGeometryKey(project)) return null;
  const needsValveNames = payload.arrangementPolicy !== arrangementPolicy;
  const refineWorkLines =
    needsValveNames &&
    project.design.connections.every((e) => e.kind === 'ideal') &&
    hasStaggeredWorkLines(project, paths);
  return { paths, needsValveNames, refineWorkLines };
}
/** Treat persisted extension content as untrusted; do not coerce or supply missing coordinates. */
export function readTreeRoutes(
  project: NetworkProject,
  geometry: TreeGeometry,
): ReadonlyMap<string, readonly Point[]> | null {
  const payload: unknown = project.extensions[networkTreeRouteCacheKey];
  if (
    !record(payload) ||
    (payload.version !== 1 && payload.version !== 2) ||
    !matchesGeometry(project, payload) ||
    !Array.isArray(payload.paths) ||
    (payload.version === 1 && payload.paths.length !== project.design.connections.length) ||
    payload.paths.length > project.design.connections.length
  )
    return null;
  const paths = new Map<string, readonly Point[]>();
  const boxes = geometry.obstacles(project);
  const rows: readonly unknown[] = payload.paths;
  for (const row of rows) {
    if (
      !record(row) ||
      typeof row.connectionId !== 'string' ||
      !Array.isArray(row.points) ||
      row.points.length < 2 ||
      row.points.length > 4096
    )
      return null;
    const edge = project.design.connections.find((e) => e.id === row.connectionId);
    // Branch edits rebase untouched pipe drawing paths as well. This cache never
    // supplies pipe length, loss parameters or a physical split.
    if (!edge || paths.has(edge.id)) return null;
    if (project.layout.routes.find((r) => r.connectionId === edge.id)?.mode !== 'avoid') continue;
    const points: Point[] = [];
    const coordinates: readonly unknown[] = row.points;
    for (const raw of coordinates) {
      if (
        !record(raw) ||
        typeof raw.x !== 'number' ||
        typeof raw.y !== 'number' ||
        !Number.isFinite(raw.x) ||
        !Number.isFinite(raw.y) ||
        Math.abs(raw.x) > limits.canvasCoordinate ||
        Math.abs(raw.y) > limits.canvasCoordinate
      )
        return null;
      points.push({ x: raw.x, y: raw.y });
    }
    if (!validTreePath(project, geometry, boxes, edge, points)) return null;
    paths.set(edge.id, points);
  }
  return paths;
}
export function validTreePath(
  project: NetworkProject,
  geometry: TreeGeometry,
  boxes: ReturnType<TreeGeometry['obstacles']>,
  edge: NetworkProject['design']['connections'][number],
  points: readonly Point[],
): boolean {
  const a = geometry.position(project, edge.from),
    b = geometry.position(project, edge.to),
    first = points[0],
    last = points.at(-1);
  if (!a || !b || !first || !last || !samePoint(a, first) || !samePoint(b, last)) return false;
  const spans = segments(points);
  for (const [i, { from, to }] of spans.entries()) {
    if (from.x !== to.x && from.y !== to.y) return false;
    const obstacles = boxes.filter(
      (box) =>
        !(
          (i === 0 && edge.from.kind === 'port' && edge.from.componentId === box.id) ||
          (i === spans.length - 1 && edge.to.kind === 'port' && edge.to.componentId === box.id)
        ),
    );
    if (!geometry.clear(from, to, obstacles)) return false;
  }
  return true;
}
