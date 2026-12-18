import type { NetworkToolRequest } from '@hyd/application';
import type { Result } from '@hyd/domain';
import { subscribeLayout } from './network-layout.mjs';
import { cameraFrame } from './network-shoot-framing.mjs';
import { createShootCamera, type ShootCameraEvent } from './network-shoot-camera.mjs';

/** No input listeners, layout subscription or frame loop until the host owns a live, authorized take. */
export function createShootSession(hooks: Parameters<typeof createShootCamera>[0], authorized: () => boolean) {
  let recordingId = '',
    session = '',
    cleanup: (() => void) | undefined;
  const camera = createShootCamera(hooks, (event: ShootCameraEvent) => emit(event));
  function sample() {
    const identity = hooks.runtime.runtime?.identity;
    return {
      viewport: hooks.canvas.toolView(),
      ...(identity && identity.physicsRevision === hooks.editor().physicsRevision
        ? { tick: identity.tick, timeS: identity.timeS }
        : {}),
    };
  }
  function size(canvasOnly: boolean) {
    const board = canvasOnly ? cameraFrame().usable : document.getElementById('board')?.getBoundingClientRect();
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      canvas:
        board && board.width >= 32 && board.height >= 32
          ? { x: board.x, y: board.y, width: board.width, height: board.height }
          : null,
    };
  }
  function live() {
    return Boolean(recordingId) && authorized() && session === hooks.editor().documentSessionId;
  }
  function emit(event: object) {
    if (!live()) return;
    window.networkTools.recordEvent({
      ...sample(),
      ...event,
      recordingId,
      atEpochMs: performance.timeOrigin + performance.now(),
    });
  }
  function observe(track: boolean, canvasOnly: boolean) {
    let frame = 0,
      previous = '',
      lastPointer = -Infinity;
    const controller = new AbortController();
    const update = () => {
      if (!live()) return;
      const metrics = { ...size(canvasOnly), ...sample() };
      const key = JSON.stringify(metrics);
      if (key !== previous) {
        emit({ kind: 'view', ...metrics });
        previous = key;
      }
      frame = requestAnimationFrame(update);
    };
    const geometry = () =>
      hooks.editor().document.layout.components.map(({ componentId: id, x, y, rotation }) => ({
        id,
        x,
        y,
        rotation: rotation ?? 0,
      }));
    const unsubscribe = subscribeLayout((phase) => {
      if (!live()) return;
      if (phase === 'start') emit({ kind: 'layout', phase: 'before', geometry: geometry() });
      emit({ kind: 'layout', phase });
      if (phase === 'complete') emit({ kind: 'layout', phase: 'after', geometry: geometry() });
    });
    if (track) {
      const onPointer = (e: PointerEvent) => {
        if (
          !e.isTrusted ||
          e.pointerType !== 'mouse' ||
          !live() ||
          e.clientX < 0 ||
          e.clientY < 0 ||
          e.clientX >= innerWidth ||
          e.clientY >= innerHeight
        )
          return;
        const click = e.type === 'pointerdown';
        if (!click && e.timeStamp - lastPointer < 1000 / 120) return;
        lastPointer = e.timeStamp;
        emit({ kind: click ? 'click' : 'pointer', x: e.clientX, y: e.clientY, ...(click ? { button: e.button } : {}) });
      };
      for (const type of ['pointermove', 'pointerdown'] as const)
        window.addEventListener(type, onPointer, { capture: true, passive: true, signal: controller.signal });
    }
    update();
    return () => {
      controller.abort();
      unsubscribe();
      cancelAnimationFrame(frame);
    };
  }
  function finish() {
    cleanup?.();
    cleanup = undefined;
    const id = recordingId;
    recordingId = '';
    session = '';
    if (id) camera.recordingStopped(id);
  }
  window.networkTools.onRecording((state) => {
    if (
      !state ||
      typeof state !== 'object' ||
      !('recordingId' in state) ||
      typeof state.recordingId !== 'string' ||
      !('active' in state)
    )
      return;
    if (state.active === false) {
      if (recordingId === state.recordingId) finish();
      return;
    }
    if (
      !authorized() ||
      state.active !== true ||
      !('documentSessionId' in state) ||
      state.documentSessionId !== hooks.editor().documentSessionId ||
      !('startedAtEpochMs' in state) ||
      typeof state.startedAtEpochMs !== 'number' ||
      recordingId === state.recordingId
    )
      return;
    finish();
    session = state.documentSessionId;
    recordingId = state.recordingId;
    camera.recordingStarted(
      recordingId,
      state.startedAtEpochMs - performance.timeOrigin,
      'restoreView' in state && state.restoreView === true,
    );
    cleanup = observe('cursor' in state && state.cursor === 'track', 'scope' in state && state.scope === 'canvas');
  });
  return {
    async run(q: NetworkToolRequest, active: () => boolean): Promise<Result<unknown>> {
      if (!q.method.startsWith('record_')) return camera.run(q, active);
      const editor = hooks.editor();
      return {
        ok: true,
        value: {
          documentSessionId: editor.documentSessionId,
          projectId: editor.document.projectId,
          ...size(q.method === 'record_start' && q.params.scope === 'canvas'),
          ...sample(),
        },
      };
    },
    takeover: (reason: string) => camera.takeover(reason),
    retire() {
      finish();
      camera.retire('authorization-retired');
    },
  };
}
