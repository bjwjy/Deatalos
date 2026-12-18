import type { DutySupplyGroup } from '@hyd/engineering';
import { bindDutySort } from './network-duty-sort.mjs';
import { calculationNumber, watchCalculationUnits } from './network-calculation-form.mjs';
import { element, escapeHtml as esc } from './network-dom.mjs';

function phaseNavigation(editor: HTMLElement, phases: HTMLElement, addButton: HTMLElement) {
  const layout = document.createElement('div');
  layout.className = 'calculation-phase-layout';
  const nav = document.createElement('nav');
  nav.className = 'calculation-phase-navigation';
  nav.setAttribute('aria-label', '计算工况');
  const sidebar = document.createElement('aside');
  sidebar.className = 'calculation-phase-sidebar';
  editor.before(layout);
  const heading = document.createElement('div');
  heading.className = 'phase-list-heading';
  const count = document.createElement('span');
  heading.append('工况列表', count);
  sidebar.append(heading, nav, addButton);
  layout.append(sidebar, editor);

  let visiblePhase = '';
  function refresh(selected = visiblePhase): void {
    const previous = visiblePhase;
    const rows = [...phases.querySelectorAll<HTMLElement>('[data-duty-phase]')];
    visiblePhase = rows.some((row) => row.dataset.dutyPhase === selected)
      ? selected
      : (rows[0]?.dataset.dutyPhase ?? '');
    const buttons = new Map([...nav.querySelectorAll('button')].map((button) => [button.dataset.phaseTarget, button]));
    let total = 0;
    for (const row of rows) {
      const button = buttons.get(row.dataset.dutyPhase) ?? document.createElement('button');
      buttons.delete(row.dataset.dutyPhase);
      const name = row.querySelector<HTMLInputElement>('[data-duty-name]')?.value || '未命名工况';
      const included = row.querySelector<HTMLInputElement>('[data-duty-included]')?.checked;
      if (included) total++;
      button.type = 'button';
      button.dataset.phaseTarget = row.dataset.dutyPhase;
      button.textContent = name + (included ? '' : ' · 未纳入');
      button.title = button.textContent + ' · 长按拖动排序，或按 Alt + ↑ / ↓';
      button.setAttribute('aria-current', String(row.dataset.dutyPhase === visiblePhase));
      row.hidden = row.dataset.dutyPhase !== visiblePhase;
      if (!button.parentElement) nav.append(button);
    }
    for (const button of buttons.values()) button.remove();
    count.textContent = '已选 ' + total + '/' + rows.length;
    if (visiblePhase !== previous && nav.closest('dialog[open]')) {
      const current = nav.querySelector<HTMLElement>('[aria-current="true"]');
      current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const pane = layout.closest('.calculation-demand');
      if (pane) pane.scrollTop = 0;
    }
  }
  bindDutySort(nav, phases, refresh);
  nav.addEventListener('click', (event) => {
    if (event.target instanceof HTMLButtonElement) refresh(event.target.dataset.phaseTarget);
  });
  nav.addEventListener('keydown', (event) => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const current = event.target;
    const next =
      event.key === 'ArrowDown'
        ? current.nextElementSibling
        : event.key === 'ArrowUp'
          ? current.previousElementSibling
          : event.key === 'Home'
            ? nav.firstElementChild
            : event.key === 'End'
              ? nav.lastElementChild
              : null;
    if (!(next instanceof HTMLButtonElement)) return;
    event.preventDefault();
    next.focus();
    refresh(next.dataset.phaseTarget);
  });
  function reveal(control: HTMLElement): void {
    const phase = control.closest<HTMLElement>('[data-duty-phase]')?.dataset.dutyPhase;
    if (phase && phase !== visiblePhase) refresh(phase);
  }
  return { refresh, reveal };
}

export function createDutyForm(rootId: string, prefix: string) {
  const root = element(rootId);
  const id = (name: string) => prefix + name;
  const el = (name: string) => element(id(name));
  // Reuse the unbound markup so each pump gets its own field IDs and units.
  const pumpFields = [
    calculationNumber('rpm', '要求泵转速', 'r/min', Number.MIN_VALUE),
    calculationNumber('etaV', '泵初选容积效率', '0～1', Number.MIN_VALUE, 1),
    calculationNumber('etaTotal', '泵初选总效率', '0～1', Number.MIN_VALUE, 1),
    calculationNumber('limit', '供油限压预算', 'MPa', Number.MIN_VALUE, 70),
  ].join('');
  root.innerHTML = [
    '<p class="calculation-intro" role="status" hidden></p>',
    `<button id="${id('AddPhase')}" type="button">＋ 新增工况</button>`,
    `<div id="${id('PhaseEditor')}"><div id="${id('Phases')}"></div>`,
    '<details class="calculation-conditions"><summary>计算条件</summary>',
    `<div class="duty-auto"><label><input id="${id('Automatic')}" type="checkbox" checked>自动补全未填写参数</label>`,
    `<button id="${id('RestoreAutomatic')}" type="button">恢复全部自动配置</button></div>`,
    '<p class="muted">手动修改或清空的数值会保留。恢复自动配置会重置这些输入。</p>',
    `<label><span data-duty-source-label>指定泵</span><select id="${id('Pump')}"></select></label>`,
    `<div id="${id('PumpFields')}">${pumpFields}</div><p id="${id('SavedBoundary')}" class="muted"></p></details></div>`,
    `<button id="${id('Preview')}">核算当前设计</button><button id="${id('Cancel')}" disabled>取消预览</button>`,
    `<button id="${id('Apply')}" disabled>应用到指定泵</button><button id="${id('Export')}" disabled>导出计算过程 CSV</button>`,
    `<button id="${id('Word')}" disabled>导出计算书…</button><div id="${id('Status')}" role="status"></div><div id="${id('Result')}"></div>`,
  ].join('');
  const navigation = phaseNavigation(el('PhaseEditor'), el('Phases'), el('AddPhase'));
  const enterSelection = document.createElement('button');
  enterSelection.id = id('Select');
  enterSelection.type = 'button';
  enterSelection.textContent = '自动选配';
  el('Cancel').before(enterSelection);

  const groupFields = document.createElement('div');
  el('SavedBoundary').after(groupFields);
  const catalogRoot = document.createElement('section');
  const goalRoot = document.createElement('section');
  root.append(catalogRoot, goalRoot);
  watchCalculationUnits(root);

  function renderPumpGroups(groups: readonly DutySupplyGroup[]): void {
    groupFields.innerHTML = groups
      .map(
        ({ pump }) =>
          `<fieldset data-supply-pump="${esc(pump.id)}"><legend>${esc(pump.label || pump.id)} [${esc(pump.id)}]</legend><div class="calculation-condition-grid">${pumpFields}</div></fieldset>`,
      )
      .join('');
  }
  function pumpFieldsFor(pumpId: string): HTMLElement | undefined {
    return [...groupFields.querySelectorAll<HTMLElement>('[data-supply-pump]')].find(
      (node) => node.dataset.supplyPump === pumpId,
    );
  }
  return { root, el, enterSelection, goalRoot, catalogRoot, navigation, renderPumpGroups, pumpFieldsFor };
}

export type DutyForm = ReturnType<typeof createDutyForm>;
