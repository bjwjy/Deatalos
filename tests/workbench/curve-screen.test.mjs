import { test } from 'node:test';
import assert from 'node:assert/strict';
import { curveFigureSvg, curveGeometry } from '../../apps/workbench/dist/network-curve-svg.mjs';
import { good } from '../fixtures/E1.1S09/captures.mjs';

const settings = { paper: 'A4', title: '升降缸 · 实际位移', showExplanation: false };
const plot = {
  samples: [0, 1, null, 1.5, 2].map((value, index) => ({ index, value, timeS: index / 4 })),
  indices: [0, 1, 2, 3, 4],
  keys: [],
  label: '实际位移',
  unit: 'mm',
  metadata: '{}',
};
const scope = { xMin: 0, xMax: 1, yMin: 0, yMax: 3 };
const view = { width: 760, height: 350, scope };
const options = { comparison: { plot, label: '对比', snapshotId: 'second' } };

test('compact and detailed curves use the palette, retain the gap and keep paper independent', () => {
  for (const viewport of [view, { width: 320, height: 190, compact: true }]) {
    const screen = good(curveFigureSvg(plot, settings, 'example', viewport, options)).text;
    assert.match(screen, /data-curve-screen=/);
    for (const [id, ink] of ['main', 'compare'].entries()) {
      const trace = screen.match(new RegExp('<path data-curve-path="' + id + '"[^>]+>'))[0];
      assert.ok(trace.includes('var(--plot-' + ink + ','));
      assert.equal(trace.split('M').length - 1, 2);
    }
  }
  const paper = good(curveFigureSvg(plot, settings, 'example', undefined, options)).text;
  assert.doesNotMatch(paper, /var\(|data-curve-screen|data-curve-scope-frame/);
  assert.match(paper, /fill="white"/);
  assert.match(paper, /stroke="#276d83"/);
  assert.match(paper, /stroke="#9a623e"/);
});

test('scaling the value axis alone keeps time positions fixed across precision changes', () => {
  const base = curveGeometry(plot, settings, view);
  const zoomed = curveGeometry(plot, settings, { ...view, scope: { ...scope, yMin: -0.00000035, yMax: 0.00000035 } });
  assert.deepEqual(zoomed.xTicks.map(zoomed.x), base.xTicks.map(base.x));
  assert.notDeepEqual(zoomed.yTicks, base.yTicks);
});
