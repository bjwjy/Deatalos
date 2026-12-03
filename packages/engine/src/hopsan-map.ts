import { fixedPumpClosureGuard } from './network-pressure-guard.js';
import {
  nativeId,
  parameter,
  mapHopsanComponent,
  hopsanRegisteredAreaBound,
  filterResistance,
} from './hopsan-components.js';
import type {
  NativePort,
  NativeComponent,
  PortBinding,
  MappingOptions,
  MappingPlan,
  Terminal,
} from './hopsan-types.js';
export type { NativePort, NativeComponent, PortBinding, MappingOptions, MappingPlan } from './hopsan-types.js';
import {
  immutable,
  networkDisplacementRange,
  isLinearActuatorType,
  isNetworkActuatorType,
  networkModelSetVersion,
  networkNativeStepAllowed,
  networkStepCapability,
  type Diagnostic,
  type NetworkComponent,
  type Result,
} from '@hyd/domain';
import {
  connectionGraph,
  failure,
  portKey,
  type ConnectionGraph,
  type GraphPort,
  type IdealNet,
} from './network-graph.js';
import { bindZeroFlowReferences, coupleImplicitNodes, supportsImplicitFlowLaw } from './hopsan-implicit-node.js';
import { coupleStoredChains, coupleStoredMeters, storedChains } from './hopsan-stored-chain.js';
import { sensingTree } from './hopsan-sensing-tree.js';
import { couplePilotSeries } from './hopsan-pilot-series.js';
import { configureValveBoundaries } from './hopsan-valve-boundary.js';
import { coupleFixedHeadMeters } from './hopsan-meter-junction.js';

const warning = (code: string, field: string, message: string): Diagnostic => ({
  code,
  field,
  message,
  severity: 'warning',
  suggestion: '保留映射清单与敏感性证据，勿解释为严格零容积瞬态模型。',
});
/** Static mapping prerequisite only; project ranges and runtime Reynolds checks remain separate. */
export function physicalPipeMappingSupport(parameters: Readonly<Record<string, number>>, field: string): Result<true> {
  if (
    parameters.internalDiameterM === undefined ||
    parameters.lengthM === undefined ||
    parameters.lengthM <= 0 ||
    parameters.localLossCoefficient !== 0
  ) {
    return failure('MODEL_UNSUPPORTED', field, '物理管路当前仅映射L>0、K=0的层流子域；运行时另检查Re<2000。');
  }
  return { ok: true, value: true };
}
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

export function compileHopsan(input: unknown, options: MappingOptions): Result<MappingPlan> {
  const checked = connectionGraph(input);
  if (!checked.ok) return checked;
  if (!networkNativeStepAllowed(checked.value.project.design.components, options.nativeStepS)) {
    const capability = networkStepCapability(checked.value.project.design.components);
    return failure(
      'CLOCK_DOMAIN_EXCEEDED',
      '/mapping/nativeStepS',
      `${capability.reason}允许${capability.allowedSteps.map((step) => step * 1e6 + ' μs').join('、')}；不自动重试。`,
    );
  }
  if (
    !['strict', 'tlm-limit'].includes(options.junctionPolicy) ||
    (options.lowPressureModel !== undefined && options.lowPressureModel !== 'equivalent-cavity-v1') ||
    !Number.isFinite(options.initialPressurePa) ||
    options.initialPressurePa < 0 ||
    !Number.isFinite(options.volumeScale) ||
    options.volumeScale < 0.25 ||
    options.volumeScale > 4 ||
    !Number.isFinite(options.constraintPressureTolerancePa) ||
    options.constraintPressureTolerancePa <= 0
  ) {
    return failure('MAPPING_CONFIG_INVALID', '/mapping', '需声明已测原生步长、初压和有界近似配置。');
  }
  const { graph, aliases: sensingAliases } = sensingTree(checked.value);
  const project = graph.project;
  const actuators = project.design.components.filter((c) => isNetworkActuatorType(c.typeId));
  const requested = options.lowPressureModel === 'equivalent-cavity-v1';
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
  const movingJointPressure = new Map<string, NativePort>();
  if (motorCavity) cavityMotors.add(motorCavity.motorId);
  const componentTypes = new Map(project.design.components.map((c) => [c.id, c.typeId]));
  const pipeOil = new Set(
    graph.hydraulicConnections.filter((e) => e.kind === 'pipe' && e.oilStorage === 'geometry').map((e) => e.id),
  );
  const declaredOil = (p: GraphPort) =>
    p.kind === 'pipe'
      ? pipeOil.has(p.ownerId)
      : project.design.components.find((c) => c.id === p.ownerId)?.portOilVolumesM3?.[p.portId] !== undefined;
  const movingChambers = new Set<string>();
  if (requested || options.monitorLowPressure) {
    for (const net of graph.nets) {
      const parts = net.terminals.filter((p) => p.kind === 'component');
      // A prescribed pressure owns this entire net. Keep its original liquid
      // model even when an unrelated branch needs the cavity continuation.
      if (parts.some((p) => ['tank', 'pressure-source'].includes(componentTypes.get(p.ownerId) ?? ''))) continue;
      const volumes = parts.filter((p) => componentTypes.get(p.ownerId) === 'volume');
      const hasPortOil = net.terminals.some(declaredOil);
      if (requested) for (const p of volumes) cavityVolumes.add(p.ownerId);
      for (const p of parts) {
        if (p.portId !== 'A' && p.portId !== 'B') continue;
        const type = componentTypes.get(p.ownerId);
        if (requested && type === 'motor' && (volumes.length || hasPortOil)) cavityMotors.add(p.ownerId);
        if (type === 'cylinder' && net.terminals.length > 1) movingChambers.add(p.key);
      }
    }
  }
  if (motorCavity && ![25e-6, 12.5e-6].includes(options.nativeStepS))
    return failure(
      'CAVITY_MODEL_UNSUPPORTED',
      '/mapping/nativeStepS',
      '定量马达等效空穴预览使用 25 或 12.5 μs 原生步长。',
    );
  const modelSetVersion = networkModelSetVersion(project.design.components);
  // E04C extends the verified composition domain, not the component laws.
  // Keep every instance in this ONE native system. Shared nets below connect
  // the actual ports; there is no per-actuator solve or flow allocation.
  if (project.provenance.preferredSolverId !== 'hopsan')
    return failure('MODEL_UNSUPPORTED', '/provenance', '不能静默将旧模型转换为新内核模型。');
  const reference = project.design.pressureReference;
  if (reference.kind === 'gauge' && reference.absoluteReferencePa === null)
    return failure('PRESSURE_REFERENCE_REQUIRED', '/design/pressureReference', '表压到内核压力需显式绝压参考。');
  const offset = reference.kind === 'gauge' ? (reference.absoluteReferencePa ?? 0) : 0;
  const beta = project.design.fluid.bulkModulusPa;
  if (beta === null) return failure('INITIALIZATION_REQUIRED', '/design/fluid/bulkModulusPa', '映射需明确体积模量。');
  const bulkModulusPa = beta;
  const rho = project.design.fluid.densityKgPerM3;
  // The new flow-source/motor transients need declared fluid storage or a
  // prescribed pressure at their ports. Numerical junction compliance alone
  // did not meet the E04B first-10ms sensitivity budget; never silently add V.
  for (const c of project.design.components) {
    if (['0.3.0', '0.4.0'].includes(c.model.version) && c.parameters.storage) continue;
    const required = ['teaching:pump', 'teaching:valve-m'].includes(c.definition.id)
      ? ['P']
      : c.definition.id === 'teaching:motor'
        ? ['A', 'B']
        : [];
    for (const port of required) {
      const net = graph.nets.find((n) => n.terminals.some((p) => p.key === portKey(c.id, port)));
      const stored = net?.terminals.some((p) => {
        if (declaredOil(p)) return true;
        const other = project.design.components.find((v) => v.id === p.ownerId);
        return (
          p.kind === 'component' &&
          other &&
          (['volume', 'cylinder', 'pressure-source', 'tank'].includes(other.typeId) ||
            other.parameters.storage !== undefined ||
            other.portOilVolumesM3?.[p.portId] !== undefined)
        );
      });
      if (!stored)
        return failure(
          'PHYSICAL_STORAGE_REQUIRED',
          `/design/components/${c.id}/${port}`,
          '此流量源/马达口需工程显式油液容积或已验证C端/压力边界；仅数值接点柔度尚未通过E04B瞬态预算。',
        );
    }
  }
  const components: NativeComponent[] = [],
    connections: (readonly [string, string, string, string])[] = [];
  const numericalVolumes = new Map<string,string>();
  const terminals = new Map<string, Terminal>(),
    flows = new Map<string, { ref: NativePort; sign: number }[]>();
  const controls: MappingPlan['controls'][number][] = [],
    cylinders: MappingPlan['cylinders'][number][] = [];
  const motors: MappingPlan['motors'][number][] = [];
  const integratedPorts: MappingPlan['integratedPorts'][number][] = [];
  const storageModels = new Map<
    string,
    {
      volumeM3: number;
      initialPressurePa: number;
      local: readonly NativePort[];
      bounded: boolean;
      shareable: boolean;
      cavityPreview: boolean;
    }
  >();
  const fixedFloorPorts = new Set<string>();
  const fixedStorageSources = new Map<string, NativePort>();
  const sharedPorts = new Map<string, { storage: NativePort; cavity: NativePort | undefined; share?: number }>();
  const pipeAccumulation = new Map<string, { ref: NativePort; sign: number }>();
  const reliefBranches: MappingPlan['reliefBranches'][number][] = [];
  const returnBranches = new Map<string, NativePort>();
  const approximations: MappingPlan['approximations'][number][] = [],
    diagnostics: Diagnostic[] = [];
  if (motorCavity)
    diagnostics.push({
      code: 'MOTOR_CAVITY_PREVIEW',
      field: '/mapping/lowPressureModel',
      severity: 'info',
      message: '正在使用定量马达等效空穴预览，0 Pa 为原生数值压力边界。',
      suggestion: '空穴体积随原油路油量收支变化。当前未标定绝压、析气和溃灭冲击。',
    });
  const constraints: MappingPlan['constraints'][number][] = [];
  const pumpIds = new Set(project.design.components.filter((c) => c.typeId === 'pump').map((c) => c.id));
  const valveIds = new Set(project.design.components.filter((c) => c.typeId === 'valve').map((c) => c.id));
  const pumpDeliveryNets = graph.nets.filter((net) =>
    net.terminals.some((p) => p.kind === 'component' && p.portId === 'P' && pumpIds.has(p.ownerId)),
  );
  const suppliedValves = new Set(
    pumpDeliveryNets.flatMap((net) =>
      net.terminals
        .filter((p) => p.kind === 'component' && p.portId === 'P' && valveIds.has(p.ownerId))
        .map((p) => p.ownerId),
    ),
  );
  const pressureFedValves = new Set(
    graph.nets
      .filter((net) => net.terminals.some((p) => componentTypes.get(p.ownerId) === 'pressure-source'))
      .flatMap((net) => net.terminals.filter((p) => p.portId === 'P' && valveIds.has(p.ownerId)).map((p) => p.ownerId)),
  );
  const pumpFedWorkingPort = (p: GraphPort) =>
    p.kind === 'component' && ['A', 'B'].includes(p.portId) && suppliedValves.has(p.ownerId);
  const add = (
    id: string,
    type: string,
    inputs: Record<string, number>,
    constants: Record<string, number> = {},
    start: NativeComponent['start'] = [],
  ) => {
    components.push({ id, type, inputs, constants, start });
    return id;
  };
  const connect = (a: NativePort, b: NativePort) => connections.push([a.component, a.port, b.component, b.port]);
  // A composite port exposes the flow through its external connector, not the
  // rotor/pump flow. Local storage and makeup are accounted for separately.
  function integratedPort(
    component: NetworkComponent,
    portId: string,
    core: NativePort,
    leakage: NativePort | null = null,
    initialPressurePa: number | null = null,
    protection?: NativePort,
  ): void {
    const volumeM3 = parameter(component, 'storage', 'portVolumeM3') + (component.portOilVolumesM3?.[portId] ?? 0);
    const initial =
      initialPressurePa ??
      parameter(
        component,
        'storage',
        component.typeId === 'pump' &&
          portId === 'P' &&
          component.parameters.storage?.deliveryInitialPressurePa !== undefined
          ? 'deliveryInitialPressurePa'
          : 'initialPressurePa',
      );
    const id = nativeId('storage' + portId, component.id);
    const storage = { component: id, port: 'P1' };
    let makeup: NativePort | null = null;
    if (component.typeId === 'motor' && parameter(component, 'makeup', 'maximumAreaM2') > 0) {
      const valve = add(nativeId('makeup' + portId, component.id), 'HydraulicTeachingRestriction', {
        Aforward: parameter(component, 'makeup', 'maximumAreaM2'),
        Abase: 0,
        Areverse: 0,
        pForward: parameter(component, 'makeup', 'openingDifferentialPa'),
        pReverse: 0,
        Cq: parameter(component, 'makeup', 'flowCoefficient'),
        rho,
      });
      const supply = add(nativeId('supply' + portId, component.id), 'HydraulicMultiPressureSourceC', {
        p: parameter(component, 'makeup', 'supplyPressurePa') + offset,
      });
      connect({ component: supply, port: 'MP' }, { component: valve, port: 'P1' });
      makeup = { component: valve, port: 'P2' };
    }
    const corePorts = leakage ? [core, leakage] : [core];
    const cavityPreview = storedCavityOwners.has(component.id);
    const bounded = cavityPreview || (component.typeId !== 'cylinder' && isLinearActuatorType(component.typeId));
    storageModels.set(id, {
      volumeM3,
      initialPressurePa: initial + offset,
      local: [...corePorts, ...(makeup ? [makeup] : []), ...(protection ? [protection] : [])],
      bounded,
      shareable: bounded || (component.typeId === 'pump' && portId === 'P'),
      cavityPreview,
    });
    terminals.set(portKey(component.id, portId), { category: 'C', ref: storage, pressurePa: null });
    integratedPorts.push({
      componentId: component.id,
      portId,
      core: corePorts,
      storage,
      makeup,
    });
    diagnostics.push({
      code: 'INTEGRATED_OIL_MODEL',
      severity: 'info',
      field: `/design/components/${component.id}/${portId}`,
      message: `${component.label} ${portId}口采用模型中的总油液容积${volumeM3} m³，设定初压${initial} Pa。${component.typeId === 'pump' && portId === 'S' ? '理想直连定压油箱或压力源时，吸油压力由该边界确定。' : ''}${makeup ? '带有限开口的内置补油支路，实际补油流量单独记录。' : ''}`,
      suggestion: makeup
        ? '可在属性中修改内置容积和补油参数；补油源为教学模型假设。'
        : '内置容积及初压可在属性中修改。',
    });
  }
  function attachStorage(ref: NativePort, trackInventory: boolean, stopAtFloor = false): void {
    const spec = storageModels.get(ref.component);
    if (!spec) return;
    add(
      ref.component,
      trackInventory ? 'HydraulicTeachingMotorVolume' : 'HydraulicVolumeMultiPort',
      { V: spec.volumeM3, Beta_e: bulkModulusPa, alpha: 0.1 },
      stopAtFloor ? { stopAtFloor: 1 } : {},
      [[ref.port, 'Pressure', spec.initialPressurePa]],
    );
    for (const local of spec.local) connect(ref, local);
  }
  const connectedPorts = new Set(graph.nets.flatMap((net) => net.terminals.map((port) => port.key)));
  for (const c of [...project.design.components].sort((a, b) => a.id.localeCompare(b.id, 'en'))) {
    const initial = project.design.initialConditions.find((i) => i.componentId === c.id);
    const mapped = mapHopsanComponent(c, initial, {
      reference,
      offset,
      beta,
      rho,
      options,
      add,
      connect,
      terminals,
      returnBranches,
      connectedPorts,
      controls,
      motors,
      cylinders,
      integratedPort,
      cavityMotorIds: cavityMotors,
      cavityVolumeIds: cavityVolumes,
      movingChambers,
      reliefBranches,
    });
    if (!mapped.ok) return mapped;
    for (const [portId, volumeM3] of Object.entries(c.portOilVolumesM3 ?? {})) {
      const key = portKey(c.id, portId);
      const terminal = terminals.get(key);
      // An inactive port has no terminal. Existing integrated oil uses the
      // additional volume in its original chamber at that chamber's initial pressure.
      if (!terminal || terminal.category !== 'Q' || !terminal.ref) continue;
      const storage = { component: nativeId('portOil' + portId, c.id), port: 'P1' };
      const branch = returnBranches.get(key);
      const core = branch ? [terminal.ref, branch] : [terminal.ref];
      returnBranches.delete(key);
      storageModels.set(storage.component, {
        volumeM3,
        initialPressurePa: options.initialPressurePa + offset,
        local: core,
        bounded: requested,
        shareable: true,
        cavityPreview: false,
      });
      terminals.set(key, { category: 'C', ref: storage, pressurePa: null });
      integratedPorts.push({ componentId: c.id, portId, core, storage, makeup: null });
    }
  }
  for (const edge of project.design.connections) {
    if (edge.kind !== 'signal' || edge.from.kind !== 'port' || edge.to.kind !== 'port') continue;
    const { componentId } = edge.to;
    const target = project.design.components.find((c) => c.id === componentId);
    if (target?.externalMotorControl?.kind !== 'voltage') continue;
    connect(
      { component: nativeId('c', edge.from.componentId), port: 'OUT' },
      { component: nativeId('motorvoltage', target.id), port: 'U' },
    );
  }
  for (const edge of graph.hydraulicConnections)
    if (edge.kind === 'pipe') {
      const p = edge.parameters,
        d = p.internalDiameterM,
        length = p.lengthM;
      const supported = physicalPipeMappingSupport(p, `/design/connections/${edge.id}`);
      if (!supported.ok) return supported;
      if (d === undefined || length === undefined) throw new Error('Validated pipe dimensions missing');
      if (sensingAliases.has('e:'+edge.id+':A')) continue;
      const id = nativeId('pipe', edge.id),
        kc = (Math.PI * d ** 4) / (128 * rho * project.design.fluid.kinematicViscosityM2PerS * length);
      add(id, 'HydraulicLaminarOrifice', { Kc: kc });
      for (const [end, port] of [
        ['A', 'P1'],
        ['B', 'P2'],
      ] as const) {
        const core = { component: id, port };
        const key = `e:${edge.id}:${end}`;
        if (edge.oilStorage === 'geometry') {
          const storage = { component: nativeId('pipeOil' + end, edge.id), port: 'P1' };
          storageModels.set(storage.component, {
            volumeM3: (Math.PI * d * d * length) / 8,
            initialPressurePa: options.initialPressurePa + offset,
            local: [core],
            bounded: requested,
            shareable: true,
            cavityPreview: false,
          });
          terminals.set(key, { category: 'C', ref: storage, pressurePa: null });
        } else terminals.set(key, { category: 'Q', ref: core, pressurePa: null });
      }
    }
  const chains=storedChains(graph);
  const prescribedPipeEnds = new Map<string, number>();
  for (const net of graph.nets) {
    const boundary = net.terminals.map(p => terminals.get(p.key)).find(t => t?.category === 'boundary');
    if (boundary?.pressurePa == null) continue;
    for (const p of net.terminals)
      if (p.kind === 'pipe') prescribedPipeEnds.set(p.key, boundary.pressurePa);
  }
  const otherPipeEnd = (p: GraphPort) => `e:${p.ownerId}:${p.portId === 'A' ? 'B' : 'A'}`;
  const boundaryValues = [...terminals.values()].flatMap((t) => (t.pressurePa === null ? [] : [t.pressurePa]));
  const reliefScales = project.design.components
    .filter((c) => c.typeId === 'relief')
    .map((c) => parameter(c, 'hydraulic', 'settingDifferentialPa'));
  const dp = Math.max(1e5, Math.max(...boundaryValues) - Math.min(...boundaryValues), ...reliefScales);
  function conductance(p: GraphPort, referenceDp = dp): number {
    if (p.kind === 'pipe') {
      const part = components.find((c) => c.id === nativeId('pipe', p.ownerId));
      return part?.inputs.Kc ?? 0;
    }
    const c = project.design.components.find((c) => c.id === p.ownerId);
    if (!c) return 0;
    if (c.definition.id === 'teaching:variable-motor' && p.portId === 'X') return 0;
    if (c.typeId === 'accumulator') return 1 / parameter(c, 'hydraulic', 'portResistancePaSPerM3');
    if (c.typeId === 'flow-meter') return 1 / parameter(c, 'hydraulic', 'meterResistancePaSPerM3');
    if (c.typeId === 'return-filter') return 1 / Math.sqrt(filterResistance(c) * referenceDp);
    if (['pilot-check', 'pressure-reducing', 'sequence-valve'].includes(c.typeId) && ['X', 'Y'].includes(p.portId)) return 0;
    if (c.typeId === 'pilot-unloading-valve' && p.portId === 'X') return 0;
    if (c.typeId === 'three-way-flow-control') {
      const metering =
        parameter(c, 'hydraulic', 'priorityFlowM3PerS') /
        Math.sqrt(parameter(c, 'hydraulic', 'compensationDifferentialPa') * dp);
      const bypass =
        (parameter(c, 'hydraulic', 'flowCoefficient') * parameter(c, 'hydraulic', 'maximumAreaM2')) /
        Math.sqrt(2 * rho * dp);
      return p.portId === 'A' ? metering : p.portId === 'T' ? bypass : metering + bypass;
    }
    if (c.typeId === 'shock-makeup-valve') {
      const area = Math.max(parameter(c, 'hydraulic', 'maximumAreaM2'), parameter(c, 'hydraulic', 'makeupAreaM2'));
      return (
        ((p.portId === 'T' ? 2 : 1) * parameter(c, 'hydraulic', 'flowCoefficient') * area) / Math.sqrt(2 * rho * dp)
      );
    }
    if (c.typeId === 'pressure-intensifier') {
      const ratio = parameter(c, 'hydraulic', 'intensificationRatio');
      const scale = p.portId === 'IN' ? ratio : p.portId === 'R' ? ratio - 1 : 1;
      return (
        scale ** 2 / parameter(c, 'hydraulic', 'boostResistancePaSPerM3') +
        (p.portId === 'R' ? 0 : 1 / parameter(c, 'hydraulic', 'bypassResistancePaSPerM3'))
      );
    }
    const displacement = networkDisplacementRange(c);
    if (c.definition.id === 'teaching:pump' || c.definition.id === 'teaching:variable-pump')
      return (
        parameter(c, 'hydraulic', 'leakageM3PerSPa') +
        Math.abs(
          (displacement?.max ?? parameter(c, 'hydraulic', 'displacementM3PerRev')) *
            parameter(c, 'drive', 'angularSpeedRadPerS'),
        ) /
          (2 * Math.PI * dp)
      );
    if (c.definition.id === 'teaching:motor' || c.definition.id === 'teaching:variable-motor')
      return (
        parameter(c, 'hydraulic', 'leakageM3PerSPa') +
        ((displacement?.max ?? parameter(c, 'hydraulic', 'displacementM3PerRev')) / (2 * Math.PI)) ** 2 /
          parameter(c, 'mechanics', 'viscousFrictionNmSPerRad')
      );
    if (
      ![
        'throttle',
        'manual-shutoff',
        'shuttle-valve',
        'two-pressure-valve',
        'pilot-check-close',
        'pressure-reducing-relieving',
        'valve',
        'check-valve',
        'one-way-throttle',
        'relief',
        'pressure-reducing',
        'sequence-valve',
        'pilot-check',
        'counterbalance',
        'pressure-compensated-flow',
        'flow-divider-combiner',
        'synchronizing-flow-divider',
        'pilot-unloading-valve',
      ].includes(c.typeId)
    )
      return 0;
    const workingArea =
      c.typeId === 'valve' && c.parameters.spool?.diameterM !== undefined
        ? 2 *
          Math.PI *
          parameter(c, 'spool', 'diameterM') *
          (parameter(c, 'spool', 'commandTravelM') - parameter(c, 'spool', 'overlapM'))
        : 0;
    const registeredArea = hopsanRegisteredAreaBound(c);
    const area =
      registeredArea ??
      (c.typeId === 'one-way-throttle' && c.definition.version === 3
        ? parameter(c, 'hydraulic', 'maximumAreaM2') + parameter(c, 'hydraulic', 'reverseMaximumAreaM2')
        : c.typeId !== 'valve'
          ? parameter(c, 'hydraulic', 'maximumAreaM2')
          : c.definition.id === 'teaching:valve-m' || c.definition.id === 'teaching:custom-m'
            ? Math.max(
                workingArea,
                Math.PI *
                  parameter(c, 'spool', 'diameterM') *
                  parameter(c, 'spool', 'maximumTravelM') *
                  parameter(c, 'center', 'circumferenceFraction'),
              )
            : workingArea);
    const divider = c.typeId === 'flow-divider-combiner' || c.typeId === 'synchronizing-flow-divider';
    const parallelPaths = divider && p.portId === 'P' ? 2 : 1;
    return (parallelPaths * parameter(c, 'hydraulic', 'flowCoefficient') * area) / Math.sqrt(2 * rho * referenceDp);
  }
  for (const regulator of project.design.components) {
    if (regulator.typeId !== 'pressure-reducing' || parameter(regulator,'hydraulic','reverseBypassAreaM2') !== 0) continue;
    const other = (side: string) => {
      const net = graph.nets.find(n => n.terminals.some(p => p.key === portKey(regulator.id,side)));
      return net?.terminals.length === 2 ? net.terminals.find(p => p.ownerId !== regulator.id) : undefined;
    };
    const inlet=other('P'), outlet=other('A');
    if (inlet && outlet && valveIds.has(inlet.ownerId) && ['A','B'].includes(inlet.portId) &&
        componentTypes.get(outlet.ownerId)==='cylinder' && ['A','B'].includes(outlet.portId)) {
      diagnostics.push({code:'REDUCER_REVERSE_PATH_CLOSED',severity:'info',field:'/design/components/'+regulator.id,
        message:regulator.label+' 的反向旁通开口为零；缸腔经该阀从 A 向 P 的回油流量为零。',
        suggestion:'如需缸腔经此支路排油，请核对减压阀的反向旁通或独立回油通路。'});
    }
  }
  const pilotTaps = new Map<string,NativePort>();
  const isPressureObserver = (port: GraphPort) =>
    ['adjustable-pressure-switch', 'differential-pressure-gauge'].includes(componentTypes.get(port.ownerId) ?? '') &&
    terminals.get(port.key)?.ref?.component === nativeId('c', port.ownerId) &&
    terminals.get(port.key)?.category === 'Q';
  const pilotSeries =
    options.junctionPolicy === 'tlm-limit'
      ? couplePilotSeries(graph, components, terminals, options.initialPressurePa + offset,pilotTaps,controls,(key,outer)=>{
          const entry=integratedPorts.findIndex(p=>portKey(p.componentId,p.portId)===key);
          const port=integratedPorts[entry];
          const spec=port && storageModels.get(port.storage.component);
          if (!port || !spec || port.core.length!==1) throw new Error('Missing series port inventory');
          storageModels.set(port.storage.component,{...spec,local:[outer]});
          integratedPorts[entry]={...port,core:[outer]};
        }, isPressureObserver)
      : undefined;
  // An external drain with zero leakage senses the actual filter inlet. Give
  // the two flowing branches their junction and keep the drain off its scattering matrix.
  const filterSensors: MappingPlan['connections'][number][] = [];
  // An unloaded instrument on a flowing face is a native read port. Adding
  // independent power ports would change a multiport chamber's impedance.
  const observers = new Set<string>();
  for (const net of graph.nets) {
    const instruments = net.terminals.filter(isPressureObserver);
    if (!instruments.length) continue;
    const flowing=net.terminals.filter(p=>!instruments.includes(p) && terminals.get(p.key)?.category==='Q' && !pilotTaps.has(p.key));
    const coupled = pilotSeries?.get(net.id);
    const face = coupled?.readback;
    const spool = face && components.find(c => c.id === face.component && c.type === 'HydraulicTeachingManifold4');
    const faceSignals: Record<string,string> = { FaceA:'workFaceAPressure', FaceB:'workFaceBPressure', FaceT:'returnFacePressure', FaceReturnLine:'returnMidPressure' };
    const pressureSignal = coupled?.pressureSignal ?? (spool && face ? faceSignals[face.port] : undefined);
    const source = (pressureSignal ? coupled?.readback : undefined) ??
      (flowing.length > 1 || (flowing.length === 1 && net.terminals.some(p => terminals.get(p.key)?.category === 'C'))
      ? terminals.get(flowing[0]!.key)?.ref
      : undefined);
    if (!source) continue;
    for(const p of instruments){
      const instrument=terminals.get(p.key)!.ref!;
      if(instrument.component!==nativeId('c',p.ownerId)) continue;
      filterSensors.push(pressureSignal
        ? [source.component, pressureSignal, instrument.component, 'pressureSignal'+p.portId]
        : [source.component, source.port, instrument.component, 'Sense'+p.portId]);
      pilotTaps.set(p.key,source);
      observers.add(instrument.component);
    }
  }
  // Sample the accepted Q-terminal pressure after the hydraulic devices.
  const gauges=components.filter(c=>observers.has(c.id));
  for(const c of gauges)components.splice(components.indexOf(c),1);
  components.push(...gauges);
  const filterReturnNets = new Set<string>();
  for (const net of graph.nets) {
    if(net.terminals.length!==3 || !net.terminals.every(p=>terminals.get(p.key)?.category==='Q')) continue;
    const drain=net.terminals.find(p=>componentTypes.get(p.ownerId)==='pilot-check' && p.portId==='Y');
    const filter=net.terminals.find(p=>componentTypes.get(p.ownerId)==='return-filter');
    const outlet=net.terminals.find(p=>componentTypes.get(p.ownerId)==='valve' && p.portId==='T');
    if(!drain || !filter || !outlet || pilotTaps.has(drain.key)) continue;
    const peer=portKey(filter.ownerId,filter.portId==='A'?'B':'A');
    const far=graph.nets.find(n=>n.terminals.some(p=>p.key===peer));
    const fixed=far?.terminals.map(p=>terminals.get(p.key)).find(t=>t?.category==='boundary');
    const ref=terminals.get(filter.key)?.ref;
    const i=components.findIndex(c=>c.id===nativeId('c',drain.ownerId)), check=components[i];
    const element=project.design.components.find(c=>c.id===filter.ownerId);
    if(!check || check.type!=='HydraulicTeachingPilotCheck' || fixed?.pressurePa==null || !ref || !element) continue;
    components[i]={...check,constants:{...check.constants,drainHead:fixed.pressurePa,drainR:filterResistance(element)}};
    filterSensors.push([ref.component,ref.port,check.id,'DrainSense']);
    pilotTaps.set(drain.key,ref);
    terminals.set(drain.key,{category:'Q',ref,pressurePa:null});
    filterReturnNets.add(net.id);
  }
  // A direct pump feed can pass through the intensifier bypass at full flow.
  // The outlet storage's own conductance does not include that supply.
  const intensifierFeedFlow = new Map<string, number>();
  for (const net of pumpDeliveryNets) {
    const feed = net.terminals
      .filter((p) => p.kind === 'component' && p.portId === 'P' && pumpIds.has(p.ownerId))
      .reduce((sum, p) => sum + dp * conductance(p), 0);
    for (const p of net.terminals)
      if (p.kind === 'component' && p.portId === 'IN' && componentTypes.get(p.ownerId) === 'pressure-intensifier')
        intensifierFeedFlow.set(p.ownerId, feed);
  }
  for (const net of graph.nets) {
    const series = pilotSeries?.get(net.id);
    for (const p of net.terminals) {
      const ref=pilotTaps.get(p.key);
      if (ref) flows.set(p.key,[{ref,sign:0}]);
    }
    if (series) {
      flows.set(series.valveKey, [{ ref: series.readback, sign: -1 }]);
      flows.set(series.checkKey, [{ ref: series.readback, sign: 1 }]);
      continue;
    }
    const netId = nativeId('n', net.id);
    const list = net.terminals.filter(p=>!pilotTaps.has(p.key)).map((p) => {
      const t = terminals.get(p.key);
      if (!t) throw new Error('Mapped terminal missing');
      return { p, t };
    });
    if (!list.length) continue;
    const boundaries = list.filter(({ t }) => t.category === 'boundary');
    const qs: typeof list = [],
      cs: typeof list = [];
    for (const entry of list) {
      const { p, t } = entry;
      if (t.category === 'Q') {
        qs.push(entry);
        const branch = returnBranches.get(p.key);
        if (branch) qs.push({ p, t: { category: 'Q', ref: branch, pressurePa: null } });
      } else if (t.category === 'C') {
        // A prescribed end pressure fixes the half-pipe's stored liquid volume.
        // The boundary supplies the pipe flow directly, with no delayed reflection.
        if (boundaries.length && p.kind === 'pipe' && t.ref) {
          const core = storageModels.get(t.ref.component)?.local[0];
          if (core) {
            const fixedEnd = { category: 'Q' as const, ref: core, pressurePa: null };
            terminals.set(p.key, fixedEnd);
            qs.push({ p, t: fixedEnd });
            continue;
          }
        }
        const fixedVolume =
          boundaries.length && p.kind === 'component' && t.ref
            ? storageModels.get(t.ref.component)
            : undefined;
        if (fixedVolume) {
          // An ideal connection to a prescribed pressure fixes dp/dt=0 in this chamber.
          // Attach both the pump core and the relief return to that boundary so it
          // supplies the net flow in the same substep. A pipe or valve separates nets.
          fixedStorageSources.set(p.key, { component: netId, port: 'MP' });
          for (const ref of fixedVolume.local) qs.push({ p, t: { category: 'Q', ref, pressurePa: null } });
        } else cs.push(entry);
      }
    }
    const remember = (key: string, ref: NativePort, sign: number) =>
      flows.set(key, [...(flows.get(key) ?? []), { ref, sign }]);
    // At an ideal node all declared fixed chambers have one pressure. Include standalone
    // volumes in the same inventory instead of inserting a stiff C-to-C bridge.
    const parallelFixedVolumes = !boundaries.length && cs.length > 1 &&
      cs.every(({p,t}) => componentTypes.get(p.ownerId) === 'volume' || (t.ref && storageModels.has(t.ref.component))) &&
      cs.some(({p}) => componentTypes.get(p.ownerId) === 'volume') &&
      cs.some(({t}) => t.ref && storageModels.has(t.ref.component));
    const movingWithVolumes = !boundaries.length && qs.length > 0 &&
      cs.some(({p}) => movingChambers.has(p.key)) &&
      cs.filter(({p}) => movingChambers.has(p.key)).length === 1 &&
      cs.some(({p}) => componentTypes.get(p.ownerId) === 'volume') &&
      cs.every(({p}) => movingChambers.has(p.key) || componentTypes.get(p.ownerId) === 'volume');
    if (movingWithVolumes || parallelFixedVolumes || (!boundaries.length && cs.length > 1 && cs.some(({ p }) => declaredOil(p)))) {
      for (const { p, t } of cs) {
        if (componentTypes.get(p.ownerId) !== 'volume' || !t?.ref) continue;
        const index = components.findIndex((c) => c.id === t.ref?.component);
        const model = components[index];
        if (!model || model.inputs.V === undefined || model.start[0]?.[2] === undefined) continue;
        storageModels.set(model.id, {
          volumeM3: model.inputs.V,
          initialPressurePa: model.start[0][2],
          local: [],
          bounded: requested,
          shareable: true,
          cavityPreview: false,
        });
        components.splice(index, 1);
      }
    }
    const fixedStorage = cs.flatMap(({ p, t }) => {
      const spec = t?.ref && storageModels.get(t.ref.component);
      return spec ? [{ p, spec }] : [];
    });
    const moving = cs.find(({ p }) => movingChambers.has(p.key));
    if (
      !boundaries.length &&
      cs.length >= 2 &&
      cs.every(
        ({ p, t }) =>
          movingChambers.has(p.key) &&
          t.ref &&
          components.some((part) => part.id === t.ref?.component && part.type === 'HydraulicTeachingCavityCylinder'),
      )
    ) {
      let storedOil = 0,
        compliance = 0;
      for (const { p, t } of cs) {
        const part = components.find((c) => c.id === t.ref!.component)!;
        const side = p.portId === 'A' ? '1' : '2';
        const x = part.start.find(([port, field]) => port === 'P3' && field === 'Position')?.[2] ?? 0;
        const length = side === '1' ? -x : part.inputs.s_l! + x;
        const volume = part.inputs['V_' + side]! + part.inputs['A_' + side]! * Math.max(0, length);
        const pressure = part.start.find(([port, field]) => port === t.ref!.port && field === 'Pressure')![2];
        compliance += volume / part.inputs.Beta_e!;
        storedOil += (pressure * volume) / part.inputs.Beta_e!;
      }
      const initialPressure = storedOil / compliance;
      const id = add(netId, 'HydraulicTeachingMovingJunction', {}, { initialPressure });
      const primary = cs[0]!;
      const exchanges = cs.map(({ p, t }) => {
        const exchange = { component: t.ref!.component, port: 'joint' + p.portId };
        const index = components.findIndex((part) => part.id === exchange.component);
        const part = components[index]!;
        components[index] = {
          ...part,
          start: part.start.map(([port, field, value]) =>
            port === t.ref!.port
              ? ([exchange.port, field, field === 'Pressure' ? initialPressure : value] as const)
              : ([port, field, value] as const),
          ),
        };
        connect(exchange, { component: id, port: 'P' });
        remember(p.key, exchange, 1);
        movingJointPressure.set(p.key, exchange);
        if (requested) cavityPorts.set(p.key, { component: exchange.component, port: 'cavity' + p.portId });
        return exchange;
      });
      for (const ref of exchanges.slice(1))
        constraints.push({
          netId: net.id,
          ports: [exchanges[0]!, ref],
          pressureBudgetPa: options.constraintPressureTolerancePa,
        });
      for (const { p, t } of qs) {
        if (!t.ref) throw new Error('Missing moving junction flow terminal');
        connect(primary.t.ref!, t.ref);
        remember(p.key, t.ref, -1);
        remember(primary.p.key, t.ref, 1);
        if (requested) cavityPorts.set(p.key, cavityPorts.get(primary.p.key)!);
      }
      continue;
    }
    // The pipe half-volume and the moving chamber share an ideal terminal.
    // Balance them at one pressure, without a stiff exchange resistor.
    if (movingWithVolumes && moving?.t.ref && fixedStorage.length === cs.length-1) {
      // Parallel stationary volumes share the moving chamber's head. Partition
      // their stored oil and their connector flow by compliance at this head.
      const owner = moving.t.ref;
      const index = components.findIndex(c => c.id === owner.component);
      const cylinder = components[index]!;
      const volume = fixedStorage.reduce((sum, item) => sum + item.spec.volumeM3, 0);
      const head = fixedStorage.reduce((sum, item) => sum + item.spec.volumeM3*item.spec.initialPressurePa, 0)/volume;
      const side = moving.p.portId;
      components[index] = { ...cylinder, constants: { ...cylinder.constants, ['pipeV'+side]:volume, ['pipeP'+side]:head } };
      const rate = { component:owner.component, port:'pipeRate'+side };
      const chamberVoid = { component:owner.component, port:'cavity'+side };
      const fixedVoid = { component:owner.component, port:'pipeCavity'+side };
      const face = qs[0]!.t.ref!;
      for (const {p,t} of qs) {
        const ref = t.ref!;
        connect(owner,ref);
        remember(p.key,ref,-1);
        remember(moving.p.key,ref,1);
        if (requested) cavityPorts.set(p.key,chamberVoid);
      }
      pipeAccumulation.set(moving.p.key,{ref:rate,sign:-1});
      if (requested) cavityPorts.set(moving.p.key,chamberVoid);
      for (const {p,spec} of fixedStorage) {
        const share = spec.volumeM3/volume;
        terminals.set(p.key,{category:'C',ref:owner,pressurePa:null});
        fixedStorageSources.set(p.key,owner);
        movingJointPressure.set(p.key,face);
        pipeAccumulation.set(p.key,{ref:rate,sign:share});
        sharedPorts.set(p.key,{storage:owner,cavity:requested?fixedVoid:undefined,share});
      }
      continue;
    }
    // A pipe half-volume and a moving chamber share one ideal terminal.
    const pipeEnd = fixedStorage.length === 1 ? fixedStorage[0] : undefined;
    if (moving?.t.ref && !boundaries.length && cs.length===2 && pipeEnd && (pipeEnd.p.kind==='pipe' || declaredOil(pipeEnd.p))) {
      const index=components.findIndex(part=>part.id===moving.t.ref?.component);
      const part=components[index], core=pipeEnd.spec.local[0];
      if (part?.type==='HydraulicTeachingCavityCylinder' && core && pipeEnd.spec.local.length===1) {
        const side=moving.p.portId;
        if(pipeEnd.p.kind==='component') fixedStorageSources.set(pipeEnd.p.key,moving.t.ref);
        components[index]={...part, constants:{...part.constants,
          ['pipeV'+side]:pipeEnd.spec.volumeM3, ['pipeP'+side]:pipeEnd.spec.initialPressurePa}};
        connect(moving.t.ref,core);
        terminals.set(pipeEnd.p.key,{category:'Q',ref:core,pressurePa:null});
        remember(moving.p.key,core,1);
        remember(pipeEnd.p.key,core,-1);
        for (const { p, t } of qs) {
          if (!t.ref) throw new Error('Missing moving chamber flow terminal');
          connect(moving.t.ref, t.ref);
          remember(p.key, t.ref, -1);
          remember(moving.p.key, t.ref, 1);
          constraints.push({ netId: net.id, ports: [core, t.ref], pressureBudgetPa: options.constraintPressureTolerancePa });
          if (requested) cavityPorts.set(p.key, { component: part.id, port: 'cavity'+side });
        }
        const ref={component:part.id,port:'pipeRate'+side};
        pipeAccumulation.set(moving.p.key,{ref,sign:-1});
        pipeAccumulation.set(pipeEnd.p.key,{ref,sign:1});
        if (requested) {
          cavityPorts.set(moving.p.key,{component:part.id,port:'cavity'+side});
          cavityPorts.set(pipeEnd.p.key,{component:part.id,port:'pipeCavity'+side});
        }
        continue;
      }
    }
    if (requested && moving && cs.length === 1 && !boundaries.length) {
      const cavity = { component: nativeId('c', moving.p.ownerId), port: 'cavity' + moving.p.portId };
      for (const { p } of list) cavityPorts.set(p.key, cavity);
    }
    const storagePort = cs[0]?.p;
    const loadPort = qs[0]?.p;
    const feedType = loadPort && componentTypes.get(loadPort.ownerId);
    const directWorkPort = cs.length === 1 && qs.length === 1 && (loadPort?.portId === 'A' || loadPort?.portId === 'B');
    const meteredSpringCylinder =
      directWorkPort &&
      storagePort?.portId === 'A' &&
      componentTypes.get(storagePort.ownerId) === 'single-acting-cylinder';
    const pressureFedSpring = meteredSpringCylinder && pressureFedValves.has(loadPort.ownerId);
    // A moving cushioned piston can draw more oil than the switching spool supplies.
    // Give each directly connected chamber its own declared volume and refill history.
    const pressureFedCushion =
      directWorkPort &&
      (storagePort?.portId === 'A' || storagePort?.portId === 'B') &&
      componentTypes.get(storagePort.ownerId) === 'cushioned-cylinder' &&
      pressureFedValves.has(loadPort.ownerId);
    const dividerFeedsSpringCylinder =
      meteredSpringCylinder && (feedType === 'flow-divider-combiner' || feedType === 'synchronizing-flow-divider');
    const cushionLine = (requested || options.monitorLowPressure) && cs.length===1 && qs.length===1 &&
      componentTypes.get(storagePort?.ownerId ?? '') === 'cushioned-cylinder' &&
      (loadPort?.kind === 'pipe' || feedType === 'one-way-throttle' || feedType === 'pilot-check');
    const commonPortOil = fixedStorage.length > 1 && (parallelFixedVolumes || fixedStorage.some(({ p }) => declaredOil(p)));
    const pumpFedStorage =
      (pumpDeliveryNets.includes(net) || net.terminals.some(pumpFedWorkingPort)) &&
      qs.every(({ p }) => p.kind === 'component' && (pumpIds.has(p.ownerId) || valveIds.has(p.ownerId)));
    const previewStorage =
      fixedStorage.some(({ spec }) => spec.cavityPreview) &&
      qs.every(({ p }) => p.kind === 'component' && (pumpIds.has(p.ownerId) || valveIds.has(p.ownerId)));
    // In the fixed-volume cylinder/pump and cylinder/directional-valve cases,
    // and on the divider-to-spring-cylinder branch, the declared volume owns
    // one pressure and tracks liquid shortage until net inflow fills it.
    if (
      !boundaries.length &&
      !(cs.length === 1 && cs[0]?.p.kind === 'pipe') &&
      fixedStorage.length === cs.length &&
      (commonPortOil ||
        ((pumpFedStorage || dividerFeedsSpringCylinder || pressureFedSpring || pressureFedCushion || cushionLine || previewStorage) &&
          fixedStorage.some(({ spec }) => spec.bounded) &&
          fixedStorage.every(({ spec }) => spec.shareable)))
    ) {
      const volume = fixedStorage.reduce((sum, { spec }) => sum + spec.volumeM3, 0);
      const inventory = fixedStorage.reduce((sum, { spec }) => sum + spec.volumeM3 * spec.initialPressurePa, 0);
      // A single existing volume keeps its liquid TLM impedance. This is
      // needed near a stopped rotary actuator with a wide metering edge.
      const preserveLiquidWaves =
        commonPortOil ||
        pressureFedSpring ||
        (previewStorage &&
          fixedStorage.length === 1 &&
          !fixedStorage.some(({ p }) => isLinearActuatorType(componentTypes.get(p.ownerId) ?? '')));
      const storage = { component: netId, port: preserveLiquidWaves ? 'P1' : 'P' };
      const cavity = commonPortOil && !requested ? undefined : { component: netId, port: 'cavity' };
      if (!cavity)
        add(netId, 'HydraulicVolumeMultiPort', { V: volume, Beta_e: bulkModulusPa, alpha: 0.1 }, {}, [
          [storage.port, 'Pressure', inventory / volume],
        ]);
      else if (preserveLiquidWaves)
        add(netId, 'HydraulicTeachingMotorVolume', { V: volume, Beta_e: bulkModulusPa, alpha: 0.1 }, {}, [
          [storage.port, 'Pressure', inventory / volume],
        ]);
      else add(netId, 'HydraulicTeachingOilStorage', { V: volume, Beta: bulkModulusPa, p0: inventory / volume }, cushionLine && !requested ? {stopAtFloor: 1} : {});
      const localRefs = fixedStorage.flatMap(({ spec }) => spec.local);
      for (const { p, t } of qs) {
        if (!t?.ref) throw new Error('Q terminal missing native port');
        localRefs.push(t.ref);
        remember(p.key, t.ref, -1);
        sharedPorts.set(p.key, { storage, cavity });
      }
      for (const ref of localRefs) connect(storage, ref);
      for (const { p, spec } of fixedStorage) {
        // Incoming terminal flow = volume share of net storage rate minus
        // native flow delivered to this net by this component's local ports.
        if (fixedStorage.length===1 && qs.length) {
          // Its connector carries exactly the exterior branches. Do not add
          // then subtract its own flow, or weight its pressure face twice.
          for(const q of qs) if(q.t.ref) remember(p.key,q.t.ref,1);
        } else {
          for (const ref of localRefs) remember(p.key, ref, spec.volumeM3 / volume);
          for (const ref of spec.local) remember(p.key, ref, -1);
        }
        sharedPorts.set(p.key, { storage, cavity, ...(commonPortOil ? { share: spec.volumeM3 / volume } : {}) });
      }
      continue;
    }
    for (const { p, t } of cs) {
      if (!t?.ref) continue;
      const trackFixed = requested && !boundaries.length && storageModels.has(t.ref.component);
      const monitorPipe = !!options.monitorLowPressure && p.kind === 'pipe' && declaredOil(p) && !boundaries.length;
      const opposite = p.kind === 'pipe' ? prescribedPipeEnds.get(otherPipeEnd(p)) : undefined;
      const spec = storageModels.get(t.ref.component);
      if (opposite !== undefined && !boundaries.length && cs.length === 1 && qs.length >= 1 && spec?.local[0]) {
        add(t.ref.component, 'HydraulicTeachingReturnVolume', {}, {
          V: spec.volumeM3, bulk: bulkModulusPa, G: conductance(p), boundary: opposite,
          initial: spec.initialPressurePa, stopAtFloor: monitorPipe && !requested ? 1 : 0,
        });
        connect({ component: t.ref.component, port: 'Pipe' }, spec.local[0]);
      } else attachStorage(t.ref, trackFixed || monitorPipe, monitorPipe && !requested);
      if (requested && !boundaries.length && movingChambers.has(p.key)) {
        const cavity = { component: nativeId('c', p.ownerId), port: 'cavity' + p.portId };
        cavityPorts.set(p.key, cavity);
        if (p === cs[0]?.p) for (const q of qs) cavityPorts.set(q.p.key, cavity);
      }
      if (!boundaries.length && (trackFixed || cavityVolumes.has(p.ownerId))) {
        const cavity = { component: t.ref.component, port: 'cavity' };
        cavityPorts.set(p.key, cavity);
        // Additional C terminals are connected through their constraint bridges.
        // Only the primary storage owns the external Q ports' shared pressure.
        if (p === cs[0]?.p) for (const q of qs) cavityPorts.set(q.p.key, cavity);
      }
    }
    if (boundaries.length) {
      const pressure = boundaries[0]?.t?.pressurePa;
      if (pressure === null || pressure === undefined) throw new Error('Boundary value missing');
      if (requested && pressure === 0) for (const { p } of list) fixedFloorPorts.add(p.key);
      if (boundaries.some((b) => b.t?.pressurePa !== pressure))
        return failure('GRAPH_CONFLICT', '/design', '同一理想连接组有互相冲突的压力边界。');
      if (qs.length) {
        add(netId, 'HydraulicMultiPressureSourceC', { p: pressure });
        for (const q of qs)
          if (q.t?.ref) {
            connect({ component: netId, port: 'MP' }, q.t.ref);
            remember(q.p.key, q.t.ref, -1);
            for (const b of boundaries) remember(b.p.key, q.t.ref, 1);
          }
      }
      for (const [i, c] of cs.entries())
        if (c.t?.ref) {
          const id = add(`${netId}_q${i}`, 'HydraulicPressureSourceQ', { p: pressure });
          const ref = { component: id, port: 'P1' };
          connect(c.t.ref, ref);
          remember(c.p.key, ref, 1);
          for (const b of boundaries) remember(b.p.key, ref, -1);
        }
      if (!qs.length && !cs.length)
        return failure('GRAPH_UNDERDETERMINED', '/design', '仅并接理想压力边界，没有可确定的流量。');
      if (boundaries.length > 1)
        diagnostics.push(
          warning('BOUNDARY_FLOW_UNDETERMINED', '/design', '等压理想源并接：总流量可测，但各源分担未知。'),
        );
    } else {
      let owner = cs[0]?.t?.ref;
      const restrictionTypes = qs.map(({ p }) => componentTypes.get(p.ownerId));
      // These zero-volume branches can be unloaded toward tank by an opening
      // command. Size their numerical admittance near that low-pressure state.
      const unloadedOrificePair =
        !cs.length &&
        qs.length === 2 &&
        ((restrictionTypes.includes('throttle') &&
          restrictionTypes.some(
            (type) =>
              type === 'one-way-throttle' || type === 'flow-divider-combiner' || type === 'synchronizing-flow-divider',
          )) ||
          (qs.some(({ p }) => componentTypes.get(p.ownerId) === 'valve' && ['A', 'B'].includes(p.portId)) &&
            qs.some(
              ({ p }) =>
                p.portId === 'P' &&
                ['flow-divider-combiner', 'synchronizing-flow-divider'].includes(componentTypes.get(p.ownerId) ?? ''),
            )));
      // The v1 H outlet has no intrinsic storage. An opening spool can unload
      // it in one substep even if an upstream relief is rated for high pressure.
      const unloadedBoosterOutlet =
        !cs.length &&
        qs.some(({ p }) => p.portId === 'H' && componentTypes.get(p.ownerId) === 'pressure-intensifier') &&
        qs.some(({ p }) => p.portId === 'P' && componentTypes.get(p.ownerId) === 'valve');
      // Cross-piloted locks contain two independently moving poppets. Retain the
      // full-load admittance on nodes common to both checks.
      const pilotOwners = new Set(qs.filter(({ p }) => componentTypes.get(p.ownerId) === 'pilot-check').map(({ p }) => p.ownerId));
      const lowSideJunction = !cs.length && pilotOwners.size < 2 && qs.some(({p}) => componentTypes.get(p.ownerId)==='valve' && ['A','B','T'].includes(p.portId)) &&
        qs.length <= 3 && qs.some(({p})=>['counterbalance','pilot-check','pressure-reducing','one-way-throttle'].includes(componentTypes.get(p.ownerId)??'') || (qs.length===2 && componentTypes.get(p.ownerId)==='return-filter'));
      const referenceDp = lowSideJunction || unloadedOrificePair || unloadedBoosterOutlet || filterReturnNets.has(net.id) ? 1e5 : dp;
      const localConductance = list.reduce((s, entry) => s + conductance(entry.p, referenceDp), 0);
      // On a work port that can abruptly connect to tank, size the reflected
      // characteristic change (2*Z*q) against tank head using the spool's
      // fully open flow estimate at circuit differential pressure.
      const spool=lowSideJunction && qs.find(({p})=>componentTypes.get(p.ownerId)==='valve');
      const returnHead=spool && graph.nets.find(n=>n.terminals.some(p=>p.key===portKey(spool.p.ownerId,'T')))
        ?.terminals.map(p=>terminals.get(p.key)).find(t=>t?.category==='boundary')?.pressurePa;
      const maxSpoolFlow=spool ? 2*dp*conductance(spool.p,dp) : 0;
      const reflectionAdmittance=returnHead && returnHead>0 ? 2*qs.length*maxSpoolFlow/returnHead : 0;
      const g = Math.max(localConductance,reflectionAdmittance);
      if (!owner && qs.some(({ p }) => componentTypes.get(p.ownerId) === 'pressure-compensated-flow')) {
        const peers = qs.map(({t}) => components.find(model => model.id === t.ref?.component));
        const unsupported = peers.find(peer => peer && !supportsImplicitFlowLaw(peer.type));
        if (unsupported) return failure('MAPPING_PHYSICAL_STORAGE_REQUIRED', '/mapping/' + net.id,
          '二通调速阀零容积节点的相邻原生元件 ' + unsupported.type + ' 尚未提供联合流量方程。可在该节点声明实际油腔。');
        add(netId, 'HydraulicTeachingImplicitNode', {}, {
          V: 0, bulk: beta, initial: options.initialPressurePa + offset, initialBalance: 1,
        });
        owner = { component: netId, port: 'P1' };
      }
      if (!owner) {
        if (options.junctionPolicy !== 'tlm-limit')
          return failure(
            'MAPPING_POLICY_REQUIRED',
            '/mapping',
            'Q-Q/分支理想接点需要明确数值近似政策，不能静默插入物理容积。',
          );
        if (!(g > 0)) return failure('MAPPING_CONFIG_INVALID', '/mapping', '无法建立局部阻抗尺度。');
        // Native C volume has Zc=N*beta*h/(2*V*(1-alpha)). Match Zc to
        // inverse MEAN port admittance N/sum(G), not inverse whole-net sum(G).
        const volume = ((beta * options.nativeStepS * g) / (2 * (1 - 0.1))) * options.volumeScale;
        add(netId, 'HydraulicVolumeMultiPort', { V: volume, Beta_e: beta, alpha: 0.1 }, {}, [
          ['P1', 'Pressure', options.initialPressurePa + offset],
        ]);
        owner = { component: netId, port: 'P1' };
        numericalVolumes.set(netId, net.id);
        approximations.push({
          netId: net.id,
          kind: 'numerical-compliance',
          value: volume,
          unit: 'm³',
          basis: `Zc=N/sum(G); V=beta*h*sum(G)/(2*(1-alpha))*scale; N=${qs.length}; sum(G)=${g}; reference dp=${referenceDp} Pa; reflected-flow admittance=${reflectionAdmittance}; alpha=0.1; h→0 implies V→0; not a physical volume`,
        });
      }
      for (const q of qs)
        if (q.t?.ref) {
          connect(owner, q.t.ref);
          remember(q.p.key, q.t.ref, -1);
          if (cs[0]) remember(cs[0].p.key, q.t.ref, 1);
        }
      for (const [i, c] of cs.slice(1).entries())
        if (c.t?.ref && cs[0]) {
          if (options.junctionPolicy !== 'tlm-limit')
            return failure('MAPPING_POLICY_REQUIRED', '/mapping', '多个C元件需要有压力误差预算的约束桥。');
          const outletSupply = cs.reduce(
            (sum, { p }) => sum + (p.portId === 'H' ? (intensifierFeedFlow.get(p.ownerId) ?? 0) : 0),
            0,
          );
          const qBound = Math.max(g * dp * 2, outletSupply, 1e-6),
            resistance = options.constraintPressureTolerancePa / qBound;
          const id = add(`${netId}_bridge${i}`, 'HydraulicLaminarOrifice', { Kc: 1 / resistance });
          const p1 = { component: id, port: 'P1' },
            p2 = { component: id, port: 'P2' };
          constraints.push({ netId: net.id, ports: [p1, p2], pressureBudgetPa: options.constraintPressureTolerancePa });
          connect(owner, p1);
          connect(c.t.ref, p2);
          remember(cs[0].p.key, p1, 1);
          remember(c.p.key, p2, 1);
          approximations.push({
            netId: net.id,
            kind: 'constraint-resistance',
            value: resistance,
            unit: 'Pa·s/m³',
            basis: `R=declared pressure budget / local estimated flow bound (${qBound}); not a physical pipe`,
          });
        }
    }
  }
  // Condense the two actual inventories of a dedicated valve-to-cylinder
  // working line. Keep the original face IDs for flow and Reynolds readback.
  coupleImplicitNodes(components, connections, numericalVolumes, constraints, !!options.monitorLowPressure && !requested);
  for(const edge of graph.hydraulicConnections){
    if(edge.kind!=='pipe' || edge.oilStorage!=='geometry')continue;
    const ends=['A','B'].map(side=>graph.nets.find(n=>n.terminals.some(p=>p.key==='e:'+edge.id+':'+side)));
    const active = ends.map(n => n?.terminals.filter(p => !pilotTaps.has(p.key)));
    const parts=active.map(ports=>ports?.find(p=>p.kind==='component'));
    // A real half-volume on either side of the pipe must exchange the
    // same flow. A dedicated downstream filter drains its own half-volume
    // at the accepted pressure in this same interval.
    const filterIndex=parts.findIndex(p=>p && componentTypes.get(p.ownerId)==='return-filter');
    const opposite = active[1-filterIndex];
    const valveSide = opposite?.length === 2 ? opposite.find(p => p.kind === 'component') :
      opposite?.find(p => p.portId === 'T' && valveIds.has(p.ownerId));
    if(filterIndex>=0 && valveSide && active[filterIndex]?.length===2 &&
      active[1-filterIndex]?.every(p => p.kind === 'pipe' || p === valveSide ||
        (p.portId === 'T' && ['relief', 'pilot-relief'].includes(componentTypes.get(p.ownerId) ?? '') &&
          terminals.get(p.key)?.category === 'Q'))){
      const port=parts[filterIndex]!;
      const filter=project.design.components.find(c=>c.id===port.ownerId)!;
      const farKey=portKey(filter.id,port.portId==='A'?'B':'A');
      const far=graph.nets.find(n=>n.terminals.some(p=>p.key===farKey));
      const fixedHead = (net: typeof far) => net?.terminals.map(p => terminals.get(p.key))
        .find(t => t?.category === 'boundary')?.pressurePa;
      const directHead = fixedHead(far);
      const element=nativeId('c',filter.id);
      const filterModel=components.find(c=>c.id===element && c.type==='HydraulicTeachingRestriction');
      const middle = far && nativeId('n', far.id);
      const tailPort = directHead == null && far?.terminals.length === 2 && middle && numericalVolumes.has(middle)
        ? far.terminals.find(p => p.kind === 'component' && p.key !== farKey)
        : undefined;
      const tail = tailPort && project.design.components.find(c => c.id === tailPort.ownerId && c.typeId === 'return-filter');
      const tailModel = tail && !Object.keys(tail.portOilVolumesM3 ?? {}).length
        ? components.find(c => c.id === nativeId('c', tail.id) && c.type === 'HydraulicTeachingRestriction')
        : undefined;
      const tailOut = tailPort && portKey(tailPort.ownerId, tailPort.portId === 'A' ? 'B' : 'A');
      const head = directHead ?? (tailModel && tailOut ? fixedHead(graph.nets.find(n => n.terminals.some(p => p.key === tailOut))) : undefined);
      if(filterModel && head!=null && !Object.keys(filter.portOilVolumesM3??{}).length &&
          terminals.get(valveSide.key)?.category==='Q'){
        const pipeId=nativeId('pipe',edge.id);
        const tailLoss = tail && tailModel ? filterResistance(tail) : 0;
        const coupled=coupleStoredMeters(pipeId,components,connections,numericalVolumes,
          !!options.monitorLowPressure && !requested,{
            end:filterIndex+1,head,loss:filterResistance(filter)+tailLoss, ...(tailLoss ? {tailLoss} : {}),
          });
        if(coupled){
          // The same drain flow advances the half-volume and is read at the
          // filter ports. A second sqrt of rounded absolute heads would lose
          // precision near equal pressure.
          const inner=port.portId==='A'?'P1':'P2';
          const tailInner=tailPort?.portId==='A'?'P1':'P2';
          const ref = (component: string, p: string): NativePort | undefined => {
            if(component === element) return {component:pipeId,port:p===inner?'FilterIn':tailLoss?'FilterFirstOut':'FilterOut'};
            if(tailLoss && component === tailModel?.id) return {component:pipeId,port:p===tailInner?'FilterSecondIn':'FilterOut'};
            return undefined;
          };
          if (tailLoss && middle && far && tailModel) {
            // These adjacent filters have no physical oil inventory between
            // them. Their quadratic losses add on the common drain flow.
            const c = components.findIndex(entry => entry.id === middle);
            if (c >= 0) components.splice(c, 1);
            const approximation = approximations.findIndex(a => a.kind === 'numerical-compliance' && a.netId === far.id);
            if (approximation >= 0) approximations.splice(approximation, 1);
            numericalVolumes.delete(middle);
            for(let i=connections.length-1;i>=0;i--)
              if(connections[i]![0] === middle) connections.splice(i,1);
            components.splice(components.indexOf(tailModel),1);
          }
          for(const [i,l] of connections.entries()){
            const mapped=ref(l[2],l[3]);
            if(mapped)connections[i]=[l[0],l[1],mapped.component,mapped.port];
          }
          for(const [key,t] of terminals){
            const mapped=t.ref && ref(t.ref.component,t.ref.port);
            if(mapped)terminals.set(key,{...t,ref:mapped});
          }
          for(const [key,items] of flows)if(items.some(x=>ref(x.ref.component,x.ref.port)))
            flows.set(key,items.map(x=>({...x,ref:ref(x.ref.component,x.ref.port)??x.ref})));
          for(const [i,l] of filterSensors.entries()){
            const mapped=ref(l[0],l[1]);
            if(mapped)filterSensors[i]=[mapped.component,mapped.port,l[2],l[3]];
          }
          for(const [key,tap] of pilotTaps){
            const mapped=ref(tap.component,tap.port);
            if(mapped)pilotTaps.set(key,mapped);
          }
          components.splice(components.indexOf(filterModel),1);
        }
        continue;
      }
    }
  }
  const monitorPipeInventory = !!options.monitorLowPressure && !requested;
  coupleStoredChains(chains, components, connections, monitorPipeInventory, numericalVolumes);
  // A geometric line exchanges one conservative flow between its two oil
  // inventories, regardless of which external components draw from them.
  for (const edge of graph.hydraulicConnections) {
    if (edge.kind === 'pipe' && edge.oilStorage === 'geometry') {
      const pipeId = nativeId('pipe', edge.id);
      // A multi-branch moving chamber already solves and monitors its shared
      // terminal pressure. Preserve that exchange and its equal-head constraint.
      if (constraints.some(c => c.ports.some(ref => ref.component === pipeId))) continue;
      // The suction inventory allocates limited available oil to its pump.
      // Keep that owner when the pump shares a half-line storage.
      const suction = graph.nets.some(n => n.terminals.some(p => p.kind === 'pipe' && p.ownerId === edge.id) &&
        n.terminals.some(p => pumpIds.has(p.ownerId) && p.portId === 'S'));
      if (suction) continue;
      coupleStoredMeters(pipeId, components, connections, numericalVolumes, monitorPipeInventory);
    }
  }
  for(const part of project.design.components){
    if(!['flow-meter','manual-shutoff','throttle'].includes(part.typeId) || !Object.keys(part.portOilVolumesM3 ?? {}).length)continue;
    coupleStoredMeters(nativeId('c',part.id), components,connections,numericalVolumes,!!options.monitorLowPressure && !requested);
  }
  connections.push(...filterSensors);
  coupleFixedHeadMeters(components, connections, controls, numericalVolumes, approximations);
  if (requested) {
    configureValveBoundaries(components, connections);
    // Use the physical storage owner after ideal-node merging. A shared
    // suction chamber feeding several pumps needs a joint flow allocation.
    const pumps = new Set(components.filter(c => c.type === 'HydraulicFixedDisplacementPump').map(c => c.id));
    for (const [index, storage] of components.entries()) {
      if (!['HydraulicTeachingMotorVolume', 'HydraulicTeachingOilStorage', 'HydraulicTeachingReturnVolume'].includes(storage.type)) continue;
      const attached = connections.filter(([owner, , target]) => owner === storage.id && pumps.has(target));
      const suction = attached.filter(([, , , port]) => port === 'P1');
      if (suction.length !== 1) continue;
      const pumpId = suction[0]![2];
      if (attached.some(([, , id, port]) => id === pumpId && port === 'P2')) continue;
      const pumpIndex = components.findIndex(c => c.id === pumpId);
      components[pumpIndex] = { ...components[pumpIndex]!, type: 'HydraulicTeachingSuctionPump' };
      components[index] = { ...storage, constants: { ...storage.constants, supplyPump: 1 } };
      connect({ component: storage.id, port: 'availableFlow' }, { component: pumpId, port: 'availableFlow' });
    }
  }
  const balancedStubs = new Set<string>();
  const refKey = (ref: NativePort) => ref.component + '/' + ref.port;
  {
    // Resolve pressure aliases by native readback, including a resistive
    // dead-end pilot line. The tap can observe an inventory but owns no oil.
    const measuredPorts = new Map<string, string>();
    for (const [key, t] of terminals) {
      if (!pilotTaps.has(key) && t.category === 'Q' && t.ref) measuredPorts.set(refKey(t.ref), key);
    }
    for (const [key, ref] of pilotTaps) {
      const peer = measuredPorts.get(refKey(ref));
      if (!peer) continue;
      const storage = sharedPorts.get(peer),
        cavity = cavityPorts.get(peer);
      if (storage) sharedPorts.set(key, storage);
      else if (cavity) cavityPorts.set(key, cavity);
      if (fixedFloorPorts.has(peer)) fixedFloorPorts.add(key);
    }
    for (const junction of pilotSeries?.values() ?? []) {
      // An unloaded instrument and both ends of its resistive lead observe
      // the same pressure. Only the upstream physical chamber owns oil.
      if (junction.pressureSourceKey) {
        const source = junction.pressureSourceKey;
        const shared = sharedPorts.get(source), cavity = cavityPorts.get(source);
        for (const key of [junction.valveKey, junction.checkKey]) {
          if (shared) sharedPorts.set(key, shared);
          else if (cavity) cavityPorts.set(key, cavity);
          if (fixedFloorPorts.has(source)) fixedFloorPorts.add(key);
        }
      }
      if (requested && (junction.readback.port.startsWith('Face') || components.some((c) => c.id === junction.readback.component && c.type === 'HydraulicTeachingPilotLockPair4')))
        balancedStubs.add(refKey(junction.readback));
    }
  }
  for (const [key,gauge] of sensingAliases) {
    const terminal=terminals.get(gauge);
    if (!terminal?.ref) throw new Error('Missing measuring terminal');
    terminals.set(key,terminal);
    flows.set(key,[{ref:pilotTaps.get(gauge) ?? terminal.ref,sign:0}]);
    const cavity=cavityPorts.get(gauge), shared=sharedPorts.get(gauge);
    if (shared) sharedPorts.set(key,shared);
    if (cavity) cavityPorts.set(key,cavity);
    if (fixedFloorPorts.has(gauge)) fixedFloorPorts.add(key);
  }
  if (options.lowPressureModel && !motorCavity) {
    if (sharedPorts.size === 0 && cavityPorts.size === 0 && fixedFloorPorts.size === 0)
      return failure(
        'CAVITY_MODEL_UNSUPPORTED',
        '/mapping/lowPressureModel',
        '回路没有可用于跟踪缺油和回填的已建模油腔。请核对低压油口与实际储油容积的连接。',
      );
    diagnostics.push({
      code: coupledWork
        ? 'COUPLED_CAVITY_PREVIEW'
        : previewActuator && isLinearActuatorType(previewActuator.typeId)
          ? 'CYLINDER_CAVITY_PREVIEW'
          : 'ACTUATOR_CAVITY_PREVIEW',
      field: previewActuator ? '/design/components/' + previewActuator.id : '/mapping/lowPressureModel',
      severity: 'info',
      message: '正在使用等效空穴预览。已有容腔按原油路的流量收支跟踪缺油和回填。',
      suggestion: '0 Pa 是原生数值边界。空穴曲线只显示有原生空穴状态的油口。',
    });
  }
  if (approximations.length)
    diagnostics.push(
      warning(
        'MAPPING_REGULARIZED',
        '/mapping',
        '包含明确列出的数值柔度/约束桥；必须通过独立参考和步长/附加量敏感性，不声称严格理想瞬态。',
      ),
    );
  const closureAdvisory = fixedPumpClosureGuard(project);
  const cushioned = new Set(components.filter((c) => c.type === 'HydraulicTeachingCushionedCylinder').map((c) => c.id));
  const ports: PortBinding[] = [...terminals].map(([key, t]) => {
    const flow = flows.get(key) ?? [];
    const duplicateBoundary =
      t.category === 'boundary' &&
      graph.nets.some(
        (n) =>
          n.terminals.some((p) => p.key === key) &&
          n.terminals.filter((p) => terminals.get(p.key)?.category === 'boundary').length > 1,
      );
    const integrated = integratedPorts.find((port) => portKey(port.componentId, port.portId) === key);
    const chamber = integrated?.core.find((ref) => cushioned.has(ref.component));
    const returnBranch = returnBranches.get(key);
    const local = integrated ? [...integrated.core, ...(integrated.makeup ? [integrated.makeup] : [])] : [];
    const cavity = cavityPorts.get(key) ?? sharedPorts.get(key)?.cavity;
    const ownsCavity =
      !!integrated ||
      pipeAccumulation.has(key) ||
      movingChambers.has(key) ||
      !!(
        t.ref &&
        (storageModels.has(t.ref.component) || (t.category === 'C' && cavity?.component === t.ref.component))
      );
    return {
      key,
      ...(flow.some(f=>balancedStubs.has(refKey(f.ref))) ? {balancedStub:true as const} : {}),
      ...(pipeAccumulation.has(key) ? {pipeAccumulation:pipeAccumulation.get(key)!} : {}),
      ...(chamber ? { chamberPressure: { component: chamber.component, port: `chamber${chamber.port}` } } : {}),
      diagnosticSources: [
        ...(t.ref && !fixedStorageSources.has(key) ? [t.ref] : []),
        ...(t.ref ? (storageModels.get(t.ref.component)?.local ?? []) : []),
        ...(integrated && sharedPorts.has(key) ? [{component:sharedPorts.get(key)!.storage.component, port:'H'}] : []),
        ...(returnBranch ? [returnBranch] : []),
      ],
      pressure: movingJointPressure.has(key) ? [movingJointPressure.get(key)!] : [
        ...flow.map((f) => f.ref),
        ...local,
        ...(key.startsWith('e:') && t.ref ? (storageModels.get(t.ref.component)?.local ?? []) : []),
      ],
      flow,
      ...(fixedFloorPorts.has(key) ? { prescribedFloor: true as const } : {}),
      unknownFlow: duplicateBoundary ? 'BOUNDARY_FLOW_UNDETERMINED' : null,
      ...(cavity ? { cavity, ownsCavity, cavityShare: sharedPorts.get(key)?.share ?? 1 } : {}),
    };
  });
  return {
    ok: true,
    value: immutable({
      format: 'E04A-Hopsan-Mapping',
      version: 1,
      graph: checked.value,
      options,
      ...(closureAdvisory ? { closureAdvisory } : {}),
      pressureOffsetPa: offset,
      components,
      connections,
      ports: requested ? bindZeroFlowReferences(components,connections,ports) : ports,
      controls,
      cylinders,
      motors,
      integratedPorts: integratedPorts.map((port) => ({
        ...port,
        storage:
          fixedStorageSources.get(portKey(port.componentId, port.portId)) ??
          sharedPorts.get(portKey(port.componentId, port.portId))?.storage ??
          port.storage,
      })),
      reliefBranches,
      modelSetVersion,
      approximations: approximations.filter(a => a.kind !== 'numerical-compliance' ||
        !components.some(c => c.type === 'HydraulicTeachingImplicitNode' && numericalVolumes.get(c.id) === a.netId)),
      diagnostics,
      constraints,
    }),
  };
}
export const nativeComponentId = (projectId: string) => nativeId('c', projectId);
