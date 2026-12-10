import { toSI } from '@hyd/domain';
import { serviceStudies } from '@hyd/engineering';
import { readCalculationNumber, type FormIssue } from './network-calculation-form.mjs';
import {
  flowFields,
  loadFields,
  pumpControlField,
  resetFields,
  serviceFieldKey,
  storageFields,
  storageOilVolumeM3,
  thermalFields,
  transientFields,
  type StudyNumber,
  selectedDutyOption,
  splitEnabled,
  studyControls,
  type OrdinaryDutyStudyModes,
} from './network-duty-study-fields.mjs';

function hasValue(phase: Element, key: string): boolean {
  const field = phase.querySelector<HTMLInputElement>(`[data-duty-field="${key}"]`);
  return !!(field?.value || field?.validity.badInput);
}

export function readServiceInput(
  phase: Element,
  mode: keyof typeof serviceStudies,
  title: string,
  issues: FormIssue[],
) {
  const values: Record<string, number> = {};
  for (const field of serviceStudies[mode].fields) {
    const key = serviceFieldKey(field.key);
    if (!hasValue(phase, key)) continue;
    const value = readCalculationNumber(phase, key, title, issues);
    if (value !== null) values[field.key] = value * field.scale;
  }
  return { mode, target: selectedDutyOption(phase, studyControls.serviceTarget.selector), values };
}

type NumberReader = (key: string) => number | null;

interface PhaseReader {
  readonly phase: HTMLElement;
  readonly title: string;
  readonly issues: FormIssue[];
  readonly read: NumberReader;
}

function readScaled(field: StudyNumber, read: NumberReader): number | null {
  const value = read(field.key);
  return value === null ? null : value * field.scale;
}

function readOptional(field: StudyNumber, { phase, read }: PhaseReader): number | undefined {
  return hasValue(phase, field.key) ? (readScaled(field, read) ?? undefined) : undefined;
}

function readOptionalValues(fields: readonly StudyNumber[], reader: PhaseReader) {
  const values: Record<string, number> = {};
  for (const field of fields) {
    const value = readOptional(field, reader);
    if (value !== undefined) values[field.key] = value;
  }
  return values;
}

function readStorageVolumes({ phase, read }: PhaseReader) {
  const hasOil = !!phase.querySelector(`[data-duty-field="${storageFields.oil.key}"]`);
  const transfer = phase.querySelector(studyControls.transfer.selector + ':checked');
  const oil = hasOil ? storageOilVolumeM3(read(storageFields.oil.key)) : undefined;
  const target = transfer ? storageOilVolumeM3(read(storageFields.targetOil.key)) : undefined;
  return {
    ...(oil === undefined ? {} : { accumulatorOilVolumeM3: oil }),
    ...(target === undefined ? {} : { accumulatorTargetOilVolumeM3: target }),
  };
}

function readLoadConditions(reader: PhaseReader, mode: string) {
  const drain = readOptional(loadFields.drain, reader);
  const minimum = mode === 'suction' ? readOptional(loadFields.minimumInlet, reader) : undefined;
  return {
    ...(mode ? { loadStudy: mode } : {}),
    ...(minimum === undefined ? {} : { minimumInletPa: minimum }),
    ...(drain === undefined ? {} : { drainLeakM3PerS: drain }),
  };
}

function requirePhaseAction({ phase, title, issues }: PhaseReader, activeCount: number, allowsNoAction: boolean) {
  if (activeCount || allowsNoAction) return;
  const target = phase.querySelector<HTMLElement>('[data-duty-active]') ?? phase;
  issues.push({ control: target, missing: true, message: title + '：请勾选至少一个参与动作。' });
}

function readDividerEnd({ phase, read }: PhaseReader) {
  const componentId = selectedDutyOption(phase, studyControls.dividerEnd.selector);
  return componentId ? { dividerEnd: { componentId, pressurePa: readScaled(flowFields.endPressure, read) } } : {};
}

function readPumpControl(phase: Element, modes: OrdinaryDutyStudyModes, read: NumberReader) {
  const margin = modes.loadSense ? read(pumpControlField.margin) : undefined;
  const previousSwitch = selectedDutyOption(phase, studyControls.previousSwitch.selector);
  const cutoff = modes.pressure ? read(pumpControlField.cutoff) : null;
  const band = modes.pressure ? read(pumpControlField.band) : null;
  const command =
    !modes.loadSense && !modes.pressure && hasValue(phase, pumpControlField.command)
      ? read(pumpControlField.command)
      : undefined;
  return {
    ...(modes.loadSense ? { loadSenseMarginPa: margin == null ? null : toSI('pressure', margin) } : {}),
    ...(previousSwitch ? { switchPrevious: previousSwitch } : {}),
    ...(command === undefined ? {} : { pumpCommandPercent: command }),
    ...(modes.pressure
      ? {
          pumpPressureControl: {
            cutoffDifferentialPa: cutoff === null ? null : toSI('pressure', cutoff),
            bandPa: band === null ? null : toSI('pressure', band),
          },
        }
      : {}),
  };
}

function readFilterBypass(control: HTMLInputElement, split: boolean, { title, issues, read }: PhaseReader) {
  if (!split) issues.push({ control, message: title + '：滤芯内置旁通须启用两缸实际分流。' });
  return {
    componentId: control.getAttribute(studyControls.bypass.attribute) ?? undefined,
    ratedDropPa: readScaled(flowFields.ratedDrop, read),
    crackingPressurePa: readScaled(flowFields.cracking, read),
    effectiveAreaM2: readScaled(flowFields.area, read),
  };
}

const transientNumbers = [transientFields.observation, ...transientFields.switching, ...transientFields.pump];

function readExperimentConditions(reader: PhaseReader, transient: boolean, reset: boolean) {
  const thermal = !!reader.phase.querySelector(studyControls.thermal.selector + ':checked');
  return {
    ...(transient ? { transient: readOptionalValues(transientNumbers, reader) } : {}),
    ...(reset ? { resetStudy: readOptionalValues(resetFields, reader) } : {}),
    ...(thermal ? { cycleThermal: readOptionalValues(thermalFields, reader) } : {}),
  };
}

export function readPhaseConditions(
  phase: HTMLElement,
  title: string,
  modes: OrdinaryDutyStudyModes,
  activeCount: number,
  grouped: boolean,
  issues: FormIssue[],
) {
  const reader: PhaseReader = {
    phase,
    title,
    issues,
    read: (key) => readCalculationNumber(phase, key, title, issues),
  };
  const storage = readStorageVolumes(reader);
  const load = readLoadConditions(reader, modes.load);
  const reset = !!phase.querySelector(studyControls.reset.selector);
  // Keep first-error focus in the displayed form's established validation order.
  requirePhaseAction(
    reader,
    activeCount,
    'accumulatorOilVolumeM3' in storage || reset || modes.transient || modes.load === 'suction',
  );
  const divider = readDividerEnd(reader);
  const pump = readPumpControl(phase, modes, reader.read);
  const split = !modes.transient && (grouped ? activeCount > 1 : splitEnabled(phase));
  const bypass = modes.bypass ? readFilterBypass(modes.bypass, split, reader) : undefined;
  return {
    ...load,
    ...(modes.pumpStorage ? { pumpStorage: true } : {}),
    ...readExperimentConditions(reader, modes.transient, reset),
    ...storage,
    ...pump,
    ...(split ? { flowSplit: true } : {}),
    ...(bypass ? { filterBypass: bypass } : {}),
    ...divider,
  };
}
