import type { NetworkProject } from '@hyd/domain';
import { serviceMode, serviceStudies, serviceTargets } from '@hyd/engineering';
import { calculationNumber } from './network-calculation-form.mjs';
import { escapeHtml } from './network-dom.mjs';
import { serviceFieldKey, studyControls } from './network-duty-study-fields.mjs';

type Mode = keyof typeof serviceStudies;
type ServiceChoices = ReadonlyMap<Mode, readonly string[]>;

export function dutyServiceChoices(project: NetworkProject, grouped: boolean): ServiceChoices {
  const choices = new Map<Mode, readonly string[]>();
  if (!grouped) {
    for (const mode of Object.keys(serviceStudies).filter(serviceMode)) {
      const targets = serviceTargets(project, mode);
      if (targets.length) choices.set(mode, targets);
    }
  }
  return choices;
}

function updateOptions<T extends string>(
  select: HTMLSelectElement,
  ids: readonly T[],
  label: (id: T) => string,
): boolean {
  if (select.options.length === ids.length && ids.every((id, i) => id === select.options[i]?.value)) return false;
  const selected = select.value;
  select.replaceChildren(...ids.map((id) => new Option(label(id), id)));
  if (ids.some((id) => id === selected)) select.value = selected;
  return true;
}

function createModePanel(mode: Mode) {
  const study = serviceStudies[mode];
  const panel = document.createElement('div');
  panel.innerHTML =
    '<p>' +
    escapeHtml(study.condition) +
    `</p><label>试验对象<select ${studyControls.serviceTarget.attribute}></select></label>`;
  const target = panel.querySelector('select')!;
  const readings = document.createElement('div');
  panel.append(readings);
  const drafts = new Map<string, HTMLElement>();
  function showTarget() {
    let draft = drafts.get(target.value);
    if (!draft) {
      draft = document.createElement('div');
      draft.className = 'calculation-condition-grid';
      draft.innerHTML = study.fields
        .map((f) => calculationNumber(serviceFieldKey(f.key), f.label, f.unit, f.min, f.max))
        .join('');
      drafts.set(target.value, draft);
    }
    if (readings.firstChild !== draft) readings.replaceChildren(draft);
  }
  target.addEventListener('change', showTarget);
  return {
    panel,
    updateTargets(ids: readonly string[]) {
      if (!updateOptions(target, ids, (id) => id)) return;
      const live = new Set(ids);
      for (const id of drafts.keys()) if (!live.has(id)) drafts.delete(id);
      showTarget();
    },
  };
}

function createServiceControl(phase: HTMLElement) {
  const heading = phase.querySelector('.calculation-phase-heading');
  if (!heading) throw new Error('Missing calculation phase heading');
  const box = document.createElement('div');
  box.innerHTML = `<label>标定专项<select ${studyControls.service.attribute}></select></label><div data-service-fields></div>`;
  const select = box.querySelector('select')!;
  const fields = box.querySelector<HTMLElement>('[data-service-fields]')!;
  const panels = new Map<Mode, ReturnType<typeof createModePanel>>();
  let choices: ServiceChoices = new Map();
  function showMode() {
    const mode = select.value;
    for (const element of phase.children) {
      if (!(element instanceof HTMLElement) || element === box || element.matches('legend,.calculation-phase-heading'))
        continue;
      if (serviceMode(mode) && !element.hidden) {
        element.hidden = true;
        element.dataset.serviceHidden = 'true';
      } else if (!serviceMode(mode) && element.dataset.serviceHidden) {
        element.hidden = false;
        delete element.dataset.serviceHidden;
      }
    }
    if (!serviceMode(mode)) {
      fields.replaceChildren();
      return;
    }
    let control = panels.get(mode);
    if (!control) {
      const ids = choices.get(mode);
      if (!ids) throw new Error('Missing service targets for ' + mode);
      control = createModePanel(mode);
      control.updateTargets(ids);
      panels.set(mode, control);
    }
    fields.replaceChildren(control.panel);
  }
  select.addEventListener('change', showMode);
  return (available: ServiceChoices) => {
    choices = available;
    for (const [mode, control] of panels) {
      const ids = choices.get(mode);
      if (ids) control.updateTargets(ids);
      else panels.delete(mode);
    }
    const previous = select.value;
    updateOptions<Mode | ''>(select, ['', ...choices.keys()], (mode) =>
      mode ? serviceStudies[mode].label : '常规工况',
    );
    if (previous !== select.value) showMode();
    if (!choices.size) box.remove();
    else if (!box.parentNode) heading.after(box);
  };
}

// Removed phases own no persistent state; requests only see the currently mounted draft.
const controls = new WeakMap<HTMLElement, ReturnType<typeof createServiceControl>>();
export function refreshDutyServiceControl(phase: HTMLElement, choices: ServiceChoices): void {
  let update = controls.get(phase);
  if (!update && choices.size) {
    update = createServiceControl(phase);
    controls.set(phase, update);
  }
  update?.(choices);
}
