import {
  estimateActuators,
  estimateGroups,
  estimateRule,
  evaluateActuator,
  isDoubleActing,
  type EstimateActuator,
  type EstimateDraft,
  type EstimateField,
} from '@hyd/engineering';
import { networkCreationDefinitions } from '@hyd/domain';
import { element } from './network-dom.mjs';
import { libraryPictogram } from './network-library-symbols.mjs';

const format = (value: number) => value.toLocaleString('zh-CN', { maximumSignificantDigits: 5 });
type Reading = { label: string; value: number; unit: string };
type Reference = { action: string; readings: Reading[]; inputs: Map<EstimateField, number> };

export function setupActuatorCalculator(selectedDefinition: () => string | undefined, showCard: () => void): void {
  const picker = element('estimateKind') as HTMLSelectElement;
  const detail = element('detailedActuator') as HTMLDialogElement;
  const toggle = element('estimateAction') as HTMLButtonElement;
  const pin = element('pinEstimate') as HTMLButtonElement;
  const clear = element('clearEstimate') as HTMLButtonElement;
  const forms = new Map<EstimateActuator, EstimateDraft>();
  const references = new Map<EstimateActuator, Reference>();
  let selected: EstimateActuator = 'cylinder';
  function draft() {
    let value = forms.get(selected);
    if (!value) {
      value = { reverse: false, timed: false, values: {} };
      forms.set(selected, value);
    }
    return value;
  }
  function inputValues() {
    const state = draft(),
      group = estimateGroups('duty', selected, state);
    return new Map(
      [...group.basic, ...group.advanced].map(
        (key) => [key, Number(state.values[key] ?? estimateRule(key)[2])] as const,
      ),
    );
  }
  function field(key: EstimateField) {
    const [label, unit, initial, min, max] = estimateRule(key);
    const wrap = document.createElement('label'),
      caption = document.createElement('span'),
      input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    input.value = draft().values[key] ?? String(initial);
    input.dataset.estimateField = key;
    caption.textContent = unit ? label + '（' + unit + '）' : label;
    input.addEventListener('input', () => {
      draft().values[key] = input.value;
      results();
    });
    wrap.append(caption, input);
    return wrap;
  }
  function results() {
    const report = evaluateActuator('duty', selected, draft());
    const ref = references.get(selected);
    const out = element('estimateResults'),
      rows = element('studyRows');
    out.replaceChildren();
    rows.replaceChildren();
    pin.disabled = !report.ok;
    clear.hidden = !ref;
    const message = report.ok ? (report.result.warning ?? '') : report.issues.map((i) => i.message).join(' ');
    for (const host of [element('actuatorInputs'), element('estimateAdvancedFields')]) {
      for (const input of host.querySelectorAll<HTMLInputElement>('[data-estimate-field]')) {
        input.setAttribute(
          'aria-invalid',
          String(!report.ok && report.issues.some((i) => i.field === input.dataset.estimateField)),
        );
      }
    }
    element('studyStatus').textContent = message;
    element('studyTable').hidden = !report.ok;
    element('studyTable').classList.toggle('with-reference', !!ref);
    pin.textContent = ref ? '更新对照' : '将当前值设为对照';
    element('estimateBasis').textContent = report.ok ? report.result.note : '';
    element('studyReferenceLabel').textContent = ref ? '对照 · ' + ref.action : '对照值';
    const differences: string[] = [];
    if (ref && report.ok)
      for (const [key, current] of inputValues()) {
        const before = ref.inputs.get(key);
        if (before === undefined || before === current) continue;
        const [label, unit] = estimateRule(key);
        differences.push(label + ' ' + format(before) + ' → ' + format(current) + ' ' + unit);
      }
    element('studyDifference').textContent = differences.join(' · ');
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      out.append(p);
    }
    if (!report.ok) return;
    const readings = [report.result.main, ...report.result.readings];
    for (const item of readings.slice(0, 3)) {
      const row = document.createElement('div'),
        label = document.createElement('span'),
        value = document.createElement('b'),
        unit = document.createElement('small');
      label.textContent = item.label;
      value.textContent = format(item.value);
      unit.textContent = item.unit;
      row.append(label, value, unit);
      out.append(row);
    }
    for (const item of readings) {
      const row = document.createElement('tr');
      const old = ref?.readings.find((r) => r.label === item.label && r.unit === item.unit);
      for (const text of [
        item.label,
        format(item.value) + ' ' + item.unit,
        old ? format(old.value) + ' ' + old.unit : '—',
      ]) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      rows.append(row);
    }
  }
  const timed = () => selected === 'limited-rotary-actuator';
  function render() {
    const state = draft(),
      group = estimateGroups('duty', selected, state);
    picker.value = selected;
    const def = networkCreationDefinitions.find((x) => x.id === 'teaching:' + selected);
    element('estimateSymbol').innerHTML = def ? libraryPictogram(def) : '';
    const action = timed() || isDoubleActing(selected) || selected === 'single-acting-cylinder';
    element('estimateActionGroup').hidden = !action;
    const label = timed() ? '摆动要求' : '动作方向';
    const names = timed()
      ? ['角速度', '动作时间']
      : ['伸出', selected === 'single-acting-cylinder' ? '弹簧复位' : '缩回'];
    const alternate = timed() ? state.timed : state.reverse;
    element('estimateActionLabel').textContent = label;
    toggle.textContent = names[alternate ? 1 : 0]!;
    toggle.setAttribute('aria-pressed', String(alternate));
    toggle.title = '切换为' + names[alternate ? 0 : 1];
    toggle.setAttribute('aria-label', label + '：' + toggle.textContent + '，' + toggle.title);
    element('estimateBasicFields').replaceChildren(...group.basic.map(field));
    element('estimateAdvancedFields').replaceChildren(...group.advanced.map(field));
    results();
  }
  for (const [key, label] of Object.entries(estimateActuators)) picker.add(new Option(label, key));
  picker.addEventListener('change', () => {
    selected = picker.value as EstimateActuator;
    for (const pane of detail.querySelectorAll('.study-input,.study-output')) pane.scrollTop = 0;
    render();
  });
  toggle.addEventListener('click', () => {
    const s = draft();
    if (timed()) {
      const old = s.timed ? 'time' : 'omega',
        next = s.timed ? 'omega' : 'time';
      const arc = Number(s.values.arc ?? estimateRule('arc')[2]),
        previous = Number(s.values[old] ?? estimateRule(old)[2]);
      if (arc > 0 && previous > 0) s.values[next] = String(Number((arc / previous).toPrecision(10)));
      s.timed = !s.timed;
    } else s.reverse = !s.reverse;
    render();
  });
  pin.addEventListener('click', () => {
    const report = evaluateActuator('duty', selected, draft());
    if (!report.ok) return;
    references.set(selected, {
      action: element('estimateActionGroup').hidden ? '当前转速' : (toggle.textContent ?? ''),
      readings: [report.result.main, ...report.result.readings],
      inputs: inputValues(),
    });
    results();
  });
  clear.addEventListener('click', () => {
    references.delete(selected);
    results();
  });
  function openDetail() {
    if (detail.open) return;
    element('detailInputHome').append(element('actuatorInputs'));
    render();
    detail.showModal();
    picker.focus({ preventScroll: true });
  }
  detail.addEventListener('close', () => {
    if (!detail.open) element('quickInputHome').append(element('actuatorInputs'));
  });
  element('openDetailedCalculation').addEventListener('click', openDetail);
  element('cardCalculationDetails').addEventListener('click', openDetail);
  element('closeDetailedActuator').addEventListener('click', () => detail.close());
  element('openActuatorSize').addEventListener('click', () => {
    const size = element('sizingTools') as HTMLDialogElement;
    if (!size.open) size.showModal();
  });
  element('openActuatorDuty').addEventListener('click', () => {
    const ref = selectedDefinition()?.replace(/^teaching:/, '');
    if (ref && Object.hasOwn(estimateActuators, ref)) selected = ref as EstimateActuator;
    showCard();
    render();
    element('shortcutSizing').scrollIntoView({ block: 'nearest' });
    picker.focus({ preventScroll: true });
  });
  render();
}
