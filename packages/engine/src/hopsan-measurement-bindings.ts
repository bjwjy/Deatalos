import type { PilotSeriesJunction } from './hopsan-pilot-series.js';
import type { NativeComponent, NativePort, PortBinding, Terminal } from './hopsan-types.js';

export interface SharedPortStorage {
  readonly storage: NativePort;
  readonly cavity: NativePort | undefined;
  readonly share?: number;
}

interface ReadbackPorts {
  readonly terminals: ReadonlyMap<string, Terminal>;
  readonly flows: ReadonlyMap<string, PortBinding['flow']>;
  readonly sharedPorts: ReadonlyMap<string, SharedPortStorage>;
  readonly cavityPorts: ReadonlyMap<string, NativePort>;
  readonly fixedFloorPorts: ReadonlySet<string>;
}

interface MeasurementBranches {
  readonly pilotTaps: ReadonlyMap<string, NativePort>;
  readonly pilotSeries: ReadonlyMap<string, PilotSeriesJunction> | undefined;
  readonly sensingAliases: ReadonlyMap<string, string>;
}

const refKey = (ref: NativePort) => ref.component + '/' + ref.port;

/** Project measuring leads onto the assembled native readbacks without adding hydraulic connections or oil. */
export function bindMeasurementPorts(
  physical: ReadbackPorts,
  { pilotTaps, pilotSeries, sensingAliases }: MeasurementBranches,
  cavityComponents: readonly NativeComponent[] | undefined,
): ReadbackPorts & { isBalancedStub(ref: NativePort): boolean } {
  if (!pilotTaps.size && !pilotSeries?.size && !sensingAliases.size)
    return { ...physical, isBalancedStub: () => false };
  const sharedPorts = new Map(physical.sharedPorts);
  const cavityPorts = new Map(physical.cavityPorts);
  const fixedFloorPorts = new Set(physical.fixedFloorPorts);
  const balancedStubs = new Set<string>();

  function inheritPilotPressure(key: string, source: string): void {
    const shared = sharedPorts.get(source);
    const cavity = cavityPorts.get(source);
    if (shared) sharedPorts.set(key, shared);
    else if (cavity) cavityPorts.set(key, cavity);
    if (fixedFloorPorts.has(source)) fixedFloorPorts.add(key);
  }
  if (pilotTaps.size) {
    const measuredPorts = new Map<string, string>();
    for (const [key, terminal] of physical.terminals) {
      if (!pilotTaps.has(key) && terminal.category === 'Q' && terminal.ref)
        measuredPorts.set(refKey(terminal.ref), key);
    }
    for (const [key, ref] of pilotTaps) {
      const peer = measuredPorts.get(refKey(ref));
      if (peer) inheritPilotPressure(key, peer);
    }
  }
  for (const junction of pilotSeries?.values() ?? []) {
    if (junction.pressureSourceKey) {
      inheritPilotPressure(junction.valveKey, junction.pressureSourceKey);
      inheritPilotPressure(junction.checkKey, junction.pressureSourceKey);
    }
    if (
      cavityComponents &&
      (junction.readback.port.startsWith('Face') ||
        cavityComponents.some(
          (c) => c.id === junction.readback.component && c.type === 'HydraulicTeachingPilotLockPair4',
        ))
    )
      balancedStubs.add(refKey(junction.readback));
  }

  const isBalancedStub = (ref: NativePort) => balancedStubs.has(refKey(ref));
  if (!sensingAliases.size) return { ...physical, sharedPorts, cavityPorts, fixedFloorPorts, isBalancedStub };
  const terminals = new Map(physical.terminals);
  const flows = new Map(physical.flows);
  for (const [key, gauge] of sensingAliases) {
    const terminal = terminals.get(gauge);
    if (!terminal?.ref) throw new Error('Missing measuring terminal');
    terminals.set(key, terminal);
    flows.set(key, [{ ref: pilotTaps.get(gauge) ?? terminal.ref, sign: 0 }]);
    // Both ends of an unloaded instrument lead can read the gauge's shared and local cavity metadata.
    const shared = sharedPorts.get(gauge);
    const cavity = cavityPorts.get(gauge);
    if (shared) sharedPorts.set(key, shared);
    if (cavity) cavityPorts.set(key, cavity);
    if (fixedFloorPorts.has(gauge)) fixedFloorPorts.add(key);
  }
  return { terminals, flows, sharedPorts, cavityPorts, fixedFloorPorts, isBalancedStub };
}
