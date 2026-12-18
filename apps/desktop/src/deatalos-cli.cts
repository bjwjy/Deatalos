import { parseArgs } from 'node:util';
import { cliVersion, CliFailure, describe, errorText, loadProject, preflight } from './cli-project.cjs';
import { readResults } from './cli-result.cjs';
import { execute } from './cli-run.cjs';

const help = [
  'Deatalos CLI ' + cliVersion + ' · 读取已保存工程，不启动工作台',
  '  deatalos info <工程.hydproj|文件.hydx>',
  '  deatalos check <工程>',
  '  deatalos simulate <工程> [--sequence] --duration <秒> --out <新目录> [--timeout <秒>]',
  '  deatalos diagnose <结果目录>',
  '  deatalos export <结果目录> --csv <新文件.csv>',
  '所有命令支持 --json。仿真时长以 0.01 秒为单位，控制程序完成即停止。',
  '未指定 --sequence 时按初始控制定时运行。--timeout 限制实际耗时。',
].join('\n');
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
const names: ReadonlyMap<string, string> = new Map([
  ['sequence-completed', '控制程序已完成'],
  ['duration-completed', '已运行到指定时长'],
  ['sequence-time-limit', '控制程序未完成，已到仿真时限'],
  ['interrupted', '收到中断请求'],
  ['sequence-stopped', '控制程序提前停止'],
  ['release-failed', '内核释放失败'],
  ['runtime-failed', '运行异常'],
  ['wall-timeout', '实际运行超时'],
  ['output-failed', '写入失败'],
  ['completed', '已完成'],
  ['running', '执行中'],
  ['failed', '故障'],
  ['stopped', '已停止'],
  ['paused', '已暂停'],
  ['position', '位移'],
  ['angular-position', '转角'],
  ['angular-velocity', '角速度'],
  ['velocity', '速度'],
  ['differential-pressure', '泵压差 P−S'],
  ['displacement', '排量'],
  ['pressure', '压力'],
  ['flow', '流量'],
  ['torque', '转矩'],
  ['power', '功率'],
]);
const label = (v: unknown) => names.get(String(v)) ?? String(v);
function display(data: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof data.message === 'string') lines.push(data.message);
  if (record(data.source))
    lines.push('工程  ' + data.source.title + '  ' + data.source.file, '保存批次  ' + (data.source.saveId ?? '单文件'));
  if (Array.isArray(data.components)) {
    for (const c of data.components)
      if (record(c))
        lines.push(
          [
            c.id,
            c.label,
            c.type,
            record(c.controller) ? '已配置动作' : '',
            Array.isArray(c.signals) ? c.signals.map(label).join(' ') : '',
          ]
            .filter(Boolean)
            .join('  '),
        );
    if (Array.isArray(data.probes))
      for (const p of data.probes) if (record(p)) lines.push('测点  ' + p.id + '  ' + p.name);
  }
  if (data.valid === true) lines.push('静态检查通过，未运行仿真。');
  if (data.runId) lines.push('运行  ' + data.runId);
  if (data.reason) {
    lines.push('结束原因  ' + label(data.reason), '工程目标  未判定');
    if (data.error) lines.push(String(data.error));
    if (data.output) lines.push('结果目录  ' + data.output);
    if (Array.isArray(data.controllers))
      for (const c of data.controllers) if (record(c)) lines.push(c.label + '  ' + c.stepName + '  ' + label(c.status));
    if (record(data.samples)) lines.push('曲线  ' + data.samples.count + ' 点');
    const p = data.lastFrame;
    if (record(p) && record(p.identity) && Array.isArray(p.readings)) {
      lines.push('最后有效帧  ' + Number(p.identity.timeS).toFixed(2) + ' s  第 ' + p.identity.tick + ' 步');
      for (const r of p.readings) {
        if (!record(r) || !record(r.location) || !record(r.value)) continue;
        if (
          r.location.kind !== 'component' ||
          !['position', 'angular-position', 'differential-pressure', 'displacement', 'angular-velocity'].includes(
            String(r.quantity),
          )
        )
          continue;
        const name = r.location.componentId + '  ' + label(r.quantity) + '  ';
        if (r.value.kind !== 'known') lines.push(name + '缺测 ' + r.value.reason);
        else if (r.unit === 'Pa') lines.push(name + (Number(r.value.value) / 1e6).toFixed(5) + ' MPa');
        else if (r.unit === 'm') lines.push(name + (Number(r.value.value) * 1e3).toFixed(5) + ' mm');
        else if (r.unit === 'm³/rev')
          lines.push(name + Number((Number(r.value.value) * 1e6).toPrecision(7)) + ' mL/rev');
        else lines.push(name + r.value.value + ' ' + r.unit);
      }
    } else lines.push('没有有效帧。');
  }
  if (data.csv) lines.push('已导出  ' + data.csv);
  if (Array.isArray(data.diagnostics))
    for (const d of data.diagnostics)
      if (record(d) && d.severity !== 'info') lines.push(d.code + '  ' + d.field + '  ' + d.message);
  return lines.join('\n');
}

async function main(args: string[]): Promise<{ code: number; data: Record<string, unknown> }> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
      sequence: { type: 'boolean' },
      duration: { type: 'string' },
      out: { type: 'string' },
      csv: { type: 'string' },
      timeout: { type: 'string' },
    },
  });
  const [command, input] = positionals;
  if (values.version || values.help || !args.length)
    return { code: 0, data: { message: values.version ? cliVersion : help } };
  if (
    !command ||
    !input ||
    positionals.length !== 2 ||
    !['info', 'check', 'simulate', 'diagnose', 'export'].includes(command)
  )
    throw new CliFailure(2, '命令或输入路径有误，请运行 deatalos --help。');
  const allowed =
    command === 'simulate' ? ['sequence', 'duration', 'out', 'timeout'] : command === 'export' ? ['csv'] : [];
  for (const option of Object.keys(values))
    if (option !== 'json' && !allowed.includes(option)) throw new CliFailure(2, '当前命令不支持 --' + option);
  if (command === 'export' || command === 'diagnose') {
    if (command === 'export' && !values.csv?.trim()) throw new CliFailure(2, '需要 --csv 文件路径。');
    return { code: 0, data: await readResults(input, values.csv) };
  }
  const loaded = await loadProject(input);
  if (command === 'info') return { code: 0, data: await describe(loaded) };
  const checked = await preflight(loaded.document);
  if (command === 'check')
    return {
      code: 0,
      data: {
        source: loaded.source,
        valid: true,
        ran: false,
        mapping: checked.mapping,
        diagnostics: checked.diagnostics,
        approximations: checked.approximations,
      },
    };
  const duration = Number(values.duration),
    timeout = Number(values.timeout ?? 0);
  if (
    !values.out?.trim() ||
    !Number.isFinite(duration) ||
    duration < 0.01 ||
    !Number.isSafeInteger(Math.round(duration * 100)) ||
    Math.abs(duration * 100 - Math.round(duration * 100)) > 1e-8 ||
    !Number.isFinite(timeout) ||
    (values.timeout !== undefined && timeout <= 0)
  )
    throw new CliFailure(2, '需要 --out 新目录、--duration 正数秒（0.01 的整数倍），可选 --timeout 正数秒。');
  if (values.sequence && !checked.document.design.components.some((c) => c.controller))
    throw new CliFailure(3, '当前工程没有已配置的控制程序。');
  const result = await execute(loaded.source, checked, {
    duration,
    out: values.out,
    timeout,
    sequence: !!values.sequence,
  });
  return { code: result.exitCode, data: result };
}

async function run() {
  const args = process.argv.slice(2);
  let reply;
  try {
    reply = await main(args);
  } catch (e) {
    reply = {
      code: e instanceof CliFailure ? e.exitCode : 2,
      data: { message: errorText(e), diagnostics: e instanceof CliFailure ? e.diagnostics : [] },
    };
  }
  const envelope = {
    schemaVersion: 1,
    cliVersion,
    command:
      args.find((a) => ['info', 'check', 'simulate', 'diagnose', 'export'].includes(a)) ??
      (args.includes('--version') ? 'version' : 'help'),
    ok: reply.code === 0,
    code: reply.code,
    data: reply.data,
  };
  process.stdout.write((args.includes('--json') ? JSON.stringify(envelope) : display(reply.data)) + '\n');
  process.exitCode = reply.code;
}
void run();
