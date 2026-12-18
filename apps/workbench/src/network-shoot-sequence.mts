import type { NetworkDraftSession, NetworkShootRequest, NetworkShootStep } from '@hyd/application';
import type { Result } from '@hyd/domain';
import type { Viewport } from './network-cad.mjs';
import type { NetworkRuntime } from './network-runtime-controller.mjs';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import { subscribeLayout } from './network-layout.mjs';
import { locateUi, type ShootPanelHooks } from './network-shoot-panels.mjs';
import { shootFailure, type ShootRect } from './network-shoot-framing.mjs';

export interface ShootCameraEvent {
  kind: 'mark' | 'motion' | 'shot' | 'target';
  label?: string;
  motionId?: string;
  shotId?: string;
  step?: number;
  phase?: string;
  rect?: ShootRect;
}
type Play = Extract<NetworkShootRequest, { method: 'shot_play' }>['params'];
type Move = Extract<NetworkShootStep, { kind: 'move' | 'preset' | 'restore' }>;
type Status = 'running' | 'completed' | 'cancelled' | 'failed';
interface StepRecord {
  index: number;
  kind: NetworkShootStep['kind'];
  status: Status;
  startedMs: number;
  endedMs?: number;
  motionId?: string;
  rect?: ShootRect;
  label?: string;
}
interface Shot {
  shotId: string;
  recordingId: string;
  status: Status;
  steps: StepRecord[];
  currentStep: number;
  totalSteps: number;
  startedMs: number;
  endedMs?: number;
  reason?: string;
  failedStep?: number;
  restored?: boolean;
}
interface Services {
  canvas: NetworkCanvas;
  runtime: NetworkRuntime;
  editor(): NetworkDraftSession;
  shootPanels: ShootPanelHooks;
  uid(prefix: string): string;
  emit(event: ShootCameraEvent): void;
  track(target: Parameters<typeof locateUi>[1], rect: ShootRect): void;
  move(step: Move, original: Viewport): Result<{ motionId: string }>;
  motion(id: string): { status: Status; reason?: string } | undefined;
  stopMotion(reason: string): void;
  restore(view: Viewport): boolean;
}
/** Only the local monotonic clock drives a running shot. No simulation
 * command is issued here; time and step gates observe accepted runtime data. */
export function createShootSequence(hooks: Services) {
  const history = new Map<string, Shot>();
  let active:
    { shot: Shot; finish(status: Exclude<Status, 'running'>, reason?: string, restore?: boolean): void } | undefined;
  function play(params: Play, epoch: number): Result<Shot> {
    if (active) return shootFailure('SHOT_BUSY', '已有镜头表正在执行。');
    const now = () => Math.max(0, performance.now() - epoch);
    const original = hooks.canvas.toolView(),
      editor = hooks.editor();
    const shot: Shot = {
      shotId: hooks.uid('shot'),
      recordingId: params.recordingId,
      status: 'running',
      steps: [],
      currentStep: 0,
      totalSteps: params.steps.length,
      startedMs: now(),
    };
    if (history.size >= 12) history.delete(history.keys().next().value ?? '');
    history.set(shot.shotId, shot);
    let frame = 0,
      layout: 'complete' | 'failed' | undefined;
    const unsubscribe = subscribeLayout((phase) => {
      layout = phase === 'start' ? undefined : phase;
    });
    const note = (phase: string) => hooks.emit({ kind: 'shot', shotId: shot.shotId, phase, step: shot.currentStep });
    function finish(status: Exclude<Status, 'running'>, reason?: string, restore = false) {
      if (active?.shot !== shot) return;
      active = undefined;
      cancelAnimationFrame(frame);
      unsubscribe();
      const entry = shot.steps.at(-1);
      if (entry?.status === 'running') {
        entry.status = status;
        entry.endedMs = now();
        if (entry.motionId) hooks.stopMotion(reason ?? 'shot-ended');
      }
      shot.status = status;
      shot.endedMs = now();
      if (reason) shot.reason = reason;
      if (status === 'failed') shot.failedStep = shot.currentStep;
      if (restore && hooks.editor() === editor) shot.restored = hooks.restore(original);
      note(status);
    }
    function check(step: NetworkShootStep, entry: StepRecord): boolean {
      const elapsed = now() - entry.startedMs;
      if (step.kind === 'wait') return elapsed >= step.durationMs;
      if (step.kind === 'mark') {
        entry.label = step.label;
        hooks.emit({ kind: 'mark', shotId: shot.shotId, step: entry.index, label: step.label });
        return true;
      }
      if (step.kind === 'move' || step.kind === 'preset' || step.kind === 'restore') {
        if (!entry.motionId) {
          const started = hooks.move(step, original);
          if (!started.ok) {
            finish('failed', started.diagnostics[0]?.message ?? 'camera-unavailable');
            return false;
          }
          entry.motionId = started.value.motionId;
        }
        const state = hooks.motion(entry.motionId);
        if (!state || state.status === 'failed' || state.status === 'cancelled')
          finish('failed', state?.reason ?? 'motion-ended');
        return state?.status === 'completed';
      }
      if (step.kind === 'locate') {
        const located = locateUi(hooks, step.target);
        if (located.rect) {
          entry.rect = located.rect;
          hooks.track(step.target, located.rect);
          hooks.emit({
            kind: 'target',
            label: step.target.kind,
            rect: located.rect,
            shotId: shot.shotId,
            step: entry.index,
          });
          return true;
        }
      } else if (step.kind === 'wait-layout') {
        if (layout === 'failed') {
          finish('failed', 'layout-failed');
          return false;
        }
        if (layout === 'complete') {
          layout = undefined;
          return true;
        }
      } else {
        const runtime = hooks.runtime.runtime;
        const id = runtime?.identity;
        const live =
          runtime?.status === 'ready' &&
          !hooks.runtime.invalidated &&
          id &&
          id.documentSessionId === editor.documentSessionId &&
          id.physicsRevision === editor.physicsRevision;
        if (step.kind === 'wait-time') {
          if (live && id.timeS >= step.timeS) return true;
        } else {
          const control = editor.document.design.components.find((v) => v.id === step.controllerId)?.controller;
          const index = control?.steps.findIndex((s) => s.id === step.stepId);
          if (index === undefined || index < 0) {
            finish('failed', 'controller-step-missing');
            return false;
          }
          const current = runtime?.controllers?.find((v) => v.componentId === step.controllerId);
          if (live && current?.stepIndex === index && ['running', 'paused', 'completed'].includes(current.status))
            return true;
        }
      }
      if (elapsed >= step.timeoutMs) finish('failed', step.kind + '-timeout');
      return false;
    }
    function advance() {
      if (active?.shot !== shot) return;
      if (hooks.editor() !== editor) {
        finish('cancelled', 'session-retired');
        return;
      }
      try {
        const step = params.steps[shot.currentStep];
        if (!step) {
          finish('completed', undefined, params.restoreView);
          return;
        }
        let entry = shot.steps[shot.currentStep];
        if (!entry) {
          entry = { index: shot.currentStep, kind: step.kind, status: 'running', startedMs: now() };
          shot.steps.push(entry);
          note('start');
        }
        if (check(step, entry)) {
          entry.status = 'completed';
          entry.endedMs = now();
          note('end');
          shot.currentStep++;
          if (shot.currentStep === params.steps.length) {
            finish('completed', undefined, params.restoreView);
            return;
          }
        }
        if (active?.shot === shot) frame = requestAnimationFrame(advance);
      } catch {
        finish('failed', 'shot-processing-error');
      }
    }
    active = { shot, finish };
    frame = requestAnimationFrame(advance);
    return { ok: true, value: shot };
  }
  function stop(reason: string, restore = false) {
    active?.finish('cancelled', reason, restore);
  }
  return {
    play,
    stop,
    get running() {
      return !!active;
    },
    status(id: string, cancel = false, restore = false): Result<Shot> {
      const shot = history.get(id);
      if (!shot) return shootFailure('SHOT_NOT_FOUND', '本会话没有此镜头表。', '/params/shotId');
      if (cancel && active?.shot === shot) stop('shot-cancelled', restore);
      return { ok: true, value: shot };
    },
    clear() {
      stop('session-retired');
      history.clear();
    },
  };
}
