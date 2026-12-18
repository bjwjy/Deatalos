import { networkObjectDisplayName, valueReasonDisplay } from '@hyd/domain';
import { displayNetworkQuantity } from '@hyd/engineering';
import type { NetworkDraftSession } from '@hyd/application';
import type { NetworkCanvas } from './network-canvas-controller.mjs';
import type { NetworkRuntime } from './network-runtime-controller.mjs';
import { element, escapeHtml as esc } from './network-dom.mjs';

interface Hooks {
  editor(): NetworkDraftSession;
  canvas: NetworkCanvas;
  simulation: NetworkRuntime;
  refresh(): Promise<unknown>;
  notify(message: string): void;
}
/** Compact views consume the existing capture and calculation form; they own no calculations or history. */
export function createNetworkShortcutPanels(hooks: Hooks) {
  const data = element('shortcutResults');
  const dataChoices = document.createElement('details');
  dataChoices.className = 'shortcut-field-picker';
  element('resultData').append(dataChoices);
  const readoutChoices = new Map<string, string[]>();
  let readoutKey = '';
  const run = document.createElement('div');
  run.id = 'shortcutControllerProgress';
  element('runStatusPanel').append(run);
  let lastData = '',
    lastRun = '';
  function renderData(): void {
    const editor = hooks.editor(),
      capture = hooks.simulation.capture,
      runtime = hooks.simulation.runtime;
    const chosen = hooks.canvas.selections.length === 1 ? hooks.canvas.selections[0] : undefined;
    const valid =
      capture &&
      runtime?.status === 'ready' &&
      !hooks.simulation.invalidated &&
      capture.view.point.identity.documentSessionId === editor.documentSessionId &&
      capture.view.point.identity.physicsRevision === editor.physicsRevision &&
      (capture.selection === 'history' ||
        capture.view.point.identity.simulationSessionId === runtime?.identity?.simulationSessionId)
        ? capture
        : null;
    const stamp = JSON.stringify([chosen, valid?.snapshotId, editor.documentSessionId, editor.physicsRevision]);
    if (stamp === lastData) return;
    lastData = stamp;
    const available = chosen
      ? (valid?.view.quantities.filter((q) => q.objectKind === chosen.kind && q.objectId === chosen.id) ?? [])
      : [];
    const component =
      chosen?.kind === 'component' ? editor.document.design.components.find((c) => c.id === chosen.id) : undefined;
    readoutKey = component ? component.definition.id + ':' + component.definition.version : (chosen?.kind ?? '');
    const preferred: Readonly<Record<string, readonly string[]>> = {
      cylinder: ['position', 'velocity', 'A.pressure'],
      motor: ['angularVelocity', 'idealHydraulicTorque', 'A.pressure'],
      pump: ['P.flow', 'P.pressure'],
    };
    if (available.length && !readoutChoices.has(readoutKey)) {
      const defaults = (preferred[component?.typeId ?? ''] ?? []).filter((field) =>
        available.some((q) => q.field === field),
      );
      let fields = defaults.length
        ? defaults
        : available.slice(0, chosen?.kind === 'connection' ? 4 : 3).map((q) => q.field);
      try {
        const saved = localStorage.getItem('hydraulic-shortcut-readouts-v1:' + readoutKey);
        if (saved !== null) {
          const raw: unknown = JSON.parse(saved);
          if (
            Array.isArray(raw) &&
            raw.length <= available.length &&
            raw.every((field) => typeof field === 'string' && available.some((q) => q.field === field))
          )
            fields = raw.filter((field): field is string => typeof field === 'string');
        }
      } catch {
        hooks.notify('无法读取卡片数据字段偏好，已使用常用读数。');
      }
      readoutChoices.set(readoutKey, fields);
    }
    const quantities = (readoutChoices.get(readoutKey) ?? []).flatMap((field) => {
      const value = available.find((q) => q.field === field);
      return value ? [value] : [];
    });
    dataChoices.hidden = !chosen;
    dataChoices.innerHTML =
      '<summary>高级：卡片显示项</summary><div class="shortcut-field-options">' +
      available
        .map(
          (q) =>
            '<label><input type="checkbox" data-shortcut-readout="' +
            esc(q.field) +
            '" ' +
            (readoutChoices.get(readoutKey)?.includes(q.field) ? 'checked' : '') +
            '>' +
            esc(q.label) +
            '</label>',
        )
        .join('') +
      '</div>' +
      (available.length ? '' : '<p class="muted">取得有效捕获后可选择显示项。</p>');
    const name = chosen ? networkObjectDisplayName(editor.document, chosen.kind, chosen.id) : '';
    const title = element('statusPanels').querySelector<HTMLElement>('[data-status-panel="results"] .c1-move');
    if (title) {
      title.textContent = '运行数据' + (name ? ' · ' + name : '');
      title.title = title.textContent;
    }
    data.innerHTML = `<div class="c2-readout-toolbar"><span>${valid ? `${valid.selection === 'history' ? '历史捕获' : '当前捕获'} · ${valid.view.point.identity.timeS.toPrecision(5)} s` : ''}</span><button type="button" class="c1-link" data-shortcut-refresh>刷新</button></div><dl class="c2-readouts">${
      quantities
        .map((q) => {
          const display = displayNetworkQuantity(q);
          const value =
            display.value.kind === 'known'
              ? display.value.value.toPrecision(5)
              : (display.value.kind === 'unknown' ? '未知' : '不适用') +
                '：' +
                valueReasonDisplay(display.value.reason);
          return `<div><dt>${esc(q.label)}</dt><dd><span>${esc(value)}</span><small>${esc(display.unit)}</small></dd></div>`;
        })
        .join('') || `<p class="c1-empty">${chosen ? '暂无可显示的运行量' : '选择元件或管路'}</p>`
    }</dl>`;
    data.dataset.snapshotId = valid?.snapshotId ?? '';
    data.dataset.objectId = chosen?.id ?? '';
    data
      .querySelector('[data-shortcut-refresh]')
      ?.addEventListener('click', () => element('refreshCurvePreview').click());
  }
  function render(): void {
    renderData();
    const runtime = hooks.simulation.runtime,
      editor = hooks.editor();
    const views =
      !hooks.simulation.invalidated &&
      runtime?.identity?.documentSessionId === editor.documentSessionId &&
      runtime.identity.physicsRevision === editor.physicsRevision
        ? (runtime.controllers ?? [])
        : [];
    const configured = editor.document.design.components.filter((c) => c.controller);
    const phase =
      runtime?.status === 'ready' && !hooks.simulation.invalidated
        ? runtime.running
          ? 'running'
          : views.length > 0 && views.every((v) => v.status === 'completed')
            ? 'completed'
            : 'paused'
        : 'empty';
    const phaseLabel = { running: '运行中', paused: '已暂停', completed: '已完成', empty: '未初始化' }[phase];
    if (run.dataset.phase !== phase) run.dataset.phase = phase;
    if (run.dataset.phaseLabel !== phaseLabel) run.dataset.phaseLabel = phaseLabel;
    const phaseNode = document.getElementById('shortcutRunPhase');
    if (phaseNode) {
      if (phaseNode.textContent !== phaseLabel) phaseNode.textContent = phaseLabel;
      if (phaseNode.dataset.phase !== phase) phaseNode.dataset.phase = phase;
    }
    const runStamp = JSON.stringify([
      configured.map((component) => [
        component.id,
        component.label,
        component.controller?.cycles,
        component.controller?.steps.length,
      ]),
      views.map((view) => [view.componentId, view.status, view.cycle, view.cycles, view.stepName, view.stepIndex]),
      phase,
    ]);
    if (runStamp !== lastRun) {
      lastRun = runStamp;
      const names = { running: '运行中', paused: '已暂停', completed: '已完成', stopped: '已停止', failed: '故障' };
      run.innerHTML =
        configured
          .map((component) => {
            const config = component.controller;
            if (!config) return '';
            const view = views.find((v) => v.componentId === component.id);
            return `<div class="c1-controller"><div class="c1-controller-line"><strong>${esc(component.label.trim() || component.id)}</strong><span>${view ? names[view.status] : '未启动'}（${view ? view.cycle : '—'} / ${view ? view.cycles : config.cycles}）</span></div><div class="c1-controller-line"><span>${esc(view?.stepName ?? '等待启动')}</span><span>动作 ${view ? view.stepIndex + 1 : '—'} / ${config.steps.length}</span></div></div>`;
          })
          .join('') || '<p class="c1-empty">暂无动态控制器</p>';
      element('controllerSummary').hidden = true;
    }
  }
  dataChoices.addEventListener('change', (event) => {
    if (!(event.target instanceof HTMLInputElement) || !event.target.dataset.shortcutReadout) return;
    const fields = [...dataChoices.querySelectorAll<HTMLInputElement>('[data-shortcut-readout]:checked')].flatMap(
      (input) => (input.dataset.shortcutReadout ? [input.dataset.shortcutReadout] : []),
    );
    readoutChoices.set(readoutKey, fields);
    try {
      localStorage.setItem('hydraulic-shortcut-readouts-v1:' + readoutKey, JSON.stringify(fields));
    } catch {
      hooks.notify('卡片显示已调整，但本机偏好无法保存。');
    }
    lastData = '';
    renderData();
  });
  return { render };
}
