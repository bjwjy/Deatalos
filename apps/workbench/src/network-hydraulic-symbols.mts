/** Local SVG coordinates follow the registered port anchors, including when a published example is rotated. */
const ink = '#354b62';
const path = (d: string): string => `<path d="${d}"/>`;
const pilot = (d: string): string => `<path stroke-dasharray="4 3" d="${d}"/>`;
const solid = (d: string): string => `<path fill="${ink}" stroke="none" d="${d}"/>`;
const box = (x: number, y: number, w: number, h: number): string =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}"/>`;
const ball = (x: number, y: number, r: number): string => `<circle cx="${x}" cy="${y}" r="${r}" fill="white"/>`;
const junction = (x: number, y: number): string => `<circle cx="${x}" cy="${y}" r="2" fill="${ink}" stroke="none"/>`;
const node = (x: number, y: number): string => `<circle cx="${x}" cy="${y}" r="2" fill="${ink}"/>`;
const at = (transform: string, body: string): string => `<g transform="${transform}">${body}</g>`;

const checkUp = path('M-7 -2L0 5L7 -2') + ball(0, -2, 4.7);

// These three pressure valves share the former adjustment spring and a finer inlet pilot line.
const familiarSetting = path('M0 0H7L12 -7L19 7L26 -7L33 7L40 0M13 16L33 -16M26 -12L33 -16L32 -8');
const pressurePilot = (d: string): string =>
  `<path stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="6 3" d="${d}"/>`;
const revisedCell = box(-18, -16, 36, 32) + path('M-8 -16V11') + solid('M-11 7L-8 16L-5 7Z');
const inletPilot = pressurePilot('M0 -16L-14 -30H-34V-8H-18');

export function reliefDrawing(twoStage: boolean): string {
  if (twoStage) {
    return (
      '<g data-relief="true">' +
      box(-16, -16, 32, 32) +
      path('M0 -36V-16M0 16V36M-6 -15V12') +
      solid('M-9 7L-6 15L-3 7Z') +
      pressurePilot('M0 -26H-30V0H-16') +
      '<g data-pilot-stage="true">' +
      solid('M17 -6L29 0L17 6Z') +
      at('translate(29 0) scale(.86 1)', familiarSetting) +
      '</g></g>'
    );
  }
  return (
    '<g data-relief="true">' +
    revisedCell +
    at('translate(18 0)', familiarSetting) +
    path('M0 -36V-16M0 16V36') +
    inletPilot +
    '</g>'
  );
}

export function squarePilotCheck(variant: 'close' | 'internal' | 'external'): string {
  const identity =
    variant === 'close'
      ? 'data-pilot-close="true"'
      : `data-pressure-control="pilot-check" data-drain="${variant}" data-free-flow="A-B"`;
  const control = variant === 'close' ? 'M24 0H60' : 'M-24 0H-60';
  const drain =
    variant === 'external' ? '<path data-external-drain="true" d="M24 12H40V28H60" stroke-dasharray="4 3"/>' : '';
  return (
    '<g ' +
    identity +
    '>' +
    box(-24, -24, 48, 48) +
    path('M0 45V12M-12 0L0 12L12 0M0 -45V-9') +
    ball(0, 0, 8) +
    pilot(control) +
    drain +
    '</g>'
  );
}

export function sequenceDrawing(bypass: boolean): string {
  const reverse = bypass
    ? path('M0 -32H-45V-10M-45 5V34H0') + at('translate(-45 0)', checkUp) + node(0, 34) + node(0, -32)
    : '';
  return (
    '<g data-pressure-control="sequence">' +
    revisedCell +
    at('translate(18 0)', familiarSetting) +
    path('M0 -45V-16M0 16V45') +
    inletPilot +
    pressurePilot('M42 9V30H70') +
    reverse +
    '</g>'
  );
}

export function shuttleDrawing(): string {
  return (
    '<g data-hydraulic-shuttle="true">' +
    box(-30, -15, 60, 30) +
    path('M-45 0H9M21 0H45M0 -42V0M-12 -9L-21 0L-12 9M12 -9L21 0L12 9') +
    node(0, 0) +
    ball(13, 0, 4) +
    '</g>'
  );
}

export function dividerDrawing(sync: boolean): string {
  if (!sync) {
    // Arrowheads point toward their respective ports; flow direction is resolved by the model.
    const meter = path('M-7 -5Q0 0 -7 5M7 -5Q0 0 7 5');
    const flowHead = solid('M-3 4L0 -4L3 4Z');
    return (
      '<g data-flow-divider-combiner="true">' +
      box(-38, -26, 76, 52) +
      path('M-25 -45V-13L0 12L25 -13V-45M0 12V45') +
      node(0, 12) +
      at('translate(-25 -19)', flowHead) +
      at('translate(25 -19)', flowHead) +
      at('translate(-12.5 -0.5) rotate(-45)', meter) +
      at('translate(12.5 -0.5) rotate(45)', meter) +
      '</g>'
    );
  }
  const branch = path('M-7 -5Q0 0 -7 5M7 -5Q0 0 7 5') + solid('M-3 -8L0 -14L3 -8ZM-3 8L0 14L3 8Z');
  const trim =
    path('M-25 -22H-39V-8M-39 8V23H0') +
    box(-44, -8, 10, 16) +
    path('M-41 -8V6') +
    solid('M-43 2L-41 8L-39 2ZM-43 -2L-41 -8L-39 -2Z') +
    junction(-25, -22);
  return (
    '<g data-synchronizing-flow-divider="true">' +
    box(-48, -29, 96, 59) +
    path('M-25 -45V-10L0 15L25 -10V-45M0 15V45') +
    at('translate(-12.5 2.5) rotate(-45)', branch) +
    at('translate(12.5 2.5) rotate(45)', branch) +
    junction(0, 15) +
    trim +
    at('scale(-1 1)', trim) +
    junction(0, 23) +
    '</g>'
  );
}

const sense = (d: string) => `<path d="${d}" stroke-dasharray="4 3" stroke-width="1.5"/>`;
const flowSetting = path('M0 0H3L6 -5L10 5L14 -5L18 5L21 0H24');
const throttle = path('M-8 -7Q0 0 -8 7M8 -7Q0 0 8 7M-10 10L11 -11M6 -11H11V-6');

export function threeWayFlowDrawing(): string {
  return (
    '<g data-three-way-flow-control="true">' +
    path('M-22 48V-48M-22 20H-4M16 20H23V48') +
    at('translate(-22 -4)', throttle) +
    at('translate(-22 -29)', solid('M-3 5L0 -3L3 5Z')) +
    junction(-22, 20) +
    box(-4, 9, 20, 22) +
    path('M-4 24H11') +
    solid('M8 21L16 24L8 27Z') +
    at('translate(6 31) rotate(90) scale(.65 .85)', flowSetting) +
    sense('M-22 7H6V9M-22 -20H32V35H10') +
    junction(-22, -20) +
    junction(-22, 7) +
    '</g>'
  );
}
export function twoWayFlowDrawing(): string {
  return (
    '<g data-load-control="pressure-compensated-flow" data-compensated-flow="P-A">' +
    path('M0 -50V-29M0 -7V50') +
    box(-12, -29, 24, 22) +
    path('M0 -29V-9') +
    at('translate(0 -11)', solid('M-3 -5L0 3L3 -5Z')) +
    at('translate(12 -18) scale(.86 1)', flowSetting) +
    at('translate(0 13)', throttle) +
    sense('M0 0H-25V-18H-12M0 30H36V-12') +
    junction(0, 0) +
    junction(0, 30) +
    '</g>'
  );
}

export function unloadingDrawing(): string {
  return (
    '<g data-pilot-unloading-valve="true">' +
    box(-14, -15, 28, 30) +
    path('M0 44V15M0 -15V-44') +
    path('M-7 15V-10') +
    solid('M-10 -6L-7 -15L-4 -6Z') +
    sense('M-37 0H-14') +
    path('M14 0H18L22 -7L28 7L34 -7L40 7L44 0H48') +
    path('M24 14L42 -14M36 -12L42 -14L41 -8') +
    '</g>'
  );
}

export function shockMakeupDrawing(): string {
  const leg =
    path('M-34 -48V-20M-34 -20H-47V-6M-34 -20H-21V-10M-21 10V23M-47 6V23H0') +
    at('translate(-47 0)', path('M-6 0L0 6L6 0') + ball(0, -1, 4.4)) +
    box(-29, -10, 16, 20) +
    path('M-24 -10V5') +
    solid('M-27 2L-24 10L-21 2Z') +
    junction(-34, -20) +
    junction(-21, 23);
  return (
    '<g data-shock-makeup-valve="true">' +
    box(-58, -30, 116, 60) +
    leg +
    at('scale(-1 1)', leg) +
    path('M0 23V48') +
    junction(0, 23) +
    '</g>'
  );
}

export function intensifierDrawing(protectedOutlet: boolean): string {
  // The simplified silhouette represents the coupled pistons for both model versions.
  return (
    '<g data-pressure-intensifier="true"' +
    (protectedOutlet ? ' data-outlet-relief="true"' : '') +
    '>' +
    path('M-19 22V-8H-9V-26H9V-8H19V22Z') +
    '<path stroke-width="3.2" d="M-19 6H19M-9 -16H9"/>' +
    path('M0 -16V6') +
    path('M-26 48V15H-19M26 48V-2H19M0 -48V-26') +
    '</g>'
  );
}

export function pressureSwitchDrawing(analog: boolean): string {
  const face = analog
    ? path('M-22 10V-15M-22 10H22M-18 5H-10L12 -11H22M22 -7H32')
    : sense('M0 4V-13') + path('M-23 -7H-15L5 -16M10 -7H32') + ball(-15, -7, 1.8) + ball(9, -7, 1.8);
  return (
    '<g data-adjustable-pressure-switch="true" data-pressure-symbol="' +
    (analog ? 'analog' : 'switch') +
    '">' +
    box(-30, -25, 62, 50) +
    path(analog ? 'M0 44V25' : 'M0 44V19M-10 19Q0 12 10 19M0 15V4') +
    face +
    '</g>'
  );
}
