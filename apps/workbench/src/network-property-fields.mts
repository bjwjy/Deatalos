import {
  networkCreationDefinitions,
  networkDefinition,
  parameterDisplayName,
  type NetworkComponent,
  type NetworkProject,
} from '@hyd/domain';
import { engineeringInputRangeError, engineeringInputValue } from './network-engineering-inputs.mjs';

type Field = HTMLInputElement | HTMLSelectElement;

export function pumpReliefDefinition(id: string) {
  return networkCreationDefinitions.find(
    (definition) => definition.id === id && definition.typeId === 'pump' && definition.groups.relief,
  );
}
export function readComponentPropertyFields(
  root: HTMLElement,
  component: NetworkComponent,
  componentIndex: number,
  conditions: NetworkProject['design']['initialConditions'],
) {
  const componentPath = `/design/components/${componentIndex}`;
  const initialIndex = conditions.findIndex((initial) => initial.componentId === component.id);
  function invalid(input: Field, message: string, code = 'PARAMETER_INVALID') {
    const field = input.dataset;
    let path: string;
    if (field.initial) path = `/design/initialConditions/${initialIndex}/${field.initial}`;
    else if (field.absoluteReference !== undefined) path = '/design/pressureReference/absoluteReferencePa';
    else if (field.controlLow !== undefined || field.controlHigh !== undefined) {
      const control =
        component.typeId === 'adjustable-pressure-switch' ? 'pressureSwitchOutput' : 'externalMotorControl';
      path = `${componentPath}/${control}/${field.controlLow !== undefined ? 'lowPa' : 'highPa'}`;
    } else if (field.cylinderDiameter) {
      const area = field.cylinderDiameter === 'bore' ? 'capAreaM2' : 'rodSideAreaM2';
      path = `${componentPath}/parameters/geometry/${area}`;
    } else {
      const parameter = field.param?.replace('.', '/') ?? `relief/${field.relief}`;
      path = `${componentPath}/parameters/${parameter}`;
    }
    return { ok: false as const, input, diagnostic: { code, componentId: component.id, field: path, message } };
  }
  const params: Record<string, Record<string, number>> = Object.fromEntries(
    Object.keys(component.parameters).map((group) => [group, { ...component.parameters[group] }]),
  );
  const numericInputs = root.querySelectorAll<HTMLInputElement>(
    'input[type=number]:is([data-param],[data-initial],[data-relief],[data-control-low],[data-control-high],[data-absolute-reference]):enabled',
  );
  const definition = networkDefinition(component.definition.id, component.definition.version)!;
  for (const input of numericInputs) {
    const [group, key] = input.dataset.param?.split('.') ?? ['relief', input.dataset.relief];
    const specs = input.dataset.relief
      ? (definition.groups.relief ?? pumpReliefDefinition(definition.id)?.groups.relief)
      : group && key
        ? definition.groups[group]
        : undefined;
    const spec = specs?.find((item) => item.key === key);
    const name = input.getAttribute('aria-label') ?? parameterDisplayName(key ?? input.dataset.initial ?? '');
    const problem =
      input.validity.badInput || input.hasAttribute('data-incomplete-number')
        ? name + '需要输入完整的数值。'
        : spec && input.value !== ''
          ? engineeringInputRangeError(input, name, spec.minimum, spec.maximum)
          : undefined;
    if (problem) {
      return invalid(input, problem);
    }
  }
  const invalidDiameter = root.querySelector<HTMLInputElement>('[data-cylinder-diameter]:invalid');
  if (invalidDiameter) {
    return invalid(invalidDiameter, invalidDiameter.validationMessage);
  }
  for (const input of root.querySelectorAll<Field>('[data-param]:enabled')) {
    const [group, key] = input.dataset.param!.split('.');
    const value =
      input instanceof HTMLInputElement && input.type === 'checkbox'
        ? Number(input.checked)
        : input.value === ''
          ? NaN
          : Number(input.value);
    const groupParams = params[group!];
    if (!Number.isFinite(value) || !groupParams) {
      return invalid(input, parameterDisplayName(key!) + '必须为有限数值。');
    }
    groupParams[key!] =
      input instanceof HTMLInputElement && input.type === 'number' ? engineeringInputValue(input) : value;
  }
  const initials: unknown[] = [...conditions];
  const initial = conditions[initialIndex];
  if (initial) {
    const next: Record<string, unknown> = { ...initial };
    for (const input of root.querySelectorAll<Field>('[data-initial]')) {
      const key = input.dataset.initial!;
      next[key] =
        input instanceof HTMLSelectElement && component.typeId === 'manual-shutoff' && key === 'openingAreaM2'
          ? input.value === 'closed'
            ? 0
            : input.value === 'open'
              ? params.hydraulic?.maximumAreaM2
              : null
          : input.value === ''
            ? null
            : input instanceof HTMLSelectElement
              ? input.value
              : engineeringInputValue(input);
      if (typeof next[key] === 'number' && !Number.isFinite(next[key])) {
        return invalid(input, '初始条件须为有限数值或明确留空。', 'INITIAL_CONDITION_INVALID');
      }
    }
    initials[initialIndex] = next;
  }
  return { ok: true as const, parameters: params, initialConditions: initials };
}
