import {
  isLinearActuatorType,
  isNetworkActuatorType,
  networkValvePositions,
  positionDisplayName,
  type NetworkComponent,
  type NetworkProject,
} from '@hyd/domain';
import {
  dutyControlValveTypes,
  hasControlDrain,
  dutyLogicValveTypes,
  dutyMultiPortValveTypes,
  dutyProtectionTypes,
  type DutySupplyGroup,
} from '@hyd/engineering';
import { calculationNumber as numeric } from './network-calculation-form.mjs';
import { escapeHtml as esc } from './network-dom.mjs';
import { addDutyFlowControls } from './network-duty-flow-controls.mjs';
import { actionField, motorDutyInput } from './network-duty-action-fields.mjs';
import { addDutySourceControls, addResetStudy } from './network-duty-source-controls.mjs';
import { loadFields, studyNumberMarkup } from './network-duty-study-fields.mjs';
import { addDutyStudyControls } from './network-duty-study-controls.mjs';

interface PhaseOptions {
  readonly supplyGroups: readonly DutySupplyGroup[];
  readonly combinedMode: boolean;
  readonly boundaryMode: boolean;
}

export function savedDutyActuatorText(c: NetworkComponent): string {
  const geometry = c.parameters.geometry;
  const length = (value: number | undefined) =>
    value === undefined ? '未提供' : Number((value * 1000).toPrecision(7)) + ' mm';
  if (!isLinearActuatorType(c.typeId))
    return `保存排量 ${c.parameters.hydraulic?.displacementM3PerRev} m³/rev。请填写目标总阻矩。`;
  const shape =
    c.typeId === 'cushioned-double-rod-cylinder'
      ? `两腔有效环形面积均为 ${geometry?.equalAnnularAreaM2} m²`
      : `A 腔面积 ${geometry?.capAreaM2} m²` +
        (c.typeId === 'single-acting-cylinder' ? '' : `，B 腔面积 ${geometry?.rodSideAreaM2} m²`);
  const cushions = c.typeId.startsWith('cushioned-')
    ? `。缩回端缓冲 ${length(c.parameters.cushion?.retractCushionLengthM)}，伸出端缓冲 ${length(c.parameters.cushion?.extendCushionLengthM)}`
    : '';
  return `保存几何 ${shape}，行程 ${length(geometry?.strokeM)}${cushions}。`;
}

function valveContext(components: readonly NetworkComponent[]) {
  const hasMeteredLoss = components.some((c) => c.typeId === 'flow-meter' || c.typeId === 'return-filter');
  const hasControlValve = components.some((c) => dutyControlValveTypes.has(c.typeId));
  const hasPressureDrain = components.some(hasControlDrain);
  const multiPortValve = components.find((c) => dutyMultiPortValveTypes.has(c.typeId));
  const logicValve = components.find((c) => dutyLogicValveTypes.has(c.typeId));
  const protection = components.find((c) => dutyProtectionTypes.has(c.typeId));
  const hasBypassValve = multiPortValve?.typeId === 'three-way-flow-control';
  return { hasMeteredLoss, hasControlValve, hasPressureDrain, multiPortValve, logicValve, protection, hasBypassValve };
}
type ValveContext = ReturnType<typeof valveContext>;

function valveHint({ protection, logicValve, hasBypassValve, multiPortValve, hasPressureDrain }: ValveContext): string {
  if (protection) {
    const connections =
      protection.typeId === 'counterbalance'
        ? '平衡阀 B 接有杆腔、A 接换向阀 B、X 取无杆腔压力。'
        : '保护阀 A/B 分别接无杆腔/有杆腔，T 接同一油箱。';
    return connections + '按目标缸速计入换向阀压降，其余供油压降填 0，回油基准取油箱压力。';
  }
  if (logicValve)
    return logicValve.typeId === 'pilot-check-close'
      ? '液控关闭单向阀 A 接缸排油腔、B 回油箱，X 取泵口或油箱。请选择工况阀位，回油基础压力填油箱压力。'
      : 'A、B 入口按工况接泵或油箱，C 接进油缸腔。请选择各入口换向阀位，回油基础压力填油箱压力。';
  if (hasBypassValve)
    return '三通调速阀的其余供油压降从 A 口算到缸腔。软件按当前泵排量、核算转速和效率检查工作流量与旁通流量。';
  if (multiPortValve?.typeId === 'pilot-check')
    return '液控单向阀的 B 口接缸腔。四口外泄型支持可求解的串并联回油，Y 口可经取压支路接回油节点或独立泄油箱。回油基础压力须扣除软件已算的回油损失。';
  if (multiPortValve) return '三通溢流减压阀进油时，其余供油压降填到 P 口。A→T 泄放时，回油基础压力填油箱压力。';
  return hasPressureDrain
    ? '减压阀或顺序阀 Y 接主回油取压时，回油基础压力填油箱压力，缸容积效率填 1。软件按缸排油量计算取压点与回油腔压力。'
    : '';
}

function valveControls(components: readonly NetworkComponent[], valves: ValveContext): string {
  const directions = components
    .filter((c) => c.typeId === 'valve')
    .map(
      (c) =>
        `<label>${esc(c.label)}<select data-duty-valve="${esc(c.id)}" data-field-label="${esc(c.label)} 阀位"><option value="">自动识别阀位</option>${networkValvePositions(
          c,
        )
          .map((v) => '<option value="' + v + '">' + esc(positionDisplayName(v, c)) + '</option>')
          .join('')}</select></label>`,
    )
    .join('');
  const shutoffs = components
    .filter((c) => c.typeId === 'manual-shutoff')
    .map(
      (c) =>
        `<div data-duty-shutoff-setting><label>${esc(c.label || c.id)}<select data-duty-shutoff="${esc(c.id)}"><option value="">按工程初态</option><option value="open">全开</option><option value="closed">关闭</option><option value="partial">中间有效开口</option></select></label><div data-duty-shutoff-area hidden>${numeric(actionField.shutoffArea, (c.label || c.id) + ' 有效开口', 'mm²', 1e-6, 1e6)}</div></div>`,
    )
    .join('');
  const hint = valveHint(valves);
  return (
    directions +
    shutoffs +
    (valves.hasControlValve
      ? '<p class="muted">控制阀正向串联在主供油路，P 口通过理想油路或串联流量计接泵。阀后其余压降从 A 口算至缸进油腔，流量计和控制阀压降分别核算。</p>'
      : '') +
    (hint ? '<p class="muted">' + hint + '</p>' : '') +
    (valves.hasMeteredLoss
      ? '<p class="muted">供油其余压降和回油基础压力请填写未包含流量计、滤芯压降的数值。回油附件按容积效率 1 核算。</p>'
      : '')
  );
}

function actuatorControls(c: NetworkComponent, checked: boolean, combinedMode: boolean, valves: ValveContext): string {
  const { hasControlValve, hasBypassValve, hasMeteredLoss, multiPortValve, logicValve, protection, hasPressureDrain } =
    valves;
  const linear = isLinearActuatorType(c.typeId);
  const single = c.typeId === 'single-acting-cylinder';
  const rotary = c.typeId === 'limited-rotary-actuator';
  const motor = motorDutyInput(c);
  const position = rotary
    ? numeric(actionField.rotaryAngle, '核算摆角（自零端）', '°', 0, 360)
    : linear && c.typeId !== 'cylinder'
      ? numeric(actionField.position, '核算位置（自完全缩回端）', 'mm', 0)
      : '';
  const reverse = single ? '弹簧回程（A回油）' : linear ? '缩回（B供油）' : '反转（B供油）';
  const loss = single
    ? '伸出供油压降（回程不用）'
    : hasControlValve || hasBypassValve
      ? '阀后其余供油压降'
      : hasMeteredLoss || multiPortValve || logicValve || protection || combinedMode
        ? '供油其余压降'
        : '供油阀管总压降';
  const ret = combinedMode
    ? '阀 T 侧回油背压'
    : single
      ? '回程 A 腔压力（伸出不用）'
      : hasMeteredLoss || hasPressureDrain || logicValve || protection || (multiPortValve && !hasBypassValve)
        ? '回油基础压力'
        : '回油腔压力';
  const motorSetting = motor
    ? numeric(actionField.motorSetting, motor.label, motor.unit, 0, motor.maximum, motor.requirement)
    : '';
  return (
    `<section data-duty-action="${esc(c.id)}" data-action-label="${esc(c.label)}">` +
    `<label><input type="checkbox" data-duty-active ${checked ? 'checked' : ''}>参与动作：${esc(c.label)}</label>` +
    `<div data-action-fields ${checked ? '' : 'hidden'}>` +
    `<p data-duty-saved="${esc(c.id)}" class="muted">${esc(savedDutyActuatorText(c))}</p>` +
    `<label>方向<select data-duty-direction><option value="forward">${linear ? '伸出' : '正转'}（A供油）</option><option value="reverse">${reverse}</option></select></label>` +
    position +
    motorSetting +
    numeric(actionField.speed, linear ? '目标速度' : '目标转速', linear ? 'mm/s' : 'r/min', Number.MIN_VALUE) +
    numeric(
      actionField.load,
      single
        ? '总阻性负载（不含缸内弹簧）'
        : linear
          ? '总阻性负载'
          : rotary
            ? '外部阻性扭矩（另计黏性阻矩）'
            : '阻性扭矩',
      linear ? 'kN' : 'N·m',
    ) +
    '<details class="calculation-action-conditions"><summary>压降、回油与效率</summary><div class="calculation-condition-grid">' +
    numeric(actionField.loss, loss, 'MPa', 0, 70) +
    numeric(actionField.returnPressure, ret, 'MPa', 0, 70) +
    numeric(actionField.mechanicalEfficiency, '执行器机械效率', '0～1', Number.MIN_VALUE, 1) +
    numeric(actionField.volumetricEfficiency, '执行器容积效率', '0～1', Number.MIN_VALUE, 1) +
    '</div></details></div></section>'
  );
}

function addDrainMeasurement(heading: Element, components: readonly NetworkComponent[]): void {
  if (components.filter((c) => ['sequence-valve', 'pressure-reducing'].includes(c.typeId)).length === 1) {
    const box = document.createElement('div');
    box.innerHTML = studyNumberMarkup(loadFields.drain);
    heading.after(box);
  }
}

function bindShutoffFields(container: HTMLElement): void {
  for (const wrapper of container.querySelectorAll('[data-duty-shutoff-setting]')) {
    const select = wrapper.querySelector<HTMLSelectElement>('[data-duty-shutoff]');
    const area = wrapper.querySelector<HTMLElement>('[data-duty-shutoff-area]');
    select?.addEventListener('change', () => {
      if (area) area.hidden = select.value !== 'partial';
    });
  }
}

export function createDutyPhase(
  phaseNumber: number,
  project: NetworkProject,
  { supplyGroups, combinedMode, boundaryMode }: PhaseOptions,
): HTMLFieldSetElement {
  const components = project.design.components;
  const actuators = components.filter((part) => isNetworkActuatorType(part.typeId));
  const grouped = supplyGroups.length > 0;
  const storage = !grouped && !actuators.length && components.some((part) => part.typeId === 'accumulator');
  const valves = valveContext(components);
  const container = document.createElement('fieldset');
  container.dataset.dutyPhase = String(phaseNumber);
  container.className = 'calculation-phase';
  container.innerHTML =
    `<legend>工况 ${phaseNumber}</legend>` +
    '<div class="calculation-phase-heading">' +
    `<label>工况名称<input data-duty-name value="工况 ${phaseNumber}" maxlength="80"></label>` +
    '<label class="phase-included"><input type="checkbox" data-duty-included checked>纳入本次计算</label>' +
    '<button type="button" data-remove-phase>删除工况</button></div>' +
    '<p class="muted">同一工况内的勾选动作同时发生。先后动作请分到不同工况。</p>' +
    valveControls(components, valves) +
    actuators
      .map((part) => {
        const checked =
          actuators.length === 1 ||
          (grouped && (part.typeId === 'cylinder' || (combinedMode && part.definition.id === 'teaching:motor')));
        return actuatorControls(part, checked, combinedMode, valves);
      })
      .join('');
  const heading = container.querySelector('.calculation-phase-heading');
  if (!heading) throw new Error('Missing calculation phase heading');
  if (
    boundaryMode &&
    !actuators.length &&
    !storage &&
    components.some((part) => part.typeId === 'pressure-intensifier')
  )
    addResetStudy(heading);
  addDrainMeasurement(heading, components);
  addDutyStudyControls(container, heading, project, grouped);
  bindShutoffFields(container);
  addDutySourceControls(heading, project, actuators, { storage, grouped, combinedMode, boundaryMode });
  addDutyFlowControls(heading, project, actuators, supplyGroups, combinedMode);
  return container;
}
