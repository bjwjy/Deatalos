type PortLocation = { readonly component: string; readonly port: string; readonly timeS: number };
type Pressure = PortLocation &
  (
    | { readonly kind: 'pressure'; readonly reason: 'below_floor'; readonly pressurePa: number }
    | { readonly kind: 'pressure'; readonly reason: 'above_limit'; readonly differentialPa: number }
    | { readonly kind: 'pressure'; readonly reason: 'nonfinite' }
  );
export type NativeStopDetail =
  | Pressure
  | (PortLocation & { readonly kind: 'inventory'; readonly deficitM3: number; readonly capacityM3: number })
  | { readonly kind: 'message'; readonly message: string; readonly component?: string; readonly timeS?: number };

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const portName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(value);

function messageDetail(text: string, legacy: boolean): NativeStopDetail {
  const stopped = /^(?:Info: )?In (\S+);\s+Simulation was stopped at t=([\d.eE+-]+)\s*:\s*(.+)$/.exec(text);
  if (!stopped) return { kind: 'message', message: text };
  const [, component, rawTime, message] = stopped;
  const timeS = Number(rawTime);
  if (!component || !message || !finite(timeS) || timeS < 0) return { kind: 'message', message: text };
  if (legacy) {
    const [marker, port, reason, rawValue, last, ...extra] = message.split(/\s+/);
    if (portName(port) && !extra.length) {
      const location = { component, port, timeS };
      const value = Number(rawValue);
      if (marker === 'HYD_PRESSURE' && rawValue !== undefined) {
        if (reason === 'below_floor' && finite(value) && value <= 0)
          return { ...location, kind: 'pressure', reason, pressurePa: value };
        if (reason === 'above_limit' && finite(Number(last)))
          return { ...location, kind: 'pressure', reason, differentialPa: Number(last) };
        if (reason === 'nonfinite') return { ...location, kind: 'pressure', reason };
      }
      if (
        marker === 'HYD_INVENTORY' &&
        reason === 'exhausted' &&
        finite(value) &&
        finite(Number(last)) &&
        Number(last) > 0 &&
        value >= Number(last)
      )
        return { ...location, kind: 'inventory', deficitM3: value, capacityM3: Number(last) };
    }
  }
  return { kind: 'message', component, timeS, message };
}

function parseDetail(value: unknown): NativeStopDetail | undefined {
  if (typeof value === 'string') return value.length <= 512 ? messageDetail(value, true) : undefined;
  if (!value || typeof value !== 'object' || !('kind' in value)) return undefined;
  if (value.kind === 'message')
    return 'message' in value && typeof value.message === 'string' && value.message.length <= 512
      ? messageDetail(value.message, false)
      : undefined;
  if (
    !('component' in value) ||
    typeof value.component !== 'string' ||
    value.component.length > 1024 ||
    !/^[^\s;]+$/.test(value.component) ||
    !('port' in value) ||
    !portName(value.port) ||
    !('timeS' in value) ||
    !finite(value.timeS) ||
    value.timeS < 0 ||
    !('reason' in value)
  )
    return undefined;
  const location = { component: value.component, port: value.port, timeS: value.timeS };
  if (value.kind === 'pressure') {
    if (value.reason === 'below_floor' && 'pressurePa' in value && finite(value.pressurePa) && value.pressurePa <= 0)
      return { ...location, kind: 'pressure', reason: value.reason, pressurePa: value.pressurePa };
    if (value.reason === 'above_limit' && 'differentialPa' in value && finite(value.differentialPa))
      return { ...location, kind: 'pressure', reason: value.reason, differentialPa: value.differentialPa };
    if (value.reason === 'nonfinite') return { ...location, kind: 'pressure', reason: value.reason };
  }
  if (
    value.kind === 'inventory' &&
    value.reason === 'exhausted' &&
    'capacityM3' in value &&
    finite(value.capacityM3) &&
    value.capacityM3 > 0 &&
    'deficitM3' in value &&
    finite(value.deficitM3) &&
    value.deficitM3 >= value.capacityM3
  )
    return { ...location, kind: 'inventory', deficitM3: value.deficitM3, capacityM3: value.capacityM3 };
  return undefined;
}

export interface NativeStopBatch {
  readonly details: readonly NativeStopDetail[];
  readonly onlyPressureFloors: boolean;
}

export function parseNativeStopDetails(value: unknown): NativeStopBatch | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const details: NativeStopDetail[] = [];
  for (const raw of value) {
    const detail = parseDetail(raw);
    if (!detail) return undefined;
    details.push(detail);
  }
  // Old hosts kept the first eight entries even when a later hard failure occurred.
  // Structured hosts retain a hard failure in the capped list. No host emits both formats.
  const legacyCount = value.filter((raw) => typeof raw === 'string').length;
  const reliable = legacyCount === 0 || (legacyCount === details.length && details.length < 8);
  return {
    details,
    onlyPressureFloors:
      reliable &&
      details.length > 0 &&
      details.every((detail) => detail.kind === 'pressure' && detail.reason === 'below_floor'),
  };
}
