import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { pumpGraph, good } from '../fixtures/E04B/graphs.mjs';
import {
  crop,
  componentRect,
  solveView,
  tweenView,
  uncovered,
} from '../../apps/workbench/dist/network-shoot-framing.mjs';
import { createShootCamera } from '../../apps/workbench/dist/network-shoot-camera.mjs';

const surface = { x: 40, y: 60, width: 1300, height: 800 };
const usable = { x: 275, y: 60, width: 760, height: 800 };
const project = pumpGraph();
const move = (target, extra = {}) => ({
  target,
  durationMs: 1000,
  easing: 'ease-in-out',
  padding: 48,
  anchor: { x: 0.5, y: 0.5 },
  ...extra,
});
const solve = (target, extra) => solveView(project, move(target, extra), { surface, usable });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, String(a) + ' != ' + String(b));
test('framing respects visible rather than full board bounds, padding and caption anchor', () => {
  const region = { kind: 'region', x: 10, y: 30, width: 400, height: 200 };
  const view = good(solve(region, { anchor: { x: 0.3, y: 0.7 } }));
  const world = crop(view, { surface, usable });
  close((210 - world.x) / world.width, 0.3);
  close((130 - world.y) / world.height, 0.7);
  assert.ok((region.x - world.x) * view.zoom >= 48 - 1e-8);
  const union = good(solve({ kind: 'components', componentIds: ['tank', 'pump', 'relief'] }));
  const span = crop(union, { surface, usable });
  for (const id of ['tank', 'pump', 'relief']) {
    const b = componentRect(project, id);
    assert.ok(
      b.x >= span.x && b.y >= span.y && b.x + b.width <= span.x + span.width && b.y + b.height <= span.y + span.height,
    );
  }
  assert.ok(solve({ kind: 'port', componentId: 'pump', portId: 'P' }).ok);
  for (const target of [
    { kind: 'port', componentId: 'pump', portId: 'unknown' },
    { kind: 'component', componentId: 'missing' },
    { kind: 'components', componentIds: ['pump', 'missing'] },
  ]) {
    assert.equal(solve(target).ok, false);
  }
  assert.equal(solve(region, { padding: 500 }).ok, false);
  assert.deepEqual(uncovered(surface, { x: 40, y: 60, width: 235, height: 500 }), {
    x: 275,
    y: 60,
    width: 1065,
    height: 800,
  });
});

test('geometric zoom, continuous motion and exact endpoints', () => {
  const a = { centerX: 5, centerY: 10, zoom: 0.25 },
    b = { centerX: -5, centerY: 20, zoom: 4 };
  assert.deepEqual(tweenView(a, b, 0.5, 'linear'), { centerX: 0, centerY: 15, zoom: 1 });
  for (const ease of ['linear', 'ease-out', 'ease-in-out']) {
    assert.deepEqual(tweenView(a, b, 0, ease), a);
    assert.deepEqual(tweenView(a, b, 1, ease), b);
    const values = Array.from({ length: 101 }, (_, index) => tweenView(a, b, index / 100, ease));
    for (let i = 1; i < values.length; i++)
      assert.ok(values[i].zoom > values[i - 1].zoom && values[i].centerX < values[i - 1].centerX);
  }
});

// A virtual browser clock tests the controller contract. Full rendering, real
// gestures and recording are exercised separately through desktop MCP.
function fixture(t) {
  let time = 100,
    next = 0;
  const frames = new Map();
  class Board extends EventTarget {
    getBoundingClientRect() {
      return surface;
    }
  }
  const board = new Board();
  const stage = { getBoundingClientRect: () => usable };
  const globals = {
    SVGSVGElement: Board,
    performance: { now: () => time },
    window: { innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1.5, setTimeout, clearTimeout },
    document: { getElementById: (id) => (id === 'board' ? board : stage), querySelectorAll: () => [] },
    requestAnimationFrame(fn) {
      frames.set(++next, fn);
      return next;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key),
    );
  }
  const original = { centerX: 400, centerY: 200, zoom: 0.8 };
  let viewport = original;
  const editor = { document: project, documentSessionId: 'one', revision: 4, physicsRevision: 2 };
  const runtime = { runtime: null, invalidated: false };
  const events = [];
  const canvas = {
    editable: true,
    connecting: false,
    dragging: false,
    draw() {},
    toolView: () => viewport,
    frameToolView(next) {
      viewport = next;
      return true;
    },
    navigateToolView({ centerX, centerY, zoom }) {
      viewport = { centerX, centerY, zoom };
      return true;
    },
  };
  const camera = createShootCamera(
    { canvas, editor: () => editor, runtime, uid: (prefix) => prefix + '-' + ++next, shootPanels: {} },
    (event) => events.push(event),
  );
  const run = (method, params = {}) =>
    camera.run({
      method,
      params: {
        base: {
          documentSessionId: editor.documentSessionId,
          revision: editor.revision,
          physicsRevision: editor.physicsRevision,
        },
        ...params,
      },
    });
  const flush = (ms = 16) => {
    time += ms;
    for (const [id, fn] of [...frames]) {
      if (frames.delete(id)) fn(time);
    }
  };
  return {
    camera,
    run,
    editor,
    canvas,
    events,
    original,
    flush,
    runtime,
    frames,
    listeners: () => getEventListeners(board, 'wheel').length,
  };
}

test('a take started mid-move keeps the motion clock and tracks only changed visible rectangles', async (t) => {
  const { camera, run, flush, frames, events } = fixture(t);
  const motion = good(await run('camera_move', move({ kind: 'fit' })));
  flush(500);
  camera.recordingStarted('rec', 600);
  flush(500);
  const final = good(await run('camera_status', { motionId: motion.motionId }));
  assert.equal(final.endedMs - final.startedMs, 1000);
  const located = good(await run('ui_locate', { target: { kind: 'canvas' }, timeoutMs: 0 }));
  assert.deepEqual(located.rect, usable);
  flush(100);
  window.innerWidth = 700;
  flush(100);
  flush(100);
  window.innerWidth = 100;
  flush(100);
  assert.deepEqual(
    events.filter((e) => e.kind === 'target').map((e) => e.phase),
    [undefined, 'track', 'hidden'],
  );
  camera.recordingStopped('rec');
  assert.equal(frames.size, 0);
});

test('manual takeover, session isolation and bounded listeners prevent late restoration', async (t) => {
  const { camera, run, editor, canvas, original, flush, frames, listeners } = fixture(t);
  assert.equal(listeners(), 0);
  good(await run('camera_preset', { action: 'save', name: 'initial' }));
  camera.recordingStarted('rec', 100, true);
  const motion = good(await run('camera_move', move({ kind: 'component', componentId: 'pump' })));
  flush(500);
  assert.equal(listeners(), 1);
  const halfway = canvas.toolView();
  assert.notDeepEqual(halfway, original);
  camera.takeover('manual-wheel');
  const manual = { centerX: 70, centerY: 210, zoom: 1.2 };
  canvas.frameToolView(manual);
  camera.recordingStopped('rec');
  flush(500);
  const cancelled = good(await run('camera_cancel', { motionId: motion.motionId, restoreView: true }));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.restored, false);
  assert.deepEqual(canvas.toolView(), manual);
  assert.equal(listeners(), 0);
  assert.equal(frames.size, 0);
  editor.documentSessionId = 'two';
  assert.equal((await run('camera_status', { motionId: motion.motionId })).ok, false);
  assert.deepEqual(good(await run('camera_preset', { action: 'list' })).presets, []);
  assert.equal(
    (
      await run('camera_move', {
        ...move({ kind: 'fit' }),
        base: { documentSessionId: 'one', revision: 4, physicsRevision: 2 },
      })
    ).ok,
    false,
  );
});

test('local shots honor accepted simulation data, frame timing, cancellation and authorization retirement', async (t) => {
  const { camera, run, original, canvas, events, flush, runtime, frames, listeners } = fixture(t);
  const steps = [
    { kind: 'wait-time', timeS: 0.2, timeoutMs: 1000 },
    { kind: 'mark', label: 'gate' },
    { kind: 'move', ...move({ kind: 'fit' }, { durationMs: 100 }) },
  ];
  assert.equal((await run('shot_play', { recordingId: 'rec', steps })).ok, false);
  camera.recordingStarted('rec', 100, true);
  const { shotId } = good(await run('shot_play', { recordingId: 'rec', steps }));
  flush();
  runtime.runtime = { status: 'ready', identity: { timeS: 1, documentSessionId: 'other', physicsRevision: 2 } };
  flush();
  assert.equal(
    events.some((e) => e.kind === 'mark'),
    false,
  );
  runtime.runtime.identity.documentSessionId = 'one';
  for (let i = 0; i < 16; i++) flush();
  const completed = good(await run('shot_status', { shotId }));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.steps.length, 3);
  assert.ok(completed.steps.every((s) => s.endedMs >= s.startedMs));
  assert.equal(events.filter((e) => e.kind === 'mark' && e.label === 'gate').length, 1);
  assert.notDeepEqual(canvas.toolView(), original);
  const wait = good(await run('shot_play', { recordingId: 'rec', steps: [{ kind: 'wait-layout', timeoutMs: 10 }] }));
  flush();
  flush();
  assert.equal(good(await run('shot_status', { shotId: wait.shotId })).failedStep, 0);
  const active = good(await run('shot_play', { recordingId: 'rec', steps: [{ kind: 'wait', durationMs: 1000 }] }));
  flush();
  assert.equal(good(await run('shot_cancel', { shotId: active.shotId })).status, 'cancelled');
  const pending = run('ui_locate', { target: { kind: 'plans' }, timeoutMs: 1000 });
  camera.retire('authorization-retired');
  assert.equal((await pending).ok, false);
  assert.deepEqual(canvas.toolView(), original);
  assert.equal(listeners(), 0);
  assert.equal(frames.size, 0);
});
