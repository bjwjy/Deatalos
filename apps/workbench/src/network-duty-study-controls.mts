import { loadFields, studyControls, studyNumberMarkup, transientFields } from './network-duty-study-fields.mjs';
import { actionField } from './network-duty-action-fields.mjs';
import type { NetworkProject } from '@hyd/domain';
import { loadStudies, loadStudyChoices, transientKind } from '@hyd/engineering';
import { dutyServiceChoices, refreshDutyServiceControl } from './network-duty-service-controls.mjs';

function addTransientStudy(container: HTMLElement, heading: Element, project: NetworkProject): void {
  const dynamic = transientKind(project);
  if (!dynamic) return;
  const panel = document.createElement('div');
  panel.innerHTML =
    `<label><input type="checkbox" ${studyControls.transient.attribute}>瞬态核算 · ` +
    dynamic +
    '</label><div data-transient-inputs hidden><p class="muted">使用保存的油液、缸初态及泵容积。换向从保存阀位移到下方目标阀位。</p>' +
    studyNumberMarkup(transientFields.observation) +
    (dynamic === '双缸末端纠偏' ? '' : transientFields.switching.map(studyNumberMarkup).join('')) +
    (dynamic === '变量泵动态恒压' ? transientFields.pump.map(studyNumberMarkup).join('') : '') +
    '</div>';
  panel.querySelector('input')?.addEventListener('change', () => {
    const on = panel.querySelector('input')!.checked;
    panel.querySelector<HTMLElement>('[data-transient-inputs]')!.hidden = !on;
    for (const el of container.querySelectorAll<HTMLElement>('[data-duty-action]')) el.hidden = on;
  });
  heading.after(panel);
}

function addLoadStudy(container: HTMLElement, heading: Element, project: NetworkProject): void {
  const studies = loadStudyChoices(project);
  if (!studies.length) return;
  const box = document.createElement('div');
  box.innerHTML =
    `<label>工况核算方式<select ${studyControls.load.attribute}><option value="">常规核算</option>` +
    studies.map((k) => '<option value="' + k + '">' + loadStudies[k] + '</option>').join('') +
    '</select></label>' +
    (studies.includes('suction')
      ? '<div data-inlet-limit hidden>' + studyNumberMarkup(loadFields.minimumInlet) + '</div>'
      : '') +
    '<p data-load-note class="muted"></p>';
  box.querySelector('select')?.addEventListener('change', () => {
    const k = box.querySelector('select')?.value;
    const limit = box.querySelector<HTMLElement>('[data-inlet-limit]');
    if (limit) limit.hidden = k !== 'suction';
    const note = box.querySelector('p');
    if (note)
      note.textContent =
        k === 'lowering' || k === 'motor-feedback'
          ? '载荷栏填沿运动方向的外力或驱动扭矩大小。正值表示外部输入机械功。'
          : k === 'braking' || k === 'regeneration'
            ? '载荷栏填阻碍运动的外力大小。'
            : '';
    for (const input of container.querySelectorAll<HTMLInputElement>(`[data-duty-field="${actionField.load}"]`)) {
      const span = input.closest('label')?.querySelector<HTMLElement>('[data-engineering-label]');
      if (span) {
        span.dataset.previousLabel ??= span.textContent ?? '';
        span.textContent =
          k === 'lowering' ? '助动外载' : k === 'motor-feedback' ? '轴驱动扭矩' : span.dataset.previousLabel;
        input.dataset.fieldLabel = span.textContent;
        input.setAttribute('aria-label', span.textContent);
      }
    }
  });
  heading.after(box);
}

/** Each study owns the inputs it reveals and its effects on this phase's action fields. */
export function addDutyStudyControls(
  container: HTMLElement,
  heading: Element,
  project: NetworkProject,
  grouped: boolean,
): void {
  refreshDutyServiceControl(container, dutyServiceChoices(project, grouped));
  addTransientStudy(container, heading, project);
  addLoadStudy(container, heading, project);
}
