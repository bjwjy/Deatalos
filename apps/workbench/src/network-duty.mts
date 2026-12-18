import {
  prepareNetworkDutyCalculation,
  prepareIndependentDutyCalculation,
  prepareCombinedDutyCalculation,
  exportCalculationCsv,
  type NetworkDraftSession,
  type NetworkDutyPreview,
  type NetworkGoalCandidatePreview,
  type NetworkCatalogPreview,
  type ExportArtifact,
} from '@hyd/application';
import { isNetworkActuatorType, fromSI, type DisplayDiagnostic } from '@hyd/domain';
import type { CalculationRecord } from '@hyd/engineering';
import {
  classifyIndependentGoalInputs,
  independentDutyGroups,
  isCombinedSupplyCandidate,
  sharedFeedbackCircuit,
  type DutyPendingPhase,
  type DutyPhase,
  type DutySupplyGroup,
  type NetworkDutyReportRequest,
} from '@hyd/engineering';
import { escapeHtml as esc } from './network-dom.mjs';
import { createDutyForm } from './network-duty-form.mjs';
import { createDutyDefaults } from './network-duty-defaults.mjs';
import { bindDutyFormEvents } from './network-duty-form-events.mjs';
import { createNetworkGoal, type IndependentGoalInput } from './network-goal.mjs';
import { createDutyResults, dutyReportMode } from './network-duty-results.mjs';
import {
  readDutyInput,
  phaseActions,
  includedDutyPhases,
  pendingDutyPhases,
  readCombinedPumps,
} from './network-duty-input.mjs';
import { createNetworkCatalog } from './network-catalog.mjs';
import { showCalculationIssues, clearCalculationIssues, calculationAdvice } from './network-calculation-form.mjs';
import { createDutyPhase, savedDutyActuatorText } from './network-duty-phase.mjs';
import { dutyServiceChoices, refreshDutyServiceControl } from './network-duty-service-controls.mjs';
import { refreshDutySplitFields } from './network-duty-flow-controls.mjs';
interface DutyHooks {
  exportCatalog(preview: NetworkCatalogPreview): void;
  exportWord(record: CalculationRecord): void;
  editor(): NetworkDraftSession;
  apply(preview: NetworkDutyPreview): boolean;
  applyGoal(preview: NetworkGoalCandidatePreview, index: number): boolean;
  diagnostics(items: readonly DisplayDiagnostic[]): void;
  exportArtifact(artifact: ExportArtifact): Promise<boolean>;
  uid(prefix: string): string;
}
interface DutyFormOptions {
  readonly rootId: string;
  readonly prefix: string;
  readonly mode: 'single' | 'multiple';
}
const defaultOptions: DutyFormOptions = { rootId: 'basicDutyForm', prefix: 'basic', mode: 'multiple' };
export function createNetworkDuty(hooks: DutyHooks, options: DutyFormOptions = defaultOptions) {
  const form = createDutyForm(options.rootId, options.prefix);
  const { root, el, enterSelection, pumpFieldsFor, goalRoot, catalogRoot } = form;
  let previous: NetworkDraftSession['document'] | null = null,
    sessionId = '',
    signature = '',
    phaseCount = 0;
  let supplyGroups: readonly DutySupplyGroup[] = [];
  let combinedMode = false;
  let boundaryMode = false;
  const results = createDutyResults(el, enterSelection);
  const defaults = createDutyDefaults(form, () => ({
    project: hooks.editor().document,
    groups: supplyGroups,
    combined: combinedMode,
  }));
  const invalidate = (message = '') => {
    catalog.invalidate('工况或输入已改变，请重新筛选目录。');
    results.clear(
      hooks.editor().document.design.components.length ? message : '请先在画布中添加元件，再设置工况目标。',
    );
  };
  const catalog = createNetworkCatalog(catalogRoot, {
    editor: hooks.editor,
    readDuty: readDutyReport,
    source: () => goal.exportSource(),
    alternativeCount: () => goal.exportAlternativeCount(),
    chooseSource: (index) => goal.selectForExport(index),
    selectedGoal: () => goal.selectedPreview(),
    exportCalculation: () => exportDutyBook(true),
    exportCatalog: hooks.exportCatalog,
    uid: hooks.uid,
  });
  const goal = createNetworkGoal(goalRoot, {
    editor: hooks.editor,
    readDuty: readDutyRequest,
    readIndependent: readIndependentGoal,
    readCombined: () => (combinedMode ? combinedInput() : null),
    combined: () => combinedMode,
    apply: hooks.applyGoal,
  });
  bindDutyFormEvents(form, defaults, { addPhase, refreshSplitFields, invalidate, catalog, goal });
  function addPhase(): void {
    const phase = createDutyPhase(++phaseCount, hooks.editor().document, { supplyGroups, combinedMode, boundaryMode });
    el('Phases').append(phase);
    form.navigation.refresh(phase.dataset.dutyPhase);
    refreshSplitFields(phase);
    defaults.seed();
    invalidate('请确认阀位和动作方向；可只改关心的数值，再预览。');
  }

  function refreshSplitFields(phase: Element): void {
    refreshDutySplitFields(phase, hooks.editor().document, supplyGroups, combinedMode);
  }

  function readDutyReport(
    useGoal = true,
    group?: DutySupplyGroup,
    collectCombined?: (phases: readonly DutyPhase[]) => void,
  ): NetworkDutyReportRequest {
    const pendingPhases = pendingDutyPhases(el('Phases'), group);
    const duty =
      (useGoal ? goal.exportPlan()?.request : undefined) ?? readDutyRequest(pendingPhases, group, collectCombined);
    return { duty, pendingPhases };
  }
  function independentRecord() {
    return prepareIndependentDutyCalculation(
      hooks.editor(),
      supplyGroups.flatMap((group) =>
        group.result.kind === 'ready' ? [{ pumpId: group.pump.id, ...readDutyReport(false, group) }] : [],
      ),
    );
  }
  function includedPhases(): HTMLElement[] {
    return includedDutyPhases(el('Phases'));
  }
  function readIndependentGoal(): readonly IndependentGoalInput[] | null {
    if (combinedMode || !supplyGroups.length) return null;
    return classifyIndependentGoalInputs(supplyGroups, includedPhases().map(phaseActions), (group) => {
      const pendingPhases: DutyPendingPhase[] = [];
      const duty = readDutyRequest(pendingPhases, group);
      return { duty, pendingPhases };
    });
  }
  function combinedInput() {
    defaults.seed();
    const pumps = readCombinedPumps(supplyGroups, pumpFieldsFor);
    let phases: readonly DutyPhase[] = [];
    const { pendingPhases } = readDutyReport(false, undefined, (ready) => {
      phases = ready;
    });
    return { pumps, phases, pendingPhases };
  }
  function combinedRecord() {
    return prepareCombinedDutyCalculation(hooks.editor(), combinedInput());
  }
  function exportDutyBook(useGoal: boolean): string {
    if (supplyGroups.length) {
      const result = combinedMode ? combinedRecord() : independentRecord();
      if (!result.ok) return calculationAdvice(result.diagnostics);
      hooks.exportWord(result.value);
      return '';
    }
    const { duty, pendingPhases } = readDutyReport(useGoal);
    const record = prepareNetworkDutyCalculation(
      hooks.editor(),
      duty,
      pendingPhases,
      useGoal ? (goal.selectedPreview() ?? undefined) : undefined,
    );
    if (!record.ok) return record.diagnostics.map((item) => item.message).join('；');
    hooks.exportWord(record.value);
    return '';
  }
  function readDutyRequest(
    report?: DutyPendingPhase[],
    group?: DutySupplyGroup,
    collectCombined?: (phases: readonly DutyPhase[]) => void,
  ): NetworkDutyReportRequest['duty'] {
    if (supplyGroups.length && !group && !collectCombined) return null;
    defaults.seed();
    const pump = el('Pump');
    const pumpFields = group ? pumpFieldsFor(group.pump.id) : el('PumpFields');
    if (!(pump instanceof HTMLSelectElement) || !pumpFields) return null;
    const project = group?.result.kind === 'ready' ? group.result.project : hooks.editor().document;
    const result = readDutyInput(
      project,
      {
        pump,
        pumpFields,
        phases: el('Phases'),
        automatic: defaults.enabled(),
        boundary: boundaryMode,
      },
      group,
      report,
      collectCombined,
    );
    if (result.kind === 'invalid') {
      const incomplete =
        result.issues.length > 0 && !result.messages.length && result.issues.every((issue) => issue.missing);
      results.rejectInput(incomplete);
      root.dispatchEvent(new Event('calculation:invalid'));
      showCalculationIssues(root, el('Status'), result.issues, form.navigation.reveal);
      if (result.messages.length) el('Status').append(result.messages.join('；'));
    } else if (!report) clearCalculationIssues(root);
    return result.kind === 'ready' ? result.request : null;
  }
  el('Preview').addEventListener('click', () => {
    goal.invalidate();
    invalidate();
    if (supplyGroups.length) {
      results.showReport(
        combinedMode ? 'combined' : 'independent',
        combinedMode ? combinedRecord() : independentRecord(),
      );
      return;
    }
    const reportMode = dutyReportMode(includedPhases(), hooks.editor().document, boundaryMode);
    if (reportMode) {
      const { duty, pendingPhases } = readDutyReport(false);
      results.showReport(reportMode, prepareNetworkDutyCalculation(hooks.editor(), duty, pendingPhases));
      return;
    }
    results.checkDesign(readDutyRequest(), hooks.editor(), hooks.diagnostics);
  });
  el('Cancel').addEventListener('click', () => invalidate('已取消预览；工程保留。'));
  el('Apply').addEventListener('click', () => {
    const preview = results.preview;
    if (preview && hooks.apply(preview)) invalidate('已应用指定泵；可一次撤销，阀位/负载未改，需重新初始化。');
  });
  el('Word').addEventListener('click', () => {
    const error = exportDutyBook(false);
    if (error) el('Status').textContent = error;
  });
  el('Export').addEventListener('click', () => {
    const calculationRecord = results.record;
    if (!calculationRecord) return;
    const artifact = exportCalculationCsv(calculationRecord, hooks.uid('duty'), new Date().toISOString());
    if (artifact.ok)
      void hooks.exportArtifact({
        ...artifact.value,
        suggestedName: options.mode === 'single' ? '现有回路需求与过程.csv' : '多工况需求与过程.csv',
      });
    else hooks.diagnostics(artifact.diagnostics);
  });
  return {
    get shortcutResult() {
      return results.shortcutResult;
    },
    invalidate(message = '') {
      results.clear(message);
      catalog.invalidate('窗口已关闭，请重新筛选目录。');
    },
    render() {
      const current = hooks.editor();
      if (previous === current.document) return;
      const designChanged = previous?.design !== current.document.design;
      previous = current.document;
      const pumps = current.document.design.components.filter((c) => c.typeId === 'pump');
      const sources = current.document.design.components.filter((c) => c.typeId === 'pressure-source');
      const selectable = pumps.length
        ? pumps
        : sources.length
          ? sources
          : current.document.design.components.filter(
              (c) => c.typeId === 'accumulator' || c.typeId === 'pressure-intensifier',
            );
      boundaryMode = pumps.length === 0 && selectable.length > 0;
      supplyGroups =
        pumps.length > 1 && !sharedFeedbackCircuit(current.document) ? independentDutyGroups(current.document) : [];
      combinedMode = supplyGroups.length > 0 && isCombinedSupplyCandidate(current.document);
      goal.render();
      const groupMode = supplyGroups.length > 0;
      const pumpLabel = el('Pump').closest('label');
      if (pumpLabel) pumpLabel.hidden = groupMode;
      const conditions = root.querySelector<HTMLDetailsElement>('.calculation-conditions');
      const empty = current.document.design.components.length === 0;
      if (conditions) {
        if (empty || conditions.hidden || sessionId !== current.documentSessionId)
          conditions.open = !empty && !selectable.length;
        conditions.hidden = empty;
      }
      el('Preview').toggleAttribute('disabled', empty);
      el('PumpFields').hidden = groupMode || boundaryMode;
      const sourceLabel = pumpLabel?.querySelector('[data-duty-source-label]');
      if (sourceLabel) sourceLabel.textContent = boundaryMode ? '核算边界' : '指定泵';
      enterSelection.disabled =
        empty ||
        boundaryMode ||
        supplyGroups.some((group) => group.sharedReturnPipeId) ||
        (combinedMode && current.document.design.components.some((part) => part.typeId === 'pilot-unloading-valve'));
      invalidate('工程已改变，请重新预览；本次要求不自动写入工程。');
      const sig = current.document.design.components.map((c) => c.id + ':' + c.typeId + ':' + c.label).join('|');
      if (sessionId !== current.documentSessionId || signature !== sig) {
        catalog.reset();
        sessionId = current.documentSessionId;
        signature = sig;
        phaseCount = 0;
        el('Phases').textContent = '';
        form.renderPumpGroups(supplyGroups);
        const intro = root.querySelector<HTMLElement>('.calculation-intro');
        if (intro)
          intro.textContent = combinedMode
            ? current.document.design.components.some((c) => c.typeId === 'pilot-unloading-valve')
              ? '高低压双泵按母线先导压差核算卸荷，每个工况从卸荷阀关闭开始。请填写各泵条件和单缸目标，选择换向阀工作位。'
              : '多泵合流按各泵转速、效率及实际止回阀核算。请填写参与执行器的目标和各换向阀位置。'
            : groupMode
              ? supplyGroups.some((group) => group.sharedReturnPipeId)
                ? '两泵各自供油、共用有损回油。请在同一工况勾选两缸，手填供油损失为 0，回油基准取油箱压力。'
                : '独立供油按实际接线分组。在计算条件中分别填写各泵转速、效率和预算，再选择各缸工况。'
              : boundaryMode
                ? '使用保存的恒压源参数或指定蓄能器油量，按工况查看供油、储能和增压结果。'
                : '';
        el('Pump').innerHTML =
          '<option value="">请选择核算元件</option>' +
          selectable.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.label || c.id) + '</option>').join('');
        const pumpControl = el('Pump');
        if (
          (selectable.length === 1 || sharedFeedbackCircuit(current.document)) &&
          selectable[0] &&
          pumpControl instanceof HTMLSelectElement
        )
          pumpControl.value = selectable[0].id;
        for (const input of root.querySelectorAll<HTMLInputElement>('[data-duty-field]')) {
          input.value = '';
          delete input.dataset.edited;
        }
        addPhase();
        if (intro) {
          if (!current.document.design.components.some((c) => isNetworkActuatorType(c.typeId))) {
            intro.textContent = ['当前工程没有执行元件。', intro.textContent].filter(Boolean).join(' ');
          }
          intro.hidden = !intro.textContent;
        }
      } else if (designChanged) {
        const choices = dutyServiceChoices(current.document, groupMode);
        for (const phase of el('Phases').querySelectorAll<HTMLElement>('[data-duty-phase]')) {
          refreshDutyServiceControl(phase, choices);
        }
      }
      for (const phase of el('Phases').querySelectorAll('[data-duty-phase]')) refreshSplitFields(phase);
      if (defaults.enabled()) defaults.seed();
      else defaults.seedSavedSupply();
      el('SavedBoundary').textContent =
        current.document.design.components
          .filter((c) => c.typeId === 'relief' || c.typeId === 'tank')
          .map((c) => {
            const pressure =
              c.typeId === 'relief'
                ? c.parameters.hydraulic?.settingDifferentialPa
                : c.parameters.hydraulic?.pressurePa;
            return (
              c.label +
              '：' +
              (c.typeId === 'relief' ? '开启压差 ' : '油箱压力 ') +
              (pressure === undefined ? '未指定' : fromSI('pressure', pressure) + ' MPa')
            );
          })
          .join('；') + '。保存值与自动假设分别标注；手动条件优先，预算不改变实际供油能力。';
      for (const node of root.querySelectorAll<HTMLElement>('[data-duty-saved]')) {
        const c = current.document.design.components.find((c) => c.id === node.dataset.dutySaved);
        if (c) node.textContent = savedDutyActuatorText(c);
      }
    },
  };
}
