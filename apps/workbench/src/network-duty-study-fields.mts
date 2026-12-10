import { serviceMode } from '@hyd/engineering';
import { calculationNumber } from './network-calculation-form.mjs';

/** Keep saved/tested DOM attributes stable across field creation, request reading and report selection. */
function marker(attribute: string) {
  return { attribute, selector: `[${attribute}]` };
}

export const studyControls = {
  pressure: marker('data-pump-pressure-control'),
  bypass: marker('data-duty-filter-bypass'),
  service: marker('data-service'),
  transient: marker('data-transient'),
  load: marker('data-load-study'),
  loadSense: marker('data-load-sense'),
  pumpStorage: marker('data-pump-storage'),
  transfer: marker('data-accumulator-transfer'),
  thermal: marker('data-cycle-thermal'),
  reset: marker('data-reset-study'),
  previousSwitch: marker('data-switch-previous'),
  serviceTarget: marker('data-service-target'),
  dividerEnd: marker('data-divider-end'),
  split: marker('data-duty-flow-split'),
};

export const pumpControlField = {
  command: 'pumpCommand',
  cutoff: 'pumpCutoff',
  band: 'pumpPressureBand',
  margin: 'loadMargin',
} as const;

export function serviceFieldKey(key: string): string {
  return 'svc-' + key;
}

/** Display units and factors apply to the engineering value returned by readCalculationNumber. */
function studyNumber(key: string, label: string, unit: string, min: number, max?: number, scale = 1) {
  return { key, label, unit, min, max, scale };
}

export type StudyNumber = ReturnType<typeof studyNumber>;

export function studyNumberMarkup(field: Omit<StudyNumber, 'scale'> & { presence?: 'optional'; step?: 1 }): string {
  return calculationNumber(field.key, field.label, field.unit, field.min, field.max, field.presence, field.step);
}

function storageVolumeField(key: string, label: string) {
  return { key, label, unit: 'L', min: 0, max: 1000 };
}

export const storageFields = {
  oil: storageVolumeField('accumulatorOil', '蓄能器起始／指定油量'),
  targetOil: storageVolumeField('accumulatorTargetOil', '蓄能器目标油量'),
};

// Keep the original litres-to-cubic-metres division for both storage quantities.
export function storageOilVolumeM3(litres: number | null): number | null {
  return litres === null ? null : litres / 1000;
}

export const thermalFields = [
  studyNumber('capacity', '等效热容', 'J/K', Number.MIN_VALUE),
  studyNumber('conductance', '对环境散热系数', 'W/K', 0),
  studyNumber('ambient', '环境温度', '°C', -273, 2000),
  studyNumber('initial', '初始温度', '°C', -273, 2000),
  { ...studyNumber('cycles', '完整循环次数', '次', 1, 1e9), step: 1 as const },
];

export const resetFields = [
  studyNumber('sweptM3', '剩余扫掠容积', 'L', 0, 1000, 0.001),
  studyNumber('flowM3PerS', '同条件平均净复位流量', 'L/min', 0, 60000, 1 / 60000),
  studyNumber('backPa', '测定流量时的 R 口背压', 'MPa', 0, 70, 1e6),
];

export const transientFields = {
  observation: studyNumber('windowS', '观测时长', 's', 0.0001, 5),
  switching: [studyNumber('switchAtS', '切换开始', 's', 0, 5), studyNumber('rampS', '线性过渡时长', 's', 0, 5)],
  pump: [
    studyNumber('cutoffPa', '截压压差', 'MPa', 0.000001, 70, 1e6),
    studyNumber('bandPa', '调节带宽', 'MPa', 0.000001, 70, 1e6),
    studyNumber('responseS', '排量响应时间常数', 's', 0.00001, 5),
    studyNumber('finalAreaM2', '最终负载节流面积', 'mm²', 0, 1e6, 1e-6),
  ],
};

export const loadFields = {
  drain: {
    ...studyNumber('drainLeak', 'P→Y 实测净泄流（按工况，留空沿用零流取压模型）', 'L/min', 0, 60000, 1 / 60000),
    presence: 'optional',
  },
  minimumInlet: {
    ...studyNumber('minimumInlet', '厂家最低入口绝压（留空标待核）', 'kPa', Number.MIN_VALUE, 70000, 1000),
    presence: 'optional',
  },
} as const;

export const flowFields = {
  ratedDrop: studyNumber('filterRatedDrop', '工况滤芯额定压降', 'kPa', Number.MIN_VALUE, 70000, 1000),
  cracking: studyNumber('filterCracking', '内置旁通开启压差', 'kPa', 0, 70000, 1000),
  area: studyNumber('filterBypassArea', '内置旁通有效面积', 'mm²', 1e-6, 1e6, 1e-6),
  endPressure: studyNumber('dividerEndPressure', '停缸无杆腔压力', 'MPa', 0, 70, 1e6),
};

export function readDutyStudyModes(phase: Element) {
  const checked = (selector: string) => phase.querySelector<HTMLInputElement>(selector + ':checked');
  const selected = (selector: string) => phase.querySelector<HTMLSelectElement>(selector)?.value ?? '';
  const service = selected(studyControls.service.selector);
  if (serviceMode(service)) return { kind: 'service' as const, service };
  return {
    kind: 'ordinary' as const,
    pressure: !!checked(studyControls.pressure.selector),
    bypass: checked(studyControls.bypass.selector),
    transient: !!checked(studyControls.transient.selector),
    load: selected(studyControls.load.selector),
    loadSense: !!checked(studyControls.loadSense.selector),
    pumpStorage: !!phase.querySelector(studyControls.pumpStorage.selector),
  };
}

export type DutyStudyModes = ReturnType<typeof readDutyStudyModes>;
export type OrdinaryDutyStudyModes = Extract<DutyStudyModes, { kind: 'ordinary' }>;

export function selectedDutyOption(scope: Element, query: string): string {
  const value = scope.querySelector(query);
  return value instanceof HTMLSelectElement ? value.value : '';
}

export function splitEnabled(phase: Element): boolean {
  return (
    phase.querySelector<HTMLInputElement>(studyControls.split.selector)?.checked === true &&
    phase.querySelectorAll('[data-duty-active]:checked').length === phase.querySelectorAll('[data-duty-active]').length
  );
}
