import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Diagnostic, NetworkSnapshot } from '@hyd/domain' with { 'resolution-mode': 'import' };
import type { ControllerRunView, NetworkSimulation } from '@hyd/application' with { 'resolution-mode': 'import' };
import { HopsanBackend } from './kernel-backend.cjs';
import { beginResults, signals } from './cli-result.cjs';
import { cliVersion, CliFailure, requireOk, errorText, type Loaded, type Checked } from './cli-project.cjs';

export interface RunOptions {
  sequence: boolean;
  duration: number;
  out: string;
  timeout: number;
}
const resourceRoot =
  path.basename(path.dirname(__dirname)) === 'app.asar.unpacked'
    ? path.resolve(__dirname, '../../kernel-e00d')
    : path.join(__dirname, 'kernel-runtime');

export async function execute(source: Loaded['source'], checked: Checked, options: RunOptions) {
  const { NetworkSimulation } = await import('@hyd/application');
  const { document, mapping, approximations } = checked;
  const runId = randomUUID();
  const output = await beginResults(options.out);
  const started = performance.now();
  const notices = new Map<string, Diagnostic>();
  function collect(items: readonly Diagnostic[]) {
    for (const d of items) notices.set(JSON.stringify([d.code, d.field, d.severity]), d);
  }
  collect(checked.diagnostics);
  const transitions: { tick: number; timeS: number; controllers: readonly ControllerRunView[] }[] = [];
  let transitionBytes = 0;
  let runtime: NetworkSimulation | undefined;
  let backend: HopsanBackend | undefined;
  let latest: NetworkSnapshot | null = null;
  let controllers: readonly ControllerRunView[] = [];
  let lastStep = '',
    lastSample = -1;
  let reason = 'duration-completed',
    exitCode = 0,
    error = '',
    interrupted = false;
  const cancel = () => {
    interrupted = true;
  };
  const boundary = () => {
    if (interrupted) throw new CliFailure(4, '用户中断运行。');
    if (options.timeout && performance.now() - started >= options.timeout * 1000) {
      reason = 'wall-timeout';
      throw new CliFailure(4, '超出实际运行时间限制。');
    }
  };
  const accept = async (sim: NetworkSimulation) => {
    const view = sim.snapshot(false);
    collect(view.diagnostics);
    const p = view.point;
    if (!p) throw new CliFailure(4, '内核未返回当前有效帧。');
    latest = p;
    controllers = view.controllers;
    const step = JSON.stringify(controllers.map((c) => [c.cycle, c.stepIndex, c.status]));
    if (step !== lastStep && controllers.length) {
      const transition = { tick: p.identity.tick, timeS: p.identity.timeS, controllers };
      transitionBytes += Buffer.byteLength(JSON.stringify(transition, null, 2));
      if (transitionBytes > 6 * 1024 * 1024) throw new CliFailure(6, '控制步骤记录超过 6 MiB，已停止并保留此前数据。');
      transitions.push(transition);
      lastStep = step;
    }
    const sample = sim.latestSample;
    if (sample && sample.identity.tick !== lastSample) {
      await output.sample(sample, signals(document, sample));
      lastSample = sample.identity.tick;
    }
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const resources = { resourceRoot, sessionsRoot: path.join(output.directory, 'kernel'), timeoutMs: 5000 };
    backend = requireOk(await HopsanBackend.create(document, mapping, resources));
    const expectedResourceDigest = backend.resourceDigest;
    const sim = requireOk(NetworkSimulation.create(document, randomUUID(), runId, 0, backend, mapping.nativeStepS));
    runtime = sim;
    // Match the workbench default, with the same resource identity on replay.
    let deadline = 0;
    sim.allowLowPressure({
      open(preview) {
        deadline = performance.now() + 300000;
        return HopsanBackend.create(
          document,
          preview ? { ...mapping, lowPressureModel: 'equivalent-cavity-v1' } : mapping,
          { ...resources, expectedResourceDigest },
        );
      },
      replayAllowed: () =>
        !interrupted &&
        performance.now() < deadline &&
        (!options.timeout || performance.now() - started < options.timeout * 1000),
    });
    const initial = requireOk(await sim.initialize());
    latest = initial;
    collect(initial.diagnostics);
    boundary();
    if (options.sequence) requireOk(await sim.startSequence(document, runId));
    else requireOk(sim.start());
    await accept(sim);
    const ticks = Math.round(options.duration * 100);
    for (let i = 0; i < ticks && sim.running; i++) {
      boundary();
      const before = sim.identity?.tick;
      requireOk(await sim.advanceTime(0.01));
      if (before === sim.identity?.tick) throw new CliFailure(4, '仿真时钟未推进。');
      await accept(sim);
    }
    boundary();
    if (options.sequence) {
      if (sim.snapshot(false).sequence?.status !== 'completed') {
        reason = sim.running ? 'sequence-time-limit' : 'sequence-stopped';
        throw new CliFailure(4, sim.running ? '达到仿真时间上限，控制程序未完成。' : '控制程序提前停止。');
      }
      reason = 'sequence-completed';
    } else if (sim.identity?.tick !== ticks) throw new CliFailure(4, '未到指定仿真时长。');
  } catch (e) {
    if (e instanceof CliFailure) collect(e.diagnostics);
    exitCode = e instanceof CliFailure ? e.exitCode : 4;
    if (reason === 'duration-completed')
      reason = interrupted ? 'interrupted' : exitCode === 6 ? 'output-failed' : 'runtime-failed';
    error = errorText(e);
    if (runtime) {
      const view = runtime.snapshot(false);
      collect(view.diagnostics);
      controllers = view.controllers;
      latest = view.point ?? view.lastSuccessfulHistorical ?? latest;
    }
  } finally {
    try {
      if (runtime) requireOk(await runtime.dispose());
      else if (backend) requireOk(await backend.close());
    } catch (e) {
      exitCode = 4;
      reason = 'release-failed';
      error += ' 内核释放失败 ' + errorText(e);
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
  const frame: NetworkSnapshot | null = latest;
  const readings = frame ? signals(document, frame) : [];
  const summary = {
    cliVersion,
    source,
    pressureReference: document.design.pressureReference,
    runId,
    output: output.directory,
    exitCode,
    reason,
    error,
    goalStatus: 'not-evaluated',
    sequenceRequested: options.sequence,
    limitS: options.duration,
    nativeStepS: mapping.nativeStepS,
    sampleIntervalS: runtime ? runtime.clock.config.sampleEveryTicks * runtime.clock.config.stepSeconds : null,
    autoLowPressure: true,
    solver: frame?.solver ?? null,
    resourceDigest: backend?.resourceDigest ?? null,
    approximations,
    diagnostics: [...notices.values()],
    controllers,
    transitions,
    lastFrame: frame ? { identity: frame.identity, readings, appliedControls: frame.appliedControls } : null,
  };
  const saved = await output.finish(summary);
  return { ...summary, samples: saved.samples };
}
