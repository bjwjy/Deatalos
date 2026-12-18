import { fromSI, isLinearActuatorType, toSI, type NetworkComponent, type NetworkProject } from '@hyd/domain';
import {
  dutyPumpEfficiencyDiagnostic,
  dutyTargetPumpDiagnostic,
  dutyValvePositionDiagnostic,
  incompleteDutyPhase,
  inferDutyValvePositions,
  parallelFlowTargets,
  parseNetworkDutyPhases,
  parseNetworkDutyRequest,
  sourceControlMode,
  type DutyPendingPhase,
  type DutyPhase,
  type DutySupplyGroup,
  type NetworkDutyRequest,
} from '@hyd/engineering';
import { readCalculationNumber, type FormIssue } from './network-calculation-form.mjs';

import { readDutyStudyModes, selectedDutyOption, type DutyStudyModes } from './network-duty-study-fields.mjs';
import { actionField, readActionMotorSetting } from './network-duty-action-fields.mjs';
import { readPhaseConditions, readServiceInput } from './network-duty-study-input.mjs';

interface DutyInputFields {
  readonly pump: HTMLSelectElement;
  readonly pumpFields: HTMLElement;
  readonly phases: HTMLElement;
  readonly automatic: boolean;
  readonly boundary: boolean;
}

type DutyInputResult =
  | { readonly kind: 'ready'; readonly request: NetworkDutyRequest }
  | { readonly kind: 'pending' }
  | { readonly kind: 'invalid'; readonly issues: readonly FormIssue[]; readonly messages: readonly string[] };

export function phaseActions(phase: HTMLElement): string[] {
  return [...phase.querySelectorAll<HTMLElement>('[data-duty-action]')].flatMap((action) =>
    action.dataset.dutyAction && action.querySelector<HTMLInputElement>('[data-duty-active]')?.checked
      ? [action.dataset.dutyAction]
      : [],
  );
}

export function includedDutyPhases(container: Element): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-duty-phase]')].filter((phase) =>
    phase.querySelector('[data-duty-included]:checked'),
  );
}

function trackDutyFields(automatic: boolean) {
  const issues: FormIssue[] = [];
  const selectionIssues: FormIssue[] = [];
  const automaticFields: string[] = [];
  const dutyControls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const missingValves: { control: HTMLSelectElement; message: string; missing: boolean }[] = [];
  const read = (scope: Element, key: string, context: string, path: string) => {
    const value = readCalculationNumber(scope, key, context, issues);
    const input = scope.querySelector(`[data-duty-field="${key}"]`);
    if (input instanceof HTMLInputElement) {
      dutyControls.set('/duty' + path, input);
      if (automatic && input.dataset.automatic === 'true') automaticFields.push(path);
    }
    return value;
  };
  return { issues, selectionIssues, automaticFields, dutyControls, missingValves, read };
}
type DutyFields = ReturnType<typeof trackDutyFields>;

function readSupply(
  project: NetworkProject,
  form: DutyInputFields,
  group: DutySupplyGroup | undefined,
  combined: boolean,
  skipPump: boolean,
  fields: DutyFields,
) {
  const { pump } = form;
  const { dutyControls, selectionIssues, issues, read } = fields;
  const groupPump = group?.pump.id;
  if (!combined && !groupPump) {
    dutyControls.set('/duty/pumpId', pump);
    const pumps = project.design.components.filter((part) => part.typeId === 'pump');
    if (!pump.value && pumps.length === 1)
      selectionIssues.push({ control: pump, missing: true, message: '请选择本次工况的目标泵。' });
    else if (!pump.value) issues.push({ control: pump, missing: true, message: '请选择明确的核算供油元件。' });
    else if (!skipPump && !sourceControlMode(project)) {
      const diagnostic = dutyTargetPumpDiagnostic(pumps, pump.value);
      if (diagnostic) selectionIssues.push({ control: pump, message: diagnostic.message });
    }
  }
  const rpm = skipPump ? null : read(form.pumpFields, 'rpm', '泵与供油', '/angularSpeedRadPerS'),
    etaV = skipPump ? null : read(form.pumpFields, 'etaV', '泵与供油', '/pumpVolumetricEfficiency'),
    etaTotal = skipPump ? null : read(form.pumpFields, 'etaTotal', '泵与供油', '/totalEfficiency'),
    limit = skipPump ? null : read(form.pumpFields, 'limit', '泵与供油', '/pressureLimitPa');
  const efficiencyError = dutyPumpEfficiencyDiagnostic(etaV, etaTotal);
  if (efficiencyError) {
    const control = dutyControls.get(efficiencyError.field);
    if (control) issues.push({ control, message: efficiencyError.message });
  }
  return {
    pumpId: groupPump ?? pump.value,
    ...(form.boundary ? { boundary: true } : {}),
    angularSpeedRadPerS: rpm === null ? null : toSI('angularSpeed', rpm),
    pumpVolumetricEfficiency: etaV,
    totalEfficiency: etaTotal,
    pressureLimitPa: limit === null ? null : toSI('pressure', limit),
  };
}

type Belongs = (componentId: string | undefined) => boolean;
function readValveCommands(
  phase: HTMLElement,
  title: string,
  index: number,
  components: ReadonlyMap<string, NetworkComponent>,
  belongs: Belongs,
  fields: DutyFields,
) {
  const { dutyControls, missingValves, selectionIssues } = fields;
  return [...phase.querySelectorAll<HTMLSelectElement>('[data-duty-valve]')]
    .filter((v) => belongs(v.dataset.dutyValve))
    .map((v, valveIndex) => {
      dutyControls.set(`/duty/phases/${index}/valves/${valveIndex}/positionId`, v);
      if (!v.value) {
        missingValves.push({
          control: v,
          missing: true,
          message: title + ' / ' + v.dataset.fieldLabel + '：请选择阀位。',
        });
      } else {
        const valve = components.get(v.dataset.dutyValve ?? '');
        const diagnostic = dutyValvePositionDiagnostic(valve, v.value, index, valveIndex);
        if (diagnostic) selectionIssues.push({ control: v, message: title + '：' + diagnostic.message });
      }
      return { componentId: v.dataset.dutyValve, positionId: v.value };
    });
}

function readShutoffs(phase: HTMLElement, title: string, belongs: Belongs, issues: FormIssue[]) {
  return [...phase.querySelectorAll<HTMLSelectElement>('[data-duty-shutoff]')]
    .filter((control) => control.value && belongs(control.dataset.dutyShutoff))
    .map((control) => {
      const setting = { componentId: control.dataset.dutyShutoff, state: control.value };
      const wrapper = control.closest('[data-duty-shutoff-setting]');
      if (control.value !== 'partial' || !wrapper) return setting;
      const area = readCalculationNumber(wrapper, actionField.shutoffArea, title, issues);
      return { ...setting, openingAreaM2: area === null ? null : area * 1e-6 };
    });
}

function readActions(
  active: readonly HTMLElement[],
  title: string,
  index: number,
  endCylinder: string | undefined,
  components: ReadonlyMap<string, NetworkComponent>,
  fields: DutyFields,
) {
  const { read, issues } = fields;
  return active.map((a, actionIndex) => {
    const componentId = a.dataset.dutyAction,
      c = components.get(componentId ?? ''),
      context = title + ' / ' + a.dataset.actionLabel;
    const path = `/phases/${index}/actions/${actionIndex}/`;
    const linear = c !== undefined && isLinearActuatorType(c.typeId);
    const position =
      linear && c.typeId !== 'cylinder' ? readCalculationNumber(a, actionField.position, context, issues) : undefined;
    const angle =
      c?.typeId === 'limited-rotary-actuator'
        ? readCalculationNumber(a, actionField.rotaryAngle, context, issues)
        : undefined;
    const motorSetting = readActionMotorSetting(a, c, context, issues);
    const speed = endCylinder && endCylinder === componentId ? 0 : read(a, actionField.speed, context, path + 'speed'),
      load = read(a, actionField.load, context, path + 'resistingLoad'),
      loss = read(a, actionField.loss, context, path + 'supplyLossPa'),
      ret = read(a, actionField.returnPressure, context, path + 'returnPressurePa');
    return {
      componentId,
      direction: selectedDutyOption(a, '[data-duty-direction]'),
      speed: speed === null ? null : toSI(linear ? 'linearSpeed' : 'angularSpeed', speed),
      resistingLoad: load === null ? null : linear ? toSI('force', load) : load,
      ...(position === undefined ? {} : { positionM: position === null ? null : toSI('length', position) }),
      ...(angle === undefined ? {} : { rotaryAngleRad: angle === null ? null : (angle * Math.PI) / 180 }),
      ...(motorSetting ? { motorSetting } : {}),
      supplyLossPa: loss === null ? null : toSI('pressure', loss),
      returnPressurePa: ret === null ? null : toSI('pressure', ret),
      mechanicalEfficiency: read(a, actionField.mechanicalEfficiency, context, path + 'mechanicalEfficiency'),
      volumetricEfficiency: read(a, actionField.volumetricEfficiency, context, path + 'volumetricEfficiency'),
    };
  });
}

function readPhase(
  phase: HTMLElement,
  modes: DutyStudyModes,
  index: number,
  components: ReadonlyMap<string, NetworkComponent>,
  belongs: Belongs,
  grouped: boolean,
  fields: DutyFields,
) {
  const { issues } = fields;
  const name = phase.querySelector('[data-duty-name]'),
    title = name instanceof HTMLInputElement ? name.value.trim() : '';
  if (!title && name instanceof HTMLElement)
    issues.push({ control: name, missing: true, message: '工况 ' + (index + 1) + '：请填写工况名称。' });

  if (modes.kind === 'service') {
    return { name: title, actions: [], valves: [], service: readServiceInput(phase, modes.service, title, issues) };
  }
  const valves = readValveCommands(phase, title, index, components, belongs, fields);
  const shutoffs = readShutoffs(phase, title, belongs, issues);
  const active = [...phase.querySelectorAll<HTMLElement>('[data-duty-action]')].filter((action) => {
    const check = action.querySelector('[data-duty-active]');
    return !modes.transient && belongs(action.dataset.dutyAction) && check instanceof HTMLInputElement && check.checked;
  });
  const conditions = readPhaseConditions(phase, title, modes, active.length, grouped, issues);
  return {
    name: title,
    valves,
    ...conditions,
    ...(shutoffs.length ? { shutoffs } : {}),
    actions: readActions(active, title, index, conditions.dividerEnd?.componentId, components, fields),
  };
}

function collectDutyFields(
  project: NetworkProject,
  form: DutyInputFields,
  group: DutySupplyGroup | undefined,
  combined: boolean,
) {
  const fields = trackDutyFields(form.automatic);
  const components = new Map(project.design.components.map((part) => [part.id, part]));
  const belongs: Belongs = (id) => !group || (id !== undefined && group.componentIds.has(id));
  const phaseElements = includedDutyPhases(form.phases).filter((phase) => !group || phaseActions(phase).some(belongs));
  const rows = phaseElements.map((phase) => ({ phase, modes: readDutyStudyModes(phase) }));
  const skipPump =
    combined || form.boundary || (rows.length > 0 && rows.every(({ modes }) => modes.kind === 'service'));
  const supply = readSupply(project, form, group, combined, skipPump, fields);
  if (!phaseElements.length)
    fields.issues.push({ control: form.phases, missing: true, message: '请纳入至少一个工况。' });
  const phases = rows.map(({ phase, modes }, index) =>
    readPhase(phase, modes, index, components, belongs, !!group, fields),
  );
  fields.issues.unshift(...fields.selectionIssues);
  const request = { ...supply, phases, automaticFields: fields.automaticFields };
  return {
    request,
    issues: fields.issues,
    missingValves: fields.missingValves,
    dutyControls: fields.dutyControls,
    phaseElements,
  };
}

type CollectedDutyFields = ReturnType<typeof collectDutyFields>;

function phaseOf(issue: FormIssue) {
  return issue.control.closest<HTMLElement>('[data-duty-phase]');
}

function inferMissingValves(project: NetworkProject, fields: CollectedDutyFields, report: boolean): void {
  const { request, issues, missingValves, phaseElements } = fields;
  for (const [phaseIndex, phase] of request.phases.entries()) {
    const element = phaseElements[phaseIndex];
    if (report && issues.some((issue) => phaseOf(issue) === element)) continue;
    const missing = missingValves.filter((issue) => phaseOf(issue) === element);
    if (!missing.length) continue;
    const choices = missing.map(({ control }) => ({
      componentId: control.dataset.dutyValve ?? '',
      positions: [...control.options].map((option) => option.value).filter(Boolean),
    }));
    const result = inferDutyValvePositions(project, request, phase, choices);
    if (result.kind === 'unneeded') continue;
    if (result.kind !== 'unique') {
      const explanation =
        result.kind === 'limit'
          ? '自动识别组合超过81种，请先手动指定部分阀位。'
          : result.kind === 'ambiguous'
            ? '存在多个可行阀位，请手动选择本工况阀位。'
            : report && result.allComponentUnsupported
              ? '阀位尚未确认。'
              : '未识别到可计算阀位，请核对工况数值与接线，或手动指定后核算。' + result.reasons.join('；');
      for (const item of missing) {
        item.missing = result.kind !== 'none';
        item.message = phase.name + ' / ' + item.control.dataset.fieldLabel + '：' + explanation;
      }
      continue;
    }
    for (const item of missing) {
      const resolved = result.entries.find((entry) => entry.componentId === item.control.dataset.dutyValve);
      const valve = phase.valves.find((entry) => entry.componentId === resolved?.componentId);
      if (!resolved || !valve) continue;
      valve.positionId = resolved.positionId;
      item.control.value = resolved.positionId;
      item.control.dataset.autoMatch = 'true';
      item.control.title = '已识别 · 当前动作与接线下唯一可行的阀位';
      missingValves.splice(missingValves.indexOf(item), 1);
    }
  }
}

function readReportPhases(
  project: NetworkProject,
  fields: CollectedDutyFields,
  report: DutyPendingPhase[],
  collectCombined: ((phases: readonly DutyPhase[]) => void) | undefined,
): DutyInputResult {
  const { request, issues, missingValves, phaseElements } = fields;
  const { phases } = request;
  const globalIssues = issues.filter((issue) => !phaseOf(issue));
  const ready: IndexedReportPhase[] = [];
  for (const [index, phase] of phases.entries()) {
    const element = phaseElements[index];
    const problems = [...globalIssues, ...[...issues, ...missingValves].filter((issue) => phaseOf(issue) === element)];
    if (!problems.length) {
      ready.push({ index, phase });
      continue;
    }
    const messages = [...new Set(problems.map((problem) => problem.message))];
    const reason =
      messages.slice(0, 4).join('；') + (messages.length > 4 ? `；另有 ${messages.length - 4} 项条件需核对。` : '');
    const partial =
      'flowSplit' in phase && phase.flowSplit
        ? parallelFlowTargets(project, phase.actions).map(
            (target) =>
              `${target.label} 目标 ${fromSI('flow', target.targetFlowM3PerS).toPrecision(5)} L/min，${fromSI('linearSpeed', target.targetSpeedMPerS).toPrecision(5)} mm/s`,
          )
        : [];
    report.push(
      incompleteDutyPhase(
        phase.name || '工况 ' + element?.dataset.dutyPhase,
        reason + (partial.length ? '。实际分流待核。已知目标：' + partial.join('；') + '。' : ''),
      ),
    );
  }
  return parseDutyReportSelection(request, ready, report, collectCombined);
}

type ReportDraft = CollectedDutyFields['request'];
type IndexedReportPhase = { index: number; phase: ReportDraft['phases'][number] };

function reportAutomaticFields(paths: readonly string[], selected: readonly IndexedReportPhase[]) {
  const indexes = new Map(selected.map(({ index }, currentIndex) => [index, currentIndex]));
  return paths.flatMap((path) => {
    const match = /^\/phases\/(\d+)\/(.*)$/.exec(path);
    if (!match) return [path];
    const index = indexes.get(Number(match[1]));
    return index === undefined ? [] : [`/phases/${index}/${match[2]}`];
  });
}

// Keep the full batch contract (including shared supply, limits and duplicate names).
// A retry removes only rows with indexed contract errors, retaining their original form indices.
export function parseDutyReportSelection(
  request: ReportDraft,
  candidates: readonly IndexedReportPhase[],
  pending: DutyPendingPhase[],
  collectCombined?: (phases: readonly DutyPhase[]) => void,
): DutyInputResult {
  let selected = candidates;
  while (selected.length) {
    const phases = selected.map(({ phase }) => phase);
    const parsed = collectCombined
      ? parseNetworkDutyPhases(phases)
      : parseNetworkDutyRequest({
          ...request,
          phases,
          automaticFields: reportAutomaticFields(request.automaticFields, selected),
        });
    if (parsed.ok) {
      if ('phases' in parsed.value) return { kind: 'ready', request: parsed.value };
      collectCombined?.(parsed.value);
      break;
    }
    const shared: string[] = [];
    const local = new Map<number, string[]>();
    for (const diagnostic of parsed.diagnostics) {
      const match = /^\/duty\/phases\/(\d+)(?:\/|$)/.exec(diagnostic.field);
      const index = match ? Number(match[1]) : -1;
      if (index < 0 || index >= selected.length) shared.push(diagnostic.message);
      else {
        const messages = local.get(index) ?? [];
        messages.push(diagnostic.message);
        local.set(index, messages);
      }
    }
    selected = selected.filter(({ phase }, index) => {
      const messages = [...shared, ...(local.get(index) ?? [])];
      if (!messages.length) return true;
      const reason = [...new Set(messages)].join('；');
      pending.push(incompleteDutyPhase(phase.name, reason));
      return false;
    });
  }
  return { kind: 'pending' };
}

export function readDutyInput(
  project: NetworkProject,
  form: DutyInputFields,
  group?: DutySupplyGroup,
  report?: DutyPendingPhase[],
  collectCombined?: (phases: readonly DutyPhase[]) => void,
): DutyInputResult {
  const fields = collectDutyFields(project, form, group, Boolean(collectCombined));
  const { issues, missingValves, request, dutyControls } = fields;
  if (!collectCombined && (report ? issues.every((issue) => phaseOf(issue)) : !issues.length)) {
    inferMissingValves(project, fields, Boolean(report));
  }
  if (report) return readReportPhases(project, fields, report, collectCombined);
  // An empty valve selection requests inference. It is not an error while other inputs prevent inference.
  if (issues.length) return { kind: 'invalid', issues, messages: [] };
  if (missingValves.length) return { kind: 'invalid', issues: missingValves, messages: [] };
  const parsed = parseNetworkDutyRequest(request);
  if (parsed.ok) return { kind: 'ready', request: parsed.value };
  const fieldIssues: FormIssue[] = [];
  const messages: string[] = [];
  for (const diagnostic of parsed.diagnostics) {
    const control = dutyControls.get(diagnostic.field);
    if (control) fieldIssues.push({ control, message: diagnostic.message });
    else messages.push(diagnostic.message);
  }
  return { kind: 'invalid', issues: fieldIssues, messages };
}

export function pendingDutyPhases(container: Element, group?: DutySupplyGroup): DutyPendingPhase[] {
  const pendingPhases: DutyPendingPhase[] = [];
  for (const phase of container.querySelectorAll<HTMLElement>('[data-duty-phase]')) {
    const name =
      phase.querySelector<HTMLInputElement>('[data-duty-name]')?.value.trim() || '工况 ' + phase.dataset.dutyPhase;
    if (!phase.querySelector<HTMLInputElement>('[data-duty-included]')?.checked) {
      pendingPhases.push({ name, kind: 'excluded', reason: '本次未勾选纳入计算。' });
    } else if (group) {
      const active = phaseActions(phase);
      if (!active.length) pendingPhases.push({ name, kind: 'incomplete', reason: '本工况未勾选执行器。' });
      else if (!active.some((id) => group.componentIds.has(id)))
        pendingPhases.push({ name, kind: 'excluded', reason: '本工况未指定本组动作，本组供油及阀位未核算。' });
    }
  }
  return pendingPhases;
}

export function readCombinedPumps(
  groups: readonly DutySupplyGroup[],
  fieldsFor: (pumpId: string) => HTMLElement | undefined,
) {
  return groups.flatMap(({ pump }) => {
    const fields = fieldsFor(pump.id);
    if (!fields) return [];
    const issues: FormIssue[] = [];
    const read = (key: string) => readCalculationNumber(fields, key, pump.label || pump.id, issues);
    const rpm = read('rpm'),
      budget = read('limit');
    return [
      {
        pumpId: pump.id,
        speed: rpm === null ? null : toSI('angularSpeed', rpm),
        etaV: read('etaV'),
        etaTotal: read('etaTotal'),
        budget: budget === null ? null : toSI('pressure', budget),
      },
    ];
  });
}
