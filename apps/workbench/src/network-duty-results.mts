import {
  dutyCombinedSections,
  dutyCoverageSections,
  dutyFlowSplitSections,
  dutyGroupSections,
  previewNetworkDuty,
  previewNetworkGoal,
  type BookSection,
  type NetworkDraftSession,
  type NetworkDutyPreview,
} from '@hyd/application';
import { fromSI, type DisplayDiagnostic, type NetworkProject, type Result } from '@hyd/domain';
import {
  isDutySupplyDemand,
  networkGoalSupplySatisfied,
  sourceControlMode,
  type CalculationRecord,
  type DutyDemand,
  type NetworkDutyRequest,
} from '@hyd/engineering';
import { readDutyStudyModes } from './network-duty-study-fields.mjs';
import { escapeHtml as esc } from './network-dom.mjs';
import { calculationAdvice } from './network-calculation-form.mjs';
import { demandRows, dutyLimits } from './network-goal.mjs';

type DutyReportMode =
  'independent' | 'combined' | 'pressure' | 'bypass' | 'service' | 'transient' | 'load' | 'sources' | 'boundary';

type DutyCheckStatus = 'idle' | 'incomplete' | 'failed';

export type DutyShortcutResult =
  | { readonly kind: DutyCheckStatus }
  | {
      readonly kind: 'design';
      readonly firstPhase: DutyDemand | undefined;
      readonly satisfied: boolean;
      readonly hasReturn: boolean;
    }
  | { readonly kind: 'report'; readonly showSelection: boolean };

/** Only included phases can select a specialist report. The ordinary design check is the fallback. */
export function dutyReportMode(
  included: readonly HTMLElement[],
  project: NetworkProject,
  boundary: boolean,
): Exclude<DutyReportMode, 'independent' | 'combined'> | undefined {
  const modes = included.map(readDutyStudyModes);
  if (modes.some((mode) => mode.pressure)) return 'pressure';
  if (modes.some((mode) => mode.bypass)) return 'bypass';
  if (modes.some((mode) => mode.kind === 'service')) return 'service';
  if (modes.some((mode) => mode.transient)) return 'transient';
  if (modes.some((mode) => mode.load)) return 'load';
  if (modes.some((mode) => mode.loadSense) || sourceControlMode(project)) return 'sources';
  if (boundary || modes.some((mode) => mode.pumpStorage)) return 'boundary';
  return undefined;
}

function sectionMarkup(
  sections: readonly BookSection[],
  attribute: 'data-independent-duty-group' | 'data-pump-pressure-result' | 'data-flow-split-result',
): string {
  return sections
    .map(({ heading, paragraphs, rows }) => {
      const table =
        rows.length || attribute === 'data-flow-split-result'
          ? '<table class="metric-table">' +
            rows
              .map(
                (row, index) =>
                  '<tr>' +
                  row
                    .map((cell) => (index === 0 ? '<th>' + esc(cell) + '</th>' : '<td>' + esc(cell) + '</td>'))
                    .join('') +
                  '</tr>',
              )
              .join('') +
            '</table>'
          : '';
      return (
        '<section ' +
        attribute +
        '><h3>' +
        esc(heading) +
        '</h3>' +
        paragraphs.map((line) => '<p>' + esc(line) + '</p>').join('') +
        table +
        '</section>'
      );
    })
    .join('');
}

const boundaryHeadings = {
  service: '标定专项',
  transient: '瞬态峰值与事件',
  load: '负载功率方向与吸油低压',
  sources: '变量泵与多源稳态控制',
  boundary: '供压、储能与增压工况',
} as const;

function boundaryMarkup(mode: keyof typeof boundaryHeadings, record: CalculationRecord): string {
  const rows = record.dutyCoverage?.phases ?? [];
  const details = record.steps.map(
    (step) =>
      '<li>' +
      esc(step.label) +
      ' · ' +
      (step.display.value.kind === 'known' ? Number(step.display.value.value.toPrecision(6)) : '待核') +
      ' ' +
      esc(step.display.unit) +
      '</li>',
  );
  return (
    '<h3>' +
    boundaryHeadings[mode] +
    '</h3>' +
    rows
      .map(
        (row) =>
          '<p><strong>' +
          esc(row.name) +
          '</strong> · ' +
          esc(row.kind === 'calculated' ? (row.demand.boundaryAssessment?.summary ?? '') : row.reason) +
          '</p>',
      )
      .join('') +
    (details.length ? '<details open><summary>分项结果</summary><ul>' + details.join('') + '</ul></details>' : '')
  );
}

/** Owns the preview, its presentation and the actions enabled by that result. */
export function createDutyResults(
  el: (name: 'Result' | 'Status' | 'Cancel' | 'Apply' | 'Export' | 'Word') => HTMLElement,
  enterSelection: HTMLButtonElement,
) {
  const result = el('Result');
  const status = el('Status');
  type Calculation = Extract<DutyShortcutResult, { kind: 'design' | 'report' }> & {
    record: CalculationRecord;
    preview: NetworkDutyPreview | null;
  };
  let current: Calculation | { kind: DutyCheckStatus } = { kind: 'idle' };

  function clear(message = '', kind: DutyCheckStatus = 'idle') {
    current = { kind };
    for (const name of ['Cancel', 'Apply', 'Export', 'Word'] as const) el(name).setAttribute('disabled', '');
    result.textContent = '';
    delete result.dataset.satisfied;
    delete result.dataset.dutyReport;
    status.textContent = message;
  }

  // Reading the same invalid draft from selection must preserve the available calculation book.
  function rejectInput(incomplete: boolean) {
    const kind = incomplete ? 'incomplete' : 'failed';
    if ('record' in current) clear('', kind);
    else current = { kind };
  }

  function showReport(mode: DutyReportMode, outcome: Result<CalculationRecord>) {
    if (!outcome.ok) {
      clear(calculationAdvice(outcome.diagnostics), 'failed');
      return;
    }
    const record = outcome.value;
    let showSelection = false;
    result.dataset.dutyReport = mode;
    if (mode === 'combined' || mode === 'independent') {
      const sections = record.dutyCombined
        ? dutyCombinedSections(record.dutyCombined)
        : dutyGroupSections(record.dutyGroups ?? []);
      showSelection = sections.some((section) => section.rows.length > 0);
      result.innerHTML = sectionMarkup(sections, 'data-independent-duty-group');
      status.textContent =
        mode === 'combined' ? '已列出母线与各泵结果或待核原因。' : '各组分别列出本次结果和待核条件。';
    } else if (mode === 'pressure' || mode === 'bypass') {
      const sections = record.dutyCoverage ? dutyCoverageSections(record.dutyCoverage) : [];
      showSelection = sections.some((section) => section.rows.length > 0);
      result.innerHTML = sectionMarkup(sections, 'data-pump-pressure-result');
      status.textContent =
        mode === 'pressure' ? '已列出压力调节稳态工作点和待核工况。' : '已列出滤芯内置旁通和待核工况。';
      enterSelection.disabled = true;
    } else {
      result.innerHTML = boundaryMarkup(mode, record);
      status.textContent = '已列出边界核算结果及待核条件。';
    }
    current = { kind: 'report', record, preview: null, showSelection };
    for (const name of ['Cancel', 'Word'] as const) el(name).removeAttribute('disabled');
    if (record.steps.length) el('Export').removeAttribute('disabled');
    result.scrollIntoView({ block: 'start' });
  }

  function checkDesign(
    input: NetworkDutyRequest | null,
    editor: NetworkDraftSession,
    failed: (items: readonly DisplayDiagnostic[]) => void,
  ) {
    // The book can still explain pending conditions when the normal design check fails.
    el('Word').removeAttribute('disabled');
    if (input === null) return;
    const checked = previewNetworkGoal(editor, { mode: 'check', duty: input, variables: [] });
    if (!checked.ok) {
      failed(checked.diagnostics);
      clear(calculationAdvice(checked.diagnostics), 'failed');
      el('Word').removeAttribute('disabled');
      return;
    }
    const candidate = checked.value.plan.current;
    const splits = candidate.phases.flatMap((phase) =>
      isDutySupplyDemand(phase) && phase.flowSplit ? dutyFlowSplitSections(phase.name, phase.flowSplit) : [],
    );
    const hasReturn = candidate.phases.some((phase) => phase.springReturn);
    const workLines = candidate.phases.some(
      (phase) => phase.flowSplit?.kind === 'solved' && phase.flowSplit.workingSegments,
    );
    const satisfied = networkGoalSupplySatisfied(candidate);
    const perPhasePump = candidate.request.phases.some((phase) => phase.pumpCommandPercent !== undefined);
    const pumpSupply = perPhasePump
      ? '变量泵估计供流按工况列在计算过程中。'
      : '核算转速下泵估计供给 ' + fromSI('flow', candidate.availableFlowM3PerS).toPrecision(5) + ' L/min。';
    const plan = previewNetworkDuty(editor, input);
    current = {
      record: candidate.record,
      preview: plan.ok ? plan.value : null,
      kind: 'design',
      firstPhase: candidate.phases[0],
      satisfied,
      hasReturn,
    };
    result.dataset.satisfied = String(satisfied);
    result.innerHTML = `<h3>校核当前设计</h3><p class="calculation-result-status">${hasReturn ? (satisfied ? '所列稳态供油及回程力条件满足。' : '存在供油或回程力缺口，请查看限制。') : satisfied ? '当前参数满足本次稳态供油条件。' : splits.length ? '当前分流工况待核或未达目标，请查看各支路结果。' : '当前设计有供油缺口，请查看限制或使用自动选配。'}</p><p>供油预算 ${fromSI('pressure', candidate.request.pressureLimitPa).toPrecision(5)} MPa · ${candidate.request.automaticFields?.includes('/pressureLimitPa') ? '自动试算起点' : '手动条件'}；${pumpSupply}</p>${dutyLimits(candidate)}<details><summary>计算过程与假设</summary>${candidate.record.steps.map((step) => '<details><summary>' + esc(step.label) + '：' + (step.display.value.kind === 'known' ? step.display.value.value.toPrecision(7) : '未知') + ' ' + esc(step.display.unit) + '</summary><p>' + esc(step.formula) + '</p><p>' + esc(step.substitution) + '</p><p>' + esc(step.display.conversion) + '</p></details>').join('')}${candidate.record.assumptions.map((s) => '<p>' + esc(s) + '</p>').join('')}</details>`;
    const overview = document.createElement('div');
    overview.innerHTML =
      `${splits.length && !workLines ? '<p>以下基础目标表未计入实际分流的阀口和干线压降，实际值见分支结果。</p>' : ''}<table class="metric-table"><thead><tr><th>工况</th><th>压力 MPa</th><th>流量 L/min</th><th>${hasReturn ? '轴功率 kW 或回程力' : '轴功率估计 kW'}</th></tr></thead><tbody>` +
      demandRows(candidate, 'kW') +
      '</tbody></table>';
    result.querySelector('.calculation-result-status')?.after(overview);
    overview.insertAdjacentHTML('afterend', sectionMarkup(splits, 'data-flow-split-result'));
    result.scrollIntoView({ block: 'start' });
    status.textContent = result.querySelector('.calculation-result-status')?.textContent ?? '';
    if (plan.ok) el('Apply').removeAttribute('disabled');
    for (const name of ['Cancel', 'Export', 'Word'] as const) el(name).removeAttribute('disabled');
    enterSelection.disabled = splits.length > 0;
  }

  return {
    clear,
    rejectInput,
    showReport,
    checkDesign,
    get record() {
      return 'record' in current ? current.record : undefined;
    },
    get shortcutResult(): DutyShortcutResult {
      return current;
    },
    get preview() {
      return 'preview' in current ? current.preview : undefined;
    },
  };
}
