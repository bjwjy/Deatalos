import {
  checkJson,
  ContractReader,
  diagnostic,
  immutable,
  parseNetworkProject,
  type NetworkProject,
  type Result,
} from '@hyd/domain';
import type { NetworkDraftSession } from './network-draft.js';
import { drawingChangeIds, layoutReplyProblem } from './network-layout-reply.js';
import {
  arrangeValveNames,
  networkArrangementLabelOffsets,
  type ArrangementLabelOffsets,
} from './network-arrangement-labels.js';
import { refineLocalCandidates } from './network-local-candidates.js';
import { networkDrawingRoutes, networkTreeGeometry } from './network-routing.js';
import { planNetworkComponentPositions, planNetworkJunctionPositions } from './network-layout-placement.js';
import {
  optimizeNetworkDrawing,
  refineVerticalColumn,
  refineSavedWorkLines,
  type OptimizedNetworkDrawing,
} from './network-routing-optimization.js';
import {
  reusableArrangement,
  readTreeRoutes,
  saveTreeRoutes,
  networkTreeRouteCacheKey,
} from './network-routing-cache.js';
import { repairFallbackDrawing } from './network-route-repair.js';
import { canonical } from './content.js';
import { circuitWithoutControllers, controllerIds } from './network-layout-roles.js';
import { attachedGaugeIds, withoutAttachedGauges, arrangeGauges, changedGaugeIds } from './network-gauge-layout.js';
import { dockControllers } from './network-controller-layout.js';
import { arrangeIndependentCircuits } from './network-independent-layout.js';
import type { Point } from './network-tree-geometry.js';

export type NetworkLayoutRequest =
  | { readonly kind: 'arrangement' }
  | {
      readonly kind: 'layout';
      readonly componentIds: readonly string[] | null;
      readonly lockedIds: readonly string[];
      readonly routing?: 'preserve' | 'avoid';
      readonly junctions?: 'preserve' | 'follow';
    }
  | { readonly kind: 'routing'; readonly connectionIds: readonly string[] | null };
export interface NetworkLayoutPlan {
  readonly request: NetworkLayoutRequest;
  readonly document: NetworkProject;
  readonly changedIds: readonly string[];
  readonly analysis?: Pick<OptimizedNetworkDrawing, 'metrics' | 'method' | 'trials'>;
}
export interface NetworkLayoutPreview {
  readonly documentSessionId: string;
  readonly revision: number;
  readonly sourceDocument: NetworkProject;
  readonly plan: NetworkLayoutPlan;
}
/** The outer adapter returns untrusted structured-clone data, parsed below. */
export interface NetworkLayoutPlanner {
  plan(document: NetworkProject, request: NetworkLayoutRequest): Promise<Result<unknown>>;
}
// Only previews minted here can reuse their verified plan at commit. Legacy or
// fabricated preview objects still take the original full planning path.
const preparedPlans = new WeakMap<NetworkLayoutPreview, NetworkLayoutPlan>();
function readRequest(input: unknown): Result<NetworkLayoutRequest> {
  const json = checkJson(input);
  if (!json.ok) return json;
  const r = new ContractReader(),
    o = r.object(input, '/layoutOperation', [
      'kind',
      'componentIds',
      'lockedIds',
      'connectionIds',
      'routing',
      'junctions',
    ]);
  const ids = (v: unknown, p: string) => {
    const a = r.array(v, p, 1000).map((v, i) => r.id(v, p + '/' + i));
    r.unique(a, p);
    return a;
  };
  if (o.kind === 'arrangement') {
    r.object(input, '/layoutOperation', ['kind']);
    return r.finish({ kind: 'arrangement' });
  }
  if (o.kind === 'layout') {
    r.object(input, '/layoutOperation', ['kind', 'componentIds', 'lockedIds', 'routing', 'junctions']);
    if (o.routing !== undefined && o.routing !== 'preserve' && o.routing !== 'avoid')
      return fail('自动连线整理方式不受支持。');
    if (o.junctions !== undefined && o.junctions !== 'preserve' && o.junctions !== 'follow')
      return fail('分支节点整理方式不受支持。');
    if (o.junctions === 'follow' && o.componentIds !== null)
      return fail('分支节点跟随仅用于全图整理；指定范围请保留节点位置。');
    return r.finish({
      kind: 'layout',
      componentIds: o.componentIds === null ? null : ids(o.componentIds, '/componentIds'),
      lockedIds: ids(o.lockedIds, '/lockedIds'),
      ...(o.routing === undefined ? {} : { routing: o.routing }),
      ...(o.junctions === undefined ? {} : { junctions: o.junctions }),
    });
  }
  r.object(input, '/layoutOperation', ['kind', 'connectionIds']);
  r.constant(o.kind, 'routing', '/layoutOperation/kind');
  return r.finish({
    kind: 'routing',
    connectionIds: o.connectionIds === null ? null : ids(o.connectionIds, '/connectionIds'),
  });
}
const fail = (message: string): Result<never> => ({
  ok: false,
  diagnostics: [diagnostic('LAYOUT_UNSUPPORTED', '/layoutOperation', message)],
});
/** Entire layout/routing plan is previewed before a single layout-only transaction. */
export function planNetworkLayout(document: unknown, input: unknown): Result<NetworkLayoutPlan> {
  return planLayoutDocument(document, input, true);
}

function planLayoutDocument(document: unknown, input: unknown, refinePortDetours: boolean): Result<NetworkLayoutPlan> {
  const parsed = parseNetworkProject(document);
  if (!parsed.ok) return parsed;
  const request = readRequest(input);
  if (!request.ok) return request;
  const project = parsed.value,
    req = request.value;
  if (
    req.kind === 'layout' &&
    [...(req.componentIds ?? []), ...req.lockedIds].some((id) => !project.design.components.some((c) => c.id === id))
  )
    return fail('范围或锁定列表含不存在的元件。');
  if (req.kind !== 'routing') {
    const controllers = controllerIds(project);
    // Locked and out-of-scope symbols still protect their occupied space.
    if (req.kind === 'layout') {
      for (const id of controllers)
        if (req.lockedIds.includes(id) || (req.componentIds && !req.componentIds.includes(id))) controllers.delete(id);
    }
    const gauges = req.kind === 'arrangement' ? attachedGaugeIds(project) : new Set<string>();
    if (controllers.size || gauges.size)
      return planWithInstruments(project, req, controllers, gauges, refinePortDetours);
  }
  if (req.kind === 'arrangement') {
    const cached = reusableArrangement(project, networkTreeGeometry);
    if (cached) {
      const { candidate } = refineVerticalColumn(project, networkTreeGeometry, cached.paths);
      if (candidate)
        return drawingPlan(
          project,
          req,
          candidate.drawing.project,
          candidate.drawing.paths,
          {
            metrics: candidate.metrics,
            method: candidate.method,
            trials: candidate.trials,
          },
          candidate.labelOffsets,
        );
      if (cached.needsValveNames) {
        const old = networkArrangementLabelOffsets(project);
        const previous = [...old].map(([componentId, dx]) => ({ componentId, dx }));
        const local = cached.refineWorkLines
          ? refineSavedWorkLines(project, networkTreeGeometry, cached.paths, previous)
          : { paths: cached.paths, labelOffsets: previous };
        const names = arrangeValveNames(project, local.paths, local.labelOffsets);
        if (
          names.length !== old.size ||
          names.some(({ componentId, dx }) => old.get(componentId) !== dx) ||
          local.paths !== cached.paths
        )
          return drawingPlan(project, req, project, local.paths, undefined, names);
      }
      return { ok: true, value: immutable({ request: req, document: project, changedIds: [] }) };
    }
  }
  if (req.kind === 'arrangement') {
    const grouped = arrangeIndependentCircuits(
      project,
      // The group packer can still translate or reroute these paths relative to user text.
      (part) => planLayoutDocument(part, req, false),
      (part) => planNetworkLayout(part, { kind: 'routing', connectionIds: null }),
    );
    if (grouped) return grouped.ok ? drawingPlan(project, req, grouped.value.project, grouped.value.paths) : grouped;
  }
  if (req.kind === 'routing') {
    const ids = req.connectionIds ?? project.design.connections.map((e) => e.id);
    if (ids.some((id) => !project.design.connections.some((e) => e.id === id))) return fail('范围含不存在的连接。');
    const routes = project.layout.routes.map((r) =>
      ids.includes(r.connectionId) && r.mode !== 'manual'
        ? { connectionId: r.connectionId, mode: 'avoid' as const }
        : r,
    );
    const candidate = { ...project, layout: { ...project.layout, routes } };
    if (
      req.connectionIds === null &&
      project.design.connections.every((e) => e.kind === 'ideal') &&
      routes.every((r) => r.mode === 'avoid')
    ) {
      const optimized = optimizeNetworkDrawing(candidate, networkTreeGeometry, 'routing');
      if (optimized.ok) return optimizedPlan(project, req, optimized.value);
    }
    const editable = new Set(
      routes.filter((r) => ids.includes(r.connectionId) && r.mode === 'avoid').map((r) => r.connectionId),
    );
    if (req.connectionIds === null && editable.size) {
      const repaired = repairFallbackDrawing(candidate, networkTreeGeometry, editable);
      if (!repaired.ok) return repaired;
      return routes.some((r) => r.mode === 'manual')
        ? drawingPlan(project, req, candidate, repaired.value.drawing.paths)
        : optimizedPlan(project, req, repaired.value);
    }
    const drawing = networkDrawingRoutes(candidate);
    for (const id of ids) {
      const r = routes.find((r) => r.connectionId === id);
      if (r?.mode === 'manual') continue;
      const path = drawing.get(id);
      if (!path) return fail('管线缺少绘图候选。');
      if (!path.ok) return path;
    }
    return {
      ok: true,
      value: immutable({
        request: req,
        document: candidate,
        changedIds: ids.filter((id) => project.layout.routes.find((r) => r.connectionId === id)?.mode === 'auto'),
      }),
    };
  }
  // Explicit whole-drawing arrangement rebuilds drawing paths, including manual ones, in one undo.
  // Routing-only and legacy selective layout keep their existing protection rules.
  const placementRequest: Extract<NetworkLayoutRequest, { kind: 'layout' }> =
    req.kind === 'arrangement'
      ? { kind: 'layout', componentIds: null, lockedIds: [], junctions: 'follow', routing: 'avoid' }
      : req;
  const ids = placementRequest.componentIds ?? project.design.components.map((c) => c.id);
  const moving = new Set(ids.filter((id) => !placementRequest.lockedIds.includes(id)));
  if (!moving.size) return fail('请选择至少一个未锁定元件。');
  const source =
    req.kind === 'arrangement'
      ? {
          ...project,
          layout: {
            ...project.layout,
            routes: project.layout.routes.map((r) => ({ connectionId: r.connectionId, mode: 'auto' as const })),
          },
        }
      : project;
  const placement = planNetworkComponentPositions(
    source,
    moving,
    placementRequest.junctions ?? 'preserve',
    req.kind === 'arrangement' ? 'compact' : 'legacy',
  );
  if (!placement.ok) return placement;
  const positions = placement.value;
  const candidate = parseNetworkProject({
    ...source,
    layout: {
      ...source.layout,
      components: project.layout.components.map((p) =>
        positions.has(p.componentId) ? { ...p, ...positions.get(p.componentId) } : p,
      ),
    },
  });
  if (!candidate.ok) return candidate;
  const working =
    placementRequest.junctions === 'follow'
      ? parseNetworkProject({
          ...candidate.value,
          layout: { ...candidate.value.layout, nodes: planNetworkJunctionPositions(candidate.value) },
        })
      : candidate;
  if (!working.ok) return working;
  if (req.kind === 'arrangement') {
    const ready = {
      ...working.value,
      layout: {
        ...working.value.layout,
        routes: working.value.layout.routes.map((r) => ({ connectionId: r.connectionId, mode: 'avoid' as const })),
      },
    };
    const optimized = optimizeNetworkDrawing(ready, networkTreeGeometry, 'arrangement', refinePortDetours, project);
    if (optimized.ok) return optimizedPlan(project, req, optimized.value);
    if (ready.design.connections.length) {
      const repaired = repairFallbackDrawing(
        ready,
        networkTreeGeometry,
        new Set(ready.design.connections.map((e) => e.id)),
      );
      if (repaired.ok) return optimizedPlan(project, req, repaired.value);
      return repaired;
    }
  }
  const changedIds = [...moving].filter((id) => {
    const before = project.layout.components.find((p) => p.componentId === id),
      after = working.value.layout.components.find((p) => p.componentId === id);
    return before?.x !== after?.x || before?.y !== after?.y;
  });
  for (const before of project.layout.nodes) {
    const after = working.value.layout.nodes.find((n) => n.nodeId === before.nodeId);
    if (after && (after.x !== before.x || after.y !== before.y)) changedIds.push(before.nodeId);
  }
  if (placementRequest.routing === 'avoid') {
    const routed = planNetworkLayout(working.value, {
      kind: 'routing',
      connectionIds: project.design.connections
        .filter(
          (e) =>
            placementRequest.componentIds === null ||
            [e.from, e.to].some((end) => end.kind === 'port' && moving.has(end.componentId)),
        )
        .map((e) => e.id),
    });
    if (!routed.ok) return routed;
    return {
      ok: true,
      value: immutable({
        request: req,
        document: routed.value.document,
        changedIds: [
          ...new Set([
            ...changedIds,
            ...(req.kind === 'arrangement' ? [] : routed.value.changedIds),
            ...(req.kind === 'arrangement'
              ? project.layout.routes.filter((r) => r.mode !== 'avoid').map((r) => r.connectionId)
              : []),
          ]),
        ],
      }),
    };
  }
  return { ok: true, value: immutable({ request: req, document: working.value, changedIds }) };
}
function planWithInstruments(
  source: NetworkProject,
  request: Exclude<NetworkLayoutRequest, { kind: 'routing' }>,
  ids: ReadonlySet<string>,
  gauges: ReadonlySet<string>,
  refinePortDetours: boolean,
): Result<NetworkLayoutPlan> {
  const hydraulic = ids.size ? circuitWithoutControllers(source, ids) : source;
  const circuit = withoutAttachedGauges(hydraulic, gauges);
  const scope =
    request.kind === 'layout' && request.componentIds
      ? { ...request, componentIds: request.componentIds.filter((id) => !ids.has(id)) }
      : request;
  if (!circuit.design.components.length && !circuit.design.nodes.length)
    return { ok: true, value: immutable({ request, document: source, changedIds: [] }) };
  const moveCircuit = circuit.design.components.some(
    (c) =>
      scope.kind === 'arrangement' ||
      (!scope.lockedIds.includes(c.id) && (!scope.componentIds || scope.componentIds.includes(c.id))),
  );
  const planned: Result<NetworkLayoutPlan> = moveCircuit
    ? planLayoutDocument(circuit, scope, refinePortDetours)
    : { ok: true as const, value: { document: circuit, changedIds: [], request: scope } };
  if (!planned.ok) return planned;
  const core = planned.value.document;
  const paths = new Map<string, readonly Point[]>();
  for (const [id, path] of networkDrawingRoutes(core)) {
    if (!path.ok) return path;
    paths.set(id, path.value);
  }
  const docked = ids.size ? dockControllers(source, core, ids, paths.values()) : { ...source, layout: core.layout };
  if (!docked) return fail('回路两侧没有足够空间放置控制器，原图保持。');
  let combined = { ...docked, extensions: core.extensions };
  if (gauges.size) {
    const probes = arrangeGauges(source, combined, paths);
    if (!probes) return fail('测压点附近没有足够空间放置压力表，原图保持。');
    combined = { ...combined, layout: { ...combined.layout, probes } };
  }
  // Preserve the hydraulic cache so dragging a controller cannot restart
  // the orientation search. Validate the paths again with all symbols present.
  if (request.kind === 'arrangement' && moveCircuit && paths.size)
    return savedDrawingPlan(source, request, combined, paths, planned.value.analysis);
  const parsed = parseNetworkProject(combined);
  if (!parsed.ok) return parsed;
  const changedIds = [...planned.value.changedIds, ...changedGaugeIds(source, parsed.value)];
  for (const [index, p] of parsed.value.layout.components.entries()) {
    const old = source.layout.components[index];
    if (ids.has(p.componentId) && (p.x !== old?.x || p.y !== old?.y)) changedIds.push(p.componentId);
  }
  return { ok: true, value: immutable({ request, document: parsed.value, changedIds }) };
}

function optimizedPlan(
  before: NetworkProject,
  request: NetworkLayoutRequest,
  result: OptimizedNetworkDrawing,
): Result<NetworkLayoutPlan> {
  if (request.kind === 'arrangement') {
    const compact = refineVerticalColumn(result.drawing.project, networkTreeGeometry, result.drawing.paths, before);
    if (compact.trials) result = { ...(compact.candidate ?? result), trials: result.trials + compact.trials };
    result = refineLocalCandidates(result, networkTreeGeometry, before);
  }
  return drawingPlan(
    before,
    request,
    result.drawing.project,
    result.drawing.paths,
    {
      metrics: result.metrics,
      method: result.method,
      trials: result.trials,
    },
    result.labelOffsets,
  );
}
function drawingPlan(
  before: NetworkProject,
  request: NetworkLayoutRequest,
  project: NetworkProject,
  paths: ReadonlyMap<string, readonly Point[]>,
  analysis?: NetworkLayoutPlan['analysis'],
  labelOffsets?: ArrangementLabelOffsets,
): Result<NetworkLayoutPlan> {
  return savedDrawingPlan(
    before,
    request,
    saveTreeRoutes(
      project,
      paths,
      request.kind === 'arrangement' ? 'arrangement' : undefined,
      request.kind === 'arrangement'
        ? arrangeValveNames(project, paths, labelOffsets ?? [], networkArrangementLabelOffsets(before))
        : undefined,
    ),
    paths,
    analysis,
  );
}
function savedDrawingPlan(
  before: NetworkProject,
  request: NetworkLayoutRequest,
  drawing: NetworkProject,
  paths: ReadonlyMap<string, readonly Point[]>,
  analysis?: NetworkLayoutPlan['analysis'],
): Result<NetworkLayoutPlan> {
  const parsed = parseNetworkProject(drawing);
  if (!parsed.ok) return parsed;
  const document = parsed.value;
  if (
    readTreeRoutes(document, networkTreeGeometry)?.size !==
    document.layout.routes.filter((r) => r.mode === 'avoid').length
  )
    return fail('走线未通过保存后的几何校验，原图保持。');
  const changedIds = drawingChangeIds(before, document, paths);
  return {
    ok: true,
    value: immutable({
      request,
      document,
      changedIds,
      ...(analysis ? { analysis } : {}),
    }),
  };
}
export function previewNetworkLayout(session: NetworkDraftSession, input: unknown): Result<NetworkLayoutPreview> {
  const plan = planNetworkLayout(session.document, input);
  return plan.ok ? preparedPreview(session, plan.value) : plan;
}
function preparedPreview(session: NetworkDraftSession, plan: NetworkLayoutPlan): Result<NetworkLayoutPreview> {
  const preview = immutable({
    documentSessionId: session.documentSessionId,
    revision: session.revision,
    sourceDocument: session.document,
    plan,
  });
  preparedPlans.set(preview, plan);
  return { ok: true, value: preview };
}
function readPreparedPlan(
  input: unknown,
  source: NetworkProject,
  expected: NetworkLayoutRequest,
): Result<NetworkLayoutPlan> {
  const json = checkJson(input);
  if (!json.ok) return json;
  const r = new ContractReader(),
    o = r.object(input, '/layoutPlan', ['request', 'document', 'changedIds', 'analysis']);
  const request = readRequest(o.request),
    document = parseNetworkProject(o.document);
  if (!request.ok) return request;
  if (!document.ok) return document;
  const changedIds = r
    .array(o.changedIds, '/layoutPlan/changedIds', 10000)
    .map((id, index) => r.id(id, '/layoutPlan/changedIds/' + index));
  // IDs are scoped by object kind. A component and a connection may share an
  // ID, so the existing planner's changed-object list can legitimately repeat it.
  const checked = r.finish({ request: request.value, document: document.value, changedIds });
  if (!checked.ok) return checked;
  const value = checked.value;
  const content = (project: NetworkProject) =>
    canonical({
      ...project,
      layout: null,
      extensions: Object.fromEntries(
        Object.entries(project.extensions).filter(([key]) => key !== networkTreeRouteCacheKey),
      ),
    });
  if (canonical(value.request) !== canonical(expected) || content(value.document) !== content(source))
    return fail('后台布局回复与请求不一致，或改变了设计/工程资料；未应用。');
  if (
    canonical(value.document.layout.viewport ?? null) !== canonical(source.layout.viewport ?? null) ||
    canonical(value.document.layout.texts ?? []) !== canonical(source.layout.texts ?? [])
  )
    return fail('后台布局回复改变了视图或文本，未应用。');
  const problem = layoutReplyProblem(source, value);
  if (problem) return fail(problem);
  // Analysis is optional planner diagnostics; commit consumes only this parsed
  // layout payload. It never accepts physics or arbitrary worker-owned state.
  return { ok: true, value: immutable(value) };
}
export async function previewNetworkLayoutAsync(
  session: NetworkDraftSession,
  input: unknown,
  planner: NetworkLayoutPlanner,
): Promise<Result<NetworkLayoutPreview>> {
  const request = readRequest(input);
  if (!request.ok) return request;
  const source = session.document,
    revision = session.revision;
  const reply = await planner.plan(source, request.value);
  if (session.document !== source || session.revision !== revision)
    return {
      ok: false,
      diagnostics: [diagnostic('RESPONSE_STALE', '/layoutOperation', '计算期间工程已改变，未应用旧布局。')],
    };
  if (!reply.ok) return reply;
  const plan = readPreparedPlan(reply.value, source, request.value);
  return plan.ok ? preparedPreview(session, plan.value) : plan;
}
export function applyNetworkLayout(session: NetworkDraftSession, preview: NetworkLayoutPreview): Result<true> {
  if (
    preview.documentSessionId !== session.documentSessionId ||
    preview.revision !== session.revision ||
    preview.sourceDocument !== session.document
  )
    return {
      ok: false,
      diagnostics: [diagnostic('RESPONSE_STALE', '/layoutOperation', '工程或修订已改变，请重新预览。')],
    };
  const prepared = preparedPlans.get(preview);
  const plan: Result<NetworkLayoutPlan> = prepared
    ? { ok: true, value: prepared }
    : planNetworkLayout(session.document, preview.plan.request);
  preparedPlans.delete(preview);
  return plan.ok ? session.commit(plan.value.document, preview.revision, 'layout') : plan;
}
