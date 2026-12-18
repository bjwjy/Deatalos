/** Offline calculator inputs in the displayed engineering units. A separate draft belongs to each mode and actuator. */
export const estimateActuators = {
  cylinder: '双作用液压缸',
  'cushioned-cylinder': '可调缓冲单杆缸',
  'cushioned-double-rod-cylinder': '可调缓冲双出杆缸',
  'single-acting-cylinder': '弹簧复位缸',
  motor: '定量液压马达',
  'variable-motor': '变量液压马达',
  'limited-rotary-actuator': '有限角度摆动执行器',
} as const;
export type EstimateActuator = keyof typeof estimateActuators;
export type EstimateMode = 'size' | 'duty';
export const isBuffered = (kind: EstimateActuator) =>
  kind === 'cushioned-cylinder' || kind === 'cushioned-double-rod-cylinder';
export const isDoubleActing = (kind: EstimateActuator) => kind === 'cylinder' || isBuffered(kind);
export const isContinuousMotor = (kind: EstimateActuator) => kind === 'motor' || kind === 'variable-motor';
export type EstimateDraft = {
  reverse: boolean;
  timed: boolean;
  values: Partial<Record<EstimateField, string>>;
};
type FieldRule = readonly [label: string, unit: string, initial: number, min?: number, max?: number];
// With no explicit minimum a field must be strictly positive.
export const estimateFields = {
  force: ['伸出负载', 'kN', 15, 0],
  pull: ['缩回负载', 'kN', 8, 0],
  speed: ['伸出速度', 'mm/s', 80],
  backSpeed: ['缩回速度', 'mm/s', 100],
  travel: ['行程', 'mm', 100],
  ratio: ['杆径 / 缸径', '', 0.6, 0.01, 0.99],
  pressure: ['可用压差', 'MPa', 10],
  mechanical: ['机械效率', '', 0.9, 0.01, 1],
  volumetric: ['容积效率', '', 0.95, 0.01, 1],
  bore: ['缸径', 'mm', 50],
  rod: ['杆径', 'mm', 30],
  torque: ['负载转矩', 'N·m', 120, 0],
  rpm: ['目标转速', 'r/min', 150],
  displacement: ['每转排量', 'cm³/rev', 100],
  arc: ['工作摆角', '°', 90, 0.01, 360],
  omega: ['平均角速度', '°/s', 45],
  time: ['动作时间', 's', 2],
  sweep: ['每弧度排量', 'cm³/rad', 15],
  preload: ['缩回端弹簧力（预紧力）', 'N', 200, 0],
  fullForce: ['伸出端弹簧力', 'N', 700],
  stiffness: ['弹簧刚度', 'N/mm', 5],
  resistance: ['回程总阻力（含背压折算）', 'N', 150, 0],
  extendLength: ['伸出端缓冲长度', 'mm', 15, 0, 1000],
  retractLength: ['缩回端缓冲长度', 'mm', 15, 0, 1000],
  extendOpening: ['伸出端最小开口', 'mm²', 2, 0.01, 100],
  retractOpening: ['缩回端最小开口', 'mm²', 2, 0.01, 100],
  coefficient: ['缓冲孔流量系数', '', 0.67, 0.1, 1],
  density: ['油液密度', 'kg/m³', 870],
  fraction: ['工作排量 / 最大排量', '%', 80, 0.01, 100],
  maximum: ['最大排量', 'cm³/rev', 125],
} as const satisfies Record<string, FieldRule>;
export type EstimateField = keyof typeof estimateFields;
export function estimateRule(key: EstimateField): FieldRule {
  return estimateFields[key];
}
export function estimateGroups(
  mode: EstimateMode,
  kind: EstimateActuator,
  draft: EstimateDraft,
): { basic: EstimateField[]; advanced: EstimateField[] } {
  const size = mode === 'size';
  if (isDoubleActing(kind)) {
    const reverse = !size && draft.reverse;
    const basic: EstimateField[] = reverse ? ['pull', 'backSpeed', 'travel'] : ['force', 'speed', 'travel'];
    const advanced: EstimateField[] = size
      ? ['pull', 'backSpeed', 'pressure', 'ratio', 'mechanical']
      : ['bore', 'rod', 'mechanical'];
    if (isBuffered(kind))
      advanced.push('extendLength', 'retractLength', 'extendOpening', 'retractOpening', 'coefficient', 'density');
    return { basic, advanced };
  }
  if (kind === 'single-acting-cylinder') {
    if (!size && draft.reverse) return { basic: ['resistance', 'travel'], advanced: ['preload', 'stiffness'] };
    return {
      basic: ['force', 'speed', 'travel'],
      advanced: size
        ? ['pressure', 'preload', 'fullForce', 'resistance', 'mechanical']
        : ['bore', 'preload', 'stiffness', 'mechanical'],
    };
  }
  const rotary = kind === 'limited-rotary-actuator',
    variable = kind === 'variable-motor';
  const advanced: EstimateField[] = [
    size ? 'pressure' : rotary ? 'sweep' : variable ? 'maximum' : 'displacement',
    'mechanical',
    'volumetric',
  ];
  if (variable) advanced.push('fraction');
  return { basic: rotary ? ['torque', draft.timed ? 'time' : 'omega', 'arc'] : ['torque', 'rpm'], advanced };
}
