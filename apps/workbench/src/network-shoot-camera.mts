import type { NetworkDraftSession, NetworkShootMove, NetworkShootEasing, NetworkToolRequest } from '@hyd/application';
import type { Result } from '@hyd/domain';
import type { Viewport } from './network-cad.mjs';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import type { NetworkRuntime } from './network-runtime-controller.mjs';
import { boardElement } from './network-dom.mjs';
import { solveView, cameraFrame, crop, tweenView, shootFailure, type ShootRect } from './network-shoot-framing.mjs';
import { createShootPanels, locateUi, type ShootPanelHooks } from './network-shoot-panels.mjs';
import { createShootSequence, type ShootCameraEvent } from './network-shoot-sequence.mjs';
export type { ShootPanelHooks, ShootCameraEvent };

interface Hooks {
  editor(): NetworkDraftSession;
  canvas: NetworkCanvas;
  runtime: NetworkRuntime;
  uid(prefix: string): string;
  shootPanels: ShootPanelHooks;
}
type Motion = {
  motionId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  progress: number;
  start: Viewport;
  target: Viewport;
  current: Viewport;
  crop: ShootRect;
  startedMs: number;
  durationMs: number;
  endedMs?: number;
  reason?: string;
  restored?: boolean;
};
type Take = {
  recordingId: string;
  epoch: number;
  session: string;
  original: Viewport;
  restore: boolean;
};
const busy = () => shootFailure('INTERACTION_BUSY', '请先结束当前镜头、手势、连线或编辑操作。');
const missing = () => shootFailure('PRESET_NOT_FOUND', '本会话没有此视角预设。', '/params/name');
const sameView = (a: Viewport, b: Viewport) => a.centerX === b.centerX && a.centerY === b.centerY && a.zoom === b.zoom;
const viewportMove = (view: Viewport, durationMs: number, easing: NetworkShootEasing): NetworkShootMove => ({
  durationMs,
  easing,
  target: { kind: 'viewport', ...view },
  padding: 0,
  anchor: { x: 0.5, y: 0.5 },
});

/** The active camera owns only the temporary viewport. Each drawing frame is
 * bound to the exact editor, while a shot may span genuine parameter edits. */
export function createShootCamera(hooks: Hooks, emit: (event: ShootCameraEvent) => void) {
  const { canvas } = hooks;
  const panels = createShootPanels(hooks);
  const presets = new Map<string, Viewport>(),
    motions = new Map<string, Motion>();
  let take: Take | undefined;
  let activeMotion: Motion | undefined,
    frame = 0,
    input: AbortController | undefined;
  let session = '',
    lastMotion = '',
    expected: Viewport | undefined;
  const waiting = new Set<() => void>();
  let followFrame = 0;
  // Follow only the most recently located semantic target, never a generic
  // selector. Record changed CSS rectangles without storing any UI content.
  function track(target: Parameters<typeof locateUi>[1], rect: ShootRect) {
    if (!take) return;
    cancelAnimationFrame(followFrame);
    const owner = take;
    let lastAt = performance.now(),
      previous = JSON.stringify(rect);
    function update() {
      if (take !== owner || owner.session !== hooks.editor().documentSessionId) return;
      if (performance.now() - lastAt >= 1000 / 15) {
        lastAt = performance.now();
        const next = locateUi(hooks, target).rect;
        const key = JSON.stringify(next);
        if (key !== previous) {
          previous = key;
          emit({
            kind: 'target',
            label: target.kind,
            ...(next ? { phase: 'track', rect: next } : { phase: 'hidden' }),
          });
        }
      }
      followFrame = requestAnimationFrame(update);
    }
    followFrame = requestAnimationFrame(update);
  }
  const sequence = createShootSequence({
    ...hooks,
    emit,
    track,
    restore,
    stopMotion: (reason) => stopMotion(reason),
    motion: (id) => motions.get(id),
    move(step, original) {
      if (step.kind === 'move') return startMotion(step);
      const view = step.kind === 'preset' ? presets.get(step.name) : original;
      return view ? startMotion(viewportMove(view, step.durationMs, step.easing)) : missing();
    },
  });
  // A standalone move may already be in progress when a recording begins.
  // Its start and end must retain the same time origin.
  let motionEpoch = 0;
  const now = () => Math.max(0, performance.now() - motionEpoch);
  const idle = () => canvas.editable && !canvas.connecting && !canvas.dragging;
  const ownsView = () =>
    session === hooks.editor().documentSessionId && !!expected && sameView(canvas.toolView(), expected);
  function restore(view: Viewport): boolean {
    if (!idle() || !ownsView()) return false;
    if (!canvas.navigateToolView({ kind: 'viewport', ...view })) return false;
    expected = view;
    return true;
  }
  function stopMotion(reason: string, status: 'cancelled' | 'failed' | 'completed' = 'cancelled') {
    const motion = activeMotion;
    if (!motion) return;
    cancelAnimationFrame(frame);
    activeMotion = undefined;
    motion.status = status;
    if (reason) motion.reason = reason;
    motion.endedMs = now();
    if (session === hooks.editor().documentSessionId) {
      motion.current = canvas.toolView();
      motion.crop = crop(motion.current, cameraFrame());
      canvas.draw();
    }
    emit({ kind: 'motion', motionId: motion.motionId, phase: status });
    observe();
  }
  function takeover(reason: string) {
    expected = undefined;
    lastMotion = '';
    if (take) take.restore = false;
    sequence.stop(reason);
    stopMotion(reason);
    observe();
  }
  function observe() {
    if (!activeMotion && !take) {
      input?.abort();
      input = undefined;
      return;
    }
    if (input) return;
    input = new AbortController();
    const board = boardElement(),
      options = { capture: true, signal: input.signal, passive: true };
    let down: { id: number; x: number; y: number } | undefined;
    board.addEventListener(
      'pointerdown',
      (e) => {
        if (e.isTrusted) down = { id: e.pointerId, x: e.clientX, y: e.clientY };
      },
      options,
    );
    board.addEventListener(
      'pointermove',
      (e) => {
        if (
          !e.isTrusted ||
          !e.buttons ||
          down?.id !== e.pointerId ||
          Math.hypot(e.clientX - down.x, e.clientY - down.y) < 3
        )
          return;
        down = undefined;
        takeover('manual-drag');
      },
      options,
    );
    board.addEventListener(
      'wheel',
      (e) => {
        if (e.isTrusted) takeover('manual-wheel');
      },
      options,
    );
  }
  function startMotion(move: NetworkShootMove): Result<Motion> {
    if (activeMotion || !idle()) return busy();
    const editor = hooks.editor(),
      revision = editor.revision,
      geometry = cameraFrame();
    const result = solveView(editor.document, move, geometry);
    if (!result.ok) return result;
    const start = canvas.toolView(),
      target = result.value,
      t0 = performance.now();
    motionEpoch = take?.epoch ?? 0;
    const motion: Motion = {
      motionId: hooks.uid('motion'),
      status: 'running',
      progress: 0,
      start,
      target,
      current: start,
      crop: crop(start, geometry),
      durationMs: move.durationMs,
      startedMs: now(),
    };
    if (motions.size >= 32) motions.delete(motions.keys().next().value ?? '');
    motions.set(motion.motionId, motion);
    activeMotion = motion;
    lastMotion = motion.motionId;
    expected = start;
    observe();
    emit({ kind: 'motion', motionId: motion.motionId, phase: 'start' });
    function draw() {
      if (activeMotion !== motion) return;
      if (hooks.editor() !== editor || editor.revision !== revision) {
        stopMotion('revision-changed', 'failed');
        return;
      }
      if (!ownsView()) {
        takeover('viewport-changed');
        return;
      }
      const t = move.durationMs ? Math.min(1, (performance.now() - t0) / move.durationMs) : 1;
      const view = tweenView(start, target, t, move.easing);
      if (!canvas.frameToolView(view)) {
        takeover('interaction-busy');
        return;
      }
      expected = view;
      motion.current = view;
      motion.progress = t;
      motion.crop = crop(view, geometry);
      if (t === 1) stopMotion('', 'completed');
      else frame = requestAnimationFrame(draw);
    }
    if (move.durationMs === 0) draw();
    else frame = requestAnimationFrame(draw);
    return { ok: true, value: motion };
  }
  function recordingStarted(recordingId: string, epoch = performance.now(), restoreView = false) {
    if (take?.recordingId === recordingId) return;
    if (take) recordingStopped(take.recordingId);
    selectSession();
    const original = canvas.toolView();
    take = { recordingId, epoch, session, original, restore: restoreView };
    expected = original;
    observe();
  }
  function recordingStopped(id: string, reason = 'recording-stopped') {
    if (!take || take.recordingId !== id) return;
    cancelAnimationFrame(followFrame);
    sequence.stop(reason);
    stopMotion(reason);
    panels.release();
    if (take.restore && take.session === hooks.editor().documentSessionId) restore(take.original);
    take = undefined;
    observe();
  }
  function retire(reason: string) {
    if (take) recordingStopped(take.recordingId, reason);
    takeover(reason);
    panels.release();
    for (const cancel of [...waiting]) cancel();
    sequence.clear();
    motions.clear();
    presets.clear();
    session = '';
  }
  function selectSession() {
    const next = hooks.editor().documentSessionId;
    if (session && session !== next) retire('session-changed');
    session = next;
  }
  function locate(
    target: Parameters<typeof locateUi>[1],
    timeoutMs: number,
    valid: () => boolean,
  ): Promise<Result<unknown>> {
    if (waiting.size >= 8) return Promise.resolve(busy());
    const editor = hooks.editor(),
      deadline = performance.now() + timeoutMs;
    return new Promise((resolve) => {
      let timer: number | undefined;
      function finish(result: Result<unknown>) {
        window.clearTimeout(timer);
        waiting.delete(cancel);
        resolve(result);
      }
      function cancel() {
        finish(shootFailure('TOOL_RETIRED', '授权、请求或工程会话已结束。'));
      }
      function poll() {
        if (!valid() || hooks.editor() !== editor) {
          cancel();
          return;
        }
        const result = locateUi(hooks, target);
        if (result.rect) {
          emit({ kind: 'target', label: target.kind, rect: result.rect });
          track(target, result.rect);
        }
        if (result.visible || performance.now() >= deadline) {
          finish({ ok: true, value: { ...result, timedOut: !result.visible && timeoutMs > 0 } });
          return;
        }
        timer = window.setTimeout(poll, Math.min(45, deadline - performance.now()));
      }
      waiting.add(cancel);
      poll();
    });
  }
  async function run(q: NetworkToolRequest, valid: () => boolean = () => true): Promise<Result<unknown>> {
    selectSession();
    if (!valid()) return shootFailure('TOOL_RETIRED', '授权或工程会话已结束。');
    const editor = hooks.editor();
    if ('base' in q.params) {
      const base = q.params.base;
      if (
        base.documentSessionId !== editor.documentSessionId ||
        base.revision !== editor.revision ||
        base.physicsRevision !== editor.physicsRevision
      )
        return shootFailure('RESPONSE_STALE', '工程已变化，请重新读取视图。', '/params/base');
    }
    switch (q.method) {
      case 'camera_move':
        return sequence.running ? busy() : startMotion(q.params);
      case 'camera_status':
      case 'camera_cancel': {
        const motion = motions.get(q.params.motionId);
        if (!motion) return shootFailure('MOTION_NOT_FOUND', '本会话没有此镜头。', '/params/motionId');
        if (q.method === 'camera_cancel') {
          if (activeMotion === motion) {
            sequence.stop('camera-cancelled');
            stopMotion('camera-cancelled');
          }
          if (q.params.restoreView && motion.restored === undefined) {
            motion.restored = lastMotion === motion.motionId && !sequence.running && restore(motion.start);
            if (motion.restored) {
              motion.current = motion.start;
              motion.crop = crop(motion.start, cameraFrame());
            }
          }
        }
        return { ok: true, value: motion };
      }
      case 'camera_preset': {
        const { action, name, durationMs, easing } = q.params;
        if (action === 'list')
          return { ok: true, value: { presets: [...presets].map(([name, viewport]) => ({ name, viewport })) } };
        if (sequence.running || activeMotion || !idle()) return busy();
        if (action === 'save') {
          if (!presets.has(name) && presets.size >= 32)
            return shootFailure('PRESET_LIMIT', '本会话最多保存 32 个视角预设。');
          const viewport = canvas.toolView();
          presets.set(name, viewport);
          return { ok: true, value: { name, viewport } };
        }
        const viewport = presets.get(name);
        if (!viewport) return missing();
        if (action === 'remove') {
          presets.delete(name);
          return { ok: true, value: { name, removed: true } };
        }
        return startMotion(viewportMove(viewport, durationMs, easing));
      }
      case 'ui_locate':
        return locate(q.params.target, q.params.timeoutMs, valid);
      case 'demo_panel': {
        if (activeMotion) return busy();
        const result = panels.run(q.params);
        if (result.ok) emit({ kind: 'target', label: q.params.panel, phase: q.params.action });
        return result;
      }
      case 'shot_play':
        if (!take || take.recordingId !== q.params.recordingId)
          return shootFailure('RECORDING_NOT_ACTIVE', '镜头表需要当前会话正在录制的片段。', '/params/recordingId');
        if (activeMotion || !idle()) return busy();
        expected = canvas.toolView();
        return sequence.play(q.params, take.epoch);
      case 'shot_status':
        return sequence.status(q.params.shotId);
      case 'shot_cancel':
        return sequence.status(q.params.shotId, true, q.params.restoreView);
      default:
        return shootFailure('METHOD_UNAVAILABLE', '此操作不属于镜头工具。');
    }
  }
  return { run, takeover, retire, recordingStarted, recordingStopped };
}
