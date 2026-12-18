import {
  planNetworkLayout,
  previewNetworkLayoutAsync,
  parseServiceResult,
  type NetworkDraftSession,
  type NetworkLayoutPreview,
} from '@hyd/application';
import { ContractReader, diagnostic, type DisplayDiagnostic, type NetworkProject, type Result } from '@hyd/domain';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import { element } from './network-dom.mjs';
type LayoutPhase = 'start' | 'complete' | 'failed';
const observers = new Set<(phase: LayoutPhase) => void>();
export function subscribeLayout(observer: (phase: LayoutPhase) => void) {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}
function announce(phase: LayoutPhase) {
  for (const observer of observers) {
    try {
      observer(phase);
    } catch {
      observers.delete(observer);
    }
  }
}
interface LayoutHooks {
  editor(): NetworkDraftSession;
  canvas: NetworkCanvas;
  apply(preview: NetworkLayoutPreview): boolean;
  diagnostics(items: readonly DisplayDiagnostic[]): void;
  notify(message: string): void;
}
/** Both commands fit the completed drawing without adding a separate undo step. */
export function createNetworkLayout(hooks: LayoutHooks) {
  const root = element('layoutTools');
  root.innerHTML =
    '<summary>自动理线</summary><p id="layoutStatus" role="status"></p><button id="applyRouting">整理自动连线（Ctrl+Shift+L）</button><p class="muted">Ctrl+Shift+L仅整理自动连线，不满意可一次撤销。元件、分支节点和手动线路保持原位；保留实际管长和运行结果。顶部“整理”同时整理元件与连线，已连接的压力表跟随测压点，手动线路与测压折线会重新布置。避障受阻时调整遮挡元件，或拖动管线中点手动修补。</p>';
  let owner: NetworkDraftSession | null = null;
  type Job = {
    readonly editor: NetworkDraftSession;
    readonly revision: number;
    readonly document: NetworkProject;
    readonly kind: 'routing' | 'arrangement';
    worker?: Worker;
    unreadable?: () => void;
    settle?: (reply: Result<unknown>) => void;
    timer?: ReturnType<typeof setTimeout>;
  };
  let active: Job | undefined;
  const verifiedArrangements = new WeakSet<NetworkProject>();
  const failure = (message: string): Extract<Result<never>, { readonly ok: false }> => ({
    ok: false,
    diagnostics: [diagnostic('LAYOUT_FAILED', '/layoutOperation', message)],
  });
  function dispose(job: Job): void {
    clearTimeout(job.timer);
    const worker = job.worker;
    if (!worker) return;
    delete job.worker;
    worker.onmessage = null;
    worker.onerror = null;
    if (job.unreadable) worker.removeEventListener('messageerror', job.unreadable);
    worker.terminate();
  }
  function busy(): void {
    const arrangeButton = element('arrangeComponents');
    const arranging = active?.kind === 'arrangement';
    const label = arranging ? '正在整理，点击取消' : '整理';
    arrangeButton.setAttribute('aria-busy', String(arranging));
    arrangeButton.setAttribute('aria-label', label);
    arrangeButton.dataset.tip = arranging ? label : '点击整理一次元件与连线（含手动线路），可撤销';
    element('applyRouting').setAttribute('aria-busy', String(active?.kind === 'routing'));
  }
  function cancel(message: string): void {
    const job = active;
    if (!job) return;
    active = undefined;
    dispose(job);
    job.settle?.(failure(message));
    delete job.settle;
    busy();
    status(message);
    hooks.notify(message);
  }
  function status(message: string): void {
    if (element('layoutStatus').textContent !== message) element('layoutStatus').textContent = message;
  }
  function showUnchanged(kind: 'routing' | 'arrangement'): void {
    hooks.canvas.fitAll(false);
    const message = kind === 'arrangement' ? '当前元件布局无需整理。' : '当前自动连线无需整理；手动路径保持。';
    status(message);
    hooks.notify(message);
  }
  async function execute(kind: 'routing' | 'arrangement'): Promise<void> {
    const name = kind === 'arrangement' ? '元件整理' : '自动布线';
    if (active?.kind === kind) {
      cancel('已取消' + name + '，工程保持。');
      return;
    }
    if (active) cancel('已取消上一次整理。');
    if (!hooks.canvas.editable) {
      status('请先完成或取消当前编辑操作。');
      hooks.notify('请先完成或取消当前编辑操作。');
      return;
    }
    const editor = hooks.editor();
    // An unchanged result creates no undo entry, so a saved legacy drawing
    // can retain its original policy tag after an explicit quality check.
    if (kind === 'arrangement' && verifiedArrangements.has(editor.document)) {
      announce('start');
      showUnchanged(kind);
      announce('complete');
      return;
    }
    let completed = false;
    let job: Job | undefined;
    try {
      job = { editor, revision: editor.revision, document: editor.document, kind };
      const current = job;
      active = current;
      if (kind === 'arrangement') announce('start');
      busy();
      const progress = (kind === 'arrangement' ? '正在整理元件' : '正在整理自动连线') + '…再次点击同一按钮可取消。';
      status(progress);
      hooks.notify(progress);
      const result = await previewNetworkLayoutAsync(
        editor,
        kind === 'routing' ? { kind, connectionIds: null } : { kind },
        {
          plan: (document, request) =>
            new Promise((resolve) => {
              current.settle = resolve;
              const settle = (reply: Result<unknown>) => {
                current.settle?.(reply);
                delete current.settle;
              };
              // Recover only transport failures of a small drawing. Never retry a rejected
              // plan, a mismatched reply, a cancelled job or a timeout on the UI thread.
              const recover = (message: string) => {
                if (active !== current || !current.settle) return;
                dispose(current);
                if (
                  hooks.editor() !== editor ||
                  editor.document !== current.document ||
                  editor.revision !== current.revision ||
                  !hooks.canvas.editable ||
                  document.design.components.length > 8 ||
                  document.design.connections.length > 12 ||
                  document.design.nodes.length > 8 ||
                  (document.layout.probes?.length ?? 0) + (document.layout.texts?.length ?? 0) > 8
                ) {
                  settle(failure(message));
                  return;
                }
                try {
                  settle(planNetworkLayout(document, request));
                } catch {
                  settle(failure(message));
                }
              };
              let worker: Worker;
              try {
                worker = new Worker('./network-layout-worker.mjs', { type: 'module' });
                current.worker = worker;
              } catch {
                recover('无法启动后台整理线程，请重试。');
                return;
              }
              worker.onmessage = (event: MessageEvent<unknown>) => {
                const r = new ContractReader(),
                  o = r.object(event.data, '/layoutWorker', ['version', 'documentSessionId', 'revision', 'result']);
                r.constant(o.version, 1, '/layoutWorker/version');
                const session = r.id(o.documentSessionId, '/layoutWorker/documentSessionId'),
                  revision = r.number(o.revision, '/layoutWorker/revision', 0, Number.MAX_SAFE_INTEGER);
                const envelope = r.finish({ session, revision });
                if (!envelope.ok || session !== editor.documentSessionId || revision !== current.revision) {
                  settle(failure('后台整理回复的版本、会话或修订不匹配，未应用。'));
                  return;
                }
                settle(parseServiceResult(o.result));
              };
              worker.onerror = (event) => {
                event.preventDefault();
                recover('后台整理线程中断，请重试。');
              };
              current.unreadable = () => recover('无法读取后台整理回复，请重试。');
              worker.addEventListener('messageerror', current.unreadable);
              current.timer = setTimeout(
                () => settle(failure('后台整理超过120秒，请缩小回路后重试；工程保持。')),
                120000,
              );
              try {
                worker.postMessage({
                  version: 1,
                  documentSessionId: editor.documentSessionId,
                  revision: current.revision,
                  document,
                  request,
                });
              } catch {
                recover('无法将回路交给后台整理，请重试。');
              }
            }),
        },
      );
      if (active !== current) return;
      active = undefined;
      busy();
      if (
        hooks.editor() !== editor ||
        editor.document !== current.document ||
        editor.revision !== current.revision ||
        !hooks.canvas.editable
      ) {
        status('工程或编辑操作已改变，本次整理未应用。');
        hooks.notify('工程或编辑操作已改变，本次整理未应用。');
        return;
      }
      if (!result.ok) {
        hooks.diagnostics(result.diagnostics);
        status(name + '失败：' + result.diagnostics.map((item) => item.message).join('；'));
        const reason = result.diagnostics[0]?.message || '请查看诊断。';
        hooks.notify(name + '失败，' + (reason.length > 82 ? reason.slice(0, 80) + '…' : reason) + ' 原图保留。');
        return;
      }
      if (!result.value.plan.changedIds.length) {
        if (kind === 'arrangement') verifiedArrangements.add(current.document);
        showUnchanged(kind);
        completed = true;
        return;
      }
      if (hooks.apply(result.value)) {
        hooks.canvas.fitAll(false);
        completed = true;
        status(name + '完成，不满意可以撤回。');
        hooks.notify(name + '完成，不满意可以撤回。');
      } else status(name + '未应用，请查看诊断；工程和视图保持。');
    } catch (cause: unknown) {
      if (job && active !== job) return;
      active = undefined;
      busy();
      const failed = failure(name + '未完成：' + String(cause).slice(0, 200));
      hooks.diagnostics(failed.diagnostics);
      status(name + '未完成，工程保持。');
      hooks.notify(name + '未完成，工程保持。');
    } finally {
      if (job) dispose(job);
      if (job && kind === 'arrangement') announce(completed ? 'complete' : 'failed');
    }
  }
  element('applyRouting').addEventListener('click', () => void execute('routing'));
  element('arrangeComponents').addEventListener('click', () => void execute('arrangement'));
  document.addEventListener('keydown', (event) => {
    if (
      !event.ctrlKey ||
      !event.shiftKey ||
      event.key.toLowerCase() !== 'l' ||
      event.altKey ||
      event.metaKey ||
      event.repeat ||
      event.isComposing ||
      event.defaultPrevented
    )
      return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]') ||
      document.querySelector('dialog[open]') ||
      document.querySelector('main')?.inert
    )
      return;
    event.preventDefault();
    void execute('routing');
  });
  return {
    render() {
      if (
        active &&
        (active.editor !== hooks.editor() ||
          active.document !== hooks.editor().document ||
          active.revision !== hooks.editor().revision)
      )
        cancel('工程已改变，已取消旧整理；当前工程保持。');
      if (owner === hooks.editor()) return;
      owner = hooks.editor();
      status('');
    },
  };
}
