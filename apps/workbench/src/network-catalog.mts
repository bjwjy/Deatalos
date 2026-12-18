import {
  previewNetworkCatalog,
  type NetworkCatalogPreview,
  type NetworkDraftSession,
  type NetworkGoalPreview,
} from '@hyd/application';
import { componentDisplayName, networkProbeName } from '@hyd/domain';
import type { NetworkDutyReportRequest } from '@hyd/engineering';
import { escapeHtml as esc } from './network-dom.mjs';
interface CatalogHooks {
  editor(): NetworkDraftSession;
  readDuty(): NetworkDutyReportRequest;
  source(): string;
  alternativeCount(): number;
  chooseSource(index: number): void;
  selectedGoal(): { readonly preview: NetworkGoalPreview; readonly index: number } | null;
  exportCalculation(): string;
  exportCatalog(preview: NetworkCatalogPreview): void;
  uid(prefix: string): string;
}
/** Form buffers only. The application owns calculations, locks and frozen exports. */
export function createNetworkCatalog(root: HTMLElement, hooks: CatalogHooks) {
  root.className = 'catalog-tools';
  root.innerHTML =
    '<div class="duty-page-scroll">' +
    '<div class="catalog-origin"><strong data-catalog-source></strong><select data-catalog-pick aria-label="切换资料来源"></select></div>' +
    '<details data-catalog-parts><summary>涉及元件</summary><div data-catalog-components></div></details>' +
    '<div class="catalog-kinds" role="group" aria-label="导出内容">' +
    '<button type="button" data-document="catalog" aria-pressed="true"><b>选型检索任务书</b><span>元件规格、检索条件与待核项</span></button>' +
    '<button type="button" data-document="calculation" aria-pressed="false"><b>计算书</b><span>工况目标、核算过程与结果</span></button></div>' +
    '<label class="catalog-compact">导出内容<select data-catalog-kind><option value="catalog">选型检索任务书</option><option value="calculation">计算书</option></select></label>' +
    '<details class="catalog-settings" open><summary>产品检索设置</summary><div class="calculation-condition-grid"><label>采购地区<input data-catalog-region value="中国" maxlength="80"></label><label>油液<select data-catalog-fluid><option value="unconfirmed">尚未确认</option><option value="mineral">矿物液压油</option><option value="HFA">HFA水基介质</option></select></label><label>产品检索偏好<select data-catalog-custom><option value="standard-only">优先标准目录产品</option><option value="allow-custom">允许询问定制</option></select></label><label>本次目标泵的规格备选数<select data-catalog-limit><option selected>1</option><option>2</option></select></label></div></details>' +
    '<p data-catalog-status role="status"></p><div data-catalog-result></div></div>' +
    '<div class="calculation-main-actions"><button type="button" data-duty-page="goal">← 方案比较</button><button type="button" data-catalog-inspect>查看选型结果</button><button type="button" data-catalog-preview class="primary">预览并导出任务书</button></div>';

  function node(selector: string): HTMLElement {
    const e = root.querySelector<HTMLElement>(selector);
    if (!e) throw new Error('Catalog view element missing: ' + selector);
    return e;
  }
  const text = (selector: string) => {
    const e = node(selector);
    return e instanceof HTMLInputElement || e instanceof HTMLSelectElement ? e.value : '';
  };
  function invalidate(message = '') {
    node('[data-catalog-result]').textContent = '';
    node('[data-catalog-status]').textContent = message;
  }
  const kind = root.querySelector<HTMLSelectElement>('[data-catalog-kind]')!;
  function showKind(): void {
    const calculation = kind.value === 'calculation';
    for (const option of root.querySelectorAll<HTMLElement>('[data-document]'))
      option.setAttribute('aria-pressed', String(option.dataset.document === kind.value));
    node('.catalog-settings').hidden = calculation;
    node('[data-catalog-inspect]').hidden = calculation;
    node('[data-catalog-preview]').textContent = calculation ? '预览并导出计算书' : '预览并导出任务书';
  }
  kind.addEventListener('change', showKind);
  for (const option of root.querySelectorAll<HTMLElement>('[data-document]')) {
    option.addEventListener('click', () => {
      if (kind.value === option.dataset.document) return;
      kind.value = option.dataset.document ?? 'catalog';
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  function generate(open: boolean) {
    invalidate();
    if (text('[data-catalog-kind]') === 'calculation') {
      node('[data-catalog-status]').textContent = hooks.exportCalculation();
      return;
    }
    const result = previewNetworkCatalog(
      hooks.editor(),
      {
        ...hooks.readDuty(),
        region: text('[data-catalog-region]'),
        fluid: text('[data-catalog-fluid]'),
        customization: text('[data-catalog-custom]'),
        limit: Number(text('[data-catalog-limit]')),
      },
      { snapshotId: hooks.uid('selection'), capturedAt: new Date().toISOString() },
      hooks.selectedGoal() ?? undefined,
    );
    if (!result.ok) {
      node('[data-catalog-status]').textContent = result.diagnostics.map((d) => d.message).join('；');
      return;
    }
    const preview = result.value;
    const p = preview.plan;
    const returnOnly = p.duty?.phases.every((phase) => phase.springReturn !== undefined);
    node('[data-catalog-status]').textContent = p.coverage.complete
      ? returnOnly
        ? '本次只有弹簧回程，任务书保留回程和元件条件。'
        : `已准备 ${p.candidates.length} 个泵规格备选，其他元件条件列在任务书中。`
      : `可导出 ${p.targets.length} 个元件或测点的参数与待核项。工况尚未完整核算，泵规格待复核。`;
    node('[data-catalog-result]').innerHTML =
      '<table class="metric-table"><thead><tr><th>检索目标</th><th>排量 cm³/rev</th><th>公称压力目标 MPa</th><th>估计流量 L/min</th></tr></thead><tbody>' +
      p.candidates
        .map(
          (c) =>
            `<tr><td>${esc(c.code)}</td><td>${(c.displacementM3PerRev * 1e6).toPrecision(5)}</td><td>${c.nominalPressurePa / 1e6}</td><td>${(c.estimatedFlowM3PerS * 60000).toPrecision(5)}</td></tr>`,
        )
        .join('') +
      '</tbody></table>' +
      (p.coverage.complete && !returnOnly && !p.candidates.length
        ? '<p>无已验证的标准目标。两种任务书仍可交接原始需求与待查项。</p>'
        : '') +
      '<details><summary>选型核查提示</summary>' +
      p.rejected
        .slice(0, 3)
        .map((c) => `<p>${esc(c.code)}：${esc(c.reasons.join('；'))}</p>`)
        .join('') +
      '<ul>' +
      p.missing.map((s) => '<li>' + esc(s) + '</li>').join('') +
      '</ul></details>';
    if (!p.candidates.length) node('[data-catalog-result]').querySelector('table')?.remove();
    if (open) hooks.exportCatalog(preview);
    else node('[data-catalog-status]').scrollIntoView({ block: 'start' });
  }
  node('[data-catalog-inspect]').addEventListener('click', () => generate(false));
  node('[data-catalog-preview]').addEventListener('click', () => generate(true));
  const picker = root.querySelector<HTMLSelectElement>('[data-catalog-pick]')!;
  picker.addEventListener('change', () => {
    hooks.chooseSource(Number(picker.value));
    refreshSource();
  });
  function refreshSource(): void {
    const source = '资料来源 · ' + hooks.source();
    if (source !== node('[data-catalog-source]').textContent) invalidate();
    node('[data-catalog-source]').textContent = source;
    const selected = hooks.selectedGoal();
    const count = hooks.alternativeCount();
    picker.hidden = !count;
    picker.replaceChildren(new Option('切换来源…', ''), new Option('当前设计', '-1'));
    picker.options[0]!.disabled = true;
    for (let i = 0; i < count; i++) picker.add(new Option('方案 ' + (i + 1) + ' · 未应用', String(i)));
    picker.value = '';
    const project = selected?.preview.plan.alternatives[selected.index]?.document ?? hooks.editor().document;
    node('[data-catalog-parts] summary').textContent =
      '涉及元件 ' + project.design.components.length + ' 个 · 测点 ' + (project.controlProbes?.length ?? 0) + ' 个';
    node('.duty-page-scroll').scrollTop = 0;
    showKind();
    node('[data-catalog-components]').innerHTML =
      '<div class="catalog-component-list">' +
      project.design.components
        .map((item) => '<span>' + esc(item.label || componentDisplayName(item.typeId, item.definition.id)) + '</span>')
        .join('') +
      (project.controlProbes ?? [])
        .map((probe) => '<span>' + esc(networkProbeName(project, probe)) + '</span>')
        .join('') +
      '</div>';
  }
  root.addEventListener('calculation:catalog', refreshSource);
  return {
    invalidate,
    reset() {
      invalidate();
      const region = node('[data-catalog-region]');
      if (region instanceof HTMLInputElement) region.value = '中国';
      for (const [selector, value] of [
        ['[data-catalog-fluid]', 'unconfirmed'],
        ['[data-catalog-custom]', 'standard-only'],
        ['[data-catalog-limit]', '1'],
      ]) {
        if (!selector || !value) continue;
        const e = node(selector);
        if (e instanceof HTMLSelectElement) e.value = value;
      }
    },
  };
}
