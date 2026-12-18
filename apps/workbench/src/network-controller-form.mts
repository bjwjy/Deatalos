import {
  isLinearActuatorType,
  networkDefinition,
  networkProbeName,
  networkValvePositions,
  type NetworkProject,
  type NetworkSequenceStep,
  type SequenceLeafCondition,
} from '@hyd/domain';
import { escapeHtml as esc } from './network-dom.mjs';

type Choice = { value: string; label: string };
type Component = NetworkProject['design']['components'][number];
export const field = (key: string, content: string) => `<span data-field="${key}">${content}</span>`;
export function select(options: readonly Choice[], selected: string, missing = '请选择') {
  const unknown = selected && !options.some((o) => o.value === selected);
  const items =
    unknown || !options.length
      ? [{ value: '', label: unknown ? '原选择已失效，请重新选择' : missing }, ...options]
      : options;
  return `<select>${items.map((o) => `<option value="${esc(o.value)}"${o.value === selected ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
}
export const number = (value: unknown, label: string, placeholder = '请输入', original?: number) =>
  `<input type="number" step="any" ${original === undefined ? '' : 'data-original-si="' + original + '"'} value="${esc(value)}" aria-label="${esc(label)}" placeholder="${esc(placeholder)}">`;
export function inputValue(root: ParentNode, key: string): string {
  const group = root.querySelector('[data-field="' + key + '"]');
  return (
    group?.querySelector<HTMLInputElement | HTMLSelectElement>('input:checked, input:not([type=radio]),select')
      ?.value ?? ''
  );
}
export function numeric(root: ParentNode, key: string): number | null {
  const v = inputValue(root, key).trim();
  return v && Number.isFinite(Number(v)) ? Number(v) : null;
}
// Display conversion can create binary tails (0.1796 m → 179.60000000000002 mm).
// Preserve the original SI value on unrelated edits, including copied actions.
export function readScaled(row: Element, key: string, scale: number): number | null {
  const input = row.querySelector<HTMLInputElement>('[data-field="' + key + '"] input');
  if (input && input.dataset.originalSi !== undefined && input.value === input.defaultValue)
    return Number(input.dataset.originalSi);
  const value = numeric(row, key);
  return value === null ? null : scale < 1 ? value * (1 / scale) : value / scale;
}
function displayScaled(v: number): number {
  const short = Number(v.toPrecision(15));
  return Math.abs(short - v) <= Number.EPSILON * Math.abs(v) * 2 ? short : v;
}
const names = { extend: '前进位', neutral: '中位', retract: '退回位' };
export const displacementTarget = (target?: Component) =>
  target && networkDefinition(target.definition.id, target.definition.version)?.control === 'displacement';
export const keepsState = (row: ParentNode) => !!row.querySelector('[data-field="keep"] input:checked');

// Only a newly created action gets a default position. An empty saved command is a wait.
export function commandField(target: Component | undefined, id: string, step?: NetworkSequenceStep) {
  const command = step?.commands[0];
  const caption = !target ? '执行指令' : displacementTarget(target) ? '排量给定（%）' : '阀位';
  const keep = step?.commands.length === 0;
  const header = `<div class="controller-command-head"><span class="controller-caption">${caption}</span>
    <label data-field="keep"><input type="checkbox"${keep ? ' checked' : ''}>保持当前状态（不发指令）</label></div>`;
  const wait = '<span class="controller-wait">本步只等待结束条件</span>';
  if (!target) return header + wait + '<span class="controller-no-command">先选择上方的控制目标</span>';
  if (displacementTarget(target)) {
    const value = command?.kind === 'displacement' ? command.value : undefined;
    return (
      header +
      wait +
      field(
        'displacement',
        number(value === undefined ? '' : displayScaled(value * 100), '排量给定 %', '0 ～ 100', value),
      )
    );
  }
  const positions = networkValvePositions(target);
  const chosen = command?.kind === 'position' ? command.positionId : step ? undefined : positions[0];
  const options = positions
    .map(
      (p) =>
        `<label><input type="radio" name="valve-${esc(id)}" value="${p}"${p === chosen ? ' checked' : ''}><span>${names[p]}</span></label>`,
    )
    .join('');
  return header + wait + `<div role="radiogroup" aria-label="阀位">${field('position', options)}</div>`;
}
const kinds = [
  { value: 'time', label: '本步计时' },
  { value: 'position', label: '液压缸位置' },
  { value: 'probe-pressure', label: '压力表读数' },
  { value: 'pressure-switch', label: '压力开关触点' },
  { value: 'pressure', label: '油口表压' },
  { value: 'flow', label: '油口流量' },
];
const choices = (items: readonly { id: string; label: string }[]) =>
  items.map((c) => ({ value: c.id, label: c.label }));
export function portChoices(c?: Component) {
  return (
    networkDefinition(c?.definition.id ?? '', c?.definition.version ?? 0)
      ?.ports.filter((p) => p.domain === 'hydraulic')
      .map((p) => ({ value: p.id, label: p.id })) ?? []
  );
}
function sourceOptions(project: NetworkProject, kind: string) {
  const items = project.design.components;
  if (kind === 'probe-pressure')
    return (project.controlProbes ?? []).map((p) => ({ value: p.id, label: networkProbeName(project, p) }));
  if (kind === 'pressure-switch') return choices(items.filter((c) => c.typeId === 'adjustable-pressure-switch'));
  if (kind === 'position') return choices(items.filter((c) => isLinearActuatorType(c.typeId)));
  const sources = items.filter((c) => portChoices(c).length);
  if (kind === 'flow') sources.sort((a, b) => Number(b.typeId === 'flow-meter') - Number(a.typeId === 'flow-meter'));
  return choices(sources);
}
export function conditionFields(project: NetworkProject, kind: string, c?: SequenceLeafCondition): string {
  if (kind === 'time')
    return `<label>持续时间（s）${field('value', number(c?.kind === 'time' ? c.durationS : 1, '本步时间 s', '0.01 ～ 3600'))}</label>`;
  const sources = sourceOptions(project, kind);
  const id =
    c && c.kind !== 'time' ? (c.kind === 'probe-pressure' ? c.probeId : c.componentId) : (sources[0]?.value ?? '');
  const empty =
    kind === 'probe-pressure'
      ? '请先添加压力表'
      : kind === 'pressure-switch'
        ? '请先添加压力开关'
        : kind === 'position'
          ? '请先添加液压缸'
          : '没有可用油口';
  const source = `<label class="controller-source">测量来源${field('source', select(sources, id, empty))}</label>`;
  const hold = `<label>连续满足（s）${field('hold', number(c && c.kind !== 'time' ? c.holdS : 0.02, '连续满足 s', '0.01 ～ 10'))}</label>`;
  if (kind === 'pressure-switch')
    return (
      source +
      `<label>触点状态${field(
        'contact',
        select(
          [
            { value: 'closed', label: '闭合' },
            { value: 'open', label: '断开' },
          ],
          c?.kind === 'pressure-switch' ? c.contact : 'closed',
        ),
      )}</label>` +
      hold
    );
  const ports =
    kind === 'pressure' || kind === 'flow' ? portChoices(project.design.components.find((item) => item.id === id)) : [];
  const port =
    kind === 'pressure' || kind === 'flow'
      ? `<label>油口${field('port', select(ports, c?.kind === 'pressure' || c?.kind === 'flow' ? c.portId : (ports[0]?.value ?? '')))}</label>`
      : '';
  const comparison = select(
    [
      { value: 'gte', label: '≥ 大于等于' },
      { value: 'lte', label: '≤ 小于等于' },
    ],
    c && 'comparison' in c ? c.comparison : 'gte',
  );
  const unit = kind === 'position' ? 'mm' : kind === 'flow' ? 'L/min' : 'MPa';
  const original =
    c?.kind === 'position'
      ? c.thresholdM
      : c?.kind === 'flow'
        ? c.thresholdM3PerS
        : c?.kind === 'pressure' || c?.kind === 'probe-pressure'
          ? c.thresholdPa
          : undefined;
  const value =
    c?.kind === 'position'
      ? c.thresholdM * 1000
      : c?.kind === 'flow'
        ? c.thresholdM3PerS * 60000
        : c?.kind === 'pressure' || c?.kind === 'probe-pressure'
          ? c.thresholdPa / 1e6
          : '';
  return (
    source +
    port +
    `<label>比较方式${field('comparison', comparison)}</label><label>阈值（${unit}）${field('value', number(typeof value === 'number' ? displayScaled(value) : value, '阈值 ' + unit, '请输入', original))}</label>` +
    hold +
    (kind === 'flow' ? '<small>流入油口为正。流量计 A 口的正值表示 A → B。</small>' : '')
  );
}
export function conditionRow(project: NetworkProject, c?: SequenceLeafCondition) {
  const kind = c?.kind ?? 'time';
  return `<div class="controller-condition" data-kind="${kind}">
    <label>条件类型${field('kind', select(kinds, kind))}</label>
    <div class="condition-fields">${conditionFields(project, kind, c)}</div>
    <button type="button" data-remove-condition aria-label="删除条件" title="删除条件">×</button></div>`;
}
export function actionRow(project: NetworkProject, target: Component | undefined, step?: NetworkSequenceStep) {
  const condition = step?.until;
  const leaves =
    condition?.kind === 'all' || condition?.kind === 'any'
      ? condition.conditions
      : condition
        ? [condition]
        : [undefined];
  const id = step?.id ?? crypto.randomUUID();
  const single = condition && condition.kind !== 'all' && condition.kind !== 'any';
  return `<section class="controller-action" data-step-id="${esc(id)}"${single ? ' data-leaf' : ''} hidden>
    <div class="controller-edit-heading"><strong></strong><div>
      <button type="button" data-up-action aria-label="上移动作" title="上移">↑</button>
      <button type="button" data-down-action aria-label="下移动作" title="下移">↓</button>
      <button type="button" data-copy-action>复制</button>
      <button type="button" data-remove-action>删除</button>
    </div></div>
    <div class="controller-fields">
      <label>动作名称${field('name', `<input value="${esc(step?.name ?? '新动作')}" placeholder="例如，夹紧工件" maxlength="80">`)}</label>
      <div class="b2-action-core"><div data-command-field>${commandField(target, id, step)}</div>
      <label>超时上限（s）${field('timeout', number(step?.timeoutS ?? 5, '等待超时 s', '0.01 ～ 3600'))}</label></div>
      <div class="controller-until"><strong>结束条件</strong>
        <label>条件关系${field(
          'mode',
          select(
            [
              { value: 'all', label: '全部满足（且）' },
              { value: 'any', label: '任一满足（或）' },
            ],
            condition?.kind === 'any' ? 'any' : 'all',
          ),
        )}</label>
        <button type="button" data-add-condition>＋ 添加条件</button></div>
      <div class="controller-conditions">${leaves.map((c) => conditionRow(project, c)).join('')}</div>
    </div>
  </section>`;
}
