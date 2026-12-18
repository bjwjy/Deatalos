import { studyControls } from './network-duty-study-fields.mjs';
import type { createDutyDefaults } from './network-duty-defaults.mjs';
import type { DutyForm } from './network-duty-form.mjs';
import { markCalculationOverride, validateCalculationInputOnBlur } from './network-calculation-form.mjs';

interface DutyEditActions {
  addPhase(): void;
  refreshSplitFields(phase: Element): void;
  invalidate(message: string): void;
  goal: { invalidate(message: string): void; solve(): void };
  catalog: { invalidate(message?: string): void };
}

// Row controls are recreated when the circuit changes; their shared edits stay bound to the form.
export function bindDutyFormEvents(
  form: DutyForm,
  defaults: ReturnType<typeof createDutyDefaults>,
  actions: DutyEditActions,
): void {
  const { root, el, navigation, goalRoot, catalogRoot, enterSelection } = form;
  const { goal, catalog, invalidate } = actions;
  goalRoot.addEventListener('calculation:selection', () => catalog.invalidate());
  el('Phases').addEventListener('duty:reorder', () => {
    goal.invalidate('工况顺序已调整，请重新选配。');
    invalidate('工况顺序已调整，请重新核算。');
  });
  function beginDutyEdit(target: EventTarget | null): boolean {
    if (target instanceof Node && (goalRoot.contains(target) || catalogRoot.contains(target))) {
      catalog.invalidate();
      return false;
    }
    if (target instanceof Node) goal.invalidate('工况输入已改变，请重新校核或求解。');
    return true;
  }
  root.addEventListener('input', ({ target }) => {
    if (!beginDutyEdit(target)) return;
    markCalculationOverride(target);
    if (target instanceof HTMLInputElement && target.matches('[data-duty-name]')) navigation.refresh();
    invalidate('输入已改变，请重新预览；工程未改变。');
  });
  root.addEventListener('focusout', ({ target }) => {
    if (target instanceof HTMLInputElement && target.matches('[data-duty-field]'))
      validateCalculationInputOnBlur(target);
  });
  root.addEventListener('change', ({ target }) => {
    if (!beginDutyEdit(target)) return;
    if (target instanceof HTMLSelectElement) target.removeAttribute('aria-invalid');
    if (target instanceof HTMLInputElement && target.matches('[data-duty-included]')) navigation.refresh();
    if (
      target instanceof Element &&
      target.matches(`[data-duty-active], ${studyControls.split.selector}, ${studyControls.dividerEnd.selector}`)
    ) {
      const phase = target.closest('[data-duty-phase]');
      if (phase) actions.refreshSplitFields(phase);
    }
    if (target instanceof HTMLSelectElement && target.matches('[data-duty-valve]')) {
      delete target.dataset.autoMatch;
      target.title = '';
    }
    if (target instanceof Element && target.matches('[data-duty-direction], [data-duty-active], [data-duty-shutoff]')) {
      for (const valve of target.closest('fieldset')?.querySelectorAll<HTMLSelectElement>('[data-auto-match]') ?? []) {
        valve.value = '';
        valve.title = '';
        delete valve.dataset.autoMatch;
      }
    }
    if (target instanceof HTMLInputElement && target.matches('[data-duty-active]')) {
      const body = target.closest('[data-duty-action]')?.querySelector('[data-action-fields]');
      if (body instanceof HTMLElement) body.hidden = !target.checked;
    }
    defaults.changed(target);
    invalidate('条件已改变，请重新预览。');
  });
  root.addEventListener('click', ({ target }) => {
    if (!(target instanceof Element && target.matches('[data-remove-phase]'))) return;
    goal.invalidate('工况已移除，请重新选配。');
    target.closest('fieldset')?.remove();
    navigation.refresh();
    invalidate('工况已移除，请重新预览。');
  });
  el('RestoreAutomatic').addEventListener('click', () => {
    goal.invalidate('计算条件已改变，请重新选配。');
    defaults.restore();
    invalidate('已恢复全部自动配置；请确认动作及阀位后重新预览。');
  });
  el('AddPhase').addEventListener('click', () => {
    goal.invalidate('计算条件已改变，请重新选配。');
    if (el('Phases').childElementCount >= 24) invalidate('最多24个工况。');
    else actions.addPhase();
  });
  enterSelection.addEventListener('click', () => {
    const modal = root.closest('dialog');
    if (modal && !modal.open) modal.showModal();
    modal?.querySelector<HTMLButtonElement>('[data-tab="goal"]')?.click();
    goal.solve();
  });
}
