import { isLinearActuatorType, isNetworkActuatorType, type NetworkComponent } from '@hyd/domain';
import { nativeId } from './hopsan-components.js';
import type { NativePort } from './hopsan-types.js';
import { portKey, type ConnectionGraph, type IdealNet } from './network-graph.js';

/** The preview covers one fixed motor, an O spool and one declared volume on each work port. */
function motorCavityTopology(graph: ConnectionGraph) {
  const { components, connections, pressureReference } = graph.project.design;
  if (pressureReference.kind !== 'kernel-numeric' || connections.some((edge) => edge.kind !== 'ideal')) return null;
  const motor = components.find((c) => c.definition.id === 'teaching:motor' && c.model.version === '0.2.0');
  const valve = components.find((c) => c.definition.id === 'teaching:valve-o' && c.model.version === '0.1.0');
  const supply = components.find((c) => c.definition.id === 'teaching:pressure-source');
  const tank = components.find((c) => c.definition.id === 'teaching:tank');
  const protection = components.find((c) => c.definition.id === 'teaching:shock-makeup-valve');
  const volumes = components.filter((c) => c.definition.id === 'teaching:volume' && c.model.version === '0.1.0');
  if (!motor || !valve || !supply || !tank || volumes.length !== 2 || components.length !== (protection ? 7 : 6))
    return null;
  const exactNet = (keys: readonly string[]) =>
    graph.nets.some((net) => net.terminals.length === keys.length && net.terminals.every((p) => keys.includes(p.key)));
  const protectionKey = (port: string) => (protection ? [portKey(protection.id, port)] : []);
  if (
    !exactNet([portKey(supply.id, 'P'), portKey(valve.id, 'P')]) ||
    !exactNet([portKey(tank.id, 'T'), portKey(valve.id, 'T'), ...protectionKey('T')])
  )
    return null;
  const storage = new Map<string, NativePort>();
  for (const port of ['A', 'B']) {
    const keys = [portKey(motor.id, port), portKey(valve.id, port), ...protectionKey(port)];
    const volume = volumes.find((c) => exactNet([...keys, portKey(c.id, 'H')]));
    if (!volume) return null;
    const cavity = { component: nativeId('c', volume.id), port: 'cavity' };
    for (const key of [...keys, portKey(volume.id, 'H')]) storage.set(key, cavity);
  }
  return { motorId: motor.id, volumeIds: new Set(volumes.map((c) => c.id)), storage };
}

/** Trace independent directional branches sharing the same physical pump and tank. */
function coupledCavityWorkNets(graph: ConnectionGraph, actuators: readonly NetworkComponent[]) {
  const { components } = graph.project.design;
  const pumps = components.filter((c) => c.typeId === 'pump');
  const tanks = components.filter((c) => c.typeId === 'tank');
  const [pump] = pumps;
  const [tank] = tanks;
  if (
    !pump ||
    !tank ||
    pumps.length !== 1 ||
    tanks.length !== 1 ||
    graph.hydraulicConnections.some((edge) => edge.kind !== 'ideal')
  )
    return null;
  const byId = new Map(components.map((c) => [c.id, c]));
  const byPort = new Map(graph.nets.flatMap((net) => net.terminals.map((p) => [p.key, net] as const)));
  const supply = byPort.get(portKey(pump.id, 'P'));
  const drain = byPort.get(portKey(tank.id, 'T'));
  if (!supply || !drain || supply === drain || byPort.get(portKey(pump.id, 'S')) !== drain) return null;
  const fed = new Set([supply]);
  const regulated = new Set<IdealNet>();
  for (const port of supply.terminals) {
    const feed = byId.get(port.ownerId);
    if (feed?.typeId === 'pressure-compensated-flow' && feed.parameters.storage && port.portId === 'P') {
      const outlet = byPort.get(portKey(feed.id, 'A'));
      if (outlet && outlet !== supply && outlet !== drain && outlet.terminals.length === 2) {
        regulated.add(outlet);
        fed.add(outlet);
      }
    }
    if (feed?.typeId !== 'throttle' || !['A', 'B'].includes(port.portId)) continue;
    const downstream = byPort.get(portKey(port.ownerId, port.portId === 'A' ? 'B' : 'A'));
    if (downstream && downstream !== drain) fed.add(downstream);
  }
  const valves = new Set<string>();
  const work = new Map<string, IdealNet>();
  const workNets = new Set<IdealNet>();
  const meteredStorageOwners = new Set<string>();
  for (const actuator of actuators) {
    let branch: string | undefined;
    const sides = actuator.typeId === 'single-acting-cylinder' ? ['A'] : ['A', 'B'];
    for (const side of sides) {
      const key = portKey(actuator.id, side);
      const net = byPort.get(key);
      if (!net || fed.has(net) || net === drain || workNets.has(net)) return null;
      const connected = net.terminals.filter((p) => byId.get(p.ownerId)?.typeId === 'valve');
      const [edge] = connected;
      if (
        !edge ||
        connected.length !== 1 ||
        !['A', 'B'].includes(edge.portId) ||
        (branch !== undefined && edge.ownerId !== branch)
      )
        return null;
      if (
        net.terminals.some((p) => {
          if (p.key === key || p === edge) return false;
          const type = byId.get(p.ownerId)?.typeId;
          return (
            type !== 'volume' &&
            !(type === 'check-valve' && p.portId === 'B' && byPort.get(portKey(p.ownerId, 'A')) === drain)
          );
        })
      )
        return null;
      branch = edge.ownerId;
      work.set(key, net);
      workNets.add(net);
    }
    const branchSupply = branch && byPort.get(portKey(branch, 'P'));
    if (
      !branch ||
      !branchSupply ||
      valves.has(branch) ||
      !fed.has(branchSupply) ||
      byPort.get(portKey(branch, 'T')) !== drain
    )
      return null;
    valves.add(branch);
    // Use the declared oil storage only on direct valve-to-actuator work lines.
    if (
      regulated.has(branchSupply) &&
      actuator.parameters.storage &&
      sides.every((side) => work.get(portKey(actuator.id, side))?.terminals.length === 2)
    )
      meteredStorageOwners.add(actuator.id);
  }
  return { work, meteredStorageOwners };
}

/** Identify actuator storage from the original hydraulic topology, before native ports are assembled. */
export function actuatorCavityTopology(graph: ConnectionGraph, requested: boolean) {
  const project = graph.project;
  const actuators = project.design.components.filter((c) => isNetworkActuatorType(c.typeId));
  const hasRegulator = project.design.components.some(
    (c) => c.typeId === 'pressure-compensated-flow' && c.parameters.storage,
  );
  const branches =
    (requested && actuators.length === 2) || hasRegulator ? coupledCavityWorkNets(graph, actuators) : null;
  const coupledWork =
    requested &&
    branches &&
    (actuators.length === 2 || (actuators.length > 1 && branches.meteredStorageOwners.size === actuators.length))
      ? branches.work
      : null;
  const previewActuators = requested ? actuators : [];
  const previewActuator = previewActuators.length === 1 ? previewActuators[0] : undefined;
  const motorCavity = previewActuator?.typeId === 'motor' ? motorCavityTopology(graph) : null;
  const storedCavityOwners = new Set(
    previewActuators
      .filter(
        (c) =>
          c.typeId === 'limited-rotary-actuator' ||
          (c.typeId === 'motor' && c.model.version === '0.3.0') ||
          (coupledWork && c.typeId !== 'cylinder' && isLinearActuatorType(c.typeId)),
      )
      .map((c) => c.id),
  );
  if (branches) for (const id of branches.meteredStorageOwners) storedCavityOwners.add(id);
  const cavityMotors = new Set(
    actuators.filter((c) => c.typeId === 'motor' && storedCavityOwners.has(c.id)).map((c) => c.id),
  );
  const cavityVolumes = new Set(motorCavity?.volumeIds);
  const cavityPorts = new Map(motorCavity?.storage);
  if (motorCavity) cavityMotors.add(motorCavity.motorId);
  return {
    hasCoupledWork: !!coupledWork,
    hasMotorCavity: !!motorCavity,
    previewActuator,
    storedCavityOwners,
    cavityMotors,
    cavityVolumes,
    cavityPorts,
  };
}
