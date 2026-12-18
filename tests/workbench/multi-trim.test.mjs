import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkDrawingRoutes } from '@hyd/application';
import { builder, good } from '../fixtures/E04A/graphs.mjs';
import { tailStrokeTargets } from '../../apps/workbench/dist/network-tail-trim-plan.mjs';

const p = (x, y) => ({ x, y });
function drawing() {
  const b = builder('trim-both-ends');
  for (const [id, x, y] of [
    ['left', 0, 0],
    ['right', 400, 0],
    ['up', 100, -80],
    ['down', 300, 80],
  ]) {
    b.node(id);
    Object.assign(b.project.layout.nodes.at(-1), { x, y });
  }
  function line(id, from, to, ...points) {
    b.edge(id, '@' + from, '@' + to);
    Object.assign(b.project.layout.routes.at(-1), { mode: 'manual', points });
  }
  line('bridge', 'right', 'left', p(300, 0), p(240, 0), p(240, 30), p(160, 30), p(160, 0), p(100, 0));
  line('upper', 'left', 'up', p(100, 0));
  line('lower', 'down', 'right', p(300, 0));
  return b.finish();
}
function stroke(project) {
  const paths = networkDrawingRoutes(project);
  return tailStrokeTargets(project, (id) => good(paths.get(id)));
}
const ids = (project) => project.design.connections.map((e) => e.id);

test('one sweep clips both shared ends and preserves the reversed interior and branches', () => {
  const project = drawing();
  const resolve = stroke(project);
  const a = p(20, -15),
    b = p(80, 100),
    c = p(320, 100),
    d = p(380, -15);
  const left = resolve(a, b);
  assert.equal(resolve(b, c), left);
  const both = resolve(c, d);
  assert.equal(resolve(d, c), both);
  assert.equal(left.preview.length, 1);
  assert.equal(both.preview.length, 2);
  const next = both.apply();
  assert.deepEqual(ids(next), ids(project));
  assert.deepEqual(
    next.layout.routes.find((r) => r.connectionId === 'bridge').points,
    project.layout.routes[0].points.slice(1, -1),
  );
  assert.deepEqual(
    next.layout.nodes.map(({ x, y }) => p(x, y)).sort((a, b) => a.x - b.x || a.y - b.y),
    [p(100, -80), p(100, 0), p(300, 0), p(300, 80)],
  );
  assert.deepEqual(project, drawing());
});

test('one shared trunk plus an ordinary branch does not restore the removed route', () => {
  const project = drawing();
  const target = stroke(project)(p(40, 20), p(120, -60));
  assert.equal(target.preview.length, 2);
  const next = target.apply();
  assert.deepEqual(ids(next), ['bridge', 'lower']);
  assert.ok(!next.layout.routes.some((r) => r.connectionId === 'upper'));
  assert.ok(!next.design.nodes.some((n) => ['left', 'up'].includes(n.id)));
  assert.deepEqual(good(networkDrawingRoutes(next).get('bridge')).at(-1), p(100, 0));
});

test('a late ambiguous junction vetoes earlier hits and the rest of the stroke', () => {
  const resolve = stroke(drawing());
  assert.ok(resolve(p(60, -20), p(60, 20)));
  assert.equal(resolve(p(60, 20), p(140, -20)), null);
  assert.equal(resolve(p(140, -20), p(140, 20)), null);
});

test('the last two branches preview the disappearing common span exactly once', () => {
  const project = drawing();
  const resolve = stroke(project);
  const first = resolve(p(80, -40), p(120, -40));
  assert.equal(first.preview.length, 1);
  const target = resolve(p(120, -40), p(120, 20));
  assert.equal(target.preview.length, 3);
  assert.deepEqual(target.preview.at(-1), [p(0, 0), p(100, 0)]);
  assert.deepEqual(ids(target.apply()), ['lower']);
  const direct = resolve(p(120, 20), p(40, -20));
  assert.equal(direct.preview.length, 3);
  assert.ok(!direct.apply().design.nodes.some((n) => n.id === 'left'));
});

test('a bend crossed three times is only removed once', () => {
  const project = drawing();
  const resolve = stroke(project);
  const target = resolve(p(120, 15), p(280, 15));
  assert.equal(target.preview.length, 1);
  assert.equal(resolve(p(280, 15), p(280, -20)), target);
  assert.deepEqual(ids(target.apply()), ['upper', 'lower']);
});
