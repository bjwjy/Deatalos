import type { NetworkProject } from '@hyd/domain';
import { compactTreePath, distance, required, samePoint, type Point } from './network-tree-geometry.js';
import type { HydraulicTreeDrawing } from './network-tree-routing.js';

type Path = readonly Point[];
interface Row {
  id: string;
  P?: Path;
  T?: Path;
}
const epsilon = 1e-6;
const round = (n: number) => Math.round(n * 1e5);

// Reduce only the price of ordinary straight crossings on paired valve rails.
// Contact, overlap, avoidance and direction checks remain separate constraints.
export function crossingWeight(project: NetworkProject) {
  const components = project.design.components;
  const valves = new Set(components.filter((c) => c.typeId === 'valve').map((c) => c.id));
  if (valves.size < 2) return 25;
  const pump = components.find((c) => c.typeId === 'pump'),
    tank = components.find((c) => c.typeId === 'tank');
  if (!pump || !tank) return 25;
  const supply = new Set<string>(),
    drain = new Set<string>();
  for (const e of project.design.connections) {
    if (e.kind !== 'ideal' || e.from.kind !== 'port' || e.to.kind !== 'port') return 25;
    const [v, s] = valves.has(e.from.componentId) ? ([e.from, e.to] as const) : ([e.to, e.from] as const);
    if (!valves.has(v.componentId)) continue;
    if (v.portId === 'P') {
      if (s.componentId !== pump.id || s.portId !== 'P' || supply.has(v.componentId)) return 25;
      supply.add(v.componentId);
    }
    if (v.portId === 'T') {
      if (s.componentId !== tank.id || s.portId !== 'T' || drain.has(v.componentId)) return 25;
      drain.add(v.componentId);
    }
  }
  return supply.size === valves.size && drain.size === valves.size ? 10 : 25;
}

// Routes end at the same port. Remove their shared suffix up to the tee,
// including a tee inside a longer segment of the other engineering path.
function across(left: Path, right: Path) {
  const a = compactTreePath(left),
    b = compactTreePath(right);
  let tip = a.pop();
  const end = b.pop();
  if (!tip || !end || !samePoint(tip, end)) return;
  while (a.length && b.length) {
    const u = required(a.at(-1)),
      v = required(b.at(-1));
    if ((u.x - tip.x) * (v.x - tip.x) + (u.y - tip.y) * (v.y - tip.y) <= 0) break;
    const du = distance(tip, u),
      dv = distance(tip, v);
    tip = du < dv ? u : v;
    if (du <= dv) a.pop();
    if (dv <= du) b.pop();
  }
  return compactTreePath([...a, tip, ...b.reverse()]);
}
export function railShape(routes: readonly Path[]) {
  const path = across(required(routes[0]), required(routes.at(-1)));
  if (!path || path.length < 2) return;
  const left = required(path[0]).x,
    right = required(path.at(-1)).x;
  if (right <= left) return;
  let span = 0,
    level = 0,
    length = 0;
  for (let i = 1; i < path.length; i++) {
    const a = required(path[i - 1]),
      b = required(path[i]);
    length += distance(a, b);
    if (a.y !== b.y) continue;
    const width = Math.min(right, Math.max(a.x, b.x)) - Math.max(left, Math.min(a.x, b.x));
    if (width > span) {
      span = width;
      level = a.y;
    }
  }
  if (!span) return;
  const drops = routes.filter((ps) => {
    const a = ps[0],
      b = ps[1];
    return !a || !b || a.x !== b.x || level < Math.min(a.y, b.y) || level > Math.max(a.y, b.y);
  }).length;
  return { bends: path.length - 2, length, coverage: span / (right - left), level, drops };
}
function exceptions(values: readonly (string | number)[]) {
  const counts = new Map<string | number, number>();
  for (const x of values) counts.set(x, 1 + (counts.get(x) ?? 0));
  return values.length - Math.max(0, ...counts.values());
}
export function trunkQuality({ project, paths }: Pick<HydraulicTreeDrawing, 'project' | 'paths'>) {
  if (crossingWeight(project) !== 10) return;
  const parts = new Map(project.design.components.map((c) => [c.id, c]));
  const valves = new Map<string, Row>(
    project.design.components.filter((c) => c.typeId === 'valve').map((c) => [c.id, { id: c.id }]),
  );
  const families = new Map<string, string[]>();
  for (const e of project.design.connections) {
    if (e.from.kind !== 'port' || e.to.kind !== 'port') continue;
    const reversed = valves.has(e.to.componentId);
    const [v, o] = reversed ? ([e.to, e.from] as const) : ([e.from, e.to] as const);
    const row = valves.get(v.componentId);
    if (!row) continue;
    const ps = paths.get(e.id);
    if (!ps?.length) return;
    const route = reversed ? [...ps].reverse() : ps;
    if (v.portId === 'P' || v.portId === 'T') row[v.portId] = route;
    else if (v.portId === 'A' || v.portId === 'B') {
      const family = JSON.stringify([
        parts.get(v.componentId)?.definition.id,
        v.portId,
        parts.get(o.componentId)?.definition.id,
        o.portId,
      ]);
      const start = required(route[0]);
      const f = families.get(family) ?? [];
      f.push(JSON.stringify(route.map((p) => [round(p.x - start.x), round(p.y - start.y)])));
      families.set(family, f);
    }
  }
  const list = [...valves.values()];
  if (list.some((c) => !c.P || !c.T)) return;
  const port = (r: Row, k: 'P' | 'T') => required(required(r[k])[0]);
  list.sort((a, b) => port(a, 'P').x - port(b, 'P').x);
  const P = railShape(list.map((c) => required(c.P))),
    T = railShape(list.map((c) => required(c.T)));
  if (!P || !T) return;
  const pitchErrors = exceptions(list.slice(1).map((r, i) => round(port(r, 'P').x - port(required(list[i]), 'P').x)));
  const levelErrors =
    exceptions(list.map((c) => round(port(c, 'P').y))) + exceptions(list.map((c) => round(port(c, 'T').y)));
  const workErrors = [...families.values()].reduce((s, g) => s + exceptions(g), 0);
  return {
    P,
    T,
    order: list.map((c) => c.id),
    gap: T.level - P.level,
    pitchErrors,
    levelErrors,
    workErrors,
    irregular: levelErrors + workErrors + pitchErrors + P.drops + T.drops,
  };
}
type Layout = ReturnType<typeof trunkQuality>;
export function compareTrunks(a: Layout, b: Layout) {
  if (!a) return { allow: true, regular: false, bonus: 0 };
  const reject = { allow: false, regular: true, bonus: 0 };
  if (!b || a.order.length !== b.order.length || a.order.some((k, i) => b.order[i] !== k)) return reject;
  let bonus = 0;
  for (const tag of ['P', 'T'] as const) {
    const x = a[tag],
      y = b[tag];
    if (
      (x.coverage >= 1 - epsilon && y.coverage < 1 - epsilon) ||
      (x.bends <= 2 && y.bends > x.bends) ||
      y.drops > x.drops
    )
      return reject;
    bonus += 3.5 * (y.coverage - x.coverage) + (2.5 * (x.bends - y.bends)) / Math.max(x.bends, y.bends, 2);
  }
  if (a.gap > 0 && b.gap < a.gap - epsilon) return reject;
  for (const k of ['levelErrors', 'pitchErrors', 'workErrors'] as const) if (b[k] > a[k]) return reject;
  bonus += (3 * (a.irregular - b.irregular)) / Math.max(a.irregular, b.irregular, 1);
  return { allow: true, regular: true, bonus };
}
