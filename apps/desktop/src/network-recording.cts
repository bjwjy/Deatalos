import type { BrowserWindow, NativeImage } from 'electron';
import type { Result } from '@hyd/domain' with { 'resolution-mode': 'import' };
import { randomUUID } from 'node:crypto';
import {
  RecordingEncoder,
  captureBitmap,
  encoderPath,
  hasSpace,
  pictureArea,
  safeTakeName,
  takePaths,
  type RecordingProfile,
} from './network-recording-encoder.cjs';
import {
  RecordingEvents,
  object,
  recordingMetadata,
  text,
  type RecordingMetadata,
  type RecordingSource,
} from './network-recording-events.cjs';

type Reply = Result<unknown>;
type Status = 'preparing' | 'recording' | 'finalizing' | 'completed' | 'interrupted' | 'failed';
type Settings = RecordingProfile & {
  operationKey: string;
  takeName: string;
  scope: 'workbench' | 'canvas';
  cursor: 'hidden' | 'track';
  maxDurationMs: number;
  restoreView: boolean;
};
type State = {
  recordingId: string;
  active: boolean;
  cursor: Settings['cursor'];
  scope: Settings['scope'];
  documentSessionId: string;
  restoreView: boolean;
  startedAtEpochMs: number;
};
type Context = {
  userData: string;
  window: BrowserWindow;
  metadata: RecordingMetadata;
  valid: () => boolean;
  invalidReason: () => string;
  onState: (state: State) => void;
};
type RecordKey = { recordingId: string; owner: string; operationKey: string; signature: string };
const sizes = [
  [1920, 1080],
  [2560, 1440],
  [3840, 2160],
];
const ok = (value: unknown): Reply => ({ ok: true, value });
const failure = (code: string, message: string): Reply => ({
  ok: false,
  diagnostics: [
    {
      code,
      message,
      field: '/tools/recording',
      severity: 'error',
      suggestion: '请检查目标窗口、AI 授权、本机编码器与剩余磁盘空间后重试。',
    },
  ],
});
function settings(p: Record<string, unknown>): Settings | null {
  const { takeName, operationKey, width, height, fps, maxDurationMs, scope, cursor, restoreView } = p;
  if (
    !text(takeName, 60) ||
    !safeTakeName(takeName) ||
    !text(operationKey, 40) ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !sizes.some(([w, h]) => w === width && h === height) ||
    (fps !== 30 && fps !== 60) ||
    typeof maxDurationMs !== 'number' ||
    !Number.isSafeInteger(maxDurationMs) ||
    maxDurationMs < 1000 ||
    maxDurationMs > 600000 ||
    (scope !== 'workbench' && scope !== 'canvas') ||
    (cursor !== 'hidden' && cursor !== 'track') ||
    typeof restoreView !== 'boolean'
  )
    return null;
  return { takeName, operationKey, width, height, fps, maxDurationMs, scope, cursor, restoreView };
}
const round = (n: number) => Math.round(n * 1000) / 1000;

/** A take owns its subscription, the monotonic capture clock and exactly one encoder. */
class Take {
  #status: Status = 'preparing';
  #reason: string | null = null;
  #started: number | null = null;
  #stopped: number | null = null;
  #created = performance.now();
  #nextRefresh = 0;
  #nextCapture = 0;
  #skippedBusy = 0;
  #skippedCadence = 0;
  #sizeChanges = 0;
  #spaceCheck = 0;
  #encoder: RecordingEncoder | undefined;
  #paths: Awaited<ReturnType<typeof takePaths>> | undefined;
  #source: RecordingSource | null = null;
  #sources: object[] = [];
  #timeline: number[] = [];
  #gaps: object[] = [];
  #previous: Buffer | undefined;
  #identical = 0;
  #upscaled = false;
  #longestGap = 0;
  #timer: NodeJS.Timeout | undefined;
  #subscribed = false;
  #finalizing: Promise<Reply> | undefined;
  #notified = false;
  #events: RecordingEvents;
  #original: RecordingMetadata;
  #warnings: string[] = [];
  #resolve: (value: Reply) => void = () => {};
  readonly ready = new Promise<Reply>((resolve) => {
    this.#resolve = resolve;
  });
  constructor(
    readonly key: RecordKey,
    readonly profile: Settings,
    readonly context: Context,
    readonly retire: (reply: Reply) => void,
  ) {
    this.#original = { ...context.metadata };
    this.#events = new RecordingEvents(context.metadata, profile.fps, profile.cursor === 'track');
  }
  #clock() {
    return this.#started === null ? 0 : round((this.#stopped ?? performance.now()) - this.#started);
  }
  #epoch() {
    return performance.timeOrigin + (this.#started ?? this.#created);
  }
  #notify(active: boolean) {
    this.#notified = active;
    this.context.onState({
      recordingId: this.key.recordingId,
      documentSessionId: this.context.metadata.documentSessionId,
      active,
      cursor: this.profile.cursor,
      scope: this.profile.scope,
      restoreView: this.profile.restoreView,
      startedAtEpochMs: this.#epoch(),
    });
  }
  #available(stage: string) {
    const { window, valid, invalidReason } = this.context;
    let reason: string;
    try {
      if (window.isDestroyed()) reason = '工作台窗口已销毁。';
      else if (window.webContents.isDestroyed()) reason = '工作台页面已销毁。';
      else if (window.isMinimized()) reason = '工作台窗口已最小化。';
      else if (!window.isVisible()) reason = '工作台窗口当前不可见。';
      else if (window.webContents.getURL() !== 'hydapp://workbench/network.html') reason = '页面已离开工作台。';
      else if (!valid()) reason = invalidReason();
      else return true;
    } catch {
      reason = '无法读取窗口或授权状态。';
    }
    void this.finish(stage + '检查中断录制。' + reason);
    return false;
  }
  #hidden = () => {
    void this.finish('收到工作台窗口隐藏事件。');
  };
  #minimized = () => {
    void this.finish('收到工作台窗口最小化事件。');
  };
  #closed = () => {
    void this.finish('收到工作台窗口关闭事件。');
  };
  #failed = () => {
    void this.finish('编码器启动或写入失败。', true);
  };
  async start() {
    try {
      if (!this.#available('准备录制')) return;
      if (this.profile.scope === 'canvas' && !this.context.metadata.canvas) {
        await this.finish('当前画布不可见。', true);
        return;
      }
      const executable = await encoderPath();
      if (!executable) {
        await this.finish('本机录制编码器不可用。', true);
        return;
      }
      if (this.#finalizing) return;
      const { metadata, userData, window } = this.context;
      this.#paths = await takePaths(userData, metadata.projectId, this.profile.takeName, this.key.recordingId);
      if (!(await hasSpace(this.#paths.directory))) {
        await this.finish('本地拍摄目录剩余空间不足 256 MiB。', true);
        return;
      }
      if (this.#finalizing) return;
      if (!this.#available('启动编码器前')) return;
      this.#encoder = new RecordingEncoder(executable, this.#paths.video, this.profile, this.#failed, () => {
        if (this.#finalizing) return;
        if (!this.#available('首帧确认')) return;
        this.#status = 'recording';
        this.#resolve(ok(this.snapshot()));
      });
      window.on('hide', this.#hidden);
      window.on('minimize', this.#minimized);
      window.on('closed', this.#closed);
      window.webContents.beginFrameSubscription(false, this.#frame);
      this.#subscribed = true;
      this.#timer = setInterval(this.#poll, Math.floor(333 / this.profile.fps));
      this.#poll();
    } catch {
      await this.finish('无法建立本地拍摄目录、启动编码或订阅工作台画面。', true);
    }
  }
  #poll = () => {
    if (this.#finalizing) return;
    try {
      if (!this.#available('定时器')) return;
      const now = performance.now();
      if (this.#status === 'preparing' && now - this.#created > 5500) {
        void this.finish('首帧确认超时。', true);
        return;
      }
      if (this.#clock() >= this.profile.maxDurationMs) {
        void this.finish('已达到指定录制时长。');
        return;
      }
      if (this.#clock() - (this.#timeline.at(-1) ?? 0) > 3000) {
        void this.finish('工作台画面或编码管道连续三秒无响应。');
        return;
      }
      if (now - this.#spaceCheck > 2000 && this.#paths) {
        this.#spaceCheck = now;
        void hasSpace(this.#paths.directory).then(
          (enough) => {
            if (!enough) void this.finish('本地拍摄目录剩余空间不足 256 MiB。');
          },
          () => {
            void this.finish('无法确认本地拍摄目录剩余空间。');
          },
        );
      }
      if (now >= this.#nextRefresh) {
        const period = 1000 / this.profile.fps;
        this.#nextRefresh = Math.max(this.#nextRefresh + period, now + period / 2);
        this.context.window.webContents.invalidate();
      }
    } catch {
      void this.finish('定时器请求工作台重绘时发生异常。');
    }
  };
  #frame = (image: NativeImage) => {
    if (this.#finalizing || !this.#encoder) return;
    try {
      if (!this.#available('画面呈现')) return;
      const elapsed = this.#clock();
      const previous = this.#timeline.at(-1);
      if (elapsed >= this.profile.maxDurationMs) {
        void this.finish('已达到指定录制时长。');
        return;
      }
      if (this.#encoder.busy) {
        this.#skippedBusy++;
        return;
      }
      // The compositor can present a little early or late. Rounding independent
      // arrivals to frame indices drops adjacent frames on either side of a boundary.
      const period = 1000 / this.profile.fps;
      if (elapsed < this.#nextCapture - period * 0.35) {
        this.#skippedCadence++;
        return;
      }
      const { metadata } = this.context;
      if (this.profile.scope === 'canvas' && !metadata.canvas) {
        void this.finish('画布已不可见。');
        return;
      }
      const now = performance.now();
      const frame = captureBitmap(image, metadata, this.profile.scope === 'canvas' ? metadata.canvas : null);
      if (!this.#encoder.write(frame)) return;
      this.#nextCapture = Math.max(this.#nextCapture + period, elapsed + period * 0.9);
      const { area, width, height } = frame;
      const css = { width: metadata.width, height: metadata.height };
      const source = { area, width, height, css, picture: pictureArea(frame, this.profile) };
      if (source.picture.width > width || source.picture.height > height) this.#upscaled = true;
      if (!this.#source || JSON.stringify(this.#source) !== JSON.stringify(source)) {
        if (this.#source && (this.#source.width !== width || this.#source.height !== height)) this.#sizeChanges++;
        this.#source = source;
        this.#sources.push({ ...this.#events.point(elapsed), sampleIndex: this.#timeline.length, ...source });
      }
      if (this.#previous?.equals(frame.bitmap)) this.#identical++;
      this.#previous = frame.bitmap;
      this.#timeline.push(elapsed);
      if (previous !== undefined) this.#gap(previous, elapsed);
      if (this.#started === null) {
        this.#started = now;
        this.#notify(true);
      }
    } catch {
      void this.finish('工作台图像无效、超出支持尺寸或无法写入。', true);
    }
  };
  #gap(fromMs: number, toMs: number) {
    this.#longestGap = Math.max(this.#longestGap, round(toMs - fromMs));
    if (toMs - fromMs > (1.5 * 1000) / this.profile.fps) this.#gaps.push({ fromMs, toMs });
  }
  event(value: Record<string, unknown>) {
    if (this.#finalizing || !this.#source || value.recordingId !== this.key.recordingId) return;
    if (!this.#available('事件接收')) return;
    const ms = this.#clock();
    const at =
      typeof value.atEpochMs === 'number' && Number.isFinite(value.atEpochMs)
        ? round(value.atEpochMs - this.#epoch())
        : ms;
    this.#events.append(value, this.#source, Math.min(ms, Math.max(0, at)));
  }
  mark(label: unknown, metadata: RecordingMetadata): Reply {
    if (!text(label) || this.#status !== 'recording')
      return failure('RECORD_MARK_UNAVAILABLE', '录制未就绪或标记无效。');
    const mark = this.#events.mark(label, this.#clock(), metadata);
    return mark
      ? ok({ recordingId: this.key.recordingId, ...mark })
      : failure('RECORD_MARK_LIMIT', '本次拍摄标记已达上限。');
  }
  snapshot(readable = false) {
    const durationMs = this.#clock();
    const frames = this.#encoder?.frames ?? 0;
    const duplicateFrames = this.#encoder?.duplicated ?? 0;
    const sampledFrames = this.#timeline.length;
    const { operationKey: _key, ...settings } = this.profile;
    return {
      ...settings,
      recordingId: this.key.recordingId,
      status: this.#status,
      reason: this.#reason,
      firstFrame: frames > 0,
      startedAtEpochMs: this.#started === null ? null : this.#epoch(),
      durationMs,
      format: 'mp4',
      codec: 'h264',
      source: this.#sources[0] ?? null,
      frames,
      sampledFrames,
      skippedBusy: this.#skippedBusy,
      skippedCadence: this.#skippedCadence,
      sourceSizeChanges: this.#sizeChanges,
      actualFps: durationMs ? round((sampledFrames * 1000) / durationMs) : 0,
      videoDurationMs: round((frames * 1000) / this.profile.fps),
      mediaClockDeltaMs: readable ? round((frames * 1000) / this.profile.fps - durationMs) : null,
      interruptedAtMs: this.#reason && this.#stopped !== null ? durationMs : null,
      duplicateFrames,
      identicalSamples: this.#identical,
      upscaled: this.#upscaled,
      droppedFrames: Math.max(0, Math.round((durationMs * this.profile.fps) / 1000) - sampledFrames),
      encoderDroppedFrames: this.#encoder?.dropped ?? 0,
      longestGapMs: this.#longestGap,
      omittedEvents: this.#events.omitted,
      path: readable ? (this.#paths?.video ?? null) : null,
      eventPath: readable ? (this.#paths?.events ?? null) : null,
      warnings: [...this.#warnings],
    };
  }
  finish(reason: string | null = null, failed = false): Promise<Reply> {
    if (this.#finalizing) return this.#finalizing;
    this.#status = 'finalizing';
    this.#reason = reason;
    this.#stopped = performance.now();
    this.#finalizing = Promise.resolve()
      .then(() => this.#seal(failed))
      .catch(() => {
        this.#status = 'failed';
        this.#reason = '录制收尾失败，无法确认文件完整性。';
        return ok(this.snapshot());
      })
      .then((reply) => {
        this.#resolve(reply);
        this.retire(reply);
        return reply;
      });
    clearInterval(this.#timer);
    const { window } = this.context;
    window.removeListener('hide', this.#hidden);
    window.removeListener('minimize', this.#minimized);
    window.removeListener('closed', this.#closed);
    try {
      if (this.#subscribed && !window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.endFrameSubscription();
    } catch {
      this.#warnings.push('窗口已失效，无法确认画面订阅释放。');
    }
    if (this.#notified) {
      try {
        this.#notify(false);
      } catch {
        this.#warnings.push('无法通知已退役的工作台。');
      }
    }
    this.#previous = undefined;
    return this.#finalizing;
  }
  async #seal(failed: boolean): Promise<Reply> {
    const last = this.#timeline.at(-1);
    if (last !== undefined) this.#gap(last, this.#clock());
    if (!this.#paths || !this.#encoder || !(await this.#encoder.finish(this.#paths.video))) {
      this.#status = 'failed';
      this.#reason ??= '未能生成可读的 MP4 文件。';
      if (!this.#encoder?.frames) return failure('RECORD_UNAVAILABLE', this.#reason);
      return ok(this.snapshot());
    }
    const status = failed ? 'failed' : this.#reason ? 'interrupted' : 'completed';
    if (this.#events.omitted) this.#warnings.push('部分事件超过记录容量，详见 omittedEvents。');
    if (this.#encoder.duplicated) this.#warnings.push('存在编码补帧，实际采样帧率以 actualFps 为准。');
    if (Math.abs((this.#encoder.frames * 1000) / this.profile.fps - this.#clock()) > 2000 / this.profile.fps)
      this.#warnings.push('片长与采集时钟相差超过两帧，请按 mediaClockDeltaMs 及 gaps 核对同步。');
    if (this.#upscaled) this.#warnings.push('部分画面已放大，请按 source 和事件文件中的 sources 核对原始采样尺寸。');
    // Concurrent status calls must continue to see finalizing until both files close.
    const receipt = { ...this.snapshot(true), status };
    try {
      await this.#events.publish(
        this.#paths.events,
        { version: 1, ...receipt, initial: this.#original, frameBase: 0 },
        this.#timeline,
        this.#sources,
        this.#gaps,
      );
    } catch {
      this.#status = 'failed';
      this.#reason = '视频可读，但事件文件写入失败。';
      return ok({ ...this.snapshot(true), eventPath: null });
    }
    this.#status = status;
    return ok(receipt);
  }
}

export class WorkbenchRecorder {
  #take: Take | undefined;
  #history = new Map<string, { key: RecordKey; reply: Reply }>();
  constructor(
    readonly userData: string,
    readonly onState: (state: State) => void,
  ) {}
  async capabilities() {
    const available = !!(await encoderPath());
    return {
      available,
      reason: available ? null : '未配置本机 FFmpeg 编码器。',
      scopes: ['workbench', 'canvas'],
      cursor: ['hidden', 'track'],
      format: 'mp4',
      codec: 'h264',
      audio: false,
      profiles: available ? sizes.map(([width, height]) => ({ width, height, fps: [30, 60] })) : [],
      maxDurationMs: 600000,
      limits: '仅工作台网页层，不包含原生窗口或系统音频。输出等比缩放补边，实际帧率和补帧见回执。',
    };
  }
  event(value: unknown) {
    if (object(value)) this.#take?.event(value);
  }
  async interrupt(reason: string) {
    await this.#take?.finish(reason);
  }
  async run(
    request: { method: string; params: unknown },
    window: BrowserWindow,
    raw: unknown,
    valid: () => boolean,
    connectionId: string,
    invalidReason: () => string = () => 'AI 连接、授权或工作台目标失效。',
  ): Promise<Reply> {
    const metadata = recordingMetadata(raw);
    const p = request.params;
    if (!valid() || !metadata || !object(p)) return failure('RECORD_TARGET_INVALID', '目标工作台会话不可用。');
    const owner = JSON.stringify([connectionId, metadata.documentSessionId, metadata.projectId]);
    const active = this.#take;
    if (request.method === 'record_start') {
      const profile = settings(p);
      if (!profile) return failure('RECORD_SETTINGS_INVALID', '请检查拍摄名称、分辨率、帧率与时长。');
      const { operationKey } = profile;
      const signature = JSON.stringify(profile);
      const conflict = () => failure('RECORD_KEY_CONFLICT', '此操作编号已用于其他录制参数。');
      if (active && active.key.owner === owner && active.key.operationKey === operationKey)
        return active.key.signature === signature ? active.ready : conflict();
      for (const { key, reply } of this.#history.values())
        if (key.owner === owner && key.operationKey === operationKey)
          return key.signature === signature ? reply : conflict();
      if (active) return failure('RECORD_BUSY', '当前工作台已在录制或收尾。');
      const key = { recordingId: 'rec_' + randomUUID().replaceAll('-', ''), owner, operationKey, signature };
      const take = new Take(
        key,
        profile,
        { userData: this.userData, window, metadata, valid, invalidReason, onState: this.onState },
        (reply) => {
          this.#take = undefined;
          this.#history.set(key.recordingId, { key, reply });
          if (this.#history.size > 64) this.#history.delete(this.#history.keys().next().value ?? '');
        },
      );
      this.#take = take;
      void take.start();
      return take.ready;
    }
    const missing = () => failure('RECORD_UNKNOWN', '录制编号不存在或不属于本工程会话。');
    if (!text(p.recordingId, 40)) return missing();
    if (!active || active.key.owner !== owner || active.key.recordingId !== p.recordingId) {
      const previous = this.#history.get(p.recordingId);
      if (previous?.key.owner === owner && (request.method === 'record_stop' || request.method === 'record_status'))
        return previous.reply;
      return missing();
    }
    if (request.method === 'record_stop') return active.finish();
    if (request.method === 'record_status') return ok(active.snapshot());
    if (request.method === 'record_mark') return active.mark(p.label, metadata);
    return missing();
  }
}
