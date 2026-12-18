import {
  isNetworkActuatorType,
  limits,
  networkComponentPresentationBounds,
  networkPortAnchor,
  type NetworkComponent,
  type NetworkDrawingBounds,
  type NetworkPlacement,
  type NetworkProject,
} from '@hyd/domain';
import { connectionGraph } from '@hyd/engine';
import { required } from './network-tree-geometry.js';

type Components = ReadonlyMap<string, NetworkComponent>;

function stationAndBranches(source: NetworkProject, components: Components) {
  const pumps = source.design.components.filter((c) => c.typeId === 'pump');
  const tanks = source.design.components.filter((c) => c.typeId === 'tank');
  if (pumps.length !== 1 || tanks.length !== 1) return undefined;
  const station = new Set(
    source.design.components.filter((c) => ['pump', 'relief', 'tank'].includes(c.typeId)).map((c) => c.id),
  );
  const neighbors = new Map<string, string[]>();
  for (const id of components.keys()) if (!station.has(id)) neighbors.set(id, []);
  for (const { from, to } of source.design.connections) {
    if (
      from.kind !== 'port' ||
      to.kind !== 'port' ||
      !neighbors.has(from.componentId) ||
      !neighbors.has(to.componentId)
    )
      continue;
    required(neighbors.get(from.componentId)).push(to.componentId);
    required(neighbors.get(to.componentId)).push(from.componentId);
  }
  const unseen = new Set(neighbors.keys()),
    branches: Set<string>[] = [];
  let multipleActuators = false;
  for (const first of unseen) {
    const branch = new Set([first]);
    let actuators = 0,
      valves = 0;
    for (const id of branch) {
      unseen.delete(id);
      const { typeId } = required(components.get(id));
      if (isNetworkActuatorType(typeId)) actuators++;
      if (typeId === 'valve') valves++;
      for (const next of required(neighbors.get(id))) if (unseen.has(next)) branch.add(next);
    }
    if (!actuators || !valves) return undefined;
    if (actuators > 1) multipleActuators = true;
    branches.push(branch);
  }
  if (branches.length < 2 || !multipleActuators) return undefined;

  // A junction within a working circuit belongs with its load. Only pack groups independently when
  // all explicit junctions are on the two shared station rails and every group reaches both rails.
  const graph = connectionGraph(source);
  if (!graph.ok) return undefined;
  const rail = (ownerId: string, portId: string) =>
    graph.value.nets.find((net) => net.terminals.some((p) => p.ownerId === ownerId && p.portId === portId));
  const supply = rail(required(pumps[0]).id, 'P'),
    tank = rail(required(tanks[0]).id, 'T');
  if (!supply || !tank || supply === tank || rail(required(pumps[0]).id, 'S') !== tank) return undefined;
  if (graph.value.nets.some((net) => net !== supply && net !== tank && net.nodeIds.length)) return undefined;
  for (const id of station) {
    if (components.get(id)?.typeId === 'relief' && (rail(id, 'P') !== supply || rail(id, 'T') !== tank))
      return undefined;
  }
  for (const ids of branches) {
    if (![supply, tank].every((net) => net.terminals.some((p) => ids.has(p.ownerId)))) return undefined;
  }
  return { station, branches };
}

function alignBranchPorts(source: NetworkProject, components: Components, branches: readonly ReadonlySet<string>[]) {
  const positions = new Map(source.layout.components.map((p) => [p.componentId, p]));
  // A small vertical displacement between matching symbols creates an extra
  // step in a shared rail. Never align across independent branch boundaries.
  for (const ids of branches) {
    const rows = new Map<string, NetworkPlacement[]>();
    for (const id of ids) {
      const p = required(positions.get(id)),
        def = required(components.get(id)).definition;
      const key = JSON.stringify([def.id, def.version, p.rotation ?? 0, p.scale ?? 1]);
      const row = rows.get(key) ?? [];
      row.push(p);
      rows.set(key, row);
    }
    for (const row of rows.values()) {
      if (row.length < 2) continue;
      const low = Math.min(...row.map((p) => p.y)),
        high = Math.max(...row.map((p) => p.y));
      if (high === low || high - low > 24) continue;
      for (const p of row) positions.set(p.componentId, { ...p, y: (low + high) / 2 });
    }
  }
  for (const { from, to } of source.design.connections) {
    if (from.kind !== 'port' || to.kind !== 'port') continue;
    const a = required(components.get(from.componentId)),
      b = required(components.get(to.componentId));
    const p = networkPortAnchor(a, required(positions.get(a.id)), from.portId);
    const q = networkPortAnchor(b, required(positions.get(b.id)), to.portId);
    if (!p || !q || !p.dy || p.dy !== -q.dy || Math.abs(p.x - q.x) > 24) continue;
    // For other facing ports only correct offsets that would form a short
    // jog. Keep the actuator in place and move its inline accessory instead.
    const short = Math.abs(p.x - q.x) <= 12 && Math.sign(q.y - p.y) === p.dy;
    const movable =
      [a, b].find((c) => c.typeId === 'check-valve' || c.typeId === 'valve') ??
      (short ? [a, b].find((c) => !isNetworkActuatorType(c.typeId)) : undefined);
    if (!movable) continue;
    const at = required(positions.get(movable.id));
    positions.set(movable.id, { ...at, x: at.x + (movable === a ? q.x - p.x : p.x - q.x) });
  }
  return positions;
}

function packBox(ids: ReadonlySet<string>, positions: ReadonlyMap<string, NetworkPlacement>, components: Components) {
  const list = [...ids].map((id) => required(positions.get(id)));
  const boxes = list.map((p) =>
    required(networkComponentPresentationBounds(required(components.get(p.componentId)), p) ?? undefined),
  );
  const left = Math.min(...boxes.map((b) => b.left)),
    right = Math.max(...boxes.map((b) => b.right));
  const top = Math.min(...boxes.map((b) => b.top)),
    bottom = Math.max(...boxes.map((b) => b.bottom));
  return { list, boxes, left, right, top, bottom };
}

/** Optional arrangement for independent station-fed load groups with a shared multi-actuator branch.
 * Keep each authored branch's internal layout and the compact placement's station assembly. */
export function branchAlternative(source: NetworkProject, placed: NetworkProject): NetworkProject | undefined {
  if (
    source.design.components.length > 160 ||
    source.design.components.filter((c) => isNetworkActuatorType(c.typeId)).length < 3 ||
    source.design.connections.some((e) => e.kind !== 'ideal') ||
    source.layout.routes.some((r) => r.mode === 'manual') ||
    source.layout.texts?.length ||
    source.layout.probes?.length ||
    source.projectId !== placed.projectId
  )
    return undefined;
  const components = new Map(source.design.components.map((c) => [c.id, c]));
  const groups = stationAndBranches(source, components);
  if (!groups) return undefined;
  const aligned = alignBranchPorts(source, components, groups.branches);
  const blocks = groups.branches.map((ids) => packBox(ids, aligned, components));
  const station = packBox(groups.station, new Map(placed.layout.components.map((p) => [p.componentId, p])), components);
  const positions = new Map<string, NetworkPlacement>();
  const occupied: NetworkDrawingBounds[] = [];
  function translate(block: typeof station, dx: number, dy: number) {
    for (const b of block.boxes) {
      const box = { left: b.left + dx, right: b.right + dx, top: b.top + dy, bottom: b.bottom + dy };
      if (occupied.some((o) => box.left < o.right && o.left < box.right && box.top < o.bottom && o.top < box.bottom))
        return false;
      occupied.push(box);
    }
    for (const p of block.list) positions.set(p.componentId, { ...p, x: p.x + dx, y: p.y + dy });
    return true;
  }
  let left = 0;
  const height = Math.max(...blocks.map((b) => b.bottom - b.top));
  for (const block of blocks) {
    if (!translate(block, left - block.left, height - block.bottom)) return undefined;
    left += block.right - block.left + 72;
  }
  const center = (left - 72) / 2;
  if (!translate(station, center - (station.left + station.right) / 2, height + 124 - station.top)) return undefined;
  const nodes = placed.layout.nodes.map((n, i) => ({ ...n, x: center, y: height + 36 + 48 * i }));
  if (
    [...positions.values(), ...nodes].some(
      (p) => Math.abs(p.x) > limits.canvasCoordinate || Math.abs(p.y) > limits.canvasCoordinate,
    )
  )
    return undefined;
  return {
    ...placed,
    layout: {
      ...placed.layout,
      components: placed.layout.components.map((p) => required(positions.get(p.componentId))),
      nodes,
    },
  };
}
