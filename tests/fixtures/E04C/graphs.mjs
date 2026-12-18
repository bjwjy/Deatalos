import { basicBuilder, options as basicOptions, good } from '../E04B/graphs.mjs';
export const options = Object.freeze({ ...basicOptions, nativeStepS: .00000625 });
export { good };
export function coupledGraph(branches = [{ kind: 'cylinder' }, { kind: 'cylinder', direction: 'retract' }]) {
  const b = basicBuilder('coupled-network'); b.station();
  branches.forEach((branch, index) => {
    const id = 'unit' + (index + 1), valve = 'valve' + (index + 1), meter = 'meter' + (index + 1);
    b.throttle(meter, branch.area ?? 4e-6);
    b.add(valve, 'valve-o', { kind: 'valve', positionId: branch.direction ?? 'extend' });
    if (branch.kind === 'motor') {
      b.add(id, 'motor', { kind: 'motor', angleRad: index * .3, angularSpeedRadPerS: 0 }, { mechanics: { externalTorqueNm: branch.load ?? 0 } });
      for (const port of ['A', 'B']) {
        const volume = id + '-volume-' + port, check = id + '-makeup-' + port;
        b.add(volume, 'volume', { kind: 'volume', pressurePa: 1e5 }, { hydraulic: { volumeM3: 1e-4 } });
        b.add(check, 'check-valve', undefined, { hydraulic: { openingDifferentialPa: 0, maximumAreaM2: 1e-4 } });
        b.edge(volume, volume + ':H', id + ':' + port);
        b.edge(check + '-in', 'tank:T', check + ':A'); b.edge(check + '-out', check + ':B', id + ':' + port);
      }
    } else b.add(id, 'cylinder', { kind: 'cylinder', positionM: .3 + index * .2, velocityMPerS: 0, capPressurePa: 1e5, rodPressurePa: 1e5 },
      { geometry: { strokeM: 3 }, mechanics: { externalForceN: branch.load ?? 0 } });
    b.edge(meter + '-in', '@supply', meter + ':A'); b.edge(meter + '-out', meter + ':B', valve + ':P');
    b.edge(valve + '-t', valve + ':T', 'tank:T');
    b.edge(valve + '-a', valve + ':A', id + ':A'); b.edge(valve + '-b', valve + ':B', id + ':B');
  });
  return b.finish();
}
export function renameGraph(project) {
  const p = structuredClone(project), ids = Object.fromEntries(p.design.components.map((c, i) => [c.id, 'renamed-' + (100 - i)]));
  const nodes = Object.fromEntries(p.design.nodes.map((c, i) => [c.id, 'node-' + i]));
  for (const c of p.design.components) c.id = ids[c.id];
  for (const c of p.design.initialConditions) c.componentId = ids[c.componentId];
  for (const n of p.design.nodes) n.id = nodes[n.id];
  for (const [i, edge] of p.design.connections.entries()) {
    const old = edge.id; edge.id = 'wire-' + i; p.layout.routes.find(r => r.connectionId === old).connectionId = edge.id;
    for (const end of [edge.from, edge.to]) if (end.kind === 'port') end.componentId = ids[end.componentId]; else end.nodeId = nodes[end.nodeId];
  }
  for (const c of p.layout.components) { c.componentId = ids[c.componentId]; c.x = 987; c.y = 654; }
  for (const n of p.layout.nodes) { n.nodeId = nodes[n.nodeId]; n.x = n.y = 345; }
  for (const k of ['components', 'initialConditions', 'nodes', 'connections']) p.design[k].reverse();
  p.layout.components.reverse(); p.layout.routes.reverse();
  return { project: p, ids };
}
