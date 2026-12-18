// Offline post-production for a trusted local Deatalos take. No live input, desktop capture or project access.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const focusAt = argv.indexOf('--focus');
const focus = focusAt < 0 ? null : argv.splice(focusAt, 2)[1];
if (
  focus !== null &&
  !['parameter', 'properties', 'controller', 'curve', 'duty', 'sizing', 'plans', 'arrange'].includes(focus)
)
  throw new Error('请选择可用的语义取景目标，例如 --focus parameter。');
const [json, video, ...rest] = argv;
const ffmpeg = process.env.HYD_RECORD_FFMPEG;
if (!ffmpeg || !path.isAbsolute(ffmpeg) || path.basename(ffmpeg).toLowerCase() !== 'ffmpeg.exe')
  throw new Error('HYD_RECORD_FFMPEG 必须指向本机 ffmpeg.exe 的绝对路径。');
if (!json || rest.length || !/^take-[a-f0-9]{32}\.json$/i.test(path.basename(json)))
  throw new Error('用法为 node tools/clients/render-pointer.mjs <本机录制 JSON> [同名 MP4] [--focus parameter]。');
const eventsFile = path.resolve(json);
const stem = eventsFile.slice(0, -5);
const input = stem + '.mp4';
if ((video && path.relative(input, path.resolve(video))) || !/^[a-z]:\\/i.test(input))
  throw new Error('只接受本机同目录同名的 MP4 与事件文件。');
const [eventInfo, videoInfo] = await Promise.all([lstat(eventsFile), lstat(input)]);
if (!eventInfo.isFile() || !videoInfo.isFile() || eventInfo.size > 64 * 1024 * 1024)
  throw new Error('输入文件无效，或事件文件超过 64 MiB。');
const take = JSON.parse(await readFile(eventsFile, 'utf8'));
const { events, width, height, videoDurationMs, recordingId, fps, frames } = take;
if (
  take.version !== 1 ||
  recordingId !== 'rec_' + path.basename(stem).slice(5) ||
  take.cursor !== 'track' ||
  !Array.isArray(events) ||
  events.length > 82000 ||
  ![1920, 2560, 3840].includes(width) ||
  height !== (width * 9) / 16 ||
  ![30, 60].includes(fps) ||
  !Number.isSafeInteger(frames) ||
  frames < 1 ||
  Math.abs(videoDurationMs - (frames * 1000) / fps) > 1 ||
  !Number.isFinite(videoDurationMs) ||
  videoDurationMs <= 0 ||
  videoDurationMs > 610000
)
  throw new Error('请使用包含真实指针轨迹的录制和配套事件文件。');
const points = events
  .filter(
    (e) =>
      e &&
      (e.kind === 'pointer' || e.kind === 'click') &&
      Number.isFinite(e.atMs) &&
      e.atMs >= 0 &&
      e.atMs <= videoDurationMs &&
      Number.isFinite(e.output?.x) &&
      Number.isFinite(e.output?.y) &&
      e.output.x >= 0 &&
      e.output.x < width &&
      e.output.y >= 0 &&
      e.output.y < height,
  )
  .map((e) => ({
    at: Math.round(e.atMs / 10),
    x: Math.round(e.output.x),
    y: Math.round(e.output.y),
    click: e.kind === 'click',
  }))
  .sort((a, b) => a.at - b.at);
if (!points.length) throw new Error('未找到画面内的真实指针轨迹或点击。');

function focusPlan(label) {
  const validRect = (r) => r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width >= 2 && r.height >= 2;
  const contains = (a, b) =>
    validRect(a) &&
    validRect(b) &&
    a.x <= b.x &&
    a.y <= b.y &&
    a.x + a.width >= b.x + b.width &&
    a.y + a.height >= b.y + b.height;
  const hidden = (e) =>
    e.visible === false || e.occluded === true || ['hidden', 'occluded', 'missing', 'close'].includes(e.phase);
  const matches = events
    .filter((e) => e?.kind === 'target' && e.label === label && Number.isFinite(e.atMs) && e.atMs >= 0)
    .sort((a, b) => a.atMs - b.atMs);
  const found = matches.find((e) => hidden(e) || e.rect);
  if (!found || hidden(found) || !validRect(found.rect)) throw new Error('首段目标缺失、被遮挡或不可见。');
  const { atMs: start, rect } = found;
  const sources = Array.isArray(take.sources) ? take.sources.filter((s) => Number.isFinite(s?.atMs)) : [];
  const source = sources.findLast((s) => s.atMs <= start);
  if (!source || !contains(source.area, rect) || !contains({ x: 0, y: 0, width, height }, source.picture))
    throw new Error('语义目标未完整落入有效录制画面。');
  const { picture, area } = source;
  const scaleX = picture.width / area.width,
    scaleY = picture.height / area.height;
  const x = picture.x + (rect.x + rect.width / 2 - area.x) * scaleX;
  const y = picture.y + (rect.y + rect.height / 2 - area.y) * scaleY;
  const zoom = Math.min(1.65, (width * 0.9) / (rect.width * scaleX), (height * 0.9) / (rect.height * scaleY));
  const end = Math.min(
    matches.find((e) => e.atMs > start && hidden(e))?.atMs ?? start + 2250,
    sources.find((s) => s.atMs > start)?.atMs ?? Infinity,
    videoDurationMs - 1000 / fps,
  );
  if (end - start < 500 || zoom < 1.03) throw new Error('当前可见片段过短或主体已占满画面，无法平滑推拉。');
  const ramp = Math.min(620, (end - start) * 0.35);
  // Keep the parameter name and unit to the left of its right-aligned input.
  const fieldAnchor = label === 'parameter' ? Math.min(0.82, 0.95 - (rect.width * scaleX * zoom) / (2 * width)) : 0.5;
  const anchor = (center, span, location = 0.5) =>
    Math.min(1, Math.max(0, (center - (span * location) / zoom) / (span - span / zoom))).toFixed(7);
  // One output frame per input. The cursor overlay and the UI share the same crop and clock.
  const time = 'on*1000/' + fps;
  const progress =
    'clip(min(' + time + '-' + start.toFixed(3) + ',' + end.toFixed(3) + '-' + time + ')/' + ramp.toFixed(3) + ',0,1)';
  const z = '1+' + ((zoom - 1) / 2).toFixed(7) + '*(1-cos(PI*' + progress + '))';
  const filter =
    ",format=yuv444p,zoompan=z='" +
    z +
    "':x='(iw-iw/zoom)*" +
    anchor(x, width, fieldAnchor) +
    "':y='(ih-ih/zoom)*" +
    anchor(y, height) +
    "':d=1:s=" +
    width +
    'x' +
    height +
    ':fps=' +
    fps +
    ',fade=t=in:st=0:d=0.16,fade=t=out:st=' +
    (videoDurationMs / 1000 - 0.2).toFixed(5) +
    ':d=0.2';
  return { filter, summary: { label, startMs: start, endMs: end, zoom, center: { x, y }, rampMs: ramp } };
}
const plan = focus ? focusPlan(focus) : null;

// ASS vector overlays use only finite numeric coordinates. Event labels and input text never enter the script.
const rows = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: ' + width,
  'PlayResY: ' + height,
  'ScaledBorderAndShadow: yes',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Pointer,Arial,24,&H00FFFFFF,&H00FFFFFF,&H00202124,&H82000000,0,0,0,0,100,100,0,0,1,1,0,7,0,0,0,1',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
];
const pad = (n) => String(n).padStart(2, '0');
const stamp = (cs) => '0:' + pad(Math.floor(cs / 6000)) + ':' + pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100);
function draw(layer, start, end, tags, shape) {
  if (end > start)
    rows.push(
      'Dialogue: ' +
        [layer, stamp(start), stamp(end), 'Pointer', '', 0, 0, 0, '', '{' + tags + '\\p1}' + shape].join(','),
    );
}
const scale = width / 1920;
const arrow = 'm 0 0 l 0 28 7 21 13 34 19 31 13 18 23 18 0 0';
const circle = 'm 0 32 b 0 14 14 0 32 0 b 50 0 64 14 64 32 b 64 50 50 64 32 64 b 14 64 0 50 0 32';
const size = (percent) => '\\fscx' + percent + '\\fscy' + percent;
const total = Math.ceil(videoDurationMs / 10);
let clicks = 0;
for (const [index, p] of points.entries()) {
  const next = points[index + 1];
  const movement = next && next.at - p.at <= 10;
  const position = movement ? '\\move(' + [p.x, p.y, next.x, next.y].join(',') + ')' : '\\pos(' + p.x + ',' + p.y + ')';
  // Long gaps have no evidence of motion. Keep the last sampled point briefly, then hide it.
  const until = Math.min(next?.at ?? total, p.at + 120, total);
  draw(
    1,
    p.at,
    until,
    position + '\\an7\\bord' + (1.7 * scale).toFixed(2) + '\\shad1' + size(Math.round(100 * scale)),
    arrow,
  );
  if (!p.click) continue;
  clicks++;
  const ring =
    '\\an5\\pos(' +
    p.x +
    ',' +
    p.y +
    ')\\bord' +
    (3 * scale).toFixed(2) +
    '\\1a&HDD&\\1c&H37BEFF&\\3c&H37BEFF&\\fad(0,320)';
  draw(
    0,
    p.at,
    Math.min(p.at + 46, total),
    ring + size(Math.round(20 * scale)) + '\\t(0,440,0.65,' + size(Math.round(122 * scale)) + ')',
    circle,
  );
}
const scratch = path.resolve('artifacts/work/render-pointer');
await mkdir(scratch, { recursive: true });
const cwd = await mkdtemp(path.join(scratch, 'preview-'));
await writeFile(path.join(cwd, 'pointer.ass'), rows.join('\n') + '\n', { flag: 'wx' });
const output = stem + (plan ? '-focus-' + focus + '-' : '-pointer-') + randomUUID().slice(0, 8) + '.mp4';
const args = [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-n',
  '-progress',
  'pipe:1',
  '-nostats',
  '-protocol_whitelist',
  'file',
  '-f',
  'mov',
  '-i',
  input,
  '-map',
  '0:v:0',
  '-an',
  '-sn',
  '-dn',
  '-map_metadata',
  '-1',
  '-vf',
  'ass=pointer.ass' + (plan?.filter ?? ''),
  '-c:v',
  'libx264',
  '-preset',
  'veryfast',
  '-crf',
  '17',
  '-pix_fmt',
  'yuv420p',
  '-movflags',
  '+faststart',
  output,
];
await new Promise((resolve, reject) => {
  const child = spawn(ffmpeg, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let progress = '';
  child.stdout.on('data', (chunk) => {
    progress = (progress + chunk).slice(-4096);
  });
  child.once('error', reject);
  child.once('close', (code) => {
    if (code !== 0) return reject(new Error('指针预览编码失败，退出码 ' + code));
    const final = Array.from(progress.matchAll(/^frame=(\d+)/gm)).at(-1)?.[1];
    if (Number(final) !== frames) return reject(new Error('后期视频帧数与录制事件不符。'));
    resolve();
  });
});
console.log(
  JSON.stringify(
    { output, recordingId, width, height, frames, points: points.length, clicks, focus: plan?.summary },
    null,
    2,
  ),
);
