import type { MappingPlan, NativeComponent } from './hopsan-types.js';

// Port order is the local power-port order in the corresponding native valve.
function mainPorts(type: string): readonly string[] {
  switch (type) {
    case 'HydraulicTeachingRestriction':
      return ['P1', 'P2'];
    case 'HydraulicTeachingSequence':
    case 'HydraulicTeachingReducer':
    case 'HydraulicTeachingCompensatedFlow':
      return ['P', 'A'];
    case 'HydraulicTeachingCounterbalance':
    case 'HydraulicTeachingPilotCheck':
    case 'HydraulicTeachingPilotCheckInternal':
      return ['A', 'B'];
    case 'HydraulicTeachingPilotSeries4':
      return ['P', 'A', 'T', 'B', 'Load'];
    case 'HydraulicTeachingPilotLockPair4':
      return ['P', 'A', 'T', 'B', 'LoadA', 'LoadB', 'InA', 'InB'];
    default:
      return /^HydraulicTeaching(?:Directional|Manifold)[2-5]$/.test(type) ? ['P', 'A', 'T', 'B', 'R'] : [];
  }
}

function tracksOil(c: NativeComponent, port: string): boolean {
  if (c.type === 'HydraulicTeachingMotorVolume' || c.type === 'HydraulicTeachingReturnVolume') return port === 'P1';
  if (c.type === 'HydraulicTeachingImplicitNode') return port === 'P1' && (c.constants.V ?? 0) > 0;
  if (c.type === 'HydraulicTeachingOilStorage') return port === 'P';
  return (
    c.type === 'HydraulicTeachingCavityCylinder' &&
    ((port === 'P1' && c.constants.cavityAEnabled === 1) || (port === 'P2' && c.constants.cavityBEnabled === 1))
  );
}

export function configureValveBoundaries(components: NativeComponent[], connections: MappingPlan['connections']): void {
  const byId = new Map(components.map((c) => [c.id, c]));
  const masks = new Map<string, number>();
  const movingMasks = new Map<string, number>();
  function connectOil(storage: string, port: string, valve: string, workingPort: string) {
    const owner = byId.get(storage),
      target = byId.get(valve);
    if (!owner || !target || !tracksOil(owner, port)) return;
    const index = mainPorts(target.type).indexOf(workingPort);
    if (index < 0) return;
    masks.set(valve, (masks.get(valve) ?? 0) | (1 << index));
    if (owner.type === 'HydraulicTeachingCavityCylinder') {
      movingMasks.set(valve, (movingMasks.get(valve) ?? 0) | (1 << index));
    }
  }
  for (const [a, pa, b, pb] of connections) {
    connectOil(a, pa, b, pb);
    connectOil(b, pb, a, pa);
  }
  components.forEach((part, i) => {
    const floorPorts = masks.get(part.id);
    if (!floorPorts) return;
    const movingFloorPorts = movingMasks.get(part.id);
    components[i] = {
      ...part,
      constants: { ...part.constants, floorPorts, ...(movingFloorPorts ? { movingFloorPorts } : {}) },
    };
  });
}
