import { nativeId, pumpPowerPorts } from './hopsan-components.js';
import type { MappingPlan, NativeComponent } from './hopsan-types.js';
import type { ConnectionGraph, GraphPort } from './network-graph.js';

/** Source topology owns the decision to preserve a geometric line on pump suction. */
export function declaredOilTopology(graph: ConnectionGraph) {
  const parts = graph.project.design.components;
  const pumpIds = new Set(parts.filter((part) => part.typeId === 'pump').map((part) => part.id));
  const suctionPipes = new Set<string>();
  for (const net of graph.nets) {
    if (!net.terminals.some((port) => port.kind === 'component' && pumpIds.has(port.ownerId) && port.portId === 'S'))
      continue;
    for (const port of net.terminals) if (port.kind === 'pipe') suctionPipes.add(port.ownerId);
  }
  const geometricPipes = new Map<string, 'pump-suction' | 'pipe-exchange'>();
  for (const edge of graph.hydraulicConnections) {
    if (edge.kind === 'pipe' && edge.oilStorage === 'geometry')
      geometricPipes.set(edge.id, suctionPipes.has(edge.id) ? 'pump-suction' : 'pipe-exchange');
  }
  const portOil = new Map<string, Readonly<Record<string, number>>>();
  for (const part of parts) {
    if (part.portOilVolumesM3 && Object.keys(part.portOilVolumesM3).length) portOil.set(part.id, part.portOilVolumesM3);
  }
  const declaredOil = (port: GraphPort) =>
    port.kind === 'pipe' ? geometricPipes.has(port.ownerId) : portOil.get(port.ownerId)?.[port.portId] !== undefined;
  function meterCandidates(constraints: MappingPlan['constraints']): string[] {
    // A constrained line already exchanges oil with its moving chamber.
    const constrained = new Set(constraints.flatMap((constraint) => constraint.ports.map((ref) => ref.component)));
    const ids = [];
    for (const [id, role] of geometricPipes) {
      const pipe = nativeId('pipe', id);
      if (role === 'pipe-exchange' && !constrained.has(pipe)) ids.push(pipe);
    }
    // The mapped metering law decides eligibility; a new adapter using the
    // same two-port law needs no second per-component registration.
    for (const id of portOil.keys()) ids.push(nativeId('c', id));
    return ids;
  }
  return { pumpIds, declaredOil, meterCandidates };
}

/** Resolve the actual inventory owner after ideal nets and metering exchanges are assembled. */
export function couplePumpSuctionOil(
  pumpIds: ReadonlySet<string>,
  components: NativeComponent[],
  connections: MappingPlan['connections'][number][],
): void {
  const nativePumpIds = new Set([...pumpIds].map((id) => nativeId('c', id)));
  const pumps = new Map<string, number>();
  for (const [index, part] of components.entries()) {
    if (nativePumpIds.has(part.id) && part.type === 'HydraulicFixedDisplacementPump') pumps.set(part.id, index);
  }
  if (!pumps.size) return;
  const attachments = new Map<string, { pumpId: string; port: string }[]>();
  for (const [owner, , target, port] of connections) {
    if (!pumps.has(target)) continue;
    const attached = attachments.get(owner) ?? [];
    attached.push({ pumpId: target, port });
    attachments.set(owner, attached);
  }
  for (const [index, storage] of components.entries()) {
    const attached = attachments.get(storage.id);
    if (!attached) continue;
    const consumers = attached.filter((terminal) => terminal.port === pumpPowerPorts.S);
    // A scalar available-flow signal can supply one suction terminal only.
    if (consumers.length !== 1) continue;
    const { pumpId } = consumers[0]!;
    if (attached.some((terminal) => terminal.pumpId === pumpId && terminal.port === pumpPowerPorts.P)) continue;
    if (
      !['HydraulicTeachingMotorVolume', 'HydraulicTeachingOilStorage', 'HydraulicTeachingReturnVolume'].includes(
        storage.type,
      )
    )
      continue;
    const pumpIndex = pumps.get(pumpId)!;
    components[pumpIndex] = { ...components[pumpIndex]!, type: 'HydraulicTeachingSuctionPump' };
    components[index] = { ...storage, constants: { ...storage.constants, supplyPump: 1 } };
    connections.push([storage.id, 'availableFlow', pumpId, 'availableFlow']);
  }
}
