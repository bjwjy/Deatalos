import { networkDefinition, networkPortActive, type NetworkComponent } from '@hyd/domain';
import { escapeHtml as esc } from './network-dom.mjs';

export function portOilFields(c: NetworkComponent): string {
  if (['tank', 'pressure-source', 'volume', 'cylinder'].includes(c.typeId)) return '';
  const ports = networkDefinition(c.definition.id, c.definition.version)?.ports.filter(
    (p) => p.domain === 'hydraulic' && networkPortActive(c, p.id),
  );
  if (!ports?.length) return '';
  const fields = ports.map(({ id }) => {
    const volume = c.portOilVolumesM3?.[id];
    return `<label><span>${esc(id)} 口附加油液容积 <small>mL</small></span><input type="number" step="any" min="0.01" max="100000000" data-port-oil="${esc(id)}" value="${volume === undefined ? '' : volume * 1e6}"></label>`;
  });
  return `<details><summary>低压模型 · 油口容积</summary><p class="muted">可填写该口实际附加的储油容积。留空沿用现有油路。初压沿用内置油腔或回路初始化压力。</p>${fields.join('')}</details>`;
}
export function readPortOilFields(root: HTMLElement, c: NetworkComponent): NetworkComponent {
  const inputs = root.querySelectorAll<HTMLInputElement>('[data-port-oil]');
  if (!inputs.length) return c;
  const { portOilVolumesM3, ...rest } = c;
  const volumes = { ...portOilVolumesM3 };
  for (const input of inputs) {
    const port = input.dataset.portOil;
    if (!port || (input.value === input.defaultValue && !input.validity.badInput)) continue;
    if (!input.value.trim() && !input.validity.badInput) delete volumes[port];
    else volumes[port] = input.valueAsNumber * 1e-6;
  }
  return Object.keys(volumes).length ? { ...rest, portOilVolumesM3: volumes } : rest;
}
