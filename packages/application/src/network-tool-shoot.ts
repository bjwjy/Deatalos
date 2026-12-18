import type { ContractReader } from '@hyd/domain';
import type { NetworkToolBase, NetworkToolRequest } from './network-tool-protocol.js';

const panels = ['properties', 'controller', 'curve', 'duty', 'sizing', 'plans'] as const;
const uiKinds = [...panels, 'canvas', 'arrange'] as const;
const easings = ['ease-in-out', 'linear', 'ease-out'] as const;
const scopes = ['workbench', 'canvas'] as const;
const cursors = ['track', 'hidden'] as const;
const panelActions = ['open', 'focus', 'close'] as const;
const presetActions = ['save', 'list', 'apply', 'remove'] as const;
const sizes = [
  [1920, 1080],
  [2560, 1440],
  [3840, 2160],
] as const;
const frameRates = [30, 60] as const;
const takePattern =
  '^(?!(?:[Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|(?:[Cc][Oo][Mm]|[Ll][Pp][Tt])[1-9¹²³])$)[\\p{L}\\p{N}](?:[\\p{L}\\p{N} _-]*[\\p{L}\\p{N}_-])?$';
const labelPattern = '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$';

export type NetworkShootPanel = (typeof panels)[number];
export type NetworkShootEasing = (typeof easings)[number];
export type NetworkShootTarget =
  | { readonly kind: 'fit' }
  | { readonly kind: 'viewport'; readonly centerX: number; readonly centerY: number; readonly zoom: number }
  | { readonly kind: 'component'; readonly componentId: string }
  | { readonly kind: 'components'; readonly componentIds: readonly string[] }
  | { readonly kind: 'port'; readonly componentId: string; readonly portId: string }
  | {
      readonly kind: 'region';
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
export type NetworkShootUiTarget =
  | { readonly kind: (typeof uiKinds)[number] }
  | { readonly kind: 'component'; readonly componentId: string }
  | { readonly kind: 'parameter'; readonly componentId: string; readonly group: string; readonly key: string };
type Timing = { readonly durationMs: number; readonly easing: NetworkShootEasing };
export type NetworkShootMove = Timing & {
  readonly target: NetworkShootTarget;
  readonly anchor: { readonly x: number; readonly y: number };
  readonly padding: number;
};
export type NetworkShootStep =
  | { readonly kind: 'wait'; readonly durationMs: number }
  | ({ readonly kind: 'move' } & NetworkShootMove)
  | ({ readonly kind: 'preset'; readonly name: string } & Timing)
  | { readonly kind: 'mark'; readonly label: string }
  | { readonly kind: 'locate'; readonly target: NetworkShootUiTarget; readonly timeoutMs: number }
  | ({ readonly kind: 'restore' } & Timing)
  | { readonly kind: 'wait-layout'; readonly timeoutMs: number }
  | { readonly kind: 'wait-time'; readonly timeS: number; readonly timeoutMs: number }
  | { readonly kind: 'wait-step'; readonly controllerId: string; readonly stepId: string; readonly timeoutMs: number };

type Bound = { readonly base: NetworkToolBase };
type Recording = { readonly recordingId: string };
type ShootParams = {
  record_start: Bound & {
    readonly takeName: string;
    readonly operationKey: string;
    readonly scope: (typeof scopes)[number];
    readonly width: number;
    readonly height: number;
    readonly fps: (typeof frameRates)[number];
    readonly cursor: (typeof cursors)[number];
    readonly maxDurationMs: number;
    readonly restoreView: boolean;
  };
  record_status: Recording;
  record_stop: Recording;
  record_mark: Recording & { readonly label: string };
  camera_move: Bound & NetworkShootMove;
  camera_status: { readonly motionId: string };
  camera_cancel: { readonly motionId: string; readonly restoreView: boolean };
  camera_preset: Bound & Timing & { readonly action: (typeof presetActions)[number]; readonly name: string };
  ui_locate: { readonly target: NetworkShootUiTarget; readonly timeoutMs: number };
  shot_play: Bound & Recording & { readonly steps: readonly NetworkShootStep[]; readonly restoreView: boolean };
  shot_status: { readonly shotId: string };
  shot_cancel: { readonly shotId: string; readonly restoreView: boolean };
  demo_panel: Bound & {
    readonly action: (typeof panelActions)[number];
    readonly panel: NetworkShootPanel;
    readonly componentId: string | null;
  };
};
type ShootMethod = keyof ShootParams;
export type NetworkShootOperation = {
  [K in ShootMethod]: { readonly method: K; readonly params: ShootParams[K] };
}[ShootMethod];
export type NetworkShootRequest = Extract<NetworkToolRequest, NetworkShootOperation>;
export const shootingProtocol = {
  scopes,
  sizes,
  frameRates,
  cursors,
  easings,
  panels,
  targets: ['fit', 'viewport', 'component', 'components', 'port', 'region'],
  uiTargets: [...uiKinds, 'component', 'parameter'],
  maximumSteps: 100,
  maximumDurationMs: 600000,
  authorization:
    'Connected project only. Query live availability before starting. Temporary views only. No desktop, audio, scripts, input injection or automatic approvals.',
} as const;

const shape = (properties: Readonly<Record<string, unknown>>, optional: readonly string[] = []) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});
const range = (minimum: number, maximum: number, type = 'number') => ({ type, minimum, maximum });
const ms = (maximum: number) => range(0, maximum, 'integer');
const label = { type: 'string', pattern: labelPattern, minLength: 1, maxLength: 100 };
const restoreView = { type: 'boolean', default: false };
const timed = { durationMs: { ...ms(30000), default: 1200 }, easing: { enum: easings, default: 'ease-in-out' } };
const timeoutMs = { ...ms(15000), default: 5000 };
const at = range(-1e6, 1e6);
const side = range(0.0001, 2e6);
const fraction = range(0, 1);
export function shootSchemas(base: object, id: object) {
  const component = shape({ kind: { const: 'component' }, componentId: id });
  const target = {
    oneOf: [
      shape({ kind: { const: 'fit' } }),
      shape({ kind: { const: 'viewport' }, centerX: at, centerY: at, zoom: range(0.0001, 8) }),
      component,
      shape({
        kind: { const: 'components' },
        componentIds: { type: 'array', items: id, minItems: 1, maxItems: 100, uniqueItems: true },
      }),
      shape({ kind: { const: 'port' }, componentId: id, portId: id }),
      shape({ kind: { const: 'region' }, x: at, y: at, width: side, height: side }),
    ],
  };
  const ui = {
    oneOf: [
      shape({ kind: { enum: uiKinds } }),
      component,
      shape({ kind: { const: 'parameter' }, componentId: id, group: id, key: id }),
    ],
  };
  const move = {
    target,
    ...timed,
    padding: { ...range(0, 1000), default: 48 },
    anchor: shape({ x: fraction, y: fraction }),
  };
  const motionOptions = ['durationMs', 'easing', 'padding', 'anchor'];
  const steps = {
    type: 'array',
    minItems: 1,
    maxItems: shootingProtocol.maximumSteps,
    items: {
      oneOf: [
        shape({ kind: { const: 'wait' }, durationMs: ms(30000) }),
        shape({ kind: { const: 'move' }, ...move }, motionOptions),
        shape({ kind: { const: 'preset' }, name: label, ...timed }, Object.keys(timed)),
        shape({ kind: { const: 'mark' }, label }),
        shape({ kind: { const: 'locate' }, target: ui, timeoutMs }, ['timeoutMs']),
        shape({ kind: { const: 'restore' }, ...timed }, Object.keys(timed)),
        shape({ kind: { const: 'wait-layout' }, timeoutMs }, ['timeoutMs']),
        shape({ kind: { const: 'wait-time' }, timeS: range(0, 1e12), timeoutMs }, ['timeoutMs']),
        shape({ kind: { const: 'wait-step' }, controllerId: id, stepId: id, timeoutMs }, ['timeoutMs']),
      ],
    },
  };
  return {
    record_start: {
      ...shape(
        {
          base,
          operationKey: id,
          takeName: { type: 'string', pattern: takePattern, minLength: 1, maxLength: 60 },
          scope: { enum: scopes, default: 'workbench' },
          width: { enum: sizes.map(([w]) => w), default: 1920 },
          height: { enum: sizes.map(([, h]) => h), default: 1080 },
          fps: { enum: frameRates, default: 30 },
          cursor: { enum: cursors, default: 'track' },
          maxDurationMs: { ...range(1000, shootingProtocol.maximumDurationMs, 'integer'), default: 60000 },
          restoreView,
        },
        ['scope', 'width', 'height', 'fps', 'cursor', 'maxDurationMs', 'restoreView'],
      ),
      oneOf: sizes.map(([width, height], i) => ({
        properties: { width: { const: width }, height: { const: height } },
        ...(i ? { required: ['width', 'height'] } : {}),
      })),
    },
    record_status: shape({ recordingId: id }),
    record_stop: shape({ recordingId: id }),
    record_mark: shape({ recordingId: id, label }),
    camera_move: shape({ base, ...move }, motionOptions),
    camera_status: shape({ motionId: id }),
    camera_cancel: shape({ motionId: id, restoreView }, ['restoreView']),
    camera_preset: {
      ...shape({ base, action: { enum: presetActions }, name: { type: 'string' }, ...timed }, [
        'name',
        ...Object.keys(timed),
      ]),
      oneOf: [
        { properties: { action: { const: 'list' }, name: { const: '' } } },
        { properties: { action: { enum: ['save', 'apply', 'remove'] }, name: label }, required: ['name'] },
      ],
    },
    ui_locate: shape({ target: ui, timeoutMs: { ...ms(8000), default: 0 } }, ['timeoutMs']),
    shot_play: shape({ base, recordingId: id, steps, restoreView }, ['restoreView']),
    shot_status: shape({ shotId: id }),
    shot_cancel: shape({ shotId: id, restoreView }, ['restoreView']),
    demo_panel: shape(
      { base, action: { enum: panelActions }, panel: { enum: panels }, componentId: { oneOf: [id, { type: 'null' }] } },
      ['componentId'],
    ),
  } satisfies Record<ShootMethod, object>;
}

// Keep the base reader in the outer protocol: every entry point checks the same
// identity, including requests normalized and re-read on the next IPC boundary.
export function readShootOperation(
  r: ContractReader,
  method: ShootMethod,
  input: unknown,
  readBase: (r: ContractReader, input: unknown) => NetworkToolBase,
): NetworkShootOperation {
  function invalid(field: string, message: string) {
    r.fail('PROTOCOL_INVALID', field, message);
  }
  function pick<T extends string | number>(raw: unknown, path: string, allowed: readonly [T, ...T[]]): T {
    const match = allowed.find((v) => raw === v);
    if (match !== undefined) return match;
    invalid(path, '该拍摄选项不受支持。');
    return allowed[0];
  }
  function integer(raw: unknown, path: string, low: number, high: number) {
    const n = r.number(raw, path, low, high);
    if (!Number.isSafeInteger(n)) invalid(path, '须为整数。');
    return n;
  }
  function text(raw: unknown, path: string, take = false) {
    const value = r.text(raw, path, 1, take ? 60 : 100);
    if (!new RegExp(take ? takePattern : labelPattern, 'u').test(value))
      invalid(
        path,
        take
          ? '镜头名须以字母、汉字或数字开头，仅支持文字、数字、空格、下划线和短横线，不能使用路径或保留名。'
          : '名称或标记须为非空单行文字。',
      );
    return value;
  }
  function restore(value: unknown) {
    if (value !== undefined && typeof value !== 'boolean') invalid('/params/restoreView', '恢复视角须为布尔值。');
    return value === true;
  }
  function timing(p: Record<string, unknown>, path: string): Timing {
    return {
      durationMs: p.durationMs === undefined ? 1200 : integer(p.durationMs, path + '/durationMs', 0, 30000),
      easing: p.easing === undefined ? 'ease-in-out' : pick(p.easing, path + '/easing', easings),
    };
  }
  function target(value: unknown, path: string): NetworkShootTarget {
    const t = r.object(value, path, [
      'kind',
      'centerX',
      'centerY',
      'zoom',
      'componentId',
      'componentIds',
      'portId',
      'x',
      'y',
      'width',
      'height',
    ]);
    const kind = pick(t.kind, path + '/kind', shootingProtocol.targets);
    switch (kind) {
      case 'fit':
        r.object(value, path, ['kind']);
        return { kind };
      case 'viewport':
        r.object(value, path, ['kind', 'centerX', 'centerY', 'zoom']);
        return {
          kind,
          centerX: r.number(t.centerX, path + '/centerX', -1e6, 1e6),
          centerY: r.number(t.centerY, path + '/centerY', -1e6, 1e6),
          zoom: r.number(t.zoom, path + '/zoom', 0.0001, 8),
        };
      case 'component':
        r.object(value, path, ['kind', 'componentId']);
        return { kind, componentId: r.id(t.componentId, path + '/componentId') };
      case 'components': {
        r.object(value, path, ['kind', 'componentIds']);
        const field = path + '/componentIds';
        const componentIds = Array.from(r.array(t.componentIds, field, 100), (id, i) => r.id(id, field + '/' + i));
        if (!componentIds.length) invalid(field, '至少指定一个元件。');
        r.unique(componentIds, field);
        return { kind, componentIds };
      }
      case 'port':
        r.object(value, path, ['kind', 'componentId', 'portId']);
        return {
          kind,
          componentId: r.id(t.componentId, path + '/componentId'),
          portId: r.id(t.portId, path + '/portId'),
        };
      case 'region': {
        r.object(value, path, ['kind', 'x', 'y', 'width', 'height']);
        const x = r.number(t.x, path + '/x', -1e6, 1e6),
          y = r.number(t.y, path + '/y', -1e6, 1e6);
        const width = r.number(t.width, path + '/width', 0.0001, 2e6),
          height = r.number(t.height, path + '/height', 0.0001, 2e6);
        if (x + width > 1e6 || y + height > 1e6) invalid(path, '指定区域超出画布范围。');
        return { kind, x, y, width, height };
      }
    }
  }
  function ui(value: unknown, path: string): NetworkShootUiTarget {
    const t = r.object(value, path, ['kind', 'componentId', 'group', 'key']);
    const kind = pick(t.kind, path + '/kind', [...uiKinds, 'component', 'parameter'] as const);
    if (kind === 'parameter')
      return {
        kind,
        componentId: r.id(t.componentId, path + '/componentId'),
        group: r.id(t.group, path + '/group'),
        key: r.id(t.key, path + '/key'),
      };
    if (kind === 'component') {
      r.object(value, path, ['kind', 'componentId']);
      return { kind, componentId: r.id(t.componentId, path + '/componentId') };
    }
    r.object(value, path, ['kind']);
    return { kind };
  }
  const movement = ['target', 'durationMs', 'easing', 'padding', 'anchor'];
  function move(p: Record<string, unknown>, path: string): NetworkShootMove {
    const a = p.anchor === undefined ? { x: 0.5, y: 0.5 } : r.object(p.anchor, path + '/anchor', ['x', 'y']);
    return {
      ...timing(p, path),
      target: target(p.target, path + '/target'),
      padding: p.padding === undefined ? 48 : r.number(p.padding, path + '/padding', 0, 1000),
      anchor: { x: r.number(a.x, path + '/anchor/x', 0, 1), y: r.number(a.y, path + '/anchor/y', 0, 1) },
    };
  }
  function step(raw: unknown, i: number): NetworkShootStep {
    const path = '/params/steps/' + i;
    const s = r.object(raw, path, [
      'kind',
      ...movement,
      'label',
      'name',
      'timeoutMs',
      'timeS',
      'controllerId',
      'stepId',
    ]);
    const kind = pick(s.kind, path + '/kind', [
      'wait',
      'move',
      'mark',
      'locate',
      'preset',
      'restore',
      'wait-layout',
      'wait-time',
      'wait-step',
    ] as const);
    const fields = (...names: string[]) => r.object(raw, path, ['kind', ...names]);
    const timeout = () => (s.timeoutMs === undefined ? 5000 : integer(s.timeoutMs, path + '/timeoutMs', 0, 15000));
    switch (kind) {
      case 'wait':
        fields('durationMs');
        return { kind, durationMs: integer(s.durationMs, path + '/durationMs', 0, 30000) };
      case 'move':
        fields(...movement);
        return { kind, ...move(s, path) };
      case 'preset':
        fields('name', 'durationMs', 'easing');
        return { kind, name: text(s.name, path + '/name'), ...timing(s, path) };
      case 'restore':
        fields('durationMs', 'easing');
        return { kind, ...timing(s, path) };
      case 'mark':
        fields('label');
        return { kind, label: text(s.label, path + '/label') };
      case 'locate':
        fields('target', 'timeoutMs');
        return { kind, target: ui(s.target, path + '/target'), timeoutMs: timeout() };
      case 'wait-layout':
        fields('timeoutMs');
        return { kind, timeoutMs: timeout() };
      case 'wait-time':
        fields('timeS', 'timeoutMs');
        return { kind, timeS: r.number(s.timeS, path + '/timeS', 0, 1e12), timeoutMs: timeout() };
      case 'wait-step':
        fields('controllerId', 'stepId', 'timeoutMs');
        return {
          kind,
          controllerId: r.id(s.controllerId, path + '/controllerId'),
          stepId: r.id(s.stepId, path + '/stepId'),
          timeoutMs: timeout(),
        };
    }
  }
  const params = (...keys: string[]) => r.object(input, '/params', keys);
  const id = (p: Record<string, unknown>, key: string) => r.id(p[key], '/params/' + key);
  switch (method) {
    case 'record_start': {
      const p = params(
        'base',
        'operationKey',
        'takeName',
        'scope',
        'width',
        'height',
        'fps',
        'cursor',
        'maxDurationMs',
        'restoreView',
      );
      const width = p.width === undefined ? 1920 : integer(p.width, '/params/width', 1, 3840);
      const height = p.height === undefined ? 1080 : integer(p.height, '/params/height', 1, 2160);
      if (!sizes.some(([w, h]) => w === width && h === height))
        invalid('/params/width', '宽高须成对选择受支持的分辨率。');
      return {
        method,
        params: {
          base: readBase(r, p.base),
          operationKey: id(p, 'operationKey'),
          takeName: text(p.takeName, '/params/takeName', true),
          scope: p.scope === undefined ? 'workbench' : pick(p.scope, '/params/scope', scopes),
          width,
          height,
          fps: p.fps === undefined ? 30 : pick(p.fps, '/params/fps', frameRates),
          cursor: p.cursor === undefined ? 'track' : pick(p.cursor, '/params/cursor', cursors),
          maxDurationMs:
            p.maxDurationMs === undefined
              ? 60000
              : integer(p.maxDurationMs, '/params/maxDurationMs', 1000, shootingProtocol.maximumDurationMs),
          restoreView: restore(p.restoreView),
        },
      };
    }
    case 'record_status':
    case 'record_stop':
      return { method, params: { recordingId: id(params('recordingId'), 'recordingId') } };
    case 'record_mark': {
      const p = params('recordingId', 'label');
      return { method, params: { recordingId: id(p, 'recordingId'), label: text(p.label, '/params/label') } };
    }
    case 'camera_move': {
      const p = params('base', ...movement);
      return { method, params: { base: readBase(r, p.base), ...move(p, '/params') } };
    }
    case 'camera_status':
      return { method, params: { motionId: id(params('motionId'), 'motionId') } };
    case 'camera_cancel': {
      const p = params('motionId', 'restoreView');
      return { method, params: { motionId: id(p, 'motionId'), restoreView: restore(p.restoreView) } };
    }
    case 'camera_preset': {
      const p = params('base', 'action', 'name', 'durationMs', 'easing');
      const action = pick(p.action, '/params/action', presetActions);
      if (action === 'list' && p.name !== undefined && p.name !== '')
        invalid('/params/name', '列出预设不接受指定名称。');
      return {
        method,
        params: {
          base: readBase(r, p.base),
          action,
          name: action === 'list' ? '' : text(p.name, '/params/name'),
          ...timing(p, '/params'),
        },
      };
    }
    case 'ui_locate': {
      const p = params('target', 'timeoutMs');
      return {
        method,
        params: {
          target: ui(p.target, '/params/target'),
          timeoutMs: p.timeoutMs === undefined ? 0 : integer(p.timeoutMs, '/params/timeoutMs', 0, 8000),
        },
      };
    }
    case 'shot_play': {
      const p = params('base', 'recordingId', 'steps', 'restoreView');
      const steps = Array.from(r.array(p.steps, '/params/steps', shootingProtocol.maximumSteps), step);
      if (!steps.length) invalid('/params/steps', '镜头表至少需要一步。');
      return {
        method,
        params: {
          base: readBase(r, p.base),
          recordingId: id(p, 'recordingId'),
          steps,
          restoreView: restore(p.restoreView),
        },
      };
    }
    case 'shot_status':
      return { method, params: { shotId: id(params('shotId'), 'shotId') } };
    case 'shot_cancel': {
      const p = params('shotId', 'restoreView');
      return { method, params: { shotId: id(p, 'shotId'), restoreView: restore(p.restoreView) } };
    }
    case 'demo_panel': {
      const p = params('base', 'panel', 'action', 'componentId');
      return {
        method,
        params: {
          base: readBase(r, p.base),
          panel: pick(p.panel, '/params/panel', panels),
          action: pick(p.action, '/params/action', panelActions),
          componentId: p.componentId === undefined || p.componentId === null ? null : id(p, 'componentId'),
        },
      };
    }
  }
}
