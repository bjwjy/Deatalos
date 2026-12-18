import { app, type NativeImage } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, statfs, stat } from 'node:fs/promises';
import path from 'node:path';

export type RecordingSize = { width: number; height: number };
export type RecordingRect = RecordingSize & { x: number; y: number };
export type RecordingProfile = RecordingSize & { fps: 30 | 60 };

export async function encoderPath(): Promise<string | null> {
  const file =
    (!app.isPackaged && process.env.HYD_RECORD_FFMPEG) || path.join(process.resourcesPath, 'tools', 'ffmpeg.exe');
  if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'ffmpeg.exe') return null;
  try {
    return (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

export function safeTakeName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 60 &&
    name === name.trim() &&
    !/[<>:"/\\|?*\x00-\x1f]|\.$/.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
  );
}
export async function hasSpace(directory: string): Promise<boolean> {
  const { bavail, bsize } = await statfs(directory);
  return bavail * bsize >= 256 * 1024 * 1024;
}
export async function takePaths(root: string, projectId: string, takeName: string, id: string) {
  if (!safeTakeName(takeName) || !/^rec_[a-f0-9]{32}$/.test(id)) throw new Error('Invalid recording name');
  const project = 'project-' + createHash('sha256').update(projectId).digest('hex').slice(0, 16);
  const now = new Date();
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  let directory = await realpath(root);
  for (const segment of ['captures', project, date, takeName]) {
    const target = path.join(directory, segment);
    try {
      await mkdir(target);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(target, await realpath(target)) !== '')
      throw new Error('Invalid recording directory');
    directory = target;
  }
  const file = path.join(directory, 'take-' + id.slice(4));
  return { directory, video: file + '.mp4', events: file + '.json' };
}

/** Match the even-sized FFmpeg scale and chroma-aligned letterbox offsets. */
export function pictureArea(source: RecordingSize, target: RecordingSize): RecordingRect {
  const scale = Math.min(target.width / source.width, target.height / source.height);
  const width = Math.max(2, Math.floor((source.width * scale) / 2) * 2);
  const height = Math.max(2, Math.floor((source.height * scale) / 2) * 2);
  return {
    width,
    height,
    x: 2 * Math.floor((target.width - width) / 4),
    y: 2 * Math.floor((target.height - height) / 4),
  };
}

/** NativeImage crop uses image coordinates. The bitmap itself can carry a higher device scale. */
export function captureBitmap(input: NativeImage, css: RecordingSize, crop: RecordingRect | null) {
  const scaleFactor = Math.max(1, ...input.getScaleFactors());
  const page = input.getSize(scaleFactor);
  if (input.isEmpty() || page.width < 2 || page.height < 2 || page.width * page.height > 24_000_000)
    throw new Error('Invalid frame size');
  const x = crop ? Math.ceil((page.width * crop.x) / css.width) : 0;
  const y = crop ? Math.ceil((page.height * crop.y) / css.height) : 0;
  const right = crop ? Math.floor((page.width * (crop.x + crop.width)) / css.width) : page.width;
  const bottom = crop ? Math.floor((page.height * (crop.y + crop.height)) / css.height) : page.height;
  if (x < 0 || y < 0 || right > page.width || bottom > page.height || right - x < 2 || bottom - y < 2)
    throw new Error('Invalid recording area');
  const frame = crop ? input.crop({ x, y, width: right - x, height: bottom - y }) : input;
  const area = {
    x: (x * css.width) / page.width,
    y: (y * css.height) / page.height,
    width: ((right - x) * css.width) / page.width,
    height: ((bottom - y) * css.height) / page.height,
  };
  const bitmap = frame.toBitmap({ scaleFactor });
  const pixels = bitmap.length / 4;
  const size = frame.getSize(scaleFactor);
  const width =
    size.width * size.height === pixels ? size.width : Math.round(Math.sqrt((pixels * size.width) / size.height));
  const height = pixels / width;
  if (!Number.isSafeInteger(height) || width < 2 || height < 2 || pixels > 24_000_000)
    throw new Error('Invalid bitmap');
  return { bitmap, width, height, area };
}

// Self-describing, top-down BGRA lets a single bounded pipe survive source-size changes.
// The header and existing pixel buffer are vectored into stdin without a second full-frame copy.
function bitmapHeader(width: number, height: number) {
  const bytes = width * height * 4;
  const header = Buffer.alloc(54);
  header.write('BM');
  header.writeUInt32LE(54 + bytes, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(-height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(32, 28);
  header.writeUInt32LE(bytes, 34);
  return header;
}

export class RecordingEncoder {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #closed: Promise<boolean>;
  #failed = false;
  #ending = false;
  #writing = false;
  frames = 0;
  duplicated = 0;
  dropped = 0;
  get busy() {
    return this.#writing;
  }
  constructor(file: string, output: string, profile: RecordingProfile, failed: () => void, ready: () => void) {
    const { width, height, fps } = profile;
    const factor = 'min(' + width + '/iw,' + height + '/ih)';
    const scale = "scale=w='max(2,trunc(iw*" + factor + "/2)*2)':h='max(2,trunc(ih*" + factor + "/2)*2)':flags=bicubic";
    const filter =
      scale + ',pad=' + width + ':' + height + ':trunc((ow-iw)/4)*2:trunc((oh-ih)/4)*2:black,setsar=1,format=yuv420p';
    const child = spawn(
      file,
      [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'error',
        '-nostats',
        '-progress',
        'pipe:1',
        '-stats_period',
        '0.25',
        '-filter_threads',
        '2',
        '-f',
        'image2pipe',
        '-c:v',
        'bmp',
        '-framerate',
        String(fps),
        '-use_wallclock_as_timestamps',
        '1',
        '-probesize',
        '32',
        '-analyzeduration',
        '0',
        '-i',
        'pipe:0',
        '-an',
        '-vf',
        filter,
        '-c:v',
        'libx264',
        '-threads',
        '4',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-crf',
        '18',
        '-fps_mode',
        'cfr',
        '-r',
        String(fps),
        '-movflags',
        '+faststart',
        '-n',
        output,
      ],
      { shell: false, windowsHide: true, stdio: 'pipe' },
    );
    this.#child = child;
    const fail = () => {
      if (this.#failed) return;
      this.#failed = true;
      if (!this.#ending) failed();
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    child.stderr.resume();
    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      const lines = (pending + data).split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const [key, value] = line.split('=');
        const count = Number(value);
        if (!Number.isSafeInteger(count) || count < 0) continue;
        if (key === 'frame') {
          const first = !this.frames && count > 0;
          this.frames = count;
          if (first && !this.#ending) ready();
        }
        if (key === 'dup_frames') this.duplicated = count;
        if (key === 'drop_frames') this.dropped = count;
      }
    });
    this.#closed = new Promise((resolve) => {
      child.once('close', (code) => {
        if (!this.#ending || code !== 0) fail();
        resolve(code === 0 && !this.#failed && this.frames > 0);
      });
    });
  }
  write(frame: ReturnType<typeof captureBitmap>) {
    if (this.#failed || this.#ending || this.#writing) return false;
    this.#writing = true;
    const stdin = this.#child.stdin;
    stdin.cork();
    stdin.write(bitmapHeader(frame.width, frame.height));
    stdin.write(frame.bitmap, () => {
      this.#writing = false;
    });
    stdin.uncork();
    return true;
  }
  async finish(output: string): Promise<boolean> {
    this.#ending = true;
    this.#child.stdin.end();
    const timeout = setTimeout(() => this.#child.kill('SIGKILL'), 5000);
    try {
      if (!(await this.#closed)) return false;
      const file = await open(output, 'r');
      try {
        const header = Buffer.alloc(12);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        return bytesRead === 12 && header.toString('ascii', 4, 8) === 'ftyp' && (await file.stat()).size > 32;
      } finally {
        await file.close();
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}
