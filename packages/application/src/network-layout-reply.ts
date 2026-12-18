import { networkDefinition, networkPortAnchor, type NetworkEndpoint, type NetworkProject } from '@hyd/domain';
import { canonical } from './content.js';
import { networkArrangementLabelOffsets } from './network-arrangement-labels.js';
import { arrangeGauges, attachedGaugeIds, changedGaugeIds } from './network-gauge-layout.js';
import type { NetworkLayoutPlan, NetworkLayoutRequest } from './network-layout.js';
import { controllerIds } from './network-layout-roles.js';
import { networkTreeGeometry, type DrawingObstacle } from './network-routing.js';
import { networkTreeRouteCacheKey, readTreeRoutes } from './network-routing-cache.js';
import { onSegment, samePoint, type Point } from './network-tree-geometry.js';

type Paths = ReadonlyMap<string, readonly Point[]>;

/** Generation and reception must count the same objects, even for name-only changes and IDs shared across kinds. */
export function drawingChangeIds(before: NetworkProject, document: NetworkProject, paths: Paths): string[] {
  const changedIds: string[] = [];
  const components = new Map(before.layout.components.map((p) => [p.componentId, p]));
  for (const p of document.layout.components) {
    const old = components.get(p.componentId);
    if (!old || !samePoint(old, p) || (old.rotation ?? 0) !== (p.rotation ?? 0) || old.mirrored !== p.mirrored)
      changedIds.push(p.componentId);
  }
  changedIds.push(...changedGaugeIds(before, document));
  const oldNames = networkArrangementLabelOffsets(before),
    names = networkArrangementLabelOffsets(document);
  for (const id of new Set([...oldNames.keys(), ...names.keys()]))
    if (oldNames.get(id) !== names.get(id) && !changedIds.includes(id)) changedIds.push(id);
  const nodes = new Map(before.layout.nodes.map((p) => [p.nodeId, p]));
  for (const p of document.layout.nodes) {
    const old = nodes.get(p.nodeId);
    if (!old || !samePoint(old, p)) changedIds.push(p.nodeId);
  }
  const oldPaths = readTreeRoutes(before, networkTreeGeometry);
  const automatic = new Set(document.layout.routes.filter((r) => r.mode === 'avoid').map((r) => r.connectionId));
  for (const [id, path] of paths) {
    if (!automatic.has(id)) continue;
    const old = oldPaths?.get(id);
    if (!old || old.length !== path.length || path.some((p, i) => !old[i] || !samePoint(p, old[i])))
      changedIds.push(id);
  }
  return changedIds;
}

function sameChanges(actual: readonly string[], reported: readonly string[]) {
  if (actual.length !== reported.length) return false;
  const expected = [...actual].sort();
  return [...reported].sort().every((id, i) => expected[i] === id);
}

// readTreeRoutes validates every segment against all other symbols. The two terminal
// spans must not head back through their own symbol or run through a second port.
function terminalsClear(document: NetworkProject, paths: Paths, boxes: readonly DrawingObstacle[]) {
  const components = new Map(document.design.components.map((c) => [c.id, c]));
  const placements = new Map(document.layout.components.map((p) => [p.componentId, p]));
  const bodies = new Map(boxes.map((box) => [box.id, box]));
  function clear(end: NetworkEndpoint, next: Point | undefined) {
    if (end.kind === 'node') return true;
    const component = components.get(end.componentId),
      position = placements.get(end.componentId);
    const body = bodies.get(end.componentId);
    if (!component || !position || !body || !next) return false;
    const port = networkPortAnchor(component, position, end.portId);
    if (!port || samePoint(port, next)) return false;
    const lead = (next.x - port.x) * port.dx + (next.y - port.y) * port.dy;
    if (lead > 0) return true;
    if (lead < 0) return networkTreeGeometry.clear(port, next, [body]);
    // Fallback paths may run tangent to a filter or tank port inside the padded symbol envelope.
    return !networkDefinition(component.definition.id, component.definition.version)?.ports.some((other) => {
      const p = networkPortAnchor(component, position, other.id);
      return p && !samePoint(p, port) && onSegment(p, port, next);
    });
  }
  return document.design.connections.every((edge) => {
    const path = paths.get(edge.id);
    return !path || (clear(edge.from, path[1]) && clear(edge.to, path.at(-2)));
  });
}

function moveScope(source: NetworkProject, request: NetworkLayoutRequest) {
  const moving = new Set<string>();
  if (request.kind !== 'routing')
    for (const c of source.design.components)
      if (
        request.kind === 'arrangement' ||
        (!request.lockedIds.includes(c.id) && (!request.componentIds || request.componentIds.includes(c.id)))
      )
        moving.add(c.id);
  return moving;
}

function routeScope(source: NetworkProject, request: NetworkLayoutRequest, moving: ReadonlySet<string>) {
  if (request.kind === 'routing' && request.connectionIds) return new Set(request.connectionIds);
  if (request.kind === 'layout') {
    const controllers = controllerIds(source);
    if (request.routing !== 'avoid' || ![...moving].some((id) => !controllers.has(id))) return new Set<string>();
    if (request.componentIds)
      return new Set(
        source.design.connections
          .filter((edge) => [edge.from, edge.to].some((e) => e.kind === 'port' && moving.has(e.componentId)))
          .map((edge) => edge.id),
      );
  }
  return new Set(source.design.connections.map((edge) => edge.id));
}

/** Inspect the parsed result only. Never invoke placement, orientation selection or path search on the UI thread. */
export function layoutReplyProblem(source: NetworkProject, plan: NetworkLayoutPlan): string | null {
  const { request, document, changedIds } = plan;
  const moving = moveScope(source, request);
  const moved = new Set<string>(),
    nodes: string[] = [],
    routed: string[] = [];
  for (const [i, p] of document.layout.components.entries()) {
    const old = source.layout.components[i];
    if (!old || old.componentId !== p.componentId || p.scale !== old.scale)
      return '后台布局回复改变了元件顺序或绘图比例，未应用。';
    const turned = old.rotation !== p.rotation || old.mirrored !== p.mirrored;
    if (!turned && samePoint(old, p)) continue;
    if (!moving.has(p.componentId) || (turned && request.kind !== 'arrangement'))
      return '后台布局回复改变了受保护的元件位置或方向，未应用。';
    moved.add(p.componentId);
  }
  const boxes = networkTreeGeometry.obstacles(document);
  for (const a of boxes) {
    if (!moved.has(a.id)) continue;
    if (
      boxes.some((b) => a.id !== b.id && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)
    )
      return '后台布局回复使元件相互重叠，未应用。';
  }
  for (const [i, p] of document.layout.nodes.entries()) {
    const old = source.layout.nodes[i];
    if (!old || old.nodeId !== p.nodeId) return '后台布局回复改变了分支节点顺序，未应用。';
    if (samePoint(old, p)) continue;
    if (request.kind === 'routing' || (request.kind === 'layout' && request.junctions !== 'follow'))
      return '后台布局回复移动了受保护的分支节点，未应用。';
    nodes.push(p.nodeId);
  }
  const scope = routeScope(source, request, moving);
  let automatic = 0;
  for (const [i, route] of document.layout.routes.entries()) {
    const old = source.layout.routes[i];
    if (!old || old.connectionId !== route.connectionId) return '后台布局回复改变了管线顺序，未应用。';
    if (request.kind === 'arrangement' || (scope.has(old.connectionId) && old.mode !== 'manual')) {
      if (route.mode !== 'avoid') return '后台布局回复缺少自动避让管线，未应用。';
      automatic++;
      if (old.mode !== 'avoid') routed.push(old.connectionId);
    } else if (canonical(old) !== canonical(route)) return '后台布局回复改变了手动路径或范围外路径，未应用。';
  }
  const full =
    request.kind === 'arrangement' || (request.kind === 'routing' && request.connectionIds === null && automatic > 0);
  let paths: Paths = new Map();
  if (full && automatic > 0) {
    const saved = readTreeRoutes(document, networkTreeGeometry);
    if (!saved || saved.size !== automatic || !terminalsClear(document, saved, boxes))
      return '后台整理回复中的管线缺失、端点错误或穿过元件，未应用。';
    paths = saved;
  } else if (
    canonical(source.extensions[networkTreeRouteCacheKey]) !== canonical(document.extensions[networkTreeRouteCacheKey])
  )
    return '后台布局回复改变了受保护的走线缓存，未应用。';
  const probes =
    request.kind === 'arrangement' && attachedGaugeIds(source).size
      ? arrangeGauges(source, document, paths)
      : (source.layout.probes ?? []);
  if (!probes || canonical(document.layout.probes ?? []) !== canonical(probes))
    return '后台布局回复改变了压力表或测压线，未应用。';
  const actual = full
    ? drawingChangeIds(source, document, paths)
    : request.kind === 'layout' && request.routing === 'avoid'
      ? [...new Set([...moved, ...nodes, ...routed])]
      : [...moved, ...nodes, ...routed];
  return sameChanges(actual, changedIds) ? null : '后台布局回复的变更清单与实际图面不符，未应用。';
}
