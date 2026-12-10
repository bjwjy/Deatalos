import { fromSI, isLinearActuatorType, type NetworkProject, type Quantity } from '@hyd/domain';
import { networkDutyAutomaticDefaults, type DutyAutomaticNumber, type DutySupplyGroup } from '@hyd/engineering';
import { pumpSpeedSeed, seedCalculationInput, sourcePressureSeed } from './network-calculation-form.mjs';
import { actionField } from './network-duty-action-fields.mjs';
import type { DutyForm } from './network-duty-form.mjs';

interface SupplyContext {
  project: NetworkProject;
  groups: readonly DutySupplyGroup[];
  combined: boolean;
}

function fill(scope: Element, key: string, value: DutyAutomaticNumber, quantity: Quantity): void {
  const input = scope.querySelector(`[data-duty-field="${key}"]`);
  if (!(input instanceof HTMLInputElement)) throw new Error('Automatic calculation field missing: ' + key);
  seedCalculationInput(
    input,
    value.kind === 'unavailable' ? undefined : fromSI(quantity, value.value),
    value.source,
    value.kind === 'project' ? 'automatic-project' : 'automatic-assumption',
  );
}

export function createDutyDefaults(form: DutyForm, current: () => SupplyContext) {
  const { root, el, pumpFieldsFor } = form;
  const automatic = el('Automatic');
  const pump = el('Pump');
  const pumpFields = el('PumpFields');
  const enabled = () => automatic instanceof HTMLInputElement && automatic.checked;
  const pumpId = () => (pump instanceof HTMLSelectElement ? pump.value : '');

  function seed(): void {
    if (!enabled()) return;
    const { project, groups, combined } = current();
    const contexts = groups.length
      ? groups.flatMap((group) => {
          const fields = pumpFieldsFor(group.pump.id);
          if (!fields) return [];
          if (combined) return [{ document: project, pumpId: group.pump.id, fields }];
          return group.result.kind === 'ready'
            ? [{ document: group.result.project, pumpId: group.pump.id, fields }]
            : [];
        })
      : [{ document: project, pumpId: pumpId(), fields: pumpFields }];
    for (const context of contexts) {
      const defaults = networkDutyAutomaticDefaults(context.document, context.pumpId);
      fill(context.fields, 'rpm', defaults.global.angularSpeedRadPerS, 'angularSpeed');
      fill(context.fields, 'etaV', defaults.global.pumpVolumetricEfficiency, 'ratio');
      fill(context.fields, 'etaTotal', defaults.global.totalEfficiency, 'ratio');
      fill(context.fields, 'limit', defaults.global.pressureLimitPa, 'pressure');
      for (const action of root.querySelectorAll<HTMLElement>('[data-duty-action]')) {
        const preset = defaults.actions.find((entry) => entry.componentId === action.dataset.dutyAction);
        if (!preset) continue;
        const component = context.document.design.components.find((c) => c.id === preset.componentId);
        const linear = component !== undefined && isLinearActuatorType(component.typeId);
        fill(action, actionField.speed, preset.speed, linear ? 'linearSpeed' : 'angularSpeed');
        fill(action, actionField.load, preset.resistingLoad, linear ? 'force' : 'torque');
        fill(action, actionField.loss, preset.supplyLossPa, 'pressure');
        fill(action, actionField.returnPressure, preset.returnPressurePa, 'pressure');
        fill(action, actionField.mechanicalEfficiency, preset.mechanicalEfficiency, 'ratio');
        fill(action, actionField.volumetricEfficiency, preset.volumetricEfficiency, 'ratio');
      }
    }
  }
  function seedPump(): void {
    const { project, groups } = current();
    if (groups.length) {
      for (const { pump } of groups) {
        const input = pumpFieldsFor(pump.id)?.querySelector('[data-duty-field="rpm"]');
        if (input instanceof HTMLInputElement)
          seedCalculationInput(input, pumpSpeedSeed(project, pump.id), '本组泵的保存转速');
      }
      return;
    }
    const rpm = pumpFields.querySelector('[data-duty-field="rpm"]');
    if (rpm instanceof HTMLInputElement)
      seedCalculationInput(rpm, pumpSpeedSeed(project, pumpId()), '所选泵的保存转速');
  }
  function seedSavedSupply(): void {
    seedPump();
    const boundary = sourcePressureSeed(current().project);
    const limit = pumpFields.querySelector('[data-duty-field="limit"]');
    if (limit instanceof HTMLInputElement) seedCalculationInput(limit, boundary.value, boundary.source);
  }
  function changed(target: EventTarget | null): void {
    if (target === automatic && !enabled()) {
      for (const input of root.querySelectorAll<HTMLInputElement>('[data-duty-field][data-automatic="true"]')) {
        input.value = '';
        delete input.dataset.automatic;
        delete input.dataset.source;
        const note = input.closest('label')?.querySelector('[data-field-source]');
        if (note) note.textContent = '自动配置已关闭，请填写';
      }
      seedSavedSupply();
    }
    if (target === pump) {
      const rpm = pumpFields.querySelector('[data-duty-field="rpm"]');
      if (rpm instanceof HTMLInputElement) delete rpm.dataset.edited;
      seedPump();
    }
    seed();
  }
  function restore(): void {
    if (automatic instanceof HTMLInputElement) automatic.checked = true;
    for (const input of root.querySelectorAll<HTMLInputElement>('[data-duty-field]')) delete input.dataset.edited;
    seed();
  }
  return { enabled, seed, seedSavedSupply, changed, restore };
}
