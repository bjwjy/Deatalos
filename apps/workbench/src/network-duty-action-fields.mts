import { toSI, type NetworkComponent } from '@hyd/domain';
import type { DutyAction } from '@hyd/engineering';
import { readCalculationNumber, type FormIssue } from './network-calculation-form.mjs';

export const actionField = {
  position: 'position',
  rotaryAngle: 'rotaryAngle',
  motorSetting: 'motorSetting',
  shutoffArea: 'shutoffArea',
  speed: 'speed',
  load: 'load',
  loss: 'loss',
  returnPressure: 'return',
  mechanicalEfficiency: 'etaM',
  volumetricEfficiency: 'etaV',
} as const;

type MotorKind = NonNullable<DutyAction['motorSetting']>['kind'];

const pressure = { unit: 'MPa', maximum: 70, quantity: 'pressure' } as const;
const motorFields = {
  pilot: { label: 'X 口工况先导压力', ...pressure },
  differential: { label: 'A/B 工况压差', ...pressure },
  voltage: { label: 'U 口工况给定电压', unit: 'V', maximum: 10, quantity: 'voltage' },
  command: { label: '工况马达排量指令（留空用保存排量）', unit: '%', maximum: 100, quantity: 'percent' },
} as const satisfies Record<
  MotorKind,
  { label: string; unit: string; maximum: number; quantity: 'pressure' | 'voltage' | 'percent' }
>;

export function motorDutyInput(component: NetworkComponent) {
  if (component.definition.id !== 'teaching:variable-motor') return undefined;
  const control = component.externalMotorControl?.kind;
  const kind =
    control === 'pressure'
      ? 'pilot'
      : control === 'voltage'
        ? 'voltage'
        : component.motorDisplacementCurve?.enabled
          ? 'differential'
          : 'command';
  return {
    kind,
    ...motorFields[kind],
    requirement: kind === 'command' ? ('optional' as const) : ('required' as const),
  };
}

export function readActionMotorSetting(
  scope: Element,
  component: NetworkComponent | undefined,
  title: string,
  issues: FormIssue[],
) {
  const motor = component && motorDutyInput(component);
  if (!motor) return undefined;
  const input = scope.querySelector<HTMLInputElement>(`[data-duty-field="${actionField.motorSetting}"]`);
  if (motor.requirement === 'optional' && !input?.value && !input?.validity.badInput) return undefined;
  const value = readCalculationNumber(scope, actionField.motorSetting, title, issues);
  return { kind: motor.kind, value: value !== null && motor.quantity === 'pressure' ? toSI('pressure', value) : value };
}
