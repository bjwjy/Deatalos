import { type NetworkComponent } from '@hyd/domain';
import { filterResistance, nativeId, parameter } from './hopsan-components.js';
import type { MappingPlan, NativeComponent, NativePort, Terminal } from './hopsan-types.js';
import { portKey, type ConnectionGraph, type GraphPort, type IdealNet } from './network-graph.js';

export interface PilotSeriesJunction {
  readonly valveKey: string;
  readonly checkKey: string;
  readonly readback: NativePort;
  readonly pressureSourceKey?: string;
  readonly pressureSignal?: string;
}

function hasPort(net: IdealNet | undefined, ownerId: string, portId: string): boolean {
  return net?.terminals.some((port) => port.key === portKey(ownerId, portId)) ?? false;
}

function supportsSeriesSpool(valve: NetworkComponent): boolean {
  const positions = valve.parameters.positions;
  return (
    ((positions?.extendFunction === 4 && positions.retractFunction === 3) ||
      (positions?.extendFunction === 3 && positions.retractFunction === 4)) &&
    (positions.neutralFunction === 0 || positions.neutralFunction === 5)
  );
}

/** A dedicated, storage-free pilot senses its actual tap pressure. A resistive
 * pipe ending at such a pilot has q=0 and dp=R*q=0 at every substep. */
function coupleLockPair(
  valve: NetworkComponent,
  byId: ReadonlyMap<string, NetworkComponent>,
  netByPort: ReadonlyMap<string, IdealNet>,
  components: NativeComponent[],
  terminals: Map<string, Terminal>,
  junctions: Map<string, PilotSeriesJunction>,
  initialPressurePa: number,
  graph: ConnectionGraph,
  taps: Map<string, NativePort>,
): void {
  const valveIndex = components.findIndex((c) => c.id === nativeId('c', valve.id));
  const mapped = components[valveIndex];
  if (
    mapped?.type !== 'HydraulicTeachingManifold4' ||
    mapped.constants.lineRT ||
    mapped.constants.meterGainT ||
    mapped.constants.returnFilterR ||
    mapped.constants.lineRA ||
    mapped.constants.lineRB ||
    mapped.constants.meterGainA ||
    mapped.constants.meterGainB ||
    !supportsSeriesSpool(valve)
  )
    return;
  function branch(side: 'A' | 'B') {
    const net = netByPort.get(portKey(valve.id, side));
    if (
      !net ||
      net.terminals.length < 2 ||
      net.terminals.some((p) => byId.get(p.ownerId)?.portOilVolumesM3?.[p.portId] !== undefined)
    )
      return;
    const inlet = net.terminals.find(
      (port) =>
        port.portId === 'A' &&
        ['teaching:pilot-check', 'teaching:pilot-check-internal'].includes(byId.get(port.ownerId)?.definition.id ?? ''),
    );
    const check = inlet && byId.get(inlet.ownerId);
    if (!check || parameter(check, 'hydraulic', 'pilotRatio') < 1) return;
    const nativeCheck = components.find((c) => c.id === nativeId('c', check.id));
    if (
      !nativeCheck ||
      !['HydraulicTeachingPilotCheckInternal', 'HydraulicTeachingPilotCheck'].includes(nativeCheck.type)
    )
      return;
    const loaded = netByPort.get(portKey(check.id, 'B'));
    if (
      !loaded ||
      loaded.terminals.length < 2 ||
      loaded.terminals.some((p) => byId.get(p.ownerId)?.portOilVolumesM3?.[p.portId] !== undefined)
    )
      return;
    const load = loaded.terminals.find(
      (port) =>
        ['A', 'B'].includes(port.portId) &&
        ['cylinder', 'cushioned-cylinder'].includes(byId.get(port.ownerId)?.typeId ?? ''),
    );
    return load ? { side, net, check, nativeCheck, load, loaded } : undefined;
  }
  const a = branch('A'),
    b = branch('B');
  if (
    !a ||
    !b ||
    a.check.id === b.check.id ||
    a.net === b.net ||
    a.load.ownerId !== b.load.ownerId ||
    a.load.portId === b.load.portId
  )
    return;
  const inputs: Record<string, number> = { ...mapped.inputs, junctionInitial: initialPressurePa };
  const pendingTaps = new Map<string, NativePort>();
  const removedPipes = new Set<string>();
  const sides = [a, b] as const;
  const storedWork = new Map<IdealNet, string>();
  const externalSense = new Map<string, NativePort>();
  const constants: Record<string, number> = { ...mapped.constants };
  const tapIndices: number[] = [];
  let explicitTaps = false;
  for (const [k, branch] of sides.entries()) {
    const other = sides[1 - k]!;
    const pilot = portKey(branch.check.id, 'X');
    if (branch.check.portOilVolumesM3?.X !== undefined) return;
    let source = netByPort.get(pilot);
    const keys = [pilot];
    const end = source?.terminals.find((p) => p.kind === 'pipe');
    if (end && source?.terminals.length === 2) {
      const pipe = graph.hydraulicConnections.find((e) => e.id === end.ownerId);
      if (pipe?.kind !== 'pipe') return;
      const far = 'e:' + pipe.id + ':' + (end.portId === 'A' ? 'B' : 'A');
      source = netByPort.get(far);
      if (!source) return;
      if (pipe.oilStorage === 'geometry') {
        if (storedWork.has(source) || !sides.some((s) => s.net === source)) return;
        storedWork.set(source, far);
        externalSense.set(pilot, { component: mapped.id, port: 'Sense' + branch.side });
      } else {
        if (!sides.some((s) => s.net === source || s.loaded === source)) return;
        keys.push(end.key, far);
        removedPipes.add(nativeId('pipe', pipe.id));
      }
    }
    const sourceSide = sides.find((s) => s.net === source || s.loaded === source);
    let index: number;
    if (
      externalSense.has(pilot) ||
      (!sourceSide &&
        source === netByPort.get(portKey(valve.id, 'T')) &&
        source?.terminals.some((p) => terminals.get(p.key)?.category === 'boundary'))
    ) {
      index = 8 + k;
      externalSense.set(pilot, { component: mapped.id, port: 'Sense' + branch.side });
    } else {
      if (!sourceSide) return;
      const loaded = source === sourceSide.loaded;
      index = loaded ? (sourceSide === a ? 4 : 5) : sourceSide === a ? 1 : 3;
      for (const key of keys)
        pendingTaps.set(key, { component: mapped.id, port: (loaded ? 'Load' : '') + sourceSide.side });
    }
    tapIndices.push(index);
    inputs[k ? 'pilotLoadB' : 'pilotLoad'] = Number(source === other.loaded);
    explicitTaps ||= (source !== other.net && source !== other.loaded) || externalSense.has(pilot);
    if (branch.nativeCheck.type === 'HydraulicTeachingPilotCheck') {
      const y = portKey(branch.check.id, 'Y');
      if (branch.check.portOilVolumesM3?.Y !== undefined) return;
      const net = netByPort.get(y);
      const load = sides.find((s) => s.loaded === net);
      const tank =
        net &&
        net === netByPort.get(portKey(valve.id, 'T')) &&
        net.terminals.some((p) => terminals.get(p.key)?.category === 'boundary');
      if (!load && !tank) return;
      constants[k ? 'drainIndexB' : 'drainIndex'] = load ? (load === a ? 4 : 5) : 2;
      pendingTaps.set(y, { component: mapped.id, port: load ? 'Load' + load.side : 'T' });
      explicitTaps = true;
    }
  }
  // Every additional branch must have been accounted for before removing
  // any native valve. Preserve explicitly modelled oil volumes and taps.
  for (const s of sides) {
    if (storedWork.has(s.net) && s.net.terminals.some((p) => pendingTaps.has(p.key))) return;
    const workKeys = new Set([portKey(valve.id, s.side), portKey(s.check.id, 'A'), storedWork.get(s.net)]);
    if (s.net.terminals.some((p) => !workKeys.has(p.key) && !pendingTaps.has(p.key))) return;
    if (
      s.loaded.terminals.some(
        (p) => p.key !== s.load.key && p.key !== portKey(s.check.id, 'B') && !pendingTaps.has(p.key),
      )
    )
      return;
  }
  if (explicitTaps) {
    constants.tapIndex = tapIndices[0]!;
    constants.tapIndexB = tapIndices[1]!;
  }
  for (const main of [a, b]) {
    const { net, check, side } = main;
    const suffix = side === 'A' ? '' : 'B';
    inputs['checkArea' + suffix] = parameter(check, 'hydraulic', 'maximumAreaM2');
    inputs['checkCq' + suffix] = parameter(check, 'hydraulic', 'flowCoefficient');
    inputs['checkCrack' + suffix] = parameter(check, 'hydraulic', 'openingDifferentialPa');
    inputs['pilotRatio' + suffix] = parameter(check, 'hydraulic', 'pilotRatio');
    const readback = { component: mapped.id, port: side };
    const checkKey = portKey(check.id, 'A');
    const internal = { category: 'Q' as const, ref: readback, pressurePa: null };
    terminals.set(
      checkKey,
      storedWork.has(net) ? { ...internal, ref: { component: mapped.id, port: 'In' + side } } : internal,
    );
    terminals.set(portKey(check.id, 'B'), { ...internal, ref: { component: mapped.id, port: 'Load' + side } });
    if (!storedWork.has(net)) junctions.set(net.id, { valveKey: portKey(valve.id, side), checkKey, readback });
  }
  components[valveIndex] = { ...mapped, type: 'HydraulicTeachingPilotLockPair4', inputs, constants };
  for (const { nativeCheck } of [a, b]) components.splice(components.indexOf(nativeCheck), 1);
  for (const id of removedPipes)
    components.splice(
      components.findIndex((c) => c.id === id),
      1,
    );
  for (const [key, ref] of externalSense) terminals.set(key, { category: 'Q', ref, pressurePa: null });
  for (const [key, ref] of pendingTaps) {
    taps.set(key, ref);
    terminals.set(key, { category: 'Q', ref, pressurePa: null });
  }
}

/** Condense supported storage-free series connections and preserve their pressure and flow readbacks. */
export function couplePilotSeries(
  graph: ConnectionGraph,
  components: NativeComponent[],
  terminals: Map<string, Terminal>,
  initialPressurePa: number,
  taps: Map<string, NativePort>,
  controls: MappingPlan['controls'][number][],
  replaceStoredCore: (key: string, outer: NativePort) => void,
  isPressureObserver: (port: GraphPort) => boolean,
): ReadonlyMap<string, PilotSeriesJunction> {
  const junctions = new Map<string, PilotSeriesJunction>();
  const byId = new Map(graph.project.design.components.map((component) => [component.id, component]));
  // An unloaded pressure tap draws no fluid and cannot split a two-terminal
  // junction. Keep dead ends intact so their actual sensing line is mapped.
  const fluidNets = graph.nets.map((net) => {
    const flowing = net.terminals.filter((p) => !isPressureObserver(p));
    return flowing.length >= 2 && flowing.length < net.terminals.length ? { ...net, terminals: flowing } : net;
  });
  const netByPort = new Map(fluidNets.flatMap((net) => net.terminals.map((port) => [port.key, net] as const)));
  function bindSeries(
    net: IdealNet,
    side: GraphPort,
    near: string,
    far: string,
    inner: NativePort,
    outer: NativePort,
    removed: NativeComponent,
    pressureSourceKey?: string,
    pressureSignal?: string,
  ) {
    components.splice(components.indexOf(removed), 1);
    terminals.set(side.key, { category: 'Q', ref: inner, pressurePa: null });
    terminals.set(near, { category: 'Q', ref: inner, pressurePa: null });
    if (terminals.get(far)?.category === 'C') replaceStoredCore(far, outer);
    else terminals.set(far, { category: 'Q', ref: outer, pressurePa: null });
    junctions.set(net.id, {
      valveKey: side.key,
      checkKey: near,
      readback: inner,
      ...(pressureSourceKey ? { pressureSourceKey } : {}),
      ...(pressureSignal ? { pressureSignal } : {}),
    });
  }
  function workLine(near: string, far: string, allowReturnLead = false) {
    const net = netByPort.get(near),
      loadNet = netByPort.get(far);
    if (net?.terminals.length !== 2 || !loadNet) return;
    const side = net.terminals.find((p) => p.key !== near),
      load = loadNet.terminals.find((p) => p.key !== far);
    const valve = side && byId.get(side.ownerId);
    const line =
      load?.kind === 'pipe' &&
      allowReturnLead &&
      side?.portId === 'T' &&
      loadNet.terminals.length === 2 &&
      terminals.get(far)?.category === 'Q'
        ? graph.hydraulicConnections.find(
            (e) => e.kind === 'pipe' && e.id === load.ownerId && e.oilStorage !== 'geometry',
          )
        : undefined;
    const lineFar = line && load ? 'e:' + line.id + ':' + (load.portId === 'A' ? 'B' : 'A') : undefined;
    const pipe = line && components.find((c) => c.id === nativeId('pipe', line.id));
    const lead =
      lineFar &&
      pipe?.inputs.Kc &&
      load &&
      netByPort.get(lineFar)?.terminals.some((p) => terminals.get(p.key)?.category === 'boundary')
        ? { end: load, far: lineFar, model: pipe, resistance: 1 / pipe.inputs.Kc, net: loadNet }
        : undefined;
    const storedEnd =
      load?.kind === 'pipe' &&
      graph.hydraulicConnections.some((e) => e.id === load.ownerId && e.kind === 'pipe' && e.oilStorage === 'geometry');
    if (
      !side ||
      !load ||
      side.kind !== 'component' ||
      (load.kind !== 'component' && !storedEnd && !lead) ||
      !valve ||
      valve.typeId !== 'valve' ||
      !supportsSeriesSpool(valve) ||
      !['A', 'B', 'T'].includes(side.portId) ||
      valve.portOilVolumesM3?.[side.portId] !== undefined ||
      !(
        storedEnd ||
        lead ||
        (side.portId === 'T'
          ? loadNet.terminals.some((p) => terminals.get(p.key)?.category === 'boundary')
          : loadNet.terminals.length === 2 &&
            ['A', 'B'].includes(load.portId) &&
            ['cylinder', 'cushioned-cylinder', 'cushioned-double-rod-cylinder'].includes(
              byId.get(load.ownerId)?.typeId ?? '',
            ))
      )
    )
      return;
    const i = components.findIndex((c) => c.id === nativeId('c', valve.id)),
      spool = components[i];
    if (spool?.type !== 'HydraulicTeachingManifold4') return;
    return {
      net,
      side,
      i,
      spool,
      lead,
      inner: { component: spool.id, port: 'Face' + side.portId },
      outer: { component: spool.id, port: side.portId },
    };
  }
  // Condense one storage-free junction between a fixed-head adjustable meter
  // and a regulator. The regulator uses its actual inner control pressure.
  for (const meter of byId.values()) {
    if (meter.typeId !== 'throttle' || Object.keys(meter.portOilVolumesM3 ?? {}).length) continue;
    const part = components.find((c) => c.id === nativeId('c', meter.id));
    if (part?.type !== 'HydraulicTurbulentOrifice') continue;
    const control = controls.findIndex((c) => c.ref.component === part.id && c.ref.port === 'A');
    if (control < 0) continue;
    for (const near of ['A', 'B'] as const) {
      const nearKey = portKey(meter.id, near),
        farKey = portKey(meter.id, near === 'A' ? 'B' : 'A');
      const net = netByPort.get(nearKey),
        farNet = netByPort.get(farKey);
      if (net?.terminals.length !== 2 || !farNet?.terminals.some((p) => terminals.get(p.key)?.category === 'boundary'))
        continue;
      const side = net.terminals.find((p) => p.ownerId !== meter.id);
      if (
        !side ||
        side.kind !== 'component' ||
        !['P', 'A'].includes(side.portId) ||
        terminals.get(side.key)?.category !== 'Q'
      )
        continue;
      const i = components.findIndex((c) => c.id === nativeId('c', side.ownerId)),
        valve = components[i];
      if (
        !valve ||
        !['HydraulicTeachingSequence', 'HydraulicTeachingReducer'].includes(valve.type) ||
        valve.constants.meterGain
      )
        continue;
      const inner = { component: valve.id, port: 'MeterFace' },
        outer = { component: valve.id, port: side.portId };
      components[i] = {
        ...valve,
        inputs: { ...valve.inputs, meterArea: part.inputs.A! },
        constants: {
          ...valve.constants,
          meterSide: side.portId === 'P' ? 0 : 1,
          meterGain: part.inputs.C_q! * Math.sqrt(2 / part.inputs.rho!),
          initialFace: initialPressurePa,
        },
      };
      controls[control] = { ...controls[control]!, ref: { component: valve.id, port: 'meterArea' } };
      bindSeries(net, side, nearKey, farKey, inner, outer, part);
      break;
    }
  }
  // A storage-free laminar pipe on a dedicated work port has exactly one
  // flow. Include its series resistance in the spool equation at this step.
  for (const edge of graph.hydraulicConnections) {
    if (edge.kind !== 'pipe' || edge.oilStorage === 'geometry') continue;
    for (const end of ['A', 'B'] as const) {
      const key = 'e:' + edge.id + ':' + end;
      const far = 'e:' + edge.id + ':' + (end === 'A' ? 'B' : 'A');
      const pipe = components.find((c) => c.id === nativeId('pipe', edge.id));
      if (!pipe?.inputs.Kc) break;
      const endNet = netByPort.get(key);
      const endPort = endNet?.terminals.find((p) => p.kind === 'component');
      const terminal = endPort && terminals.get(endPort.key);
      const device = endPort && byId.get(endPort.ownerId);
      if (
        endNet?.terminals.length === 2 &&
        endPort &&
        device &&
        terminal?.category === 'Q' &&
        device.portOilVolumesM3?.[endPort.portId] === undefined &&
        terminal.ref?.component === nativeId('c', device.id)
      ) {
        const outer = terminal.ref;
        const index = components.findIndex((c) => c.id === outer.component);
        const model = components[index];
        const measuring =
          model?.type === 'HydraulicTeachingPressureSwitch' || model?.type === 'HydraulicTeachingDifferentialGauge';
        const inlet =
          model &&
          ['HydraulicTeachingShuttle', 'HydraulicTeachingTwoPressure'].includes(model.type) &&
          ['A', 'B'].includes(endPort.portId);
        if (model && (measuring || inlet)) {
          // A blocked measuring port has q=0 and dp=0. A logic inlet can
          // carry load flow: its seat and this pipe share the same q.
          const inner = inlet ? { component: model.id, port: 'Face' + endPort.portId } : outer;
          if (inlet)
            components[index] = {
              ...model,
              constants: {
                ...model.constants,
                ['lineR' + endPort.portId]: 1 / pipe.inputs.Kc,
              },
            };
          bindSeries(endNet, endPort, key, far, inner, outer, pipe, measuring ? far : undefined);
          break;
        }
      }
      const branch = workLine(key, far);
      if (!branch) continue;
      const { net, side, i, spool, inner, outer } = branch;
      components[i] = { ...spool, constants: { ...spool.constants, ['lineR' + side.portId]: 1 / pipe.inputs.Kc } };
      bindSeries(net, side, key, far, inner, outer, pipe);
      break;
    }
  }
  // Condense passive series losses on the same supported two-port spool paths.
  // Keep the controllable opening and both pressure faces in the compiled model.
  for (const part of byId.values()) {
    if (!['flow-meter', 'manual-shutoff', 'throttle', 'return-filter', 'check-valve'].includes(part.typeId)) continue;
    const model = components.find((c) => c.id === nativeId('c', part.id));
    if (!model) continue;
    for (const end of ['A', 'B']) {
      const key = portKey(part.id, end),
        far = portKey(part.id, end === 'A' ? 'B' : 'A');
      if (terminals.get(key)?.category !== 'Q') continue;
      const branch = workLine(key, far, true);
      if (!branch) continue;
      const { net, side, i, spool, inner, outer } = branch;
      if (part.typeId === 'return-filter' && side.portId === 'T') continue;
      const constants = { ...spool.constants },
        inputs = { ...spool.inputs };
      if (part.typeId === 'check-valve') {
        const v = model.inputs;
        if (
          side.portId !== 'T' ||
          model.type !== 'HydraulicTeachingRestriction' ||
          v.Abase !== 0 ||
          v.Areverse !== 0 ||
          !(v.Aforward! > 0) ||
          v.pForward === undefined
        )
          continue;
        constants.returnCheckDirection = end === 'A' ? 1 : -1;
        constants.returnCheckCrack = v.pForward;
        constants.returnCheckInitial = initialPressurePa;
        constants.meterGainT = v.Cq! * Math.sqrt(2 / v.rho!);
        inputs.meterT = v.Aforward!;
      } else if (model.type === 'HydraulicLaminarOrifice') constants['lineR' + side.portId] = 1 / model.inputs.Kc!;
      else if (part.typeId === 'return-filter') {
        constants['meterGain' + side.portId] = 1 / Math.sqrt(filterResistance(part));
        inputs['meter' + side.portId] = 1;
      } else {
        const control = controls.findIndex((c) => c.ref.component === model.id && c.ref.port === 'A');
        if (model.type !== 'HydraulicTurbulentOrifice' || control < 0) continue;
        constants['meterGain' + side.portId] = model.inputs.C_q! * Math.sqrt(2 / model.inputs.rho!);
        inputs['meter' + side.portId] = model.inputs.A!;
        controls[control] = { ...controls[control]!, ref: { component: spool.id, port: 'meter' + side.portId } };
      }
      const lead = branch.lead;
      if (lead) {
        if (part.typeId === 'flow-meter') continue; // two distinct linear loss faces
        constants.lineRT = lead.resistance;
      }
      components[i] = { ...spool, constants, inputs };
      bindSeries(net, side, key, far, inner, outer, model);
      if (lead) {
        const meterEnd = lead.net.terminals.find((p) => p.key === far)!;
        bindSeries(
          lead.net,
          meterEnd,
          lead.end.key,
          lead.far,
          { component: spool.id, port: 'FaceReturnLine' },
          outer,
          lead.model,
        );
      }
      break;
    }
  }
  // A metering edge and an unpreloaded reverse bypass obey the same
  // quadratic law in parallel. The open area is selected by flow direction.
  for (const meter of byId.values()) {
    if (meter.typeId !== 'one-way-throttle' || Object.keys(meter.portOilVolumesM3 ?? {}).length) continue;
    const part = components.find((c) => c.id === nativeId('c', meter.id));
    if (part?.type !== 'HydraulicTeachingRestriction' || part.inputs.Aforward !== 0 || part.inputs.pReverse !== 0)
      continue;
    const control = controls.findIndex((c) => c.ref.component === part.id && c.ref.port === 'Abase');
    if (control < 0) continue;
    for (const near of ['A', 'B'] as const) {
      const nearKey = portKey(meter.id, near),
        farKey = portKey(meter.id, near === 'A' ? 'B' : 'A');
      const branch = workLine(nearKey, farKey);
      if (!branch) continue;
      const { net, side, i, spool, inner, outer } = branch,
        suffix = side.portId;
      const n = part.inputs;
      components[i] = {
        ...spool,
        inputs: { ...spool.inputs, ['meter' + suffix]: n.Abase! },
        constants: {
          ...spool.constants,
          ['meterGain' + suffix]: n.Cq! * Math.sqrt(2 / n.rho!),
          ['outBypass' + suffix]: near === 'B' ? n.Areverse! : 0,
          ['inBypass' + suffix]: near === 'A' ? n.Areverse! : 0,
        },
      };
      controls[control] = { ...controls[control]!, ref: { component: spool.id, port: 'meter' + suffix } };
      bindSeries(net, side, nearKey, farKey, inner, outer, part);
      break;
    }
  }
  // A symmetric filter ending at a prescribed head adds one quadratic loss
  // on a two-port spool path, with no intermediate oil inventory.
  for (const filter of byId.values()) {
    if (filter.typeId !== 'return-filter' || Object.keys(filter.portOilVolumesM3 ?? {}).length) continue;
    for (const near of ['A', 'B'] as const) {
      const key = portKey(filter.id, near),
        far = portKey(filter.id, near === 'A' ? 'B' : 'A');
      const net = netByPort.get(key),
        tank = netByPort.get(far);
      const fluidPorts = net?.terminals.filter((port) => !isPressureObserver(port));
      const peer = fluidPorts?.find((port) => port.key !== key);
      if (
        !net ||
        fluidPorts?.length !== 2 ||
        !peer ||
        !tank?.terminals.some((p) => terminals.get(p.key)?.category === 'boundary')
      )
        continue;
      const cutoff = byId.get(peer.ownerId);
      const meter =
        cutoff?.typeId === 'manual-shutoff' && !Object.keys(cutoff.portOilVolumesM3 ?? {}).length
          ? components.find((c) => c.id === nativeId('c', cutoff.id) && c.type === 'HydraulicTurbulentOrifice')
          : undefined;
      const meterUpKey = meter && portKey(peer.ownerId, peer.portId === 'A' ? 'B' : 'A');
      const valveNet = meterUpKey ? netByPort.get(meterUpKey) : net;
      const valvePorts = valveNet === net ? fluidPorts : valveNet?.terminals.filter((p) => !isPressureObserver(p));
      const side = valvePorts?.find(
        (p) => p.kind === 'component' && p.portId === 'T' && byId.get(p.ownerId)?.typeId === 'valve',
      );
      if (!side || !valveNet || valvePorts?.length !== 2) continue;
      const valve = byId.get(side.ownerId)!;
      if (!supportsSeriesSpool(valve) || valve.portOilVolumesM3?.T !== undefined) continue;
      // More complex spool/check assemblies keep their own constitutive solver.
      if (
        ['A', 'B'].some((s) =>
          netByPort.get(portKey(valve.id, s))?.terminals.some((p) => byId.get(p.ownerId)?.typeId === 'pilot-check'),
        )
      )
        continue;
      const i = components.findIndex((c) => c.id === nativeId('c', valve.id)),
        spool = components[i];
      const element = components.find((c) => c.id === nativeId('c', filter.id));
      if (
        spool?.type !== 'HydraulicTeachingManifold4' ||
        !element ||
        spool.constants.returnFilterR ||
        spool.constants.meterGainT ||
        spool.constants.lineRT
      )
        continue;

      const resistance = filterResistance(filter);
      const constants = { ...spool.constants, returnFilterR: resistance };
      const inputs = { ...spool.inputs };
      const outer = { component: spool.id, port: 'T' };
      const face = { component: spool.id, port: 'FaceT' };
      if (meter && meterUpKey) {
        const control = controls.findIndex((c) => c.ref.component === meter.id && c.ref.port === 'A');
        if (
          control < 0 ||
          !meter.inputs.C_q ||
          !meter.inputs.rho ||
          terminals.get(peer.key)?.category !== 'Q' ||
          terminals.get(meterUpKey)?.category !== 'Q'
        )
          continue;
        const mid = { component: spool.id, port: 'FaceReturnLine' };
        Object.assign(constants, { meterGainT: meter.inputs.C_q * Math.sqrt(2 / meter.inputs.rho) });
        inputs.meterT = meter.inputs.A!;
        controls[control] = { ...controls[control]!, ref: { component: spool.id, port: 'meterT' } };
        bindSeries(valveNet, side, meterUpKey, peer.key, face, mid, meter, undefined, 'returnFacePressure');
        bindSeries(net, peer, key, far, mid, outer, element, undefined, 'returnMidPressure');
        components[components.indexOf(spool)] = { ...spool, constants, inputs };
        break;
      }
      components[i] = { ...spool, constants };
      bindSeries(net, side, key, far, face, outer, element, undefined, 'returnFacePressure');
      break;
    }
  }
  for (const valve of byId.values())
    if (valve.typeId === 'valve')
      coupleLockPair(valve, byId, netByPort, components, terminals, junctions, initialPressurePa, graph, taps);
  for (const net of fluidNets) {
    if (net.terminals.length !== 2 || net.terminals.some((port) => port.kind !== 'component')) continue;
    const valvePort = net.terminals.find(
      (port) => ['A', 'B'].includes(port.portId) && byId.get(port.ownerId)?.typeId === 'valve',
    );
    const checkPort = net.terminals.find(
      (port) =>
        port.portId === 'A' &&
        ['teaching:pilot-check-internal', 'teaching:pilot-check'].includes(byId.get(port.ownerId)?.definition.id ?? ''),
    );
    if (!valvePort || !checkPort) continue;
    const valve = byId.get(valvePort.ownerId);
    const check = byId.get(checkPort.ownerId);
    if (!valve || !check || !supportsSeriesSpool(valve)) continue;
    if (terminals.get(checkPort.key)?.category !== 'Q' || terminals.get(valvePort.key)?.category !== 'Q') continue;
    const ratio = parameter(check, 'hydraulic', 'pilotRatio');
    if (ratio < 1) continue;

    const loadNet = netByPort.get(portKey(check.id, 'B'));
    const pilotNet = netByPort.get(portKey(check.id, 'X'));
    const load = loadNet?.terminals.find(
      (port) =>
        ['A', 'B'].includes(port.portId) && ['motor', 'cylinder'].includes(byId.get(port.ownerId)?.typeId ?? ''),
    );
    const otherWork = valvePort.portId === 'A' ? 'B' : 'A';
    if (!load || !loadNet || !pilotNet) continue;
    const oppositeChamber = hasPort(pilotNet, load.ownerId, load.portId === 'A' ? 'B' : 'A');
    const crossPilot =
      loadNet.terminals.length === 2 &&
      hasPort(pilotNet, valve.id, otherWork) &&
      (oppositeChamber || pilotNet.terminals.some((p) => byId.get(p.ownerId)?.typeId === 'one-way-throttle'));
    // The other spool port may share the check outlet instead. A pilot on the
    // isolated chamber senses it without supplying oil. The blocked spool/check
    // inlet still has zero inventory and carries no flow in center.
    const sharedOutlet =
      loadNet.terminals.length === 3 &&
      hasPort(loadNet, valve.id, otherWork) &&
      oppositeChamber &&
      pilotNet.terminals.length === 2 &&
      terminals.get(portKey(check.id, 'X'))?.category === 'Q' &&
      terminals.get(portKey(check.id, 'B'))?.category === 'Q';
    if (!crossPilot && !sharedOutlet) continue;

    const valveIndex = components.findIndex((component) => component.id === nativeId('c', valve.id));
    const checkIndex = components.findIndex((component) => component.id === nativeId('c', check.id));
    const mappedValve = components[valveIndex];
    if (
      mappedValve?.type !== 'HydraulicTeachingManifold4' ||
      mappedValve.constants.lineRT ||
      mappedValve.constants.meterGainT ||
      mappedValve.constants.returnFilterR ||
      mappedValve.constants.lineRA ||
      mappedValve.constants.lineRB ||
      mappedValve.constants.meterGainA ||
      mappedValve.constants.meterGainB ||
      !['HydraulicTeachingPilotCheckInternal', 'HydraulicTeachingPilotCheck'].includes(
        components[checkIndex]?.type ?? '',
      )
    )
      continue;
    const external = check.definition.id === 'teaching:pilot-check';
    if (external) {
      const y = portKey(check.id, 'Y');
      if (
        !netByPort.get(y)?.terminals.some((p) => terminals.get(p.key)?.category === 'boundary') ||
        terminals.get(y)?.category !== 'Q'
      )
        continue;
      terminals.set(y, { category: 'Q', ref: { component: mappedValve.id, port: 'Drain' }, pressurePa: null });
    }
    const { id } = mappedValve;
    components[valveIndex] = {
      ...mappedValve,
      type: 'HydraulicTeachingPilotSeries4',
      inputs: {
        ...mappedValve.inputs,
        pilotSide: valvePort.portId === 'A' ? 1 : 3,
        checkArea: parameter(check, 'hydraulic', 'maximumAreaM2'),
        checkCq: parameter(check, 'hydraulic', 'flowCoefficient'),
        checkCrack: parameter(check, 'hydraulic', 'openingDifferentialPa'),
        pilotRatio: ratio,
        junctionInitial: initialPressurePa,
      },
    };
    components.splice(checkIndex, 1);
    const readback = { component: id, port: valvePort.portId };
    for (const [port, native] of [
      ['A', readback.port],
      ['B', 'Load'],
      ['X', 'Pilot'],
    ] as const) {
      terminals.set(portKey(check.id, port), { category: 'Q', ref: { component: id, port: native }, pressurePa: null });
    }
    junctions.set(net.id, { valveKey: valvePort.key, checkKey: checkPort.key, readback });
  }
  return junctions;
}
