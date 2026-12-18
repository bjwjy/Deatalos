import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const help = `node tools/clients/shoot.mjs [--workspace DIR] [--project NAME] COMMAND
  list | capabilities | view
  start NAME [--key ID] [--canvas] [--size 1920x1080] [--fps 30] [--max-ms 60000] [--hide-pointer] [--restore]
  status ID | mark ID LABEL | stop ID
  move fit|COMPONENT [MS] | locate TARGET
  play ID SHOTS.json | run NAME SHOTS.json
  call METHOD [JSON]   (shooting methods only, base is added when omitted)
Set --project for live commands. Without --workspace, search authorized open projects.`;
const methods = new Set([
  'record_start',
  'record_status',
  'record_mark',
  'record_stop',
  'camera_move',
  'camera_status',
  'camera_cancel',
  'camera_preset',
  'ui_locate',
  'demo_panel',
  'shot_play',
  'shot_status',
  'shot_cancel',
]);
const needsBase = new Set(['record_start', 'camera_move', 'camera_preset', 'demo_panel', 'shot_play']);

async function withMcp(workspace, work) {
  const entry = fileURLToPath(new URL('../../apps/desktop/dist/network-mcp.cjs', import.meta.url));
  const child = spawn(
    process.execPath,
    [entry, '--workspace', resolve(workspace ?? '.'), ...(workspace ? [] : ['--open-projects'])],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  let failure;
  child.on('error', (e) => {
    failure = e;
  });
  child.stdin.on('error', (e) => {
    failure = e;
  });
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function request(method, params) {
    if (failure) throw failure;
    const timer = setTimeout(() => child.kill(), 20000);
    try {
      send({ id: ++id, method, params });
      const line = await reader.next();
      if (line.done) throw failure ?? new Error('本地 hydraulic MCP 已断开或超时。');
      const reply = JSON.parse(line.value);
      if (reply.id !== id || reply.error) throw new Error(reply.error?.message ?? 'MCP 响应编号不符。');
      return reply.result;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const init = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'deatalos-shoot', version: '1' },
    });
    if (init.protocolVersion !== '2025-11-25') throw new Error('MCP 版本不兼容。');
    send({ method: 'notifications/initialized' });
    return await work(async (name, args) => {
      const result = await request('tools/call', { name: 'hydraulic_' + name, arguments: args });
      const body = result.structuredContent;
      if (result.isError || !body?.ok) throw new Error(JSON.stringify(body?.diagnostics ?? 'MCP 调用未完成。'));
      return body.value;
    });
  } finally {
    child.stdin.end();
  }
}

async function shotList(file) {
  if (!file || (await stat(file)).size > 262144) throw new Error('请提供 256 KiB 以内的镜头表。');
  const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(data) || !data.length) throw new Error('镜头表应为非空步骤数组。');
  return data;
}

async function execute() {
  const {
    positionals: [cmd, ...args],
    values: opt,
  } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: 'string', short: 'p' },
      workspace: { type: 'string', short: 'w' },
      key: { type: 'string' },
      canvas: { type: 'boolean' },
      restore: { type: 'boolean' },
      'hide-pointer': { type: 'boolean' },
      size: { type: 'string' },
      fps: { type: 'string' },
      'max-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (!cmd || opt.help) return help;
  const [first, second] = args;
  const counts = new Map([
    ['list', [0]],
    ['view', [0]],
    ['capabilities', [0]],
    ['start', [1]],
    ['status', [1]],
    ['mark', [2]],
    ['stop', [1]],
    ['move', [1, 2]],
    ['locate', [1]],
    ['play', [2]],
    ['run', [2]],
    ['call', [1, 2]],
  ]);
  if (!counts.get(cmd)?.includes(args.length)) throw new Error(help);
  if (cmd === 'call' && !methods.has(first)) throw new Error('仅允许调用拍摄工具。');
  if (cmd === 'run' && opt.key !== undefined) throw new Error('run 每次创建独立录制。需要幂等重试时请用 start --key。');
  if (cmd !== 'list' && !opt.project) throw new Error('请先 list 并用 -p 明确指定工程名。');
  if (!['run', 'start'].includes(cmd) && Object.keys(opt).some((k) => !['project', 'workspace'].includes(k)))
    throw new Error('拍摄选项仅供 start 或 run 使用。');
  return withMcp(opt.workspace, async (call) => {
    const listing = await call('list_projects', {});
    if (cmd === 'list') return listing;
    const matches = listing.projects.filter((item) => item.project === opt.project);
    if (matches.length !== 1 || matches[0].status !== 'connected' || listing.nextOffset != null)
      throw new Error('没有唯一且已连接的目标，请用 -w 限定工作区并重新 list。');
    const project = matches[0].project;
    const live = (method, input = {}) => call('live_' + method, { project, input });
    if (cmd === 'capabilities') {
      const { shooting, shootingProtocol } = await live('capabilities');
      if (!shooting) throw new Error('目标开发版不支持录制。');
      return { project, shooting, shootingProtocol };
    }
    if (cmd === 'view') return live('view_read');
    const invoke = async (method, input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('输入必须是 JSON 对象。');
      if (needsBase.has(method) && !('base' in input)) input.base = (await live('view_read')).base;
      return live(method, input);
    };
    if (cmd === 'call') return invoke(first, JSON.parse(second ?? '{}'));
    if (cmd === 'mark') return live('record_mark', { recordingId: first, label: second });
    if (cmd === 'stop' || cmd === 'status') return live('record_' + cmd, { recordingId: first });
    if (cmd === 'move')
      return invoke('camera_move', {
        target: first === 'fit' ? { kind: 'fit' } : { kind: 'component', componentId: first },
        durationMs: Number(second ?? 1200),
      });
    if (cmd === 'locate') return live('ui_locate', { target: { kind: first } });
    const steps = ['play', 'run'].includes(cmd) ? await shotList(second) : undefined;
    if (cmd === 'play') return invoke('shot_play', { recordingId: first, steps });
    const size = /^(\d+)x(\d+)$/.exec(opt.size ?? '1920x1080');
    if (!size) throw new Error('尺寸格式为 1920x1080。');
    const operationKey = opt.key ?? 'take_' + randomUUID().replaceAll('-', '').slice(0, 20);
    const input = {
      takeName: first,
      operationKey,
      scope: opt.canvas ? 'canvas' : 'workbench',
      cursor: opt['hide-pointer'] ? 'hidden' : 'track',
      width: Number(size[1]),
      height: Number(size[2]),
      fps: Number(opt.fps ?? 30),
      maxDurationMs: Number(opt['max-ms'] ?? 60000),
      restoreView: Boolean(opt.restore),
    };
    if (cmd === 'start') return { ...(await invoke('record_start', input)), operationKey };
    let cancelled = false;
    const interrupt = () => {
      cancelled = true;
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const started = await invoke('record_start', input);
      if (started.status !== 'recording') throw new Error(JSON.stringify(started));
      const { recordingId } = started;
      process.stderr.write(JSON.stringify({ project, recordingId, operationKey }) + '\n');
      let shot, video;
      try {
        shot = await live('shot_play', { base: input.base, recordingId, steps });
        const limit = performance.now() + input.maxDurationMs + 2000;
        while (shot.status === 'running') {
          if (cancelled || performance.now() >= limit) {
            shot = await live('shot_cancel', { shotId: shot.shotId, restoreView: input.restoreView });
            break;
          }
          await delay(200);
          shot = await live('shot_status', { shotId: shot.shotId });
        }
      } finally {
        video = await live('record_stop', { recordingId });
        process.stderr.write(JSON.stringify({ recordingId, path: video.path, eventPath: video.eventPath }) + '\n');
      }
      if (shot.status !== 'completed' || video.status !== 'completed') process.exitCode = 1;
      return { project, shot, video };
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  });
}
try {
  const result = await execute();
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : '拍摄命令失败。');
  process.exitCode = 1;
}
