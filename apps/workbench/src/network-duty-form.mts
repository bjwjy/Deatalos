import type { DutySupplyGroup } from '@hyd/engineering';
import { calculationNumber, watchCalculationUnits } from './network-calculation-form.mjs';
import { element, escapeHtml as esc } from './network-dom.mjs';

function phaseNavigation(phases: HTMLElement, addButton: HTMLElement) {
  const layout = document.createElement('div');
  layout.className = 'calculation-phase-layout';
  const nav = document.createElement('nav');
  nav.className = 'calculation-phase-navigation';
  nav.setAttribute('aria-label', '计算工况');
  const sidebar = document.createElement('aside');
  sidebar.className = 'calculation-phase-sidebar';
  phases.before(layout);
  sidebar.append(nav, addButton);
  layout.append(sidebar, phases);

  let visiblePhase = '';
  function refresh(selected = visiblePhase): void {
    const rows = [...phases.querySelectorAll<HTMLElement>('[data-duty-phase]')];
    visiblePhase = rows.some((row) => row.dataset.dutyPhase === selected)
      ? selected
      : (rows[0]?.dataset.dutyPhase ?? '');
    nav.replaceChildren();
    for (const row of rows) {
      const button = document.createElement('button');
      const name = row.querySelector<HTMLInputElement>('[data-duty-name]')?.value || '未命名工况';
      const included = row.querySelector<HTMLInputElement>('[data-duty-included]')?.checked;
      button.type = 'button';
      button.dataset.phaseTarget = row.dataset.dutyPhase;
      button.textContent = name + (included ? '' : ' · 未纳入');
      button.setAttribute('aria-current', String(row.dataset.dutyPhase === visiblePhase));
      row.hidden = row.dataset.dutyPhase !== visiblePhase;
      nav.append(button);
    }
  }
  nav.addEventListener('click', (event) => {
    if (event.target instanceof HTMLButtonElement) refresh(event.target.dataset.phaseTarget);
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
    '<p class="calculation-intro">选择本次工况与参与动作，填写目标要求。</p>',
    `<div id="${id('Phases')}"></div><button id="${id('AddPhase')}" type="button">＋ 新增工况</button>`,
    '<details class="calculation-conditions"><summary>计算条件与参数来源</summary>',
    `<label><input id="${id('Automatic')}" type="checkbox" checked>自动补全未填写参数</label>`,
    `<button id="${id('RestoreAutomatic')}" type="button">恢复全部自动配置</button>`,
    '<p class="muted">保留当前默认配置。已修改或清空的数值不会自动回填；需要时可恢复自动配置。</p>',
    `<label><span data-duty-source-label>指定泵</span><select id="${id('Pump')}"></select></label>`,
    `<div id="${id('PumpFields')}">${pumpFields}</div><p id="${id('SavedBoundary')}" class="muted"></p></details>`,
    `<button id="${id('Preview')}">核算当前设计</button><button id="${id('Cancel')}" disabled>取消预览</button>`,
    `<button id="${id('Apply')}" disabled>应用到指定泵</button><button id="${id('Export')}" disabled>导出计算过程 CSV</button>`,
    `<button id="${id('Word')}" disabled>导出计算书…</button><div id="${id('Status')}" role="status"></div><div id="${id('Result')}"></div>`,
  ].join('');
  const navigation = phaseNavigation(el('Phases'), el('AddPhase'));
  const enterSelection = document.createElement('button');
  enterSelection.id = id('Select');
  enterSelection.type = 'button';
  enterSelection.textContent = '自动选配';
  el('Cancel').before(enterSelection);

  const groupFields = document.createElement('div');
  const sources = document.createElement('details');
  sources.innerHTML = '<summary>查看参数来源</summary><div data-calculation-sources></div>';
  el('SavedBoundary').after(groupFields, sources);
  sources.addEventListener('toggle', () => {
    if (!sources.open) return;
    const list = sources.querySelector('[data-calculation-sources]');
    if (list)
      list.innerHTML = [...root.querySelectorAll<HTMLInputElement>('[data-duty-field]')]
        .map(
          (input) =>
            `<p>${esc(input.dataset.fieldLabel ?? '')} · ${esc(input.dataset.source ?? '本次输入')}${input.dataset.edited === 'true' ? '（已修改）' : ''}</p>`,
        )
        .join('');
  });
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
