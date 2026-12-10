import {
  bindEngineeringFieldOption,
  bindEngineeringInputs,
  engineeringInputValue,
  networkNumericInitialFields,
} from './network-engineering-inputs.mjs';
import { engineeringUnitChoices, networkDefinition, parameterDisplayName, unitDisplayName } from '@hyd/domain';
import type { NetworkDraftSession } from '@hyd/application';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import { element, escapeHtml as esc } from './network-dom.mjs';
import {
  parameterRuleField,
  bindParameterRuleFields,
  syncParameterLocks,
  type ParameterLockChange,
} from './network-parameter-rules.mjs';
import type { ParameterRefresh } from './network-parameter-context.mjs';

interface Hooks {
  editor(): NetworkDraftSession;
  canvas: NetworkCanvas;
  apply(root: HTMLElement): boolean;
  lock(componentId: string, group: string, key: string, locked: boolean): ReturnType<ParameterLockChange>;
  notify(message: string): void;
}
// These are the approved shortcut defaults, filtered through each registered definition.
const defaults: Readonly<Record<string, readonly string[]>> = {
  cylinder: ['geometry.strokeM', 'mechanics.externalForceN', 'mechanics.massKg'],
  'single-acting-cylinder': ['geometry.strokeM', 'mechanics.returnSpringNPerM', 'mechanics.returnPreloadN'],
  'cushioned-cylinder': ['geometry.strokeM', 'cushion.extendCushionAreaM2', 'cushion.retractCushionAreaM2'],
  'cushioned-double-rod-cylinder': ['geometry.strokeM', 'cushion.extendCushionAreaM2', 'cushion.retractCushionAreaM2'],
  'limited-rotary-actuator': [
    'geometry.angularTravelRad',
    'hydraulic.sweptVolumeM3PerRad',
    'mechanics.externalTorqueNm',
  ],
  pump: ['hydraulic.displacementM3PerRev', 'drive.angularSpeedRadPerS', 'relief.settingDifferentialPa'],
  motor: ['hydraulic.displacementM3PerRev', 'mechanics.externalTorqueNm', 'mechanics.inertiaKgM2'],
  valve: ['hydraulic.maximumAreaM2', 'spool.commandTravelM', 'hydraulic.flowCoefficient'],
  throttle: ['hydraulic.maximumAreaM2', 'hydraulic.flowCoefficient'],
  'one-way-throttle': ['hydraulic.maximumAreaM2', 'hydraulic.reverseOpeningDifferentialPa'],
  relief: ['hydraulic.settingDifferentialPa', 'hydraulic.maximumAreaM2'],
  'check-valve': ['hydraulic.openingDifferentialPa', 'hydraulic.maximumAreaM2'],
  'pilot-check': ['hydraulic.openingDifferentialPa', 'hydraulic.pilotRatio', 'hydraulic.maximumAreaM2'],
  'pressure-reducing': ['hydraulic.controlSettingPa', 'hydraulic.regulationBandPa'],
  'pressure-reducing-relieving': ['hydraulic.reducingRelievingSettingPa', 'hydraulic.regulationBandPa'],
  'two-pressure-valve': ['hydraulic.minimumInletPressurePa', 'hydraulic.activationBandPa'],
  'pilot-check-close': ['hydraulic.pilotRatio', 'hydraulic.openingDifferentialPa'],
  'sequence-valve': ['hydraulic.controlSettingPa', 'hydraulic.regulationBandPa'],
  counterbalance: ['hydraulic.counterbalanceSettingPa', 'hydraulic.pilotRatio'],
  'pressure-compensated-flow': ['hydraulic.meteringAreaM2', 'hydraulic.compensationDifferentialPa'],
  accumulator: ['gas.prechargeAbsolutePa', 'gas.totalVolumeM3'],
};
const preferenceKey = 'hydraulic-shortcut-fields-v1';

/** Selection and numeric drafts are view state; applying and locks stay in the properties owner. */
export function createNetworkShortcutParameters(hooks: Hooks) {
  const root = element('shortcutParameters');
  const advanced = document.createElement('details');
  advanced.className = 'shortcut-field-picker';
  element('properties').after(advanced);
  let current: ParameterRefresh['current'] | undefined;
  let editable: boolean | undefined;
  let definitionId = '';
  let chosen: string[] = [];
  // null marks an incomplete numeric edit. Chromium exposes its value as empty.
  const drafts = new Map<string, string | null>();
  function fields() {
    const component = current?.component;
    const def = component && networkDefinition(component.definition.id, component.definition.version);
    const initial = current?.initial;
    const numericInitial = initial
      ? networkNumericInitialFields
          .filter(([key]) => key in initial)
          .map(([key, unit]) => ({ group: 'initial', key, path: 'initial.' + key, unit }))
      : [];
    return [
      ...(def
        ? Object.entries(def.groups).flatMap(([group, specs]) =>
            specs
              .filter((spec) => spec.key !== 'enabled' && group !== 'positions')
              .map((spec) => ({ group, key: spec.key, path: group + '.' + spec.key, unit: spec.unit })),
          )
        : []),
      ...numericInitial,
    ];
  }
  function readChoice(): string[] {
    const component = current?.component;
    const specs = fields();
    const fallback = defaults[component?.typeId ?? ''] ?? specs.slice(0, 3).map((s) => s.path);
    try {
      const saved = localStorage.getItem(preferenceKey + ':' + definitionId);
      if (saved !== null) {
        const raw: unknown = JSON.parse(saved);
        if (
          Array.isArray(raw) &&
          raw.length <= specs.length &&
          raw.every((p) => typeof p === 'string' && specs.some((s) => s.path === p))
        )
          return [...new Set(raw.filter((p): p is string => typeof p === 'string'))];
        hooks.notify('卡片字段偏好无效，已使用常用字段。');
      }
    } catch {
      hooks.notify('无法读取卡片字段偏好，已使用常用字段。');
    }
    return fallback.filter((p) => specs.some((s) => s.path === p));
  }
  function render(update: ParameterRefresh): void {
    const properties = element('properties');
    if (advanced.parentElement !== properties)
      properties.insertBefore(advanced, properties.querySelector('[data-property-drawing]'));
    current = update.current;
    const revision = String(hooks.editor().physicsRevision);
    if (revision !== root.dataset.physicsRevision) root.dataset.physicsRevision = revision;
    if (update.fieldsChanged) {
      drafts.clear();
      drawFields();
    } else if (current.component && update.locksChanged) {
      syncParameterLocks(root, current.component);
      // Chromium exposes an unfinished exponent or sign as empty. A delete after
      // locking must clear that draft even when the caret is already at its end.
      for (const input of root.querySelectorAll<HTMLInputElement>('input[type=number]'))
        if (input.validity.badInput) input.setAttribute('data-incomplete-number', '');
    }
    if (editable !== hooks.canvas.editable) {
      editable = hooks.canvas.editable;
      for (const control of root.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button'))
        control.disabled = !editable || (control.hasAttribute('data-shortcut-apply') && !chosen.length);
    }
  }
  function drawFields(): void {
    const component = current?.component;
    advanced.hidden = !component;
    if (!component) {
      root.innerHTML = '<div class="c1-object-name">未选择元件</div>';
      advanced.replaceChildren();
      return;
    }
    const nextDefinition = component.definition.id + ':' + component.definition.version;
    if (definitionId !== nextDefinition) {
      definitionId = nextDefinition;
      chosen = readChoice();
    }
    const specs = fields();
    root.innerHTML = `<div class="c1-object-name">${esc(component.label)}</div><div class="shortcut-fields">${chosen
      .map((path) => {
        const spec = specs.find((s) => s.path === path);
        if (!spec) return '';
        const initial = current?.initial;
        const saved =
          spec.group === 'initial'
            ? initial
              ? Object.entries(initial).find(([key]) => key === spec.key)?.[1]
              : undefined
            : component.parameters[spec.group]?.[spec.key];
        const draft = drafts.get(path);
        const value = draft === undefined ? String(saved ?? '') : (draft ?? '');
        return `<div class="c1-field"><label data-engineering-label for="quick-${esc(spec.group)}-${esc(spec.key)}">${spec.group === 'initial' ? '初态 · ' : ''}${esc(parameterDisplayName(spec.key))}</label><div class="c1-field-meta"><small>${esc(unitDisplayName(spec.unit))}</small>${spec.group === 'initial' ? '' : parameterRuleField(component, spec.group, spec.key)}</div><input id="quick-${esc(spec.group)}-${esc(spec.key)}" aria-label="快捷${spec.group === 'initial' ? '初态 ' : ''}${esc(parameterDisplayName(spec.key))}" ${spec.group === 'initial' ? `data-initial="${esc(spec.key)}"` : `data-param="${esc(path)}"`} data-engineering-unit="${esc(spec.unit)}" ${draft === null ? 'data-incomplete-number placeholder="请重新输入数值"' : ''} type="number" step="any" value="${esc(value)}" ${hooks.canvas.editable ? '' : 'disabled'}></div>`;
      })
      .join(
        '',
      )}</div><div class="c1-parameter-actions"><span data-shortcut-message role="status"></span><button type="button" class="c1-apply" data-shortcut-apply ${hooks.canvas.editable && chosen.length ? '' : 'disabled'}>应用</button></div>`;
    advanced.innerHTML = `<summary>高级：卡片显示字段 <small>已选 ${chosen.length} 项</small></summary><div class="shortcut-field-options">${specs.map((s) => `<label><input type="checkbox" data-shortcut-field="${esc(s.path)}" ${chosen.includes(s.path) ? 'checked' : ''}><span data-engineering-label>${esc(parameterDisplayName(s.key))}</span><small>${esc(unitDisplayName(engineeringUnitChoices(s.unit, s.key)[0]?.label ?? s.unit))}</small></label>`).join('')}</div>`;
    for (const input of advanced.querySelectorAll<HTMLInputElement>('[data-shortcut-field]')) {
      const spec = specs.find((s) => s.path === input.dataset.shortcutField);
      const label = input.closest('label');
      if (label && spec) bindEngineeringFieldOption(label, spec.unit, spec.key, parameterDisplayName(spec.key));
    }
    bindEngineeringInputs(root);
    bindParameterRuleFields(root, (group, key, locked) => hooks.lock(component.id, group, key, locked));
    for (const lock of root.querySelectorAll<HTMLButtonElement>('[data-rule-toggle]')) {
      lock.classList.add('c1-lock');
      lock.disabled = !hooks.canvas.editable;
    }
    const apply = root.querySelector('[data-shortcut-apply]');
    const sessionId = current?.sessionId;
    apply?.addEventListener('click', () => {
      const selected = hooks.canvas.selected;
      if (
        !root.contains(apply) ||
        !hooks.canvas.editable ||
        hooks.editor().documentSessionId !== sessionId ||
        selected?.kind !== 'component' ||
        selected.id !== component.id
      )
        return;
      const applied = hooks.apply(root);
      const message = root.querySelector('[data-shortcut-message]');
      if (message) message.textContent = applied ? '已应用，可撤销。' : '应用未完成；输入保留，请检查诊断。';
    });
  }
  function rememberDraft(input: HTMLInputElement): void {
    const path = input.dataset.param ?? (input.dataset.initial ? 'initial.' + input.dataset.initial : undefined);
    if (!path) return;
    if (input.hasAttribute('data-incomplete-number')) {
      delete input.dataset.incompleteNumber;
      input.removeAttribute('placeholder');
    }
    drafts.set(path, input.validity.badInput ? null : input.value === '' ? '' : String(engineeringInputValue(input)));
  }
  root.addEventListener('input', (event) => {
    if (event.target instanceof HTMLInputElement) rememberDraft(event.target);
  });
  root.addEventListener('keydown', (event) => {
    if (event.isComposing || (event.key !== 'Backspace' && event.key !== 'Delete')) return;
    const input = event.target;
    // A redrawn incomplete number already looks empty. Deleting it emits no native input event.
    if (input instanceof HTMLInputElement && input.hasAttribute('data-incomplete-number') && input.value === '') {
      event.preventDefault();
      input.value = '';
      rememberDraft(input);
    }
  });
  advanced.addEventListener('change', (event) => {
    if (!(event.target instanceof HTMLInputElement) || !event.target.dataset.shortcutField) return;
    chosen = [...advanced.querySelectorAll<HTMLInputElement>('[data-shortcut-field]:checked')].flatMap((input) =>
      input.dataset.shortcutField ? [input.dataset.shortcutField] : [],
    );
    try {
      localStorage.setItem(preferenceKey + ':' + definitionId, JSON.stringify(chosen));
    } catch {
      hooks.notify('字段显示已调整，但本机偏好保存失败。');
    }
    drawFields();
  });
  function acceptFields(documentSessionId: string, componentId: string): void {
    if (!drafts.size || current?.sessionId !== documentSessionId || current.component?.id !== componentId) return;
    drafts.clear();
    drawFields();
  }
  return { render, acceptFields };
}
