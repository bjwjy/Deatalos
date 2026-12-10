import {
  pumpControlField,
  resetFields,
  storageFields,
  studyControls,
  studyNumberMarkup,
  thermalFields,
} from './network-duty-study-fields.mjs';
import type { NetworkComponent, NetworkProject } from '@hyd/domain';
import { sourceControlMode } from '@hyd/engineering';
import { calculationNumber as numeric } from './network-calculation-form.mjs';

export function addResetStudy(heading: Element): void {
  const state = document.createElement('div');
  state.setAttribute(studyControls.reset.attribute, '');
  state.innerHTML =
    '<p>内部复位试验。填写 H 隔离、IN 与 R 卸压至油箱时的复位数据。</p>' + resetFields.map(studyNumberMarkup).join('');
  heading.after(state);
}

function addStorageControls(heading: Element, project: NetworkProject, boundaryMode: boolean): void {
  const state = document.createElement('div');
  const cycle = project.design.components.some((c) => c.typeId === 'pilot-unloading-valve') && !boundaryMode;
  if (!boundaryMode) state.setAttribute(studyControls.pumpStorage.attribute, '');
  state.innerHTML =
    studyNumberMarkup(storageFields.oil) +
    (cycle
      ? `<p>按实际储油节点及卸荷阀阈值计算动作、复位时刻。</p><label><input type="checkbox" ${studyControls.thermal.attribute}>估算循环温升（周期轴功全部转热）</label><div data-thermal-inputs hidden>` +
        thermalFields.map(studyNumberMarkup).join('') +
        '</div>'
      : `<label><input type="checkbox" ${studyControls.transfer.attribute}>核算充放油时间</label>` +
        '<div data-accumulator-target hidden><p class="muted">填写目标油量。按图中压力边界、泵、串联管阀或隔离泄漏通路核算。</p>' +
        studyNumberMarkup(storageFields.targetOil) +
        '</div>');
  const thermal = state.querySelector<HTMLInputElement>(studyControls.thermal.selector);
  thermal?.addEventListener('change', () => {
    const panel = state.querySelector<HTMLElement>('[data-thermal-inputs]');
    if (panel) panel.hidden = !thermal.checked;
  });
  const transfer = state.querySelector<HTMLInputElement>(studyControls.transfer.selector);
  const target = state.querySelector<HTMLElement>('[data-accumulator-target]');
  transfer?.addEventListener('change', () => {
    if (target) target.hidden = !transfer.checked;
  });
  heading.after(state);
}

function addVariablePumpControls(
  heading: Element,
  actuators: readonly NetworkComponent[],
  combinedMode: boolean,
): void {
  const setting = document.createElement('div');
  setting.innerHTML =
    numeric(
      pumpControlField.command,
      combinedMode ? '本工况变量泵排量指令' : '工况泵排量指令（留空用保存排量）',
      '%',
      0,
      100,
      combinedMode ? 'required' : 'optional',
    ) +
    `<label><input type="checkbox" ${studyControls.pressure.attribute}>按工况压力调节排量</label>` +
    '<div data-pump-pressure-settings hidden><p class="muted">只用于本工况稳态核算。输入泵 P 与 S 的截压压差和调节带。</p>' +
    numeric(pumpControlField.cutoff, '截压压差', 'MPa', Number.MIN_VALUE, 70) +
    numeric(pumpControlField.band, '调节带', 'MPa', Number.MIN_VALUE, 70) +
    '</div>';
  if (combinedMode) {
    setting.querySelector(studyControls.pressure.selector)?.closest('label')?.remove();
    setting.querySelector('[data-pump-pressure-settings]')?.remove();
  } else if (actuators.length === 2 && actuators.every((c) => c.typeId === 'cylinder')) {
    setting.insertAdjacentHTML(
      'beforeend',
      `<label><input type="checkbox" ${studyControls.loadSense.attribute}>双缸负载敏感调节</label><div data-load-margin hidden>` +
        numeric(pumpControlField.margin, '泵出口相对最高负载的压差裕量', 'MPa', Number.MIN_VALUE, 70) +
        '</div>',
    );
  }
  const ls = setting.querySelector<HTMLInputElement>(studyControls.loadSense.selector);
  const automatic = setting.querySelector<HTMLInputElement>(studyControls.pressure.selector);
  const fields = setting.querySelector<HTMLElement>('[data-pump-pressure-settings]');
  const manual = setting.querySelector<HTMLInputElement>(`[data-duty-field="${pumpControlField.command}"]`);
  ls?.addEventListener('change', () => {
    const box = setting.querySelector<HTMLElement>('[data-load-margin]');
    if (box) box.hidden = !ls.checked;
    if (manual) manual.disabled = ls.checked;
    if (automatic) automatic.disabled = ls.checked;
  });
  automatic?.addEventListener('change', () => {
    if (ls) ls.disabled = automatic.checked;
    if (fields) fields.hidden = !automatic.checked;
    if (manual) manual.disabled = automatic.checked;
  });
  heading.after(setting);
}

export function addDutySourceControls(
  heading: Element,
  project: NetworkProject,
  actuators: readonly NetworkComponent[],
  {
    storage,
    grouped,
    combinedMode,
    boundaryMode,
  }: { storage: boolean; grouped: boolean; combinedMode: boolean; boundaryMode: boolean },
): void {
  const variablePump =
    (!grouped || combinedMode) &&
    project.design.components.some((part) => part.definition.id === 'teaching:variable-pump');
  if (storage) addStorageControls(heading, project, boundaryMode);
  if (variablePump) addVariablePumpControls(heading, actuators, combinedMode);
  if (
    project.design.components.some((c) => c.typeId === 'adjustable-pressure-switch') &&
    ((variablePump && actuators.length === 2) || sourceControlMode(project) || (storage && !boundaryMode))
  ) {
    const state = document.createElement('label');
    state.innerHTML = `压力开关前态<select ${studyControls.previousSwitch.attribute}><option value="">未知</option><option value="on">已动作</option><option value="off">已复位</option></select>`;
    heading.after(state);
  }
}
