import { actionField } from './network-duty-action-fields.mjs';
import {
  flowFields,
  selectedDutyOption,
  splitEnabled,
  studyControls,
  studyNumberMarkup,
} from './network-duty-study-fields.mjs';
import type { NetworkComponent, NetworkProject } from '@hyd/domain';
import { dutyDividerTypes, returnTreeLimits, type DutySupplyGroup } from '@hyd/engineering';
import { escapeHtml as esc } from './network-dom.mjs';

export function addDutyFlowControls(
  heading: Element,
  project: NetworkProject,
  actuators: readonly NetworkComponent[],
  supplyGroups: readonly DutySupplyGroup[],
  combinedMode: boolean,
): void {
  if (!combinedMode && supplyGroups.some((group) => group.result.kind === 'ready' && group.cylinders.length > 1)) {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = '同一供油组勾选多只油缸时，自动核算组内实际分流。各组供油分别计算。';
    heading.after(note);
  }
  if (supplyGroups.length || actuators.length < 2 || !actuators.every((part) => part.typeId === 'cylinder')) return;
  const split = document.createElement('label');
  split.innerHTML = `<input type="checkbox" ${studyControls.split.attribute} checked>各缸同时动作时核算实际分流`;
  heading.after(split);
  const note = document.createElement('p');
  note.className = 'muted';
  note.dataset.flowSplitHint = '';
  split.after(note);
  const filters = project.design.components.filter((part) => part.typeId === 'return-filter');
  const [filter] = filters;
  if (filter && filters.length === 1 && actuators.length === 2) {
    const settings = document.createElement('div');
    settings.innerHTML =
      `<label><input type="checkbox" ${studyControls.bypass.attribute}="${esc(filter.id)}">核算共用滤芯内置旁通</label>` +
      '<div data-filter-bypass-fields hidden><p class="muted">使用本工况滤芯在额定流量下的压降及旁通开启参数。有效面积为流量系数乘几何面积。</p>' +
      studyNumberMarkup(flowFields.ratedDrop) +
      studyNumberMarkup(flowFields.cracking) +
      studyNumberMarkup(flowFields.area) +
      '</div>';
    const checked = settings.querySelector<HTMLInputElement>(studyControls.bypass.selector);
    const fields = settings.querySelector<HTMLElement>('[data-filter-bypass-fields]');
    checked?.addEventListener('change', () => {
      if (fields) fields.hidden = !checked.checked;
    });
    note.after(settings);
  }
  if (project.design.components.some((part) => part.typeId === 'synchronizing-flow-divider')) {
    const end = document.createElement('div');
    end.innerHTML = `<label>末端纠偏到位缸<select ${studyControls.dividerEnd.attribute}><option value="">两缸均在行程内</option>${actuators.map((part) => `<option value="${esc(part.id)}">${esc(part.label || part.id)}</option>`).join('')}</select></label><div data-divider-end-pressure hidden>${studyNumberMarkup(flowFields.endPressure)}</div>`;
    note.after(end);
  }
}

export function refreshDutySplitFields(
  phase: Element,
  project: NetworkProject,
  supplyGroups: readonly DutySupplyGroup[],
  combinedMode: boolean,
): void {
  if (supplyGroups.length && !combinedMode) {
    for (const group of supplyGroups) {
      if (group.result.kind !== 'ready' || (group.cylinders.length < 2 && !group.sharedReturnPipeId)) continue;
      const active = phase.querySelectorAll<HTMLElement>('[data-duty-action]');
      const actions = [...active].filter((action) => group.componentIds.has(action.dataset.dutyAction ?? ''));
      const split = actions.filter((action) => action.querySelector('[data-duty-active]:checked')).length > 1;
      const { design } = group.result.project;
      const physicalReturn =
        design.connections.some((edge) => edge.kind === 'pipe') ||
        design.components.some((part) => part.typeId === 'return-filter' || part.typeId === 'flow-meter');
      for (const action of actions)
        refreshLossLabels(
          action,
          split || !!group.sharedReturnPipeId,
          (split && physicalReturn) || !!group.sharedReturnPipeId,
        );
    }
    return;
  }
  if (!phase.querySelector(studyControls.split.selector)) return;
  const active = splitEnabled(phase);
  const { design } = project;
  const divider = design.components.some((part) => dutyDividerTypes.has(part.typeId));
  const endPressure = phase.querySelector<HTMLElement>('[data-divider-end-pressure]');
  if (endPressure) {
    const stopped = selectedDutyOption(phase, studyControls.dividerEnd.selector);
    endPressure.hidden = !stopped;
    for (const action of phase.querySelectorAll<HTMLElement>('[data-duty-action]')) {
      const input = action.querySelector<HTMLInputElement>(`[data-duty-field="${actionField.speed}"]`);
      if (input) input.disabled = action.dataset.dutyAction === stopped;
    }
  }
  const physicalReturn =
    active &&
    (design.connections.some((edge) => edge.kind === 'pipe') ||
      design.components.some((part) => part.typeId === 'return-filter' || part.typeId === 'flow-meter'));
  const hint = phase.querySelector('[data-flow-split-hint]');
  if (hint)
    hint.textContent = divider
      ? '按保存比例核算分流或集流。两缸方向须相同，其余供油压降填 0，回油基准取油箱。末端纠偏须指定到位缸及其压力。'
      : physicalReturn
        ? '按接线识别回油树，回油基准取油箱压力。单泵双缸的物理供油干线与支管也可联算，相应手填供油压降为 0。回油树支持 ' +
          returnTreeLimits.cylinders +
          ' 缸以内。'
        : '勾选各缸后，按各阀保存开口求分流。供油只填其余压降，回油背压填换向阀 T 侧等效压力。';
  refreshLossLabels(phase, active, divider || physicalReturn);
}
function refreshLossLabels(scope: Element, active: boolean, tankReturn: boolean): void {
  for (const [key, name] of [
    [actionField.loss, active ? '其余供油压降' : '供油阀管总压降'],
    [actionField.returnPressure, tankReturn ? '回油基准（油箱压力）' : active ? '阀 T 侧回油背压' : '回油腔压力'],
  ] as const) {
    for (const input of scope.querySelectorAll<HTMLInputElement>(`[data-duty-field="${key}"]`)) {
      input.dataset.fieldLabel = name;
      input.setAttribute('aria-label', name);
      const caption = input.closest('label')?.querySelector('span');
      if (caption?.firstChild) caption.firstChild.textContent = name + ' ';
    }
  }
}
