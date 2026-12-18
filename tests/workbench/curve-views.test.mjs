import assert from 'node:assert/strict';
import test from 'node:test';
import { createCurveViews } from '../../apps/workbench/dist/network-curve-views.mjs';
import { captureFixture, requestFor } from '../fixtures/E1.1S09/captures.mjs';

const source = captureFixture(8);
const target = requestFor(source).target;
const mark = (sampleIndex) => ({ sampleIndex, label: '行程核对', offsetX: 12, offsetY: -9 });
const display = {
  title: '位移检查',
  paper: 'A3',
  explanation: true,
  from: '0.01',
  to: '0.08',
  maximum: '120',
  tolerance: '0.2',
  perFile: '60',
  exportScope: 'all',
  viewport: { xMin: 0.02, xMax: 0.03, yMin: -0.5, yMax: 1.5 },
  recentSeconds: null,
};
const history = (id) => {
  const saved = structuredClone(source);
  saved.selection = 'history';
  // The host can serve a historical point under the current request anchor.
  saved.sourceIdentity = source.sourceIdentity;
  for (const point of saved.samples) point.identity.simulationSessionId = id;
  saved.view.point.identity.simulationSessionId = id;
  return saved;
};

test('new snapshots retain the same run and exact quantity, independent of order and host anchor', () => {
  const views = createCurveViews();
  views.remember(source, target, [mark(3)], display);
  const reopened = structuredClone(source);
  reopened.snapshotId = 'new-snapshot';
  reopened.view.quantities.reverse();
  views.retain([reopened]);
  assert.deepEqual(views.preferred(reopened), target);
  const restored = views.restore(reopened, target);
  assert.deepEqual(restored.keys, [mark(3)]);
  for (const [field, value] of Object.entries(display)) assert.deepEqual(restored.display[field], value);
  for (const variant of [{ field: 'velocity' }, { objectId: 'unit2' }, { objectKind: 'port' }]) {
    assert.deepEqual(views.restore(source, { ...target, ...variant }), { keys: [], display: undefined });
  }
  const saved = history('other-run');
  assert.deepEqual(views.restore(saved, target), { keys: [], display: undefined });
  views.remember(saved, target, [mark(1)], { ...display, title: '历史记录' });
  views.remember(saved, target, [mark(2)]);
  assert.deepEqual(views.restore(saved, target).keys, [mark(2)]);
  assert.equal(views.restore(saved, target).display.title, '历史记录');
  assert.deepEqual(views.restore(source, target).keys, [mark(3)]);
  views.remember(source, target, [], display);
  assert.deepEqual(views.restore(source, target).keys, []);
});

test('rolling data shifts retained samples and expires marks whose tick or control identity changed', () => {
  const views = createCurveViews();
  views.remember(source, target, [mark(0), mark(3), mark(4), mark(6)], display);
  const rolling = structuredClone(source);
  rolling.samples.shift();
  rolling.samples[3].identity.controlSequence++;
  rolling.samples[5].identity.requestSequence++;
  const restored = views.restore(rolling, target);
  assert.deepEqual(restored.keys, [mark(2)]);
  assert.equal(restored.display.from, '0.02');
  assert.deepEqual(restored.display.viewport, display.viewport);
  const later = { ...source, samples: source.samples.slice(5) };
  assert.equal(views.restore(later, target).display.viewport, undefined);
  const longer = captureFixture(10);
  assert.equal(views.restore(longer, target).display.to, '0.1');
  views.remember(source, target, [mark(3)], { ...display, from: '0.02', to: '0.05' });
  assert.equal(views.restore(longer, target).display.to, '0.05');
});

test('session, physics, source and quantity invalidation cannot resurrect prior edits', () => {
  const views = createCurveViews();
  views.select('current-doc', 2);
  const remember = () => views.remember(source, target, [mark(1)], display);
  const expired = () => {
    assert.equal(views.preferred(source), undefined);
    assert.deepEqual(views.restore(source, target), { keys: [], display: undefined });
  };
  remember();
  views.select('current-doc', 2);
  assert.deepEqual(views.restore(source, target).keys, [mark(1)]);
  views.select('current-doc', 3);
  expired();
  remember();
  views.select('other-doc', 3);
  expired();
  remember();
  views.retain([{ ...source, view: { ...source.view, quantities: [] } }]);
  expired();
  remember();
  views.retain([history('replacement')]);
  expired();
  remember();
  for (const id of ['one', 'two', 'three']) views.remember(history(id), target, [mark(3)], display);
  expired();
  assert.deepEqual(views.restore(history('one'), target).keys, [mark(3)]);
});
