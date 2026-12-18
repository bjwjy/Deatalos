import type { Result } from '@hyd/domain';
import { element } from './network-dom.mjs';
import { readCircuitInput } from './network-ai-json.mjs';

interface Hooks {
  session(): string;
  preview(commands: unknown[]): Result<unknown>;
}

const example = {
  commands: [
    {
      kind: 'add-component',
      id: 'supply1',
      label: '压力源',
      definitionId: 'teaching:pressure-source',
      definitionVersion: 1,
      x: 80,
      y: 200,
    },
    {
      kind: 'add-component',
      id: 'valve1',
      label: '节流阀',
      definitionId: 'teaching:throttle',
      definitionVersion: 1,
      x: 300,
      y: 200,
    },
    {
      kind: 'add-component',
      id: 'tank1',
      label: '油箱',
      definitionId: 'teaching:tank',
      definitionVersion: 1,
      x: 520,
      y: 200,
    },
    {
      kind: 'connect',
      id: 'feed1',
      from: { kind: 'port', componentId: 'supply1', portId: 'P' },
      to: { kind: 'port', componentId: 'valve1', portId: 'A' },
      pipe: null,
    },
    {
      kind: 'connect',
      id: 'return1',
      from: { kind: 'port', componentId: 'valve1', portId: 'B' },
      to: { kind: 'port', componentId: 'tank1', portId: 'T' },
      pipe: null,
    },
  ],
};
export function setupNetworkAiSettings(hooks: Hooks) {
  const panel = document.createElement('section');
  panel.id = 'aiOrdinarySettings';
  panel.innerHTML = `<h3>从 JSON 生成回路</h3>
    <p>粘贴包含 commands 数组的回路 JSON，预览将添加到当前工程的元件、节点和连线。</p>
    <label>回路 JSON<textarea id="aiCircuitInput" rows="9" wrap="off" spellcheck="false" aria-describedby="aiSettingsStatus" placeholder='{"commands": [...]}'></textarea></label>
    <details><summary>查看示例回路</summary><pre id="aiCircuitExample"></pre></details>
    <button id="aiCircuitPreview" type="button" class="dialog-primary">预览回路</button>
    <p id="aiSettingsStatus" role="status"></p>`;
  element('externalTools').append(panel);
  const input = element('aiCircuitInput');
  if (!(input instanceof HTMLTextAreaElement)) throw new Error('Circuit input must be a textarea');
  const status = element('aiSettingsStatus');
  element('aiCircuitExample').textContent = JSON.stringify(example, null, 2);
  const clearMessage = () => {
    input.removeAttribute('aria-invalid');
    status.textContent = '';
  };
  input.addEventListener('input', clearMessage);
  element('aiCircuitPreview').addEventListener('click', () => {
    const data = readCircuitInput(input.value);
    if (!data.ok) {
      status.textContent = data.message;
      input.setAttribute('aria-invalid', 'true');
      if (data.location) {
        const { start, end, line } = data.location;
        input.setSelectionRange(start, end);
        input.focus();
        input.scrollTop = (line - 0.5) * Number.parseFloat(getComputedStyle(input).lineHeight) - input.clientHeight / 2;
      }
      return;
    }
    const result = hooks.preview(data.commands);
    input.setAttribute('aria-invalid', String(!result.ok));
    if (result.ok) status.textContent = '已生成预览。';
    else {
      const fields = new Map<string, Set<string>>();
      for (const d of result.diagnostics) {
        const field = d.field.replace(/^\/params(?=\/commands(?:\/|$))/, '');
        const messages = fields.get(field) ?? new Set<string>();
        messages.add(d.message);
        fields.set(field, messages);
      }
      status.textContent = [...fields]
        .map(([field, messages]) => (field && field !== '/tools' ? field + ' ' : '') + [...messages].join(' '))
        .join(' ');
    }
  });
  let session: string | undefined;
  return {
    render() {
      const next = hooks.session();
      if (next !== session) {
        input.value = '';
        clearMessage();
        session = next;
      }
    },
  };
}
