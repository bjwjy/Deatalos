import type { NetworkShootMove, NetworkShootEasing, NetworkShootTarget } from '@hyd/application';
import {
  diagnostic,
  networkComponentPresentationBounds,
  networkPortActive,
  type NetworkProject,
  type Result,
} from '@hyd/domain';
import { clampCoordinate, endpointPosition, projectBounds, type Viewport } from './network-cad.mjs';
import { boardElement, element } from './network-dom.mjs';

export interface ShootRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface ShootFrame {
  readonly surface: ShootRect;
  readonly usable: ShootRect;
}
export const shootFailure = (code: string, message: string, field = '/params'): Result<never> => ({
  ok: false,
  diagnostics: [diagnostic(code, field, message)],
});
export const rectOf = (node: Element): ShootRect => {
  const { x, y, width, height } = node.getBoundingClientRect();
  return { x, y, width, height };
};
export function intersect(a: ShootRect, b: ShootRect): ShootRect {
  const x = Math.max(a.x, b.x),
    y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}
export const windowRect = (): ShootRect => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight });
export function uncovered(rect: ShootRect, blocker: ShootRect): ShootRect {
  const overlap = intersect(rect, blocker);
  if (!overlap.width || !overlap.height) return rect;
  const right = overlap.x + overlap.width,
    bottom = overlap.y + overlap.height;
  const candidates = [
    { ...rect, width: overlap.x - rect.x },
    { ...rect, x: right, width: rect.x + rect.width - right },
    { ...rect, height: overlap.y - rect.y },
    { ...rect, y: bottom, height: rect.y + rect.height - bottom },
  ];
  return candidates.reduce((largest, c) => (c.width * c.height > largest.width * largest.height ? c : largest));
}
export function cameraFrame(): ShootFrame {
  const surface = rectOf(boardElement());
  let usable = intersect(intersect(surface, rectOf(element('canvasStage'))), windowRect());
  for (const node of document.querySelectorAll('dialog[open], #inspector, #componentLibrary, :popover-open')) {
    if (node.contains(boardElement()) || getComputedStyle(node).visibility === 'hidden') continue;
    usable = uncovered(usable, rectOf(node));
  }
  return { surface, usable };
}
export function componentRect(project: NetworkProject, id: string): ShootRect | undefined {
  const c = project.design.components.find((v) => v.id === id);
  const p = project.layout.components.find((v) => v.componentId === id);
  const b = c && p && networkComponentPresentationBounds(c, p);
  return b ? { x: b.left, y: b.top, width: b.right - b.left, height: b.bottom - b.top } : undefined;
}
function targetBounds(
  project: NetworkProject,
  target: Exclude<NetworkShootTarget, { kind: 'viewport' }>,
): ShootRect | undefined {
  switch (target.kind) {
    case 'fit': {
      const b = projectBounds(project);
      return { x: b.left, y: b.top, width: b.right - b.left, height: b.bottom - b.top };
    }
    case 'region':
      return target;
    case 'component':
      return componentRect(project, target.componentId);
    case 'port': {
      const c = project.design.components.find((v) => v.id === target.componentId);
      if (!c || !networkPortActive(c, target.portId)) return;
      const p = endpointPosition(project, target);
      return p ? { x: p.x - 30, y: p.y - 30, width: 60, height: 60 } : undefined;
    }
    case 'components': {
      let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
      for (const id of target.componentIds) {
        const r = componentRect(project, id);
        if (!r) return;
        left = Math.min(left, r.x);
        top = Math.min(top, r.y);
        right = Math.max(right, r.x + r.width);
        bottom = Math.max(bottom, r.y + r.height);
      }
      return left === Infinity ? undefined : { x: left, y: top, width: right - left, height: bottom - top };
    }
  }
}
export function solveView(
  project: NetworkProject,
  { target, padding, anchor }: NetworkShootMove,
  { surface, usable }: ShootFrame,
): Result<Viewport> {
  if (target.kind === 'viewport') {
    const { centerX, centerY, zoom } = target;
    return { ok: true, value: { centerX, centerY, zoom } };
  }
  const b = targetBounds(project, target);
  if (!b) return shootFailure('CAMERA_TARGET_MISSING', '取景元件或油口不存在，或没有可用的图形。', '/params/target');
  const w = usable.width - 2 * padding,
    h = usable.height - 2 * padding;
  if (w < 1 || h < 1) return shootFailure('CAMERA_OCCLUDED', '可见画布不足，请关闭遮挡窗口或减小边距。');
  // A subject near an edge needs room on both sides of the requested anchor.
  const extent = (size: number, location: number) => 2 * (Math.min(location, 1 - location) * size - padding);
  const roomX = extent(usable.width, anchor.x),
    roomY = extent(usable.height, anchor.y);
  if (roomX <= 0 || roomY <= 0)
    return shootFailure('CAMERA_ANCHOR_CLIPPED', '取景锚点落在预留边距内，请调整锚点或边距。', '/params/anchor');
  const zoom = Math.max(0.0001, Math.min(8, roomX / b.width, roomY / b.height));
  const x = usable.x + anchor.x * usable.width;
  const y = usable.y + anchor.y * usable.height;
  const centerX = b.x + b.width / 2 + (surface.x + surface.width / 2 - x) / zoom;
  const centerY = b.y + b.height / 2 + (surface.y + surface.height / 2 - y) / zoom;
  if (
    clampCoordinate(centerX) !== centerX ||
    clampCoordinate(centerY) !== centerY ||
    b.width * zoom > roomX + 1e-6 ||
    b.height * zoom > roomY + 1e-6
  )
    return shootFailure('CAMERA_OUT_OF_RANGE', '取景超出画布坐标或缩放范围。');
  return { ok: true, value: { centerX, centerY, zoom } };
}
export function crop(view: Viewport, { surface, usable }: ShootFrame): ShootRect {
  return {
    x: view.centerX + (usable.x - surface.x - surface.width / 2) / view.zoom,
    y: view.centerY + (usable.y - surface.y - surface.height / 2) / view.zoom,
    width: usable.width / view.zoom,
    height: usable.height / view.zoom,
  };
}
export function tweenView(start: Viewport, end: Viewport, progress: number, easing: NetworkShootEasing): Viewport {
  if (progress <= 0) return start;
  if (progress >= 1) return end;
  const t =
    easing === 'linear'
      ? progress
      : easing === 'ease-out'
        ? 1 - (1 - progress) ** 3
        : progress * progress * (3 - 2 * progress);
  return {
    centerX: start.centerX + (end.centerX - start.centerX) * t,
    centerY: start.centerY + (end.centerY - start.centerY) * t,
    zoom: start.zoom * Math.pow(end.zoom / start.zoom, t),
  };
}
