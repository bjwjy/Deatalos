import { directionalFunctionOptions, networkDefinition, type NetworkDefinition } from '@hyd/domain';
import { defaultValveActuation, type ValveActuation, type ValveEndActuation } from '@hyd/domain';
function head(x: number, y: number, dx: number, dy: number): string {
  const length = Math.hypot(dx, dy),
    c = dx / length,
    s = dy / length;
  return `M${x - 7 * c + 4 * s} ${y - 7 * s - 4 * c}L${x} ${y}L${x - 7 * c - 4 * s} ${y - 7 * s + 4 * c}`;
}
type DriveKind = Exclude<ValveEndActuation['manual' | 'mechanical' | 'fluid'], 'none'>;
const hydraulicForce = '<rect y="-9" width="18" height="18"/><path fill="#354b62" stroke="none" d="M1 0L17 -8V8Z"/>';
const coil = '<rect y="-10" width="36" height="20"/><path d="M8 -10L26 10"/>';
const endMarks: Readonly<Record<DriveKind, string>> = {
  solenoid: coil,
  hydraulic: '<g transform="scale(1.5 1)">' + hydraulicForce + '</g>',
  button: '<path d="M0 -3H12M0 3H12M12 -8V8H17V-8Z"/>',
  lever: '<path d="M0 -3H16M0 3H14M13 7L20 -11"/><circle cx="21" cy="-14" r="3"/>',
  pedal: '<path d="M0 -3H16M0 3H18M14 -8L19 7L24 5"/>',
  plunger: '<path d="M0 -3H15A3 3 0 0 1 15 3H0"/>',
  roller: '<path d="M0 -3H16M0 3H16"/><circle cx="19" cy="0" r="4.5"/><circle cx="19" cy="0" r="1"/>',
};
const returnSpring = '<path data-spring="true" d="M0 0H4L8 -8L14 8L20 -8L26 8L30 0H34"/>';
function endSymbol(value: ValveEndActuation): string {
  const kinds = [value.manual, value.mechanical, value.fluid].filter((kind): kind is DriveKind => kind !== 'none');
  const controls = kinds.map((kind) => '<g data-drive-kind="' + kind + '">' + endMarks[kind] + '</g>');
  if (value.pilotStage) {
    const stage = '<g data-pilot-stage="true">' + hydraulicForce + '</g>';
    if (controls.length) {
      const index = value.fluid === 'none' ? controls.length - 1 : kinds.indexOf(value.fluid);
      controls[index] = stage + '<g transform="translate(18 0)">' + controls[index] + '</g>';
    } else controls.push(stage);
  }
  if (value.springReturn) controls.unshift(returnSpring);
  if (!controls.length) return '';
  // Spring and drive act on the same spool end. Place independent controls in parallel.
  const pitch = Math.min(24, 60 / controls.length);
  const fit = controls.length > 2 ? ' scale(' + pitch / 26 + ')' : '';
  return controls
    .map(
      (mark, i) =>
        '<g transform="translate(0 ' + (i - (controls.length - 1) / 2) * pitch + ')' + fit + '">' + mark + '</g>',
    )
    .join('');
}
export function directionalDriveSymbols(halfWidth: number, actuation: ValveActuation = defaultValveActuation): string {
  return `<g data-valve-drive="left" transform="translate(${-halfWidth} 0) scale(-1 1)">${endSymbol(actuation.left)}</g><g data-valve-drive="right" transform="translate(${halfWidth} 0)">${endSymbol(actuation.right)}</g>`;
}

/** Shared visible topology for v2 canvas, SVG export and graphical pickers. */
export function directionalCellPaths(
  ports: NetworkDefinition['ports'],
  paths: readonly (readonly [string, string])[],
): string {
  const remaining = new Set(paths.flat());
  let svg = paths.map(([a, b]) => `<g data-flow-path="${a}-${b}"></g>`).join('');
  while (remaining.size) {
    const first = [...remaining][0];
    if (!first) break;
    const group = new Set([first]);
    for (let pass = 0; pass < ports.length; pass++)
      for (const [a, b] of paths)
        if (group.has(a) || group.has(b)) {
          group.add(a);
          group.add(b);
        }
    for (const id of group) remaining.delete(id);
    const members = ports.filter((port) => group.has(port.id));
    if (members.length === 2) {
      const pair = paths.find(([a, b]) => group.has(a) && group.has(b));
      const a = ports.find((port) => port.id === pair?.[0]),
        b = ports.find((port) => port.id === pair?.[1]);
      if (!a || !b) throw new Error('Directional pair missing');
      const x1 = a.anchor[0],
        y1 = a.anchor[1] > 0 ? 26 : -26,
        x2 = b.anchor[0],
        y2 = b.anchor[1] > 0 ? 26 : -26;
      svg +=
        y1 === y2
          ? `<path data-flow-arrow="true" d="M${x1} ${y1}V0H${x2}V${y2}${head(x2, y2, 0, y2)}"/>`
          : `<path data-flow-arrow="true" d="M${x1} ${y1}L${x2} ${y2}${head(x2, y2, x2 - x1, y2 - y1)}"/>`;
    } else {
      svg += members.map((port) => `<path d="M${port.anchor[0]} ${port.anchor[1] > 0 ? 26 : -26}V0H0"/>`).join('');
      for (const x of new Set(members.map((port) => port.anchor[0])))
        svg += `<circle data-port-junction="true" cx="${x}" cy="0" r="2.2" fill="currentColor" stroke="none"/>`;
    }
  }
  svg += ports
    .filter((port) => !paths.some((pair) => pair.includes(port.id)))
    .map((port) => {
      const [x, y] = port.anchor,
        edge = y > 0 ? 30 : -30,
        stop = y > 0 ? 14 : -14;
      return `<path data-blocked-port="${port.id}" d="M${x} ${edge}V${stop}M${x - 6} ${stop}H${x + 6}"/>`;
    })
    .join('');
  return svg;
}
export function directionalFunctionPictogram(portCount: number, code: number): string {
  const definition = networkDefinition(`teaching:directional-3-${portCount}`, 2);
  const fn = directionalFunctionOptions(portCount).find((item) => item.code === code);
  if (!definition || !fn) throw new Error('Unsupported graphical valve function');
  const labels = definition.ports
    .map(
      (port) =>
        `<text x="${port.anchor[0]}" y="${port.anchor[1] > 0 ? 42 : -35}" text-anchor="middle" fill="currentColor" stroke="none" font-size="10">${port.id}</text>`,
    )
    .join('');
  const half = portCount === 5 ? 50 : 30;
  return `<svg viewBox="${-half - 16} -47 ${2 * half + 32} 94" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="1.8" fill="none"><rect x="${-half}" y="-30" width="${2 * half}" height="60"/>${directionalCellPaths(definition.ports, fn.paths)}${labels}</g></svg>`;
}
