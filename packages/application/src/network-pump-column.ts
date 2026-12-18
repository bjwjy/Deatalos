import {
  isNetworkActuatorType,
  networkPortAnchor,
  type NetworkProject,
  type NetworkPlacement,
  type NetworkEndpoint,
} from '@hyd/domain';

import { compactVerticalColumn, planNetworkComponentPositions } from './network-layout-placement.js';
import { readability, staggeredWorkLinePairs } from './network-routing-readability.js';
import { required } from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';
import type { NetworkRoutingScore } from './network-tree-score.js';

type Paths = HydraulicTreeDrawing['paths'];
type Port = Extract<NetworkEndpoint, { kind: 'port' }>;
type Scored = { drawing: HydraulicTreeDrawing; metrics: NetworkRoutingScore };

// A real three-way joint has three distinct outgoing directions. Two edges
// leaving together would draw a second dot somewhere along the shared span.
function atBranch(project: NetworkProject, paths: Paths) {
  const directions = new Set<string>();
  for (const e of project.design.connections) {
    if (e.from.kind !== 'node' && e.to.kind !== 'node') continue;
    const line = paths.get(e.id),
      first = e.from.kind === 'node';
    const a = line?.at(first ? 0 : -1),
      b = line?.at(first ? 1 : -2);
    if (!a || !b) return false;
    directions.add([Math.sign(b.x - a.x), Math.sign(b.y - a.y)].join(','));
  }
  return directions.size === 3;
}

// Require actual port roles and a single return net. Never infer the station
// from component names, connection order or the location of a user label.
export function pumpColumn(project: NetworkProject, paths: Paths, source: NetworkProject): NetworkProject | undefined {
  const { components, connections, nodes } = project.design;
  if (
    components.length !== 4 ||
    nodes.length > 1 ||
    nodes[0]?.label ||
    connections.length !== 5 + nodes.length ||
    project.layout.probes?.length ||
    project.layout.texts?.length ||
    source.layout.routes.some((r) => r.mode === 'manual')
  )
    return;
  const pump = components.find((c) => c.typeId === 'pump'),
    tank = components.find((c) => c.typeId === 'tank'),
    valve = components.find((c) => c.typeId === 'valve'),
    actuator = components.find((c) => isNetworkActuatorType(c.typeId));
  if (!pump || !tank || !valve || !actuator) return;
  const at = (id: string) => required(project.layout.components.find((p) => p.componentId === id));
  const old = at(pump.id);
  // Use only the geometry the user can see. A previous edit may have
  // already turned the pump upright without straightening the tank lead.
  const foldedReturn = connections.some(
    ({ id, from, to }) =>
      from.kind === 'port' &&
      to.kind === 'port' &&
      from.portId === 'T' &&
      to.portId === 'T' &&
      (paths.get(id)?.length ?? 0) > 4,
  );
  if (!old.rotation && (nodes.length ? atBranch(project, paths) : !foldedReturn)) return;
  if (
    networkPortAnchor(valve, at(valve.id), 'P')?.dy !== 1 ||
    networkPortAnchor(valve, at(valve.id), 'T')?.dy !== 1 ||
    networkPortAnchor(tank, at(tank.id), 'T')?.dy !== -1
  )
    return;
  const role = (t: Port) =>
    t.componentId === valve.id && t.portId === 'T'
      ? 'valve'
      : t.componentId === tank.id && t.portId === 'T'
        ? 'tank'
        : t.componentId === pump.id && t.portId === 'S'
          ? 'pump'
          : undefined;
  const returns = new Set<string>(),
    work = new Set<string>();
  let supply = false;
  for (const e of connections) {
    if (e.kind !== 'ideal') return;
    const [a, b] = e.from.kind === 'port' && e.from.componentId === valve.id ? [e.from, e.to] : [e.to, e.from];
    if (a.kind === 'port' && a.componentId === valve.id && b.kind === 'port') {
      if (a.portId === 'P' && b.componentId === pump.id && b.portId === 'P') {
        supply = true;
        continue;
      }
      if ((a.portId === 'A' || a.portId === 'B') && b.componentId === actuator.id && b.portId === a.portId) {
        work.add(a.portId);
        continue;
      }
    }
    if (nodes.length !== Number(e.from.kind === 'node') + Number(e.to.kind === 'node')) return;
    for (const t of [a, b])
      if (t.kind === 'port') {
        const key = role(t);
        if (!key) return;
        returns.add(key);
      }
  }
  if (!supply || work.size !== 2 || returns.size !== 3) return;
  // Repack before routing. Turning only the pump at its old centre can put
  // the tank on the wrong side of the suction lead.
  const upright: NetworkPlacement = old.rotation ? { ...old, rotation: 0 } : old;
  if (networkPortAnchor(pump, upright, 'P')?.dy !== -1 || networkPortAnchor(pump, upright, 'S')?.dy !== 1) return;
  const station = {
    ...project,
    layout: { ...project.layout, components: project.layout.components.map((p) => (p === old ? upright : p)) },
  };
  const plan = planNetworkComponentPositions(station, new Set(components.map((c) => c.id)), 'follow', 'compact');
  if (!plan.ok) return;
  const packed = {
    ...station,
    layout: {
      ...station.layout,
      components: station.layout.components.map((p) => ({ ...p, ...plan.value.get(p.componentId) })),
    },
  };
  const result = compactVerticalColumn(packed, 'follow') ?? packed;
  const y = (id: string) => required(result.layout.components.find((p) => p.componentId === id)).y;
  return y(actuator.id) < y(valve.id) && y(valve.id) < y(pump.id) ? result : undefined;
}

// Prefer the legible supply direction and a single, real return junction.
// Allow one more elbow around the pump, with a bounded increase in length.
export function preferPumpColumn(before: Scored, next: Scored) {
  const a = before.metrics,
    b = next.metrics;
  if (
    !b.valid ||
    b.crossings > a.crossings ||
    b.annotationCollisions > a.annotationCollisions ||
    b.near > a.near + 1e-8 ||
    b.bends > a.bends + 1 ||
    b.length > a.length * 1.05 + 1e-8 ||
    b.longestLine > a.longestLine * 1.1 + 1e-8 ||
    b.longLines > a.longLines
  )
    return false;
  const { project, paths } = next.drawing;
  if (project.design.nodes.length && !atBranch(project, paths)) return false;
  return (
    !staggeredWorkLinePairs(project, paths).length &&
    readability(next.drawing).shortJogs <= readability(before.drawing).shortJogs
  );
}
