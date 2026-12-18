// Live canvas only. The solver, state readouts and static snapshots use physical units.
function displaySpeed(angularSpeedRadPerS: number): number {
  if (!Number.isFinite(angularSpeedRadPerS) || angularSpeedRadPerS === 0) return 0;
  const rpm = Math.abs(angularSpeedRadPerS) * (30 / Math.PI);
  const input = Math.max(0, Math.min(1, (rpm - 20) / (1200 - 20)));
  const fraction = Math.log1p(3 * input) / Math.log(4);
  return Math.sign(angularSpeedRadPerS) * (8 + 112 * fraction);
}

function motorTrail(radius: number, span: number, arm: number, opacity: number): string {
  // Two sides of the arc converge behind the arm; reversing the sweep mirrors the wake.
  const points: string[] = [];
  for (const side of [1, -1]) {
    for (let i = 0; i <= 12; i++) {
      const progress = side === 1 ? i / 12 : 1 - i / 12;
      const r = radius + side * 0.85 * (1 - progress);
      const angle = span * progress;
      points.push(`${(r * Math.sin(angle)).toFixed(2)} ${(-r * Math.cos(angle)).toFixed(2)}`);
    }
  }
  return `<path data-motor-trail="" transform="rotate(${arm})" d="M${points.join('L')}Z" fill="#354b62" stroke="none" opacity="${opacity}"/>`;
}

function motorTrails(rpm: number): string {
  const fraction = Math.max(0, (Math.abs(rpm) - 8) / 112);
  const span = -Math.sign(rpm) * (16 + 55 * Math.sqrt(fraction)) * (Math.PI / 180);
  return rpm === 0
    ? ''
    : motorTrail(10.6, span, 0, 0.9) + motorTrail(10.6, span * 0.72, 180, 0.75) + motorTrail(7.8, span * 0.54, 0, 0.53);
}

export function motorRotor(
  angle: number,
  liveSpeed: number | undefined,
  hasState: boolean,
  canvasRotor = false,
): string {
  const cross = '<path d="M0 -11V11M-11 0H11"/>';
  if (canvasRotor) return `<g data-live-rotor="" data-rotor-source="display" transform="rotate(0)">${cross}</g>`;
  if (liveSpeed === undefined)
    return `<g data-rotor-source="${hasState ? 'kernel' : 'unavailable'}" transform="rotate(${angle})">${cross}</g>`;
  const rpm = displaySpeed(liveSpeed);
  const trails = motorTrails(rpm);
  return `<g data-rotor-source="display" data-motor-display-rpm="${rpm}" data-kernel-angle-deg="${angle}" transform="rotate(${angle})">${trails}${cross}</g>`;
}

export type RotorSample = { angle: number; speed: number; travelRad: number | null };
type Rotor = {
  node: SVGGElement;
  rpm: number;
  angle: number;
  target: number;
  remainingMs: number;
  travelRad: number | null;
};

/** Rebind after the canvas DOM diff. A periodic kernel sample must not reset visual phase. */
export function createMotorMotion() {
  let rotors = new Map<string, Rotor>();
  let owner: string | undefined;
  let frame: number | undefined;
  let lastTime = 0;

  function paint(rotor: Rotor) {
    rotor.node.setAttribute('transform', `rotate(${rotor.angle})`);
  }

  function tick(now: number) {
    frame = undefined;
    const dt = now - lastTime;
    lastTime = now;
    let moving = false;
    for (const [id, rotor] of rotors) {
      if (!rotor.node.isConnected) {
        rotors.delete(id);
        continue;
      }
      if (rotor.remainingMs > 0) {
        const step = Math.min(Math.max(0, dt), rotor.remainingMs);
        rotor.angle += (rotor.target - rotor.angle) * (step / rotor.remainingMs);
        rotor.remainingMs -= step;
        paint(rotor);
      } else if (rotor.rpm !== 0 && dt > 0 && dt < 200) {
        rotor.angle = (rotor.angle + rotor.rpm * 0.006 * dt) % 360;
        paint(rotor);
      }
      if (rotor.rpm !== 0 || rotor.remainingMs > 0) moving = true;
    }
    if (moving) frame = requestAnimationFrame(tick);
  }

  return function sync(
    session: string | undefined,
    nodes: ReadonlyMap<string, { node: SVGGElement; sample: RotorSample }>,
  ) {
    if (!nodes.size && !rotors.size) return;
    const next = new Map<string, Rotor>();
    let moving = false;
    for (const [id, { node, sample }] of nodes) {
      const cached = session === owner ? rotors.get(id) : undefined;
      const previous = cached?.travelRad === sample.travelRad ? cached : undefined;
      const limited = sample.travelRad !== null;
      const rpm = limited ? 0 : displaySpeed(sample.speed);
      const rotor = previous ?? {
        node,
        angle: limited ? sample.angle : sample.angle % 360,
        rpm,
        target: sample.angle,
        remainingMs: 0,
        travelRad: sample.travelRad,
      };
      const newNode = !previous || previous.node !== node;
      if (!limited && (newNode || rpm !== rotor.rpm)) {
        node.dataset.motorDisplayRpm = String(rpm);
        node.querySelectorAll('[data-motor-trail]').forEach((p) => p.remove());
        if (rpm !== 0) node.insertAdjacentHTML('afterbegin', motorTrails(rpm));
      }
      if (limited && rotor.target !== sample.angle) {
        rotor.target = sample.angle;
        // The live-state poll is 100 ms. Interpolate the confirmed travel without wrapping or extrapolation.
        rotor.remainingMs = 100;
      }
      rotor.node = node;
      rotor.rpm = rpm;
      next.set(id, rotor);
      if (newNode) paint(rotor);
      if (rpm !== 0 || rotor.remainingMs > 0) moving = true;
    }
    rotors = next;
    owner = session;
    if (moving && frame === undefined) {
      lastTime = performance.now();
      frame = requestAnimationFrame(tick);
    } else if (!moving && frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
  };
}
