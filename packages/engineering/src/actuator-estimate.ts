import {
  estimateFields,
  estimateRule,
  estimateGroups,
  isBuffered,
  isDoubleActing,
  type EstimateActuator,
  type EstimateDraft,
  type EstimateField,
  type EstimateMode,
} from './actuator-estimate-input.js';

type Values = Record<EstimateField, number>;
type Reading = { label: string; value: number; unit: string };
type Issue = { field: EstimateField; message: string };
type Result = {
  main: Reading;
  readings: Reading[];
  set: Partial<Record<EstimateField, number>>;
  note: string;
  warning?: string;
};
const reading = (label: string, value: number, unit: string): Reading => ({ label, value, unit });
const area = (diameter: number) => (Math.PI * diameter ** 2) / 4;
const boreFor = (areaMm2: number) => Math.ceil(Math.sqrt((4 * areaMm2) / Math.PI));
const flow = (areaMm2: number, speedMmS: number) => areaMm2 * speedMmS * 0.00006;
function supply(pressure: number, litres: number, buffered = false): Result {
  return {
    main: reading(buffered ? '非缓冲段所需压差' : '所需有效压差', pressure, 'MPa'),
    readings: [reading('所需供油流量', litres, 'L/min'), reading('液压输入功率', (pressure * litres) / 60, 'kW')],
    set: {},
    note: '',
  };
}

function linear(size: boolean, kind: EstimateActuator, reverse: boolean, x: Values): Result {
  const doubleRod = kind === 'cushioned-double-rod-cylinder',
    annularFraction = 1 - x.ratio ** 2;
  const designLoad = Math.max(x.force / (doubleRod ? annularFraction : 1), x.pull / annularFraction);
  const bore = size ? boreFor((designLoad * 1000) / (x.pressure * x.mechanical)) : x.bore;
  const rod = size ? bore * x.ratio : x.rod;
  const annulus = area(bore) - area(rod),
    front = doubleRod ? annulus : area(bore);
  const speed = reverse ? x.backSpeed : x.speed,
    activeArea = reverse ? annulus : front;
  const result: Result = size
    ? {
        main: reading('初选缸径', bore, 'mm'),
        set: { bore, rod },
        note: '',
        readings: [
          reading('估算杆径', rod, 'mm'),
          reading('伸出所需流量', flow(front, x.speed), 'L/min'),
          reading('缩回所需流量', flow(annulus, x.backSpeed), 'L/min'),
        ],
      }
    : supply(
        ((reverse ? x.pull : x.force) * 1000) / (x.mechanical * activeArea),
        flow(activeArea, speed),
        isBuffered(kind),
      );
  if (!size) result.readings.push(reading('动作时间', x.travel / speed, 's'));
  result.note =
    (doubleRod ? '按两根等径杆计算，两个方向均取环形面积。' : '伸出取活塞面积，缩回取环形面积。') +
    '按有效面积、负载及机械效率计算所需压差，流量按有效面积乘速度计算。';
  if (isBuffered(kind)) {
    const drop = (length: number, opening: number, outlet: number, velocity: number) =>
      length === 0 ? 0 : ((x.density / 2) * ((outlet * velocity) / 1000 / (x.coefficient * opening)) ** 2) / 1e6;
    if (size || !reverse)
      result.readings.push(
        reading('伸出端缓冲孔估算压降', drop(x.extendLength, x.extendOpening, annulus, x.speed), 'MPa'),
      );
    if (size || reverse)
      result.readings.push(
        reading('缩回端缓冲孔估算压降', drop(x.retractLength, x.retractOpening, front, x.backSpeed), 'MPa'),
      );
    result.note +=
      ' 缸径及供油需求按非缓冲段估算。缓冲孔压降使用排油侧面积、输入速度与端部最小开口。该端长度为零时停用缓冲。';
  }
  return result;
}

function spring(size: boolean, reverse: boolean, x: Values): Result {
  const rate = size ? (x.fullForce - x.preload) / x.travel : x.stiffness,
    end = x.preload + rate * x.travel;
  const margin = x.preload - x.resistance;
  const note = '按线性弹簧计算。刚度为两端力之差除以行程，回程末端力裕量为预紧力扣除总阻力。';
  const warning = margin <= 0 ? { warning: '回程末端力裕量不足，不能保证完全复位。' } : {};
  if (!size && reverse)
    return {
      main: reading('回程末端力裕量', margin, 'N'),
      readings: [reading('回程起始力裕量', end - x.resistance, 'N')],
      set: {},
      note,
      ...warning,
    };
  const load = x.force * 1000 + end;
  const bore = size ? boreFor(load / (x.pressure * x.mechanical)) : x.bore;
  const litres = flow(area(bore), x.speed);
  if (size)
    return {
      main: reading('弹簧刚度', rate, 'N/mm'),
      readings: [
        reading('预紧力', x.preload, 'N'),
        reading('初选缸径', bore, 'mm'),
        reading('伸出供油流量', litres, 'L/min'),
        reading('回程末端力裕量', margin, 'N'),
      ],
      note,
      set: { bore, stiffness: rate },
      ...warning,
    };
  const result = supply(load / (area(bore) * x.mechanical), litres);
  result.readings.push(reading('伸出终点弹簧力', end, 'N'));
  result.note = note;
  return result;
}

function rotational(size: boolean, kind: EstimateActuator, timed: boolean, x: Values): Result {
  const rotary = kind === 'limited-rotary-actuator',
    variable = kind === 'variable-motor';
  const angle = (x.arc * Math.PI) / 180,
    omega = rotary ? (timed ? angle / x.time : (x.omega * Math.PI) / 180) : (x.rpm * Math.PI) / 30;
  const factor = rotary ? 1 : 2 * Math.PI,
    share = variable ? x.fraction / 100 : 1;
  const rating = size
    ? Math.ceil(((x.torque * factor) / (x.pressure * x.mechanical * share)) * 10) / 10
    : rotary
      ? x.sweep
      : variable
        ? x.maximum
        : x.displacement;
  const actual = rating * share,
    litres = ((actual / factor) * omega * 0.06) / x.volumetric;
  const result: Result = size
    ? {
        main: reading(
          rotary ? '初选每弧度排量' : variable ? '初选最大排量' : '初选每转排量',
          rating,
          rotary ? 'cm³/rad' : 'cm³/rev',
        ),
        readings: [reading('所需供油流量', litres, 'L/min')],
        set: { [rotary ? 'sweep' : variable ? 'maximum' : 'displacement']: rating },
        note: '',
      }
    : supply((x.torque * factor) / (actual * x.mechanical), litres);
  if (variable) result.readings.push(reading('当前工作排量', actual, 'cm³/rev'));
  if (rotary)
    result.readings.push(
      reading('单次摆动几何排油量', actual * angle, 'cm³'),
      reading('平均角速度', (omega * 180) / Math.PI, '°/s'),
      reading('动作时间', angle / omega, 's'),
    );
  else result.readings.push(reading('轴输出功率', (x.torque * omega) / 1000, 'kW'));
  result.note = '按匀速计算，输出转矩为压差、每弧度排量和机械效率的乘积。供油流量按工作排量、角速度与容积效率计算。';
  return result;
}

export function evaluateActuator(
  mode: EstimateMode,
  kind: EstimateActuator,
  draft: EstimateDraft,
): { ok: true; result: Result } | { ok: false; issues: Issue[] } {
  const groups = estimateGroups(mode, kind, draft),
    issues: Issue[] = [];
  const x = Object.fromEntries(Object.entries(estimateFields).map(([field, rule]) => [field, rule[2]])) as Values;
  for (const field of [...groups.basic, ...groups.advanced]) {
    const [label, , initial, min, max] = estimateRule(field),
      raw = draft.values[field] ?? String(initial),
      value = Number(raw);
    if (
      !raw.trim() ||
      !Number.isFinite(value) ||
      (min === undefined ? value <= 0 : value < min) ||
      (max !== undefined && value > max)
    ) {
      const range = max !== undefined ? `介于 ${min} 和 ${max} 之间` : min === undefined ? '大于零' : `不小于 ${min}`;
      issues.push({ field, message: `${label}需填写${range}的数值。` });
    }
    x[field] = value;
  }
  if (issues.length) return { ok: false, issues };
  const size = mode === 'size',
    cylinder = isDoubleActing(kind);
  if (cylinder && !size && x.rod >= x.bore) issues.push({ field: 'rod', message: '杆径必须小于缸径。' });
  if (cylinder && size && x.force === 0 && x.pull === 0)
    issues.push({ field: 'force', message: '伸出与缩回至少有一个负载须大于零。' });
  if (isBuffered(kind) && x.extendLength + x.retractLength > x.travel)
    issues.push({ field: 'extendLength', message: '两端缓冲长度之和不能超过行程。' });
  if (kind === 'single-acting-cylinder' && size && x.fullForce <= x.preload)
    issues.push({ field: 'fullForce', message: '伸出端弹簧力须大于预紧力。' });
  if (!cylinder && kind !== 'single-acting-cylinder' && size && x.torque === 0)
    issues.push({ field: 'torque', message: '按转矩初选时，负载转矩须大于零。' });
  if (issues.length) return { ok: false, issues };
  const result = cylinder
    ? linear(size, kind, draft.reverse, x)
    : kind === 'single-acting-cylinder'
      ? spring(size, draft.reverse, x)
      : rotational(size, kind, draft.timed, x);
  if (![result.main, ...result.readings].every((row) => Number.isFinite(row.value)))
    return { ok: false, issues: [{ field: groups.basic[0]!, message: '数值超出计算范围，请检查输入单位和数量级。' }] };
  return { ok: true, result };
}
