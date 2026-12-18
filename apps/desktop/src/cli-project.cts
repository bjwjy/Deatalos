import path from 'node:path';
import { boundedRead, digest } from './atomic-file.cjs';
import { readFolder } from './network-folder-store.cjs';
import type { Diagnostic, NetworkProject, Result } from '@hyd/domain' with { 'resolution-mode': 'import' };

export const cliVersion = '1.0.0-dev';
export class CliFailure extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
    readonly diagnostics: readonly Diagnostic[] = [],
  ) {
    super(message);
  }
}
export function requireOk<T>(r: Result<T>, code = 4): T {
  if (!r.ok) throw new CliFailure(code, r.diagnostics.map((d) => d.message).join('\n'), r.diagnostics);
  return r.value;
}
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadProject(input: string) {
  const file = path.resolve(input);
  const suffix = path.extname(file).toLowerCase();
  if (!['.hydproj', '.hydx'].includes(suffix)) throw new CliFailure(2, '请指定已保存的 .hydproj 或 .hydx 文件。');
  const folder = suffix === '.hydproj' ? await readFolder(file) : null;
  const bytes = folder?.bytes ?? (await boundedRead(file));
  const { parseNetworkFile } = await import('@hyd/project-io');
  const parsed = requireOk(parseNetworkFile(bytes), 2);
  const document = parsed.document;
  if (folder && folder.entry.projectId !== document.projectId)
    throw new CliFailure(2, '工程入口与保存批次的工程编号不一致。');
  const source = {
    file,
    sha256: digest(bytes),
    saveId: folder?.entry.saveId ?? null,
    projectId: document.projectId,
    title: document.title,
  };
  return { source, document };
}
export type Loaded = Awaited<ReturnType<typeof loadProject>>;
export async function describe({ source, document }: Loaded) {
  const { networkDefinition, networkPortActive, isLinearActuatorType } = await import('@hyd/domain');
  return {
    source,
    components: document.design.components.map((c) => {
      const def = networkDefinition(c.definition.id, c.definition.version);
      const active = def?.ports.filter((p) => p.domain !== 'signal' && networkPortActive(c, p.id)) ?? [];
      return {
        id: c.id,
        label: c.label,
        type: c.definition.id,
        ports: active.map((p) => p.id),
        control: def?.control,
        controller: c.controller,
        signals: [
          ...(active.length ? ['pressure', 'flow'] : []),
          ...(c.typeId === 'pump' ? ['differential-pressure'] : []),
          ...(def?.control === 'displacement' ? ['displacement'] : []),
          ...(c.typeId === 'motor' || c.typeId === 'limited-rotary-actuator'
            ? ['angular-position', 'angular-velocity', 'torque', 'power']
            : []),
          ...(c.typeId === 'accumulator' ? ['oil-volume', 'gas-volume', 'gas-pressure', 'compression-energy'] : []),
          ...(c.typeId === 'adjustable-pressure-switch' ? ['pressure-switch-state'] : []),
          ...(isLinearActuatorType(c.typeId) ? ['position', 'velocity'] : []),
        ],
      };
    }),
    probes: document.controlProbes ?? [],
    pressureReference: document.design.pressureReference,
  };
}

export async function preflight(project: NetworkProject) {
  const { prepareNetworkStepRun, diagnostic, validateNetworkSequence } = await import('@hyd/domain');
  const { checkControllerTarget } = await import('@hyd/application');
  const { compileHopsan } = await import('@hyd/engine');
  const diagnostics: Diagnostic[] = [];
  for (const c of project.design.components) {
    if (c.typeId !== 'dynamic-controller') continue;
    if (!c.controller) {
      diagnostics.push(
        diagnostic('CONTROLLER_CONFLICT', '/design/components/' + c.id + '/controller', c.label + ' 尚未配置动作。'),
      );
      continue;
    }
    const program = validateNetworkSequence(project, c.controller, c.id);
    const checked = program.ok ? checkControllerTarget(project, c.id, program.value) : program;
    if (!checked.ok) diagnostics.push(...checked.diagnostics);
  }
  const { document, nativeStepS } = requireOk(prepareNetworkStepRun(project), 3);
  const mapping = {
    nativeStepS,
    junctionPolicy: 'tlm-limit' as const,
    monitorLowPressure: true as const,
    initialPressurePa: 100000,
    volumeScale: 1,
    constraintPressureTolerancePa: 0.02,
  };
  const plan = compileHopsan(document, mapping);
  diagnostics.push(...(plan.ok ? plan.value.diagnostics : plan.diagnostics));
  if (!plan.ok || diagnostics.some((d) => d.severity === 'error'))
    throw new CliFailure(3, '静态检查未通过，未运行仿真。', diagnostics);
  return { document, mapping, diagnostics, approximations: plan.value.approximations };
}
export type Checked = Awaited<ReturnType<typeof preflight>>;
