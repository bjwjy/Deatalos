import type { ConnectionGraph, IdealNet } from './network-graph.js';

// Peel only terminal subtrees made of unloaded instruments and resistive pipes.
// A loop, flowing device, explicit oil volume or stored pipe remains hydraulic.
export function sensingTree(graph: ConnectionGraph) {
  const aliases = new Map<string, string>();
  const nets = new Set(graph.nets);
  const byPort = new Map(graph.nets.flatMap((n) => n.terminals.map((p) => [p.key, n] as const)));
  const devices = new Map(graph.project.design.components.map((c) => [c.id, c]));
  const edges = new Map(
    graph.hydraulicConnections.filter((e) => e.kind === 'pipe' && e.oilStorage !== 'geometry').map((e) => [e.id, e]),
  );
  const queue = [...nets];
  for (let i = 0; i < queue.length; i++) {
    const leaf = queue[i]!;
    if (!nets.has(leaf)) continue;
    const pipes = leaf.terminals.filter((p) => p.kind === 'pipe'),
      gauges = leaf.terminals.filter((p) => p.kind === 'component');
    const end = pipes[0];
    if (
      pipes.length !== 1 ||
      !end ||
      !edges.has(end.ownerId) ||
      !gauges.length ||
      !gauges.every((p) => {
        const c = devices.get(p.ownerId);
        return (
          c &&
          ['adjustable-pressure-switch', 'differential-pressure-gauge'].includes(c.typeId) &&
          c.portOilVolumesM3?.[p.portId] === undefined
        );
      })
    )
      continue;
    const far = 'e:' + end.ownerId + ':' + (end.portId === 'A' ? 'B' : 'A');
    const root = byPort.get(far);
    if (!root || root === leaf) continue;
    const merged: IdealNet = { ...root, terminals: [...root.terminals.filter((p) => p.key !== far), ...gauges] };
    nets.delete(root);
    nets.delete(leaf);
    nets.add(merged);
    queue.push(merged);
    for (const p of merged.terminals) byPort.set(p.key, merged);
    aliases.set(end.key, gauges[0]!.key);
    aliases.set(far, gauges[0]!.key);
  }
  return { graph: { ...graph, nets: [...nets] }, aliases };
}
