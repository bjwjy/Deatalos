import { open } from 'node:fs/promises';
import type { RecordingRect, RecordingSize } from './network-recording-encoder.cjs';

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12;
}
export function text(value: unknown, max = 100): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f]/.test(value);
}
function size(value: unknown): RecordingSize | null {
  if (
    !object(value) ||
    !number(value.width) ||
    !number(value.height) ||
    value.width < 2 ||
    value.height < 2 ||
    value.width > 32768 ||
    value.height > 32768
  )
    return null;
  return { width: value.width, height: value.height };
}
function rect(value: unknown): RecordingRect | null {
  const dimensions = size(value);
  if (!dimensions || !object(value) || !number(value.x) || !number(value.y)) return null;
  return { x: value.x, y: value.y, ...dimensions };
}
function viewport(view: unknown) {
  if (!object(view) || !number(view.centerX) || !number(view.centerY) || !number(view.zoom) || view.zoom <= 0)
    return null;
  return { centerX: view.centerX, centerY: view.centerY, zoom: view.zoom };
}
export function recordingMetadata(value: unknown) {
  if (!object(value) || !text(value.documentSessionId, 128) || !text(value.projectId, 128)) return null;
  const dimensions = size(value);
  if (!dimensions) return null;
  return {
    documentSessionId: value.documentSessionId,
    projectId: value.projectId,
    ...dimensions,
    canvas: rect(value.canvas),
    viewport: viewport(value.viewport),
    tick: number(value.tick) ? value.tick : null,
    timeS: number(value.timeS) ? value.timeS : null,
  };
}
export type RecordingMetadata = NonNullable<ReturnType<typeof recordingMetadata>>;
export type RecordingSource = RecordingSize & { area: RecordingRect; picture: RecordingRect; css: RecordingSize };

function projectPoint(x: number, y: number, { area, picture }: RecordingSource) {
  if (x < area.x || x >= area.x + area.width || y < area.y || y >= area.y + area.height) return null;
  return {
    x: picture.x + ((x - area.x) * picture.width) / area.width,
    y: picture.y + ((y - area.y) * picture.height) / area.height,
  };
}
function layoutGeometry(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const points = [];
  for (const item of value) {
    if (!object(item) || !text(item.id, 128) || !number(item.x) || !number(item.y) || !number(item.rotation))
      return null;
    points.push({ id: item.id, x: item.x, y: item.y, rotation: item.rotation });
  }
  return points;
}

/** Only explicitly permitted content-space data reaches disk. Never persist the raw IPC object. */
export class RecordingEvents {
  #rows: object[] = [];
  #layouts = 0;
  #marks = 0;
  #lastMove = -Infinity;
  omitted = 0;
  constructor(
    readonly metadata: RecordingMetadata,
    readonly fps: number,
    readonly track: boolean,
  ) {}
  point(atMs: number) {
    return { atMs, frame: Math.floor((atMs * this.fps) / 1000) };
  }
  mark(label: string, atMs: number, clock: { tick?: unknown; timeS?: unknown; shotId?: unknown; step?: unknown }) {
    if (this.#marks >= 1000) return null;
    this.#marks++;
    const row = {
      kind: 'mark',
      label,
      ...this.point(atMs),
      ...(number(clock.tick) ? { tick: clock.tick } : {}),
      ...(number(clock.timeS) ? { timeS: clock.timeS } : {}),
      ...(text(clock.shotId) ? { shotId: clock.shotId } : {}),
      ...(number(clock.step) ? { step: clock.step } : {}),
    };
    this.#rows.push(row);
    return row;
  }
  append(value: Record<string, unknown>, source: RecordingSource, ms: number) {
    const { kind, x, y } = value;
    if (
      typeof kind !== 'string' ||
      !['pointer', 'click', 'view', 'mark', 'motion', 'shot', 'target', 'layout'].includes(kind)
    )
      return;
    const info = this.metadata;
    const dimensions = size(value);
    const canvas = rect(value.canvas);
    if (dimensions) Object.assign(info, dimensions);
    if ('canvas' in value) info.canvas = canvas;
    if (kind === 'mark' && text(value.label)) {
      if (!this.mark(value.label, ms, value)) this.omitted++;
      return;
    }
    if (this.#rows.length >= 80000) {
      this.omitted++;
      return;
    }
    const row: Record<string, unknown> = { kind, ...this.point(ms) };
    if (kind === 'pointer' || kind === 'click') {
      if (!this.track || !number(x) || !number(y)) return;
      if (kind === 'pointer') {
        if (ms - this.#lastMove < (1000 / this.fps) * 0.9) return;
        this.#lastMove = ms;
      }
      const output = projectPoint(x, y, source);
      if (!output) return;
      row.x = x;
      row.y = y;
      row.output = output;
      if (kind === 'click' && Number.isInteger(value.button) && number(value.button)) row.button = value.button;
    }
    if (kind === 'view') {
      if (dimensions) Object.assign(row, dimensions);
      if (canvas) row.canvas = canvas;
    }
    if (kind === 'layout' && value.geometry !== undefined) {
      if (this.#layouts >= 100) {
        this.omitted++;
        return;
      }
      const geometry = layoutGeometry(value.geometry);
      if (geometry) {
        row.geometry = geometry;
        this.#layouts++;
      }
    }
    for (const key of ['motionId', 'shotId', 'phase', 'label']) if (text(value[key])) row[key] = value[key];
    for (const key of ['step', 'tick', 'timeS']) if (number(value[key])) row[key] = value[key];
    const view = viewport(value.viewport);
    if (view) row.viewport = view;
    const target = rect(value.rect);
    if (target) row.rect = target;
    this.#rows.push(row);
  }
  async publish(
    file: string,
    summary: object,
    timeline: readonly number[],
    changes: readonly object[],
    gaps: readonly object[],
  ) {
    const handle = await open(file, 'wx');
    try {
      await handle.writeFile(JSON.stringify(summary).slice(0, -1));
      for (const [key, list] of Object.entries({
        sources: changes,
        frameTimesMs: timeline,
        gaps,
        events: this.#rows,
      })) {
        await handle.writeFile(',"' + key + '":[');
        for (let i = 0; i < list.length; i += 256)
          await handle.writeFile((i ? ',' : '') + JSON.stringify(list.slice(i, i + 256)).slice(1, -1));
        await handle.writeFile(']');
      }
      await handle.writeFile('}\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
