import type {
  NetworkDraftSession,
  NetworkShootPanel,
  NetworkShootUiTarget,
  NetworkShootRequest,
} from '@hyd/application';
import type { Result } from '@hyd/domain';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import { showCalculationPage } from './network-v13-task-surfaces.mjs';
import { boardElement } from './network-dom.mjs';
import {
  cameraFrame,
  componentRect,
  intersect,
  rectOf,
  uncovered,
  windowRect,
  shootFailure,
  type ShootRect,
} from './network-shoot-framing.mjs';

export interface ShootPanelHooks {
  render(): void;
  openController(componentId: string): void;
  openCurve(): Promise<void>;
  closeCurve(): void;
}
interface Hooks {
  canvas: NetworkCanvas;
  editor(): NetworkDraftSession;
  shootPanels: ShootPanelHooks;
}
type PanelCommand = Extract<NetworkShootRequest, { method: 'demo_panel' }>['params'];
const dialogId: Record<NetworkShootPanel, string> = {
  properties: 'propertiesDialog',
  controller: 'controllerDialog',
  curve: 'curveTools',
  duty: 'dutyTools',
  sizing: 'dutyTools',
  plans: 'dutyTools',
};
const panels: Record<NetworkShootPanel, string> = {
  properties: '#propertiesDialog[open], #shortcutParameters',
  controller: '#controllerDialog[open], #controllerSummary:not(:empty)',
  curve: '#curveTools[open] #curve-preview svg, #sidebarCurve #curve svg',
  duty: '#dutyTools[open] .calculation-demand, #dutyTools[open] .calculation-current-check',
  sizing: '#dutyTools[open] [data-goal-solve]',
  plans: '#dutyTools[open] [data-goal-result] .goal-comparison table',
};
const visible = (r: ShootRect) => r.width > 0 && r.height > 0;
function clipped(node: Element): ShootRect | undefined {
  let rect = intersect(rectOf(node), windowRect());
  if (!visible(rect)) return;
  for (let parent: Element | null = node; parent; parent = parent.parentElement) {
    const css = getComputedStyle(parent);
    if (css.visibility === 'hidden' || css.display === 'none' || css.opacity === '0') return;
    if (parent !== node && (css.overflowX !== 'visible' || css.overflowY !== 'visible'))
      rect = intersect(rect, rectOf(parent));
    if (parent instanceof HTMLDialogElement) break;
  }
  for (const popup of document.querySelectorAll('dialog[open], :popover-open')) {
    if (!popup.contains(node) && !node.contains(popup)) rect = uncovered(rect, rectOf(popup));
  }
  return visible(rect) ? rect : undefined;
}
function locateRect(hooks: Hooks, target: NetworkShootUiTarget): ShootRect | undefined {
  const { canvas } = hooks;
  if (target.kind === 'canvas') return cameraFrame().usable;
  if (target.kind === 'component') {
    const b = componentRect(hooks.editor().document, target.componentId);
    if (!b) return;
    const surface = rectOf(boardElement()),
      v = canvas.toolView();
    let r = intersect(
      {
        x: surface.x + surface.width / 2 + (b.x - v.centerX) * v.zoom,
        y: surface.y + surface.height / 2 + (b.y - v.centerY) * v.zoom,
        width: b.width * v.zoom,
        height: b.height * v.zoom,
      },
      intersect(rectOf(document.getElementById('canvasStage') ?? boardElement()), windowRect()),
    );
    for (const popup of document.querySelectorAll('dialog[open], :popover-open, #inspector, #componentLibrary'))
      if (getComputedStyle(popup).visibility !== 'hidden') r = uncovered(r, rectOf(popup));
    return r;
  }
  if (target.kind === 'parameter') {
    if (canvas.selected?.kind !== 'component' || canvas.selected.id !== target.componentId) return;
    for (const root of ['#propertiesDialog[open] #properties', '#shortcutParameters']) {
      for (const field of document.querySelectorAll<HTMLElement>(root + ' [data-param], ' + root + ' [data-initial]')) {
        if (
          target.group === 'initial'
            ? field.dataset.initial !== target.key
            : field.dataset.param !== target.group + '.' + target.key
        )
          continue;
        const rect = clipped(field);
        if (rect) return rect;
      }
    }
    return;
  }
  const query = target.kind === 'arrange' ? '#arrangeComponents' : panels[target.kind];
  for (const selector of query.split(', ')) {
    for (const node of document.querySelectorAll(selector)) {
      const rect = clipped(node);
      if (rect) return rect;
    }
  }
  return;
}
export function locateUi(hooks: Hooks, target: NetworkShootUiTarget) {
  const box = locateRect(hooks, target);
  const rect = box && visible(box) ? box : null;
  return {
    target,
    visible: !!rect,
    rect,
    timestampMs: performance.now(),
    coordinateSpace: 'workbench-css-px',
    devicePixelRatio: window.devicePixelRatio,
  };
}
const busy = () => shootFailure('INTERACTION_BUSY', '已有操作、对话框或尚未提交的编辑，请由用户先处理。');
function pendingEdits(): boolean {
  const focused = document.activeElement;
  return (
    !!document.querySelector('[data-shortcut-message]')?.textContent?.includes('待应用') ||
    !!focused?.matches('input:not([type=button]),textarea,select,[contenteditable=true]')
  );
}
/** Only the exact display we opened is eligible for automatic dismissal.
 * A real edit transfers ownership to the user. No field value is read. */
export function createShootPanels(hooks: Hooks) {
  const { canvas, shootPanels } = hooks;
  type Owner = {
    dialog: HTMLDialogElement;
    panel: NetworkShootPanel;
    edited: boolean;
    release(reset: boolean): void;
  };
  let owned: Owner | undefined;
  function release() {
    const current = owned;
    if (!current) return;
    if (current.dialog.open && !current.edited && document.querySelectorAll('dialog[open]').length === 1) {
      if (current.panel === 'curve') shootPanels.closeCurve();
      else current.dialog.close();
    }
    current.release(!current.edited && !current.dialog.open);
  }
  function run({ panel, action, componentId }: PanelCommand): Result<unknown> {
    const editor = hooks.editor();
    const dialog = document.getElementById(dialogId[panel]);
    if (!(dialog instanceof HTMLDialogElement)) return shootFailure('PANEL_UNAVAILABLE', '此工作台不提供该面板。');
    if (
      !canvas.editable ||
      canvas.connecting ||
      owned?.edited ||
      document.querySelector('main[inert]') ||
      [...document.querySelectorAll('dialog[open]')].some((d) => d !== dialog)
    )
      return busy();
    if (action === 'close') {
      if (!owned || owned.dialog !== dialog || owned.panel !== panel || !dialog.open) return busy();
      release();
      return dialog.open ? busy() : { ok: true, value: { panel, open: false } };
    }
    if (dialog.open) {
      if (!owned || owned.dialog !== dialog || owned.panel !== panel) return busy();
      dialog.focus({ preventScroll: true });
      return { ok: true, value: { panel, open: true } };
    }
    if (action === 'focus') return shootFailure('PANEL_NOT_OPEN', '指定面板尚未打开。');
    if (pendingEdits()) return busy();
    const former = [...canvas.selections];
    const focused = document.activeElement;
    const id = componentId ?? (canvas.selected?.kind === 'component' ? canvas.selected.id : undefined);
    const component = editor.document.design.components.find((v) => v.id === id);
    if (
      (panel === 'properties' || panel === 'controller') &&
      (!component || (panel === 'controller' && component.typeId !== 'dynamic-controller'))
    )
      return shootFailure('PANEL_COMPONENT_MISSING', '请选择该面板支持的元件。', '/params/componentId');
    if (panel === 'plans' && !dialog.querySelector('[data-goal-result] .goal-comparison table'))
      return shootFailure('PANEL_NOT_READY', '当前还没有方案表，请先由用户完成选配。');
    const page = dialog.querySelector<HTMLElement>('#basicDutyForm [data-tab][aria-selected="true"]')?.dataset.tab;
    const controller = new AbortController();
    const owner: Owner = {
      dialog,
      panel,
      edited: false,
      release(reset) {
        if (owned !== owner) return;
        owned = undefined;
        controller.abort();
        if (!reset || hooks.editor() !== editor) return;
        if (panel === 'properties' && canvas.selected?.id === id && canvas.editable) {
          canvas.select(former);
          shootPanels.render();
        }
        if (page === 'goal' || page === 'catalog' || page === 'demand') showCalculationPage(page);
        if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
      },
    };
    owned = owner;
    dialog.addEventListener('close', () => owner.release(!owner.edited), { signal: controller.signal });
    for (const name of ['input', 'change', 'click']) {
      dialog.addEventListener(
        name,
        (event) => {
          if (event.isTrusted) owner.edited = true;
        },
        { capture: true, signal: controller.signal },
      );
    }
    try {
      if (panel === 'properties' && component) {
        canvas.select([{ kind: 'component', id: component.id }]);
        shootPanels.render();
        dialog.showModal();
      } else if (panel === 'controller' && component) shootPanels.openController(component.id);
      else if (panel === 'curve')
        void shootPanels.openCurve().catch(() => {
          if (owned === owner) release();
        });
      else {
        dialog.showModal();
        showCalculationPage(panel === 'duty' ? 'demand' : 'goal');
      }
    } catch {
      release();
      return shootFailure('PANEL_OPEN_FAILED', '无法打开指定展示面板。');
    }
    if (!dialog.open) {
      owner.release(true);
      return shootFailure('PANEL_OPEN_FAILED', '面板未打开。');
    }
    return { ok: true, value: { panel, open: true } };
  }
  return { run, release };
}
