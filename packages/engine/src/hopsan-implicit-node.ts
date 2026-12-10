import type { NativeComponent, MappingPlan, PortBinding, NativePort } from './hopsan-types.js';

const supportedLaws = new Set([
  'HydraulicLaminarOrifice',
  'HydraulicTurbulentOrifice',
  'HydraulicTeachingRestriction',
  'HydraulicTeachingCompensatedFlow',
  'HydraulicTeachingSequence',
  'HydraulicTeachingReducer',
  'HydraulicTeachingReducingRelieving',
  'HydraulicTeachingPriorityFlow',
  'HydraulicTeachingManifold2',
  'HydraulicTeachingManifold3',
  'HydraulicTeachingManifold4',
  'HydraulicTeachingManifold5',
  'HydraulicTeachingPilotSeries4',
]);
export const supportsImplicitFlowLaw = (type: string) => supportedLaws.has(type);
const spoolTypes = new Set(['HydraulicTeachingManifold4', 'HydraulicTeachingPilotSeries4']);

export function coupleImplicitNodes(
  components: NativeComponent[],
  links: MappingPlan['connections'],
  numerical: ReadonlyMap<string, string>,
  constraints: MappingPlan['constraints'],
  monitored: boolean,
): void {
  const byId = new Map(components.map((c) => [c.id, c]));
  const attached = (id: string) => links.filter((l) => l[0] === id);
  const owners = components.filter(
    (c) => c.type === 'HydraulicTeachingMotorVolume' || c.type === 'HydraulicVolumeMultiPort',
  );
  const pipeHalf = (c: NativeComponent) => /^pipeOil[AB]_/.test(c.id);
  // A prescribed pressure fixes the pressure on every attached branch.
  // Flow through that boundary does not couple the branch pressure unknowns.
  const neighborsById = new Map<string, Set<string>>();
  for (const [left, , right] of links) {
    for (const [id, peer] of [
      [left, right],
      [right, left],
    ] as const) {
      if (!neighborsById.has(id)) neighborsById.set(id, new Set());
      neighborsById.get(id)!.add(peer);
    }
  }
  const ownerIds = new Set(owners.map((owner) => owner.id));
  const prebalanced = new Set(components.filter((c) => c.type === 'HydraulicTeachingImplicitNode').map((c) => c.id));
  const jointInventories = new Set<string>();
  const visited = new Set<string>();
  for (const half of owners.filter(pipeHalf)) {
    if (visited.has(half.id)) continue;
    const queue = [half.id],
      region: string[] = [];
    let supported = true;
    visited.add(half.id);
    while (queue.length) {
      const id = queue.pop()!;
      region.push(id);
      const part = byId.get(id)!;
      if (!ownerIds.has(id) && !prebalanced.has(id) && !supportedLaws.has(part.type)) supported = false;
      for (const peer of neighborsById.get(id) ?? []) {
        if (visited.has(peer) || byId.get(peer)?.type === 'HydraulicMultiPressureSourceC') continue;
        visited.add(peer);
        queue.push(peer);
      }
    }
    // A series line stores oil at both ends just like a branched line. Solve
    // all actual inventories in its passive region together with the pipe law;
    // a prescribed head terminates the region and fixes its adjacent port.
    if (supported) for (const id of region) if (ownerIds.has(id)) jointInventories.add(id);
  }
  // A working line may terminate in a linear meter at a moving chamber.
  // Solve the two real pipe inventories together with the spool and meter.
  // The moving chamber still supplies its own wave and mechanical state.
  for (const pipe of components.filter((c) => c.id.startsWith('pipe_') && c.type === 'HydraulicLaminarOrifice')) {
    const ends = [...(neighborsById.get(pipe.id) ?? [])];
    if (ends.length !== 2 || !ends.every((id) => pipeHalf(byId.get(id)!))) continue;
    const external = ends.map((id) => attached(id).filter((leg) => leg[2] !== pipe.id));
    if (!external.every((legs) => legs.length === 1)) continue;
    const faces = external.map((legs) => legs[0]!);
    const spool = faces.findIndex((leg) => spoolTypes.has(byId.get(leg[2])!.type) && ['A', 'B'].includes(leg[3]));
    if (spool < 0 || byId.get(faces[1 - spool]![2])?.type !== 'HydraulicLaminarOrifice') continue;
    for (const id of ends) jointInventories.add(id);
  }
  const laws = new Set<string>();
  const selected = new Map<string, number>();
  for (const [index, node] of components.entries()) {
    if (node.type !== 'HydraulicTeachingImplicitNode') continue;
    selected.set(node.id, index);
    for (const leg of attached(node.id)) laws.add(leg[2]);
  }
  const constrained = new Set(constraints.flatMap((c) => c.ports.map((ref) => ref.component)));
  for (const owner of owners) {
    const legs = attached(owner.id);
    if (!legs.length || !legs.every((l) => l[1] === 'P1' && supportedLaws.has(byId.get(l[2])?.type ?? ''))) continue;
    const ideal = numerical.has(owner.id),
      half = pipeHalf(owner);

    const spoolPorts = legs.filter((l) => spoolTypes.has(byId.get(l[2])!.type)).map((l) => l[3]);
    const sharedReturn = ideal && spoolPorts.includes('T') && legs.length > 2;
    const workMeter =
      spoolPorts.some((port) => port === 'A' || port === 'B') &&
      legs.some((l) => byId.get(l[2])!.type === 'HydraulicLaminarOrifice' && (ideal || constrained.has(l[2])));
    // The priority outlet feeds the spool inlet at their common pressure.
    // Include a declared port inventory here using its actual compliance.
    const priorityFeed =
      spoolPorts.includes('P') &&
      legs.some((l) => byId.get(l[2])?.type === 'HydraulicTeachingPriorityFlow' && l[3] === 'A');
    const coupledBranch = (ideal || half) && (sharedReturn || workMeter);
    // All faces of a declared lumped chamber on a teaching manifold exchange
    // oil at one head. Use the actual compliance when every peer has a flow law.
    const storedManifold =
      !ideal &&
      !half &&
      legs.length > 1 &&
      legs.some((l) => /^HydraulicTeachingManifold[2-5]$/.test(byId.get(l[2])!.type));
    if (!storedManifold && !priorityFeed && !coupledBranch && !jointInventories.has(owner.id)) continue;
    const initial = owner.start.find((s) => s[1] === 'Pressure')?.[2];
    if (initial === undefined || !owner.inputs.V || !owner.inputs.Beta_e) continue;
    selected.set(owner.id, components.indexOf(owner));
    components[components.indexOf(owner)] = {
      id: owner.id,
      type: 'HydraulicTeachingImplicitNode',
      inputs: {},
      start: [],
      constants: {
        V: ideal ? 0 : owner.inputs.V,
        bulk: owner.inputs.Beta_e,
        initial,
        initialBalance: Number(ideal),
        stopAtFloor: Number(monitored),
      },
    };
    for (const l of legs) laws.add(l[2]);
  }
  // A Q law depending on two unknown pressures joins their systems.
  // Independent branches need neither a common Jacobian nor a shared clock.
  const neighbors = new Map<string, string[]>();
  for (const [node, , law] of links)
    if (selected.has(node)) {
      const group = neighbors.get(law);
      if (group) group.push(node);
      else neighbors.set(law, [node]);
    }
  let group = 0;
  const assigned = new Set<string>();
  for (const id of selected.keys()) {
    if (assigned.has(id)) continue;
    const queue = [id];
    assigned.add(id);
    while (queue.length) {
      const current = queue.pop()!;
      const index = selected.get(current)!;
      const node = components[index]!;
      components[index] = { ...node, constants: { ...node.constants, group } };
      for (const l of attached(current))
        for (const peer of neighbors.get(l[2])!) {
          if (!assigned.has(peer)) {
            assigned.add(peer);
            queue.push(peer);
          }
        }
    }
    group++;
  }
  for (const id of laws) {
    const c = byId.get(id)!;
    const type =
      c.type === 'HydraulicLaminarOrifice'
        ? 'HydraulicTeachingNetworkLinear'
        : c.type === 'HydraulicTurbulentOrifice'
          ? 'HydraulicTeachingNetworkOrifice'
          : undefined;
    if (type) components[components.indexOf(c)] = { ...c, type };
  }
}

/** A positive linear resistance has zero pressure drop at zero flow. Only
 * inherit a real floor after checking both its pressure and flow in the frame. */
export function bindZeroFlowReferences(
  components: NativeComponent[],
  links: MappingPlan['connections'],
  ports: PortBinding[],
) {
  const anchors = new Map<string, NativePort>();
  const key = (r: NativePort) => r.component + '/' + r.port;
  const byId = new Map(components.map((c) => [c.id, c]));
  const floorFaces = new Set(ports.filter((p) => p.cavity || p.prescribedFloor).flatMap((p) => p.pressure.map(key)));
  for (const node of components) {
    if (node.type !== 'HydraulicTeachingImplicitNode' || node.constants.V !== 0) continue;
    const legs = links.filter((l) => l[0] === node.id);
    if (legs.length !== 2) continue;
    for (const leg of legs) {
      const meter = byId.get(leg[2]);
      if (meter?.type !== 'HydraulicTeachingNetworkLinear' || !(meter.inputs.Kc! > 0)) continue;
      const far = { component: meter.id, port: leg[3] === 'P1' ? 'P2' : 'P1' };
      if (!floorFaces.has(key(far))) continue;
      for (const l of legs) anchors.set(l[2] + '/' + l[3], far);
    }
  }
  return ports.map((p) => {
    const ref = p.pressure.length === 1 ? anchors.get(key(p.pressure[0]!)) : undefined;
    return ref ? { ...p, zeroFlowReference: ref } : p;
  });
}
