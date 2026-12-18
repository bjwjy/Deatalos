import assert from 'node:assert/strict';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { NetworkTools, isShootRequest, networkShootMethods, parseNetworkToolRequest } from '@hyd/application';

const capabilities = new NetworkTools().capabilities();
const validate = new Ajv2020({ strict: false }).compile(capabilities.requestSchema);
const base = { documentSessionId: 'session', revision: 3, physicsRevision: 1, runtimeIdentity: null };
const recording = { recordingId: 'recording-1' };
const motion = { motionId: 'motion-1' };
const shot = { shotId: 'shot-1' };
const start = { base, takeName: '镜头 01_泵-阀', operationKey: 'take-01' };
const move = { base, target: { kind: 'fit' } };
const play = { base, ...recording };
const steps = [
  { kind: 'wait', durationMs: 1000 },
  { kind: 'move', target: { kind: 'port', componentId: 'pump', portId: 'P' }, anchor: { x: 0.3, y: 0.5 } },
  { kind: 'locate', target: { kind: 'parameter', componentId: 'pump', group: 'rated', key: 'speed' } },
  { kind: 'mark', label: '参数修改' },
  { kind: 'wait-layout', timeoutMs: 15000 },
  { kind: 'wait-time', timeS: 1.5 },
  { kind: 'wait-step', controllerId: 'controller', stepId: 'step-02' },
  { kind: 'preset', name: '全图', easing: 'ease-out' },
  { kind: 'restore', durationMs: 0 },
];
const examples = {
  record_start: start,
  record_status: recording,
  record_stop: recording,
  record_mark: { ...recording, label: '启动' },
  camera_move: move,
  camera_status: motion,
  camera_cancel: motion,
  camera_preset: { base, action: 'list' },
  ui_locate: { target: { kind: 'arrange' } },
  shot_play: { ...play, steps },
  shot_status: shot,
  shot_cancel: shot,
  demo_panel: { base, panel: 'curve', action: 'open' },
};

function request(method, params) {
  return { protocol: 'HydraulicTools', version: 1, requestId: 'shoot-test', method, params };
}
function accept(method, params) {
  const raw = request(method, params);
  assert.equal(validate(raw), true, JSON.stringify(raw));
  const parsed = parseNetworkToolRequest(raw);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.ok(isShootRequest(parsed.value));
  assert.equal(validate(parsed.value), true, JSON.stringify(parsed.value));
  // The MCP bridge, host and renderer re-check the normalized request.
  assert.deepEqual(parseNetworkToolRequest(structuredClone(parsed.value)), parsed);
  return parsed.value.params;
}
function reject(method, params) {
  const raw = request(method, params);
  assert.equal(validate(raw), false, JSON.stringify(raw));
  assert.equal(parseNetworkToolRequest(raw).ok, false, JSON.stringify(raw));
}

test('shoot discovery stays explicit and does not add project-edit permissions', () => {
  assert.deepEqual([...networkShootMethods].sort(), Object.keys(examples).sort());
  assert.deepEqual(capabilities.permissions, ['read', 'propose']);
  assert.equal(isShootRequest(request('screenshot', {})), false);
  assert.equal(isShootRequest(request('constructor', {})), false);
  for (const [method, params] of Object.entries(examples)) {
    assert.ok(capabilities.methods.includes(method));
    accept(method, params);
    reject(method, { ...params, confirmed: true });
    if ('base' in params) {
      const { base: omitted, ...withoutBase } = params;
      reject(method, withoutBase);
      reject(method, { ...withoutBase, base: { ...omitted, revision: 1.5 } });
    } else {
      reject(method, { ...params, base });
    }
  }
});

test('recording defaults and size pairs are explicit and cannot select another surface or file', () => {
  assert.deepEqual(accept('record_start', start), {
    ...start,
    width: 1920,
    height: 1080,
    fps: 30,
    cursor: 'track',
    scope: 'workbench',
    maxDurationMs: 60000,
    restoreView: false,
  });
  for (const [width, height] of capabilities.shootingProtocol.sizes) {
    const options = {
      ...start,
      width,
      height,
      fps: 60,
      cursor: 'hidden',
      scope: 'canvas',
      maxDurationMs: 600000,
      restoreView: true,
    };
    assert.deepEqual(accept('record_start', options), options);
  }
  for (const bad of [
    { width: 2560 },
    { width: 1920, height: 2160 },
    { fps: 120 },
    { cursor: 'inject' },
    { scope: 'desktop' },
    { microphone: true },
    { outputPath: 'file' },
    { maxDurationMs: 999 },
    { maxDurationMs: 600001 },
    { maxDurationMs: 1000.5 },
    { operationKey: 'constructor' },
    { restoreView: 1 },
  ])
    reject('record_start', { ...start, ...bad });
  for (const takeName of [
    ' ',
    'x ',
    '..',
    '../out',
    'C:/file',
    'a\\b',
    'CON',
    'lPt2',
    'COM¹',
    'x\ny',
    'a'.repeat(61),
  ]) {
    reject('record_start', { ...start, takeName });
  }
  reject('record_status', { recordingId: 'prototype' });
  reject('record_stop', { recordingId: '../other' });
  for (const label of ['', '  ', 'a\nb', 'a'.repeat(101)]) reject('record_mark', { ...recording, label });
});

test('camera targets, normalized anchors, easing and preset names are constrained', () => {
  assert.deepEqual(accept('camera_move', move), {
    ...move,
    durationMs: 1200,
    easing: 'ease-in-out',
    anchor: { x: 0.5, y: 0.5 },
    padding: 48,
  });
  for (const target of [
    { kind: 'viewport', centerX: -500, centerY: 28, zoom: 8 },
    { kind: 'component', componentId: 'pump' },
    { kind: 'components', componentIds: ['pump', 'tank'] },
    { kind: 'region', x: -250, y: 200, width: 300, height: 40 },
  ]) {
    const options = { base, target, durationMs: 0, easing: 'linear', padding: 0, anchor: { x: 0, y: 1 } };
    assert.deepEqual(accept('camera_move', options), options);
  }
  for (const target of [
    { kind: 'viewport', centerX: 0, centerY: 0, zoom: 8.1 },
    { kind: 'components', componentIds: [] },
    { kind: 'components', componentIds: ['p', 'p'] },
    { kind: 'fit', componentId: 'p' },
    { kind: 'port', componentId: 'p' },
    { kind: 'region', x: 0, y: 0, width: -1, height: 80 },
  ])
    reject('camera_move', { base, target });
  for (const options of [{ durationMs: -1 }, { anchor: { x: 1.1, y: 0 } }, { padding: -1 }, { easing: 'script' }]) {
    reject('camera_move', { ...move, ...options });
  }
  for (const action of ['save', 'remove', 'apply']) {
    accept('camera_preset', { base, action, name: '泵站' });
    reject('camera_preset', { base, action });
  }
  reject('camera_preset', { base, action: 'list', name: 'unexpected' });
  assert.equal(parseNetworkToolRequest(request('camera_move', { ...move, padding: NaN })).ok, false);
  const outside = { kind: 'region', x: 999999, y: 0, width: 2, height: 1 };
  assert.equal(parseNetworkToolRequest(request('camera_move', { base, target: outside })).ok, false);
});

test('semantic targets cannot invoke clicks, confirmations or simulation commands', () => {
  for (const panel of capabilities.shootingProtocol.panels) {
    accept('demo_panel', { base, panel, action: 'focus', componentId: 'pump' });
    accept('ui_locate', { target: { kind: panel }, timeoutMs: 8000 });
  }
  reject('ui_locate', { target: { kind: 'canvas' }, timeoutMs: 8001 });
  reject('ui_locate', { target: { kind: 'component', componentId: 'pump', selector: 'button' } });
  reject('demo_panel', { base, panel: 'properties', action: 'confirm' });
  reject('demo_panel', { base, panel: 'save', action: 'open' });
  const parsed = accept('shot_play', { ...play, steps });
  assert.equal(parsed.steps[1].durationMs, 1200);
  assert.equal(parsed.steps[2].timeoutMs, 5000);
  assert.equal(parsed.steps.at(-1).durationMs, 0);
  const waits = Array.from({ length: 100 }, () => ({ kind: 'wait', durationMs: 1 }));
  accept('shot_play', { ...play, steps: waits });
  reject('shot_play', { ...play, steps: [] });
  reject('shot_play', { ...play, steps: [...waits, waits[0]] });
  reject('shot_play', { ...play, steps: Array(1) });
  for (const bad of [
    { kind: 'script', script: 'forbidden' },
    { kind: 'click' },
    { kind: 'simulate' },
    { kind: 'apply' },
    { kind: 'wait', durationMs: 31_000 },
    { kind: 'wait-layout', timeoutMs: 15_001 },
    { kind: 'wait-time', timeS: -1 },
    { kind: 'wait-step', stepId: 's1' },
    { kind: 'mark', label: 'text', target: { kind: 'canvas' } },
  ])
    reject('shot_play', { ...play, steps: [steps[0], bad] });
  const invalid = parseNetworkToolRequest(
    request('shot_play', { ...play, steps: [steps[0], { kind: 'wait-step', controllerId: 'test' }] }),
  );
  assert.equal(invalid.diagnostics[0].field, '/params/steps/1/stepId');
});
