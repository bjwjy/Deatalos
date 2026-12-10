import { nativeId } from './hopsan-components.js';
import type { ConnectionGraph } from './network-graph.js';
import type { MappingPlan, NativeComponent } from './hopsan-types.js';

type Link = MappingPlan['connections'][number];
export function storedChains(graph: ConnectionGraph) {
  const edges = new Map(graph.hydraulicConnections.filter((e) => e.kind === 'pipe').map((e) => [e.id, e]));
  const peers = new Map<string, string>();
  for (const net of graph.nets) {
    if (net.terminals.length !== 2 || !net.terminals.every((p) => p.kind === 'pipe' && edges.has(p.ownerId))) continue;
    const [a, b] = net.terminals;
    peers.set(a!.key, b!.key);
    peers.set(b!.key, a!.key);
  }
  const visited = new Set<string>(),
    chains: { id: string; forward: boolean }[][] = [];
  for (const id of edges.keys())
    for (const side of ['A', 'B']) {
      if (visited.has(id) || peers.has('e:' + id + ':' + side)) continue;
      let current = id,
        forward = side === 'A';
      const chain = [];
      while (!visited.has(current)) {
        visited.add(current);
        chain.push({ id: current, forward });
        const peer = peers.get('e:' + current + ':' + (forward ? 'B' : 'A'));
        if (!peer) break;
        current = peer.slice(2, -2);
        forward = peer.endsWith(':A');
      }
      if (chain.length > 1 && chain.some((e) => edges.get(e.id)?.oilStorage === 'geometry')) chains.push(chain);
    }
  return chains;
}

// Each interior node retains both physical half-volumes in its existing
// inventory owner. The exchange supplies all pipe transfers in one solve.
export function coupleStoredChains(
  chains: ReturnType<typeof storedChains>,
  components: NativeComponent[],
  links: Link[],
  monitor: boolean,
  numerical: ReadonlyMap<string, string>,
) {
  const byId = new Map(components.map((c) => [c.id, c]));
  const allPipeIds = new Set(components.filter((c) => c.id.startsWith('pipe_')).map((c) => c.id));
  for (const chain of chains) {
    // A storage-free end feeding the spool may already share its exact
    // series-flow equation. Only the remaining physical segments need joints.
    const active = chain.filter((e) => byId.has(nativeId('pipe', e.id)));
    if (!active.length) continue;
    const segments = active.map((e) => {
      const part = byId.get(nativeId('pipe', e.id))!;
      const faces = (e.forward ? ['P1', 'P2'] : ['P2', 'P1']).map((p) =>
        links.find((l) => l[2] === part.id && l[3] === p),
      );
      return { part, faces };
    });
    const ordered = [...segments.map((s) => s.faces[0]), segments[segments.length - 1]!.faces[1]];
    if (ordered.some((l) => !l)) continue;
    if (segments.some((s, i) => !s.faces[1] || s.faces[1][0] !== ordered[i + 1]![0])) continue;
    const owners = ordered.map((l) => byId.get(l![0])!);
    if (
      !owners.every(
        (c) =>
          !numerical.has(c.id) &&
          [
            'HydraulicVolumeMultiPort',
            'HydraulicTeachingMotorVolume',
            'HydraulicMultiPressureSourceC',
            'HydraulicTeachingCavityCylinder',
          ].includes(c.type),
      )
    )
      continue;
    // A scalar exchange port belongs to one inventory only. A branched
    // stored network requires its full junction model; two independent
    // chains must never replace or attach the same chamber twice.
    const localIds = new Set(segments.map((s) => s.part.id));
    if (
      ordered.some(
        (l) =>
          links.some(
            (other) => other[0] === l![0] && other[1] === l![1] && allPipeIds.has(other[2]) && !localIds.has(other[2]),
          ) && byId.get(l![0])?.type !== 'HydraulicMultiPressureSourceC',
      )
    )
      continue;
    const solver = segments[0]!.part.id + '_chain';
    components.push({ id: solver, type: 'HydraulicTeachingPipeChain', inputs: {}, constants: {}, start: [] });
    for (const [i, c] of owners.entries()) {
      const link = ordered[i]!;
      let joint = link[1],
        owner = c.id;
      if (c.type === 'HydraulicTeachingCavityCylinder') {
        joint = link[1] === 'P1' ? 'jointA' : 'jointB';
        const index = components.findIndex((x) => x.id === c.id),
          current = components[index]!;
        components[index] = {
          ...current,
          start: current.start.map(([p, f, v]) => [p === link[1] ? joint : p, f, v] as const),
        };
      } else if (c.type === 'HydraulicMultiPressureSourceC') {
        // A Hopsan multiport cannot connect directly to another multiport.
        owner = solver + '_fixed' + i;
        joint = 'P1';
        components.push({
          id: owner,
          type: 'HydraulicPressureSourceC',
          constants: {},
          inputs: { p: c.inputs.p! },
          start: [],
        });
      } else {
        joint = 'joint';
        components[components.indexOf(c)] = {
          id: c.id,
          type: 'HydraulicTeachingPipeEnd',
          constants: { V: c.inputs.V!, bulk: c.inputs.Beta_e!, initial: c.start[0]![2], stopAtFloor: Number(monitor) },
          inputs: {},
          start: [],
        };
      }
      links.push([owner, joint, solver, 'Joints']);
    }
    for (const s of segments) {
      components[components.indexOf(s.part)] = {
        id: s.part.id,
        type: 'HydraulicTeachingPipeFaces',
        inputs: {},
        constants: { R: 1 / s.part.inputs.Kc! },
        start: [],
      };
      for (const l of s.faces) {
        links.splice(links.indexOf(l!), 1);
        links.push([s.part.id, l![3], solver, 'Faces']);
      }
    }
    for (const c of owners)
      if (
        c.type === 'HydraulicMultiPressureSourceC' &&
        components.includes(c) &&
        !links.some((l) => l[0] === c.id || l[2] === c.id)
      )
        components.splice(components.indexOf(c), 1);
  }
}

/** An actual storage on the upstream side cannot be folded across a metering
 * edge. Solve the metering law together with both endpoint inventories. */
export function coupleStoredMeters(
  id: string,
  components: NativeComponent[],
  links: Link[],
  numerical: ReadonlyMap<string, string>,
  monitor: boolean,
  filter?: { end: number; head: number; loss: number; tailLoss?: number },
) {
  const index = components.findIndex((c) => c.id === id),
    meter = components[index];
  if (!meter || !['HydraulicLaminarOrifice', 'HydraulicTurbulentOrifice'].includes(meter.type)) return;
  const legs = ['P1', 'P2'].map((port) => links.find((l) => l[2] === id && l[3] === port));
  if (!legs[0] || !legs[1] || legs[0][0] === legs[1][0]) return;
  const owners = legs.map((l) => components.find((c) => c.id === l![0]));
  if (
    !owners.every(
      (c) =>
        c &&
        !numerical.has(c.id) &&
        [
          'HydraulicTeachingOilStorage',
          'HydraulicTeachingMotorVolume',
          'HydraulicVolumeMultiPort',
          'HydraulicTeachingCavityCylinder',
        ].includes(c.type),
    )
  )
    return;
  for (const [k, c] of owners.entries()) {
    const owner = c!,
      leg = legs[k]!;
    if (owner.type === 'HydraulicTeachingCavityCylinder') {
      const joint = leg[1] === 'P1' ? 'jointA' : 'jointB';
      if (links.some((l) => l[0] === owner.id && l[1] === joint)) return;
    }
  }
  let linearBoundary = false;
  for (const [k, c] of owners.entries()) {
    const owner = c!,
      leg = legs[k]!,
      n = components.indexOf(owner);
    let joint = 'joint';
    if (owner.type === 'HydraulicTeachingCavityCylinder') {
      joint = leg[1] === 'P1' ? 'jointA' : 'jointB';
      components[n] = { ...owner, start: owner.start.map(([p, f, v]) => [p === leg[1] ? joint : p, f, v] as const) };
    } else {
      const remaining = links.filter((l) => l !== leg && l[0] === owner.id);
      const load = remaining.length === 1 ? remaining[0] : undefined;
      const meter = load && components.find((c) => c.id === load[2] && c.type === 'HydraulicLaminarOrifice');
      const far = meter && links.find((l) => l[2] === meter.id && l !== load);
      const source = far && components.find((c) => c.id === far[0] && c.type === 'HydraulicMultiPressureSourceC');
      const fixedLoad =
        source && meter && source.inputs.p != null && meter.inputs.Kc! > 0
          ? { boundaryHead: source.inputs.p, boundaryConductance: meter.inputs.Kc! }
          : {};
      if (fixedLoad.boundaryConductance && filter?.end !== k + 1) linearBoundary = true;
      components[n] = {
        id: owner.id,
        type: 'HydraulicTeachingPipeEnd',
        inputs: {},
        constants: {
          V: owner.inputs.V!,
          bulk: owner.inputs.Beta_e ?? owner.inputs.Beta!,
          initial: owner.start[0]?.[2] ?? owner.inputs.p0!,
          stopAtFloor: Number(monitor),
          ...(filter?.end === k + 1 ? { filteredOutlet: 1 } : fixedLoad),
        },
        start: [],
      };
      for (const [j, l] of links.entries())
        if (l !== leg && l[0] === owner.id && l[1] === 'P') links[j] = [l[0], 'P1', l[2], l[3]];
    }
    links[links.indexOf(leg)] = [owner.id, joint, id, k ? 'Joint2' : 'Joint1'];
  }
  const linear = meter.type === 'HydraulicLaminarOrifice';
  components[index] = {
    id,
    type: 'HydraulicTeachingStoredPipe',
    constants: {
      ...(linear ? { R: 1 / meter.inputs.Kc! } : { R: 0, gain: meter.inputs.C_q! * Math.sqrt(2 / meter.inputs.rho!) }),
      ...(linear && filter
        ? {
            filterEnd: filter.end,
            filterHead: filter.head,
            filterLoss: filter.loss,
            ...(filter.tailLoss === undefined ? {} : { filterTailLoss: filter.tailLoss }),
          }
        : {}),
      ...(linearBoundary ? { linearBoundary: 1 } : {}),
    },
    inputs: linear ? {} : { A: meter.inputs.A! },
    start: [],
  };
  return true;
}
