import { controllerOwners, planNetworkSequence, planNetworkProbe, type NetworkDraftSession } from '@hyd/application';
import { networkDefinition, networkProbeName, sequenceConditionText, type NetworkProject } from '@hyd/domain';
import {
  actionRow,
  commandField,
  conditionFields,
  conditionRow,
  displacementTarget,
  field,
  inputValue,
  keepsState,
  number,
  numeric,
  portChoices,
  readScaled,
  select,
} from './network-controller-form.mjs';
import { controllerSteps } from './network-controller-steps.mjs';
import type { NetworkRuntime } from './network-runtime-controller.mjs';
import { element as $, escapeHtml as esc } from './network-dom.mjs';
import { teachingDemoButton } from './network-teaching-demo.mjs';

interface Hooks {
  editor(): NetworkDraftSession;
  simulation: NetworkRuntime;
  apply(project: NetworkProject): boolean;
}
type CommandDraft = { readonly keep: boolean; readonly value: string } & (
  { readonly kind: 'position' } | { readonly kind: 'displacement'; readonly fraction: number | null }
);
function commandDraft(box: Element): CommandDraft {
  const keep = keepsState(box);
  return box.querySelector('[data-field=displacement]')
    ? {
        keep,
        kind: 'displacement',
        value: inputValue(box, 'displacement'),
        fraction: readScaled(box, 'displacement', 100),
      }
    : { keep, kind: 'position', value: inputValue(box, 'position') };
}
function restoreCommand(box: Element, draft: CommandDraft): boolean {
  const keep = box.querySelector<HTMLInputElement>('[data-field=keep] input');
  if (keep) keep.checked = draft.keep;
  const percent = box.querySelector<HTMLInputElement>('[data-field=displacement] input');
  if (percent) {
    if (draft.kind === 'displacement') {
      percent.value = percent.defaultValue = draft.value;
      if (draft.fraction !== null) percent.dataset.originalSi = String(draft.fraction);
    }
    return draft.keep || percent.value !== '';
  }
  for (const radio of box.querySelectorAll<HTMLInputElement>('input[type=radio]'))
    radio.checked = draft.kind === 'position' && radio.value === draft.value;
  return draft.keep || !!inputValue(box, 'position');
}
/** Form buffers only. Validation, persistence, history and execution belong to the application/session. */
export function createNetworkControllers(hooks: Hooks) {
  const dialog = (() => {
    const element = $('controllerDialog');
    if (!(element instanceof HTMLDialogElement)) throw new Error('Controller editor requires a dialog');
    return element;
  })();
  const form = $('controllerForm');
  const teaching = teachingDemoButton('teaching:dynamic-controller');
  let id = '',
    sessionId = '',
    physicalRevision = -1,
    saved = '',
    dirty = false;
  const steps = controllerSteps();
  const area = $('controllerActions');
  const targetComponent = () =>
    hooks.editor().document.design.components.find((c) => c.id === inputValue(form, 'target'));
  let previousTarget = '',
    generation = 0,
    version = 0;
  const byAction = new WeakMap<Element, Map<string, CommandDraft>>();
  const conditionDrafts = new WeakMap<Element, Map<string, Element>>();
  function message(text: string, error = false) {
    const status = $('controllerMessage');
    status.textContent = text;
    status.classList.toggle('is-error', error);
  }
  function markDirty() {
    version++;
    dirty = true;
    for (const field of form.querySelectorAll('[aria-invalid]')) field.removeAttribute('aria-invalid');
    message('有未应用的修改');
  }
  function switchTarget(next: string) {
    const target = targetComponent();
    let reset = false;
    for (const row of steps.rows()) {
      const box = row.querySelector<HTMLElement>('[data-command-field]');
      if (!box) continue;
      const drafts = byAction.get(box) ?? new Map<string, CommandDraft>();
      byAction.set(box, drafts);
      const old = commandDraft(box);
      if (previousTarget) drafts.set(previousTarget, old);
      box.innerHTML = commandField(target, row.dataset.stepId ?? '');
      const draft = drafts.get(next) ?? (previousTarget || old.keep ? old : undefined);
      if (draft && !restoreCommand(box, draft) && next) reset = true;
      steps.refresh(row);
    }
    previousTarget = next;
    const owner = controllerOwners(hooks.editor().document, id).get(next);
    if (owner !== undefined) message('该目标已由“' + owner + '”接管，请选择其他元件。', true);
    else if (reset) message('请补全各动作的阀位或排量给定。', true);
    else if (!next) message('请先选择控制目标。');
  }
  function open(componentId: string): void {
    const editor = hooks.editor(),
      project = editor.document;
    const component = project.design.components.find((c) => c.id === componentId);
    if (!component || component.typeId !== 'dynamic-controller') return;
    generation++;
    id = componentId;
    sessionId = editor.documentSessionId;
    physicalRevision = editor.physicsRevision;
    saved = JSON.stringify(component.controller);
    dirty = false;
    $('controllerTitle').textContent = component.label.trim() || id;
    const owners = controllerOwners(project, id);
    const targets = project.design.components.filter((c) => {
      const control = networkDefinition(c.definition.id, c.definition.version)?.control;
      return (
        control === 'position' ||
        (control === 'displacement' && !c.motorDisplacementCurve?.enabled && !c.externalMotorControl)
      );
    });
    const options = targets.map((c) => ({
      value: c.id,
      label: c.label + (owners.has(c.id) ? '（由' + owners.get(c.id) + '接管）' : ''),
    }));
    const free = targets.filter((c) => !owners.has(c.id));
    const savedTargets = new Set(component.controller?.steps.flatMap((s) => s.commands.map((c) => c.componentId)));
    const savedId = savedTargets.size === 1 ? [...savedTargets][0] : undefined;
    const initial = savedId ?? (!component.controller && free.length === 1 ? free[0]?.id : '') ?? '';
    const setup = form.querySelector('.controller-setup');
    if (!setup) throw new Error('Controller settings not mounted');
    setup.innerHTML = `<label>控制器名称${field('controllerName', `<input maxlength="60" value="${esc(component.label)}">`)}</label>
      <label>控制目标${field('target', select([{ value: '', label: targets.length ? '选择换向阀、变量泵或马达' : '没有可用的控制目标' }, ...options], initial))}</label>
      <label>循环次数${field('cycles', number(component.controller?.cycles ?? 1, '循环次数', '1 ～ 100'))}</label>`;
    previousTarget = inputValue(form, 'target');
    area.innerHTML = (component.controller?.steps ?? [undefined])
      .map((step) => actionRow(project, targetComponent(), step))
      .join('');
    steps.sync();
    message(
      component.controller
        ? '关闭后点击顶部“运行”，启动所有控制器。'
        : initial
          ? '已选中唯一可用的目标，请核对动作。'
          : '选择控制目标，再设置动作。',
    );
    if (savedTargets.size > 1) message('原程序含多个目标。请明确选择一个目标用于所有发指令的动作。', true);
    else if (component.controller && !savedTargets.size) message('所有动作均为等待。启动前请至少为一个动作配置指令。');
    else if (!targets.length) message('请先添加换向阀或可由控制器给定排量的变量泵、马达。', true);
    else if (savedId && !previousTarget) message('原控制目标已失效，请重新选择。', true);
    else if (owners.has(previousTarget))
      message('该目标已由“' + owners.get(previousTarget) + '”接管，请重新选择。', true);
    else if (!free.length) message('所有目标都已被其他控制器接管。', true);
    const progress = $('controllerProgress');
    if (progress instanceof HTMLDetailsElement) progress.open = false;
    if (teaching && !teaching.isConnected) $('closeController').before(teaching);
    if (!dialog.open) dialog.showModal();
    $('controllerStepList').scrollTop = 0;
    render();
  }
  function leaf(row: Element): unknown {
    const kind = inputValue(row, 'kind'),
      value = numeric(row, 'value');
    if (kind === 'time') return { kind, durationS: value };
    if (kind === 'pressure-switch')
      return {
        kind,
        componentId: inputValue(row, 'source'),
        contact: inputValue(row, 'contact'),
        holdS: numeric(row, 'hold'),
      };
    if (kind === 'probe-pressure')
      return {
        kind,
        probeId: inputValue(row, 'source'),
        comparison: inputValue(row, 'comparison'),
        holdS: numeric(row, 'hold'),
        thresholdPa: readScaled(row, 'value', 1e-6),
      };
    return {
      kind,
      componentId: inputValue(row, 'source'),
      comparison: inputValue(row, 'comparison'),
      holdS: numeric(row, 'hold'),
      ...(kind === 'position'
        ? { thresholdM: readScaled(row, 'value', 1000) }
        : kind === 'flow'
          ? { portId: inputValue(row, 'port'), thresholdM3PerS: readScaled(row, 'value', 60000) }
          : { portId: inputValue(row, 'port'), thresholdPa: readScaled(row, 'value', 1e-6) }),
    };
  }
  function readCondition(row: Element): unknown {
    const conditions = [...row.querySelectorAll('.controller-condition')].map(leaf);
    // Preserve legacy single leaves as well as explicit single-item groups.
    if (row.hasAttribute('data-leaf') && conditions.length === 1) return conditions[0];
    return { kind: inputValue(row, 'mode'), conditions };
  }
  function issue(root: HTMLElement, key: string, explanation: string): false {
    const row = root.closest<HTMLElement>('.controller-action');
    if (row) steps.activate(row);
    const input = root.querySelector<HTMLElement>('[data-field="' + key + '"] :is(input,select)');
    input?.setAttribute('aria-invalid', 'true');
    input?.focus({ preventScroll: true });
    input?.scrollIntoView({ block: 'nearest' });
    message((row ? '第 ' + (steps.rows().indexOf(row) + 1) + ' 步 · ' : '') + explanation, true);
    return false;
  }
  function checkDraft(): boolean {
    if (!inputValue(form, 'controllerName').trim()) return issue(form, 'controllerName', '请输入控制器名称。');
    const target = targetComponent();
    if (!target && steps.rows().some((row) => !keepsState(row))) return issue(form, 'target', '请选择控制目标。');
    const cycles = numeric(form, 'cycles');
    if (!cycles || !Number.isInteger(cycles) || cycles < 1 || cycles > 100)
      return issue(form, 'cycles', '循环次数应为 1 ～ 100 的整数。');
    for (const row of steps.rows()) {
      if (!inputValue(row, 'name').trim()) return issue(row, 'name', '请输入动作名称。');
      if (!keepsState(row) && displacementTarget(target)) {
        const percent = numeric(row, 'displacement');
        if (percent === null || percent < 0 || percent > 100)
          return issue(row, 'displacement', '排量给定应为 0 ～ 100%。');
      } else if (!keepsState(row) && !inputValue(row, 'position')) return issue(row, 'position', '请选择阀位。');
      const timeout = numeric(row, 'timeout');
      if (timeout === null || timeout < 0.01 || timeout > 3600)
        return issue(row, 'timeout', '超时上限应为 0.01 ～ 3600 s。');
      for (const condition of row.querySelectorAll<HTMLElement>('.controller-condition')) {
        const kind = inputValue(condition, 'kind'),
          v = numeric(condition, 'value');
        if (kind === 'time') {
          if (v === null || v < 0.01 || v > 3600) return issue(condition, 'value', '持续时间应为 0.01 ～ 3600 s。');
          if (v > timeout) return issue(row, 'timeout', '超时上限不能短于持续时间 ' + v + ' s。');
        } else {
          if (!inputValue(condition, 'source')) return issue(condition, 'source', '请先选择有效的测量来源。');
          if ((kind === 'flow' || kind === 'pressure') && !inputValue(condition, 'port'))
            return issue(condition, 'port', '请重新选择油口。');
          if (kind !== 'pressure-switch' && v === null) return issue(condition, 'value', '请输入阈值。');
          const hold = numeric(condition, 'hold');
          if (hold === null || hold < 0.01 || hold > 10)
            return issue(condition, 'hold', '连续满足时间应为 0.01 ～ 10 s。');
          if (hold > timeout) return issue(row, 'timeout', '超时上限不能短于连续满足时间。');
        }
      }
    }
    return true;
  }
  async function save(closeAfter = false): Promise<void> {
    const opened = generation,
      submitted = version;
    const apply = $('saveController'),
      finish = $('finishController');
    if (apply.hasAttribute('disabled')) return;
    if (!checkDraft()) return;

    const editor = hooks.editor(),
      revision = editor.revision,
      documentSession = editor.documentSessionId;
    const target = inputValue(form, 'target');
    const displacement = displacementTarget(targetComponent());
    const program = {
      version: 1,
      cycles: numeric(form, 'cycles'),
      steps: [...form.querySelectorAll('.controller-action')].map((row) => ({
        id: row.getAttribute('data-step-id'),
        name: inputValue(row, 'name'),
        commands: keepsState(row)
          ? []
          : [
              displacement
                ? { componentId: target, kind: 'displacement', source: 'controller', value: percentFraction(row) }
                : { componentId: target, kind: 'position', positionId: inputValue(row, 'position') },
            ],
        until: readCondition(row),
        timeoutS: numeric(row, 'timeout'),
      })),
    };
    const renamed = planNetworkProbe(editor.document, {
      kind: 'rename-controller',
      id,
      name: inputValue(form, 'controllerName'),
    });
    if (!renamed.ok) {
      issue(form, 'controllerName', renamed.diagnostics.map((d) => d.message).join('；'));
      return;
    }
    const plan = planNetworkSequence(renamed.value, id, program);
    if (!plan.ok) {
      const diagnostic = plan.diagnostics[0];
      if (diagnostic?.code === 'CONTROLLER_CONFLICT') {
        issue(form, 'target', '无法保存。' + diagnostic.message);
        return;
      }
      const index = diagnostic?.field.match(/\/steps\/(\d+)/)?.[1];
      const row =
        index === undefined
          ? steps.rows().find((r) => diagnostic?.field === '/control/sequence/' + r.dataset.stepId)
          : steps.rows()[Number(index)];
      if (row) steps.activate(row);
      message(
        (row ? '第 ' + (steps.rows().indexOf(row) + 1) + ' 步 · ' : '') + (diagnostic?.message ?? '请检查动作配置。'),
        true,
      );
      return;
    }
    if (!dirty && saved) {
      if (closeAfter) dialog.close();
      else message('配置已应用，无需重复保存。');
      return;
    }
    apply.setAttribute('disabled', '');
    finish.setAttribute('disabled', '');
    try {
      await hooks.simulation.controllerAction('sequence-stop');
    } finally {
      apply.removeAttribute('disabled');
      finish.removeAttribute('disabled');
    }
    if (opened !== generation || !dialog.open) return;
    if (submitted !== version) {
      message('输入已改变，请核对后重新应用。', true);
      return;
    }
    if (editor !== hooks.editor() || editor.revision !== revision || documentSession !== sessionId || !dialog.open) {
      message('工程已改变，请重新双击控制器载入配置。');
      return;
    }
    // Save only after the old automatic writer has acknowledged stopping.
    if (['running', 'paused', 'failed'].includes(hooks.simulation.runtime?.sequence?.status ?? '')) {
      message('旧控制器尚未确认停止，保留当前输入，请重试停止。');
      return;
    }
    const previous = saved;
    saved = JSON.stringify(plan.value.design.components.find((c) => c.id === id)?.controller);
    if (!hooks.apply(plan.value)) {
      saved = previous;
      return;
    }
    dirty = false;
    message(
      program.steps.every((step) => !step.commands.length)
        ? '已应用等待草稿，未接管元件。启动前请至少为一个动作配置指令。'
        : '配置已应用到工程。请记得保存工程文件。',
    );
    if (closeAfter) dialog.close();
  }
  function percentFraction(row: Element): number | null {
    return readScaled(row, 'displacement', 100);
  }
  function render(): void {
    if (dialog.open) {
      const e = hooks.editor(),
        c = e.document.design.components.find((c) => c.id === id);
      if (
        e.documentSessionId !== sessionId ||
        e.physicsRevision !== physicalRevision ||
        !c ||
        JSON.stringify(c.controller) !== saved
      ) {
        dialog.close();
        return;
      }
      $('controllerTitle').textContent = c.label.trim() || id;
      for (const option of form.querySelectorAll<HTMLOptionElement>(
        '.controller-condition[data-kind="probe-pressure"] [data-field="source"] option',
      )) {
        const probe = e.document.controlProbes?.find((p) => p.id === option.value);
        if (probe && option.textContent !== networkProbeName(e.document, probe))
          option.textContent = networkProbeName(e.document, probe);
      }
    }
    const views = hooks.simulation.invalidated ? [] : (hooks.simulation.runtime?.controllers ?? []);
    const status = { running: '运行中', paused: '已暂停', completed: '已完成', stopped: '已停止', failed: '故障' };
    if (dialog.open) {
      const current = views.find((v) => v.componentId === id);
      const running = views.some((v) => ['running', 'paused', 'failed'].includes(v.status));
      $('stopControllers').hidden = !running;
      $('controllerProgress').hidden = !views.length;
      const progress = $('controllerProgress').querySelector('summary span');
      const detail = current
        ? status[current.status] + ' · 第 ' + current.cycle + '/' + current.cycles + ' 轮 · ' + current.stepName
        : views.length + ' 个控制器';
      if (progress && progress.textContent !== detail) progress.textContent = detail;
      steps.markRunning(
        current && ['running', 'paused'].includes(current.status)
          ? hooks.editor().document.design.components.find((c) => c.id === id)?.controller?.steps[current.stepIndex]?.id
          : undefined,
      );
      const content =
        views
          .map((v) => {
            const owner = hooks.editor().document.design.components.find((c) => c.id === v.componentId),
              step = owner?.controller?.steps[v.stepIndex];
            return `<p><strong>${esc((owner?.label ?? v.label).trim() || v.componentId)} · ${status[v.status]}</strong> 第 ${v.cycle}/${v.cycles} 轮 · 动作 ${v.stepIndex + 1}：${esc(v.stepName)} · ${v.elapsedS.toFixed(2)} s<br>${esc(step ? sequenceConditionText(step.until, hooks.editor().document) : v.condition)}<br>${esc(v.message)}</p>`;
          })
          .join('') || '<p>控制器尚未启动。</p>';
      if ($('controllerRuntime').innerHTML !== content) $('controllerRuntime').innerHTML = content;
    }
    const summary = views
      .map((v) => `${v.label.trim() || v.componentId}：${status[v.status]}，${v.stepName} (${v.cycle}/${v.cycles})`)
      .join('；');
    if ($('controllerSummary').textContent !== summary) $('controllerSummary').textContent = summary;
  }
  function changeKind(row: HTMLElement, kind: string) {
    const current = row.querySelector('.condition-fields');
    if (!current) return;
    const drafts = conditionDrafts.get(row) ?? new Map<string, Element>();
    conditionDrafts.set(row, drafts);
    drafts.set(row.dataset.kind ?? 'time', current);
    let next = drafts.get(kind);
    if (!next) {
      next = document.createElement('div');
      next.className = 'condition-fields';
      next.innerHTML = conditionFields(hooks.editor().document, kind);
    }
    row.dataset.kind = kind;
    current.replaceWith(next);
  }
  function duplicate(row: HTMLElement) {
    const copy = row.cloneNode(true);
    if (!(copy instanceof HTMLElement)) return;
    const stepId = crypto.randomUUID();
    copy.dataset.stepId = stepId;
    for (const input of copy.querySelectorAll<HTMLInputElement>('input[type=radio]')) input.name = 'valve-' + stepId;
    const selects = row.querySelectorAll('select');
    copy.querySelectorAll('select').forEach((el, i) => {
      const src = selects[i];
      if (src) el.value = src.value;
    });
    const old = row.querySelector('[data-command-field]'),
      box = copy.querySelector('[data-command-field]');
    if (old && box) byAction.set(box, new Map(byAction.get(old)));
    const input = copy.querySelector<HTMLInputElement>('[data-field="name"] input');
    if (input) input.value = (input.value || '新动作').slice(0, 75) + ' 副本';
    row.after(copy);
    steps.sync(copy);
    input?.select();
  }
  function setup(): void {
    for (const name of ['closeController', 'cancelController']) $(name).addEventListener('click', () => dialog.close());
    $('saveController').addEventListener('click', () => void save());
    $('finishController').addEventListener('click', () => void save(true));
    $('stopControllers').addEventListener('click', () => void hooks.simulation.controllerAction('sequence-stop'));
    form.addEventListener('controller-order', (event) => {
      if (event.target instanceof HTMLElement) {
        steps.reordered(event.target);
        markDirty();
      }
    });
    form.addEventListener('input', (event) => {
      markDirty();
      if (!(event.target instanceof HTMLInputElement)) return;
      const row = event.target.closest<HTMLElement>('.controller-action');
      if (row) steps.refresh(row);
      steps.timing();
    });
    form.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLSelectElement)) return;
      if (target.closest('[data-field=target]')) {
        switchTarget(target.value);
        return;
      }
      const condition = target.closest<HTMLElement>('.controller-condition');
      if (condition && target.closest('[data-field=kind]')) changeKind(condition, target.value);
      if (condition && target.closest('[data-field=source]')) {
        const c = hooks.editor().document.design.components.find((c) => c.id === target.value);
        const port = condition.querySelector('[data-field=port]');
        if (port) port.innerHTML = select(portChoices(c), '');
      }
      const row = target.closest<HTMLElement>('.controller-action');
      if (row) steps.refresh(row);
      steps.timing();
    });
    form.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const b = event.target.closest('button');
      if (!b || b.matches('.controller-step')) return;
      const row = b.closest<HTMLElement>('.controller-action');
      markDirty();
      if (b.id === 'addControllerAction' && area.childElementCount < 50) {
        area.insertAdjacentHTML('beforeend', actionRow(hooks.editor().document, targetComponent()));
        const next = area.lastElementChild;
        if (next instanceof HTMLElement) {
          steps.sync(next);
          next.querySelector<HTMLInputElement>('[data-field=name] input')?.select();
        }
      }
      if (!row) return;
      if (b.hasAttribute('data-copy-action') && area.childElementCount < 50) {
        duplicate(row);
        return;
      }
      if (b.hasAttribute('data-remove-action') && area.childElementCount > 1) {
        const next = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        if (next instanceof HTMLElement) steps.sync(next);
        return;
      }
      if (b.hasAttribute('data-up-action') && row.previousElementSibling)
        area.insertBefore(row, row.previousElementSibling);
      if (b.hasAttribute('data-down-action') && row.nextElementSibling) area.insertBefore(row.nextElementSibling, row);
      const conditions = row.querySelector('.controller-conditions');
      if (conditions && b.hasAttribute('data-remove-condition') && conditions.childElementCount > 1)
        b.closest('.controller-condition')?.remove();
      if (conditions && b.hasAttribute('data-add-condition') && conditions.childElementCount < 8) {
        conditions.insertAdjacentHTML('beforeend', conditionRow(hooks.editor().document));
        conditions.lastElementChild?.querySelector('select')?.focus();
      }
      steps.sync(row);
    });
  }
  return { open, render, setup };
}
