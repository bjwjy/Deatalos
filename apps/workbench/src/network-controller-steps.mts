import { element as $ } from './network-dom.mjs';
import { inputValue, keepsState, numeric } from './network-controller-form.mjs';

const selected = (root: ParentNode, key: string) =>
  root.querySelector<HTMLSelectElement>('[data-field="' + key + '"] select')?.selectedOptions[0]?.textContent ?? '';
function command(row: HTMLElement) {
  if (keepsState(row)) return '保持（不发指令）';
  const pos = row.querySelector('input[type=radio]:checked+span');
  if (pos) return pos.textContent;
  if (row.querySelector('[data-field="position"]')) return '待选阀位';
  if (!row.querySelector('[data-field="displacement"]')) return '待选目标';
  const value = inputValue(row, 'displacement');
  return value ? value + '% 排量' : '待填排量';
}
function describe(row: Element) {
  const kind = inputValue(row, 'kind'),
    v = numeric(row, 'value')?.toString();
  if (kind === 'time') return v ? v + ' s' : '待填时间';
  const source = selected(row, 'source');
  if (kind === 'pressure-switch') return source + ' ' + selected(row, 'contact');
  const op = inputValue(row, 'comparison') === 'lte' ? '≤' : '≥';
  const unit = kind === 'position' ? 'mm' : kind === 'flow' ? 'L/min' : 'MPa';
  return source + ' ' + inputValue(row, 'port') + ' ' + op + ' ' + (v ? v + ' ' + unit : '待填');
}
const stepNumber = (n: number) => String(n).padStart(2, '0');
const text = (el: Element | null, value: string) => {
  if (el && el.textContent !== value) el.textContent = value;
};
export function controllerSteps() {
  const list = $('controllerStepList'),
    area = $('controllerActions');
  const rows = () => [...area.querySelectorAll<HTMLElement>('.controller-action')];
  let active: HTMLElement | undefined;
  const tabs = new WeakMap<HTMLElement, HTMLButtonElement>();
  function makeTab(row: HTMLElement) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'controller-step';
    tab.dataset.stepId = row.dataset.stepId;
    tab.innerHTML =
      '<span class="step-index"></span><span class="step-copy"><strong></strong><small></small></span><span class="step-grip" aria-hidden="true">⠿</span>';
    tab.addEventListener('click', () => activate(row));
    tabs.set(row, tab);
    return tab;
  }
  function refresh(row: HTMLElement) {
    const tab = tabs.get(row);
    if (!tab) return;
    const conditions = [...row.querySelectorAll<HTMLElement>('.controller-condition')];
    const end = conditions.map(describe).join(inputValue(row, 'mode') === 'any' ? ' 或 ' : ' 且 ');
    const name = inputValue(row, 'name').trim() || '未命名动作';
    text(tab.querySelector('strong'), name);
    text(tab.querySelector('small'), command(row) + ' · ' + end);
    tab.title = name + ' · ' + command(row) + ' · ' + end + '（拖动或按 ↑ ↓ 排序）';
    const mode = row.querySelector('label:has([data-field="mode"])');
    if (mode instanceof HTMLElement) mode.hidden = conditions.length < 2;
    const add = row.querySelector<HTMLButtonElement>('[data-add-condition]');
    if (add) add.disabled = conditions.length >= 8;
    for (const button of row.querySelectorAll<HTMLButtonElement>('[data-remove-condition]'))
      button.hidden = conditions.length <= 1;
  }
  function timing() {
    const durations: number[] = [];
    for (const row of rows()) {
      const conditions = [...row.querySelectorAll('.controller-condition')];
      const times = conditions.map((c) => (inputValue(c, 'kind') === 'time' ? numeric(c, 'value') : null));
      if (!times.length || times.some((n) => n === null || n < 0.01 || n > 3600)) {
        text(
          $('controllerTiming'),
          conditions.some((c) => inputValue(c, 'kind') !== 'time') ? '按测量条件换步' : '请检查计时时间',
        );
        return;
      }
      const valid = times.filter((n) => n !== null);
      durations.push(inputValue(row, 'mode') === 'any' ? Math.min(...valid) : Math.max(...valid));
    }
    const cycle = durations.reduce((a, b) => a + b, 0),
      count = numeric($('controllerForm'), 'cycles');
    const fmt = (n: number) => Number(n.toFixed(5)) + ' s';
    text(
      $('controllerTiming'),
      '单轮 ' +
        fmt(cycle) +
        (count && count > 1 && Number.isInteger(count) && count <= 100 ? '　共 ' + fmt(cycle * count) : ''),
    );
  }
  function activate(row: HTMLElement) {
    if (row === active && area.contains(row)) return;
    if (active) {
      active.hidden = true;
      tabs.get(active)?.setAttribute('aria-pressed', 'false');
    }
    row.hidden = false;
    active = row;
    const tab = tabs.get(row);
    tab?.setAttribute('aria-pressed', 'true');
    tab?.scrollIntoView({ block: 'nearest' });
  }
  function sync(selected?: HTMLElement) {
    const items = rows();
    const add = $('addControllerAction');
    if (add instanceof HTMLButtonElement) add.disabled = items.length >= 50;
    text($('controllerCount'), items.length + ' 步');
    const present = new Set(items.map((row) => tabs.get(row)));
    for (const node of list.querySelectorAll<HTMLButtonElement>('.controller-step'))
      if (!present.has(node)) node.remove();
    for (const [index, row] of items.entries()) {
      const tab = tabs.get(row) ?? makeTab(row);
      if (list.children[index] !== tab) list.insertBefore(tab, list.children[index] ?? null);
      const n = stepNumber(index + 1);
      text(tab.querySelector('.step-index'), n);
      text(row.querySelector('.controller-edit-heading strong'), '动作 ' + n);
      tab.setAttribute('aria-pressed', String(row === active));
      for (const button of row.querySelectorAll<HTMLButtonElement>('.controller-edit-heading button')) {
        button.disabled = button.hasAttribute('data-up-action')
          ? index === 0
          : button.hasAttribute('data-down-action')
            ? index === items.length - 1
            : button.hasAttribute('data-copy-action')
              ? items.length >= 50
              : items.length <= 1;
      }
      refresh(row);
    }
    timing();
    const chosen = selected ?? items[0];
    if (chosen) {
      activate(chosen);
      tabs.get(chosen)?.scrollIntoView({ block: 'nearest' });
    }
  }
  function reordered(tab: HTMLElement) {
    const items = rows();
    const row = items.find((r) => r.dataset.stepId === tab.dataset.stepId);
    if (!row) return;
    const next = items.find((r) => r.dataset.stepId === tab.nextElementSibling?.getAttribute('data-step-id'));
    area.insertBefore(row, next ?? null);
    sync(row);
  }
  function markRunning(stepId?: string) {
    for (const tab of list.querySelectorAll<HTMLElement>('.controller-step'))
      tab.classList.toggle('is-running', !!stepId && tab.dataset.stepId === stepId);
  }
  return { rows, activate, sync, refresh, timing, reordered, markRunning, current: () => active };
}
