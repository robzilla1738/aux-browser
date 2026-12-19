import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {isProcessNotStarted, type Launched} from '../tools/shell.ts';
import type {CdpEvent} from './network.ts';
import {findOnPath, type RecordingLaunch} from './recorder.ts';

export const VIDEO_ACTIVE = 'Video recording is already active.';
export const VIDEO_NOT_STARTED = 'Video recording has not been started.';
export const VIDEO_NO_FFMPEG = 'page.video() needs ffmpeg on this Mac (brew install ffmpeg).';
export const VIDEO_NO_FILES = 'page.video() needs the chat\'s own browser session to write its file.';
const ENCODE_MS = 120_000, LONGEST_EDGE = 800;

export interface VideoPage {
  targetId: string;
  sessionId: string;
  closed?: boolean;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  screenshot(options?: {type?: 'jpeg'; quality?: number}): Promise<Uint8Array>;
  viewportSize(): Promise<unknown>;
}
export interface VideoReservation {
  path: string;
  publish(bytes: Uint8Array): Promise<{path: string; remove(): Promise<void>}>;
  save(bytes: Uint8Array): Promise<string>;
}
export interface VideoHost {
  subscribe(listener: (event: CdpEvent) => void): () => void;
  launch?: RecordingLaunch | undefined;
  /** The chat's file permission for a path (asked at start) and the write itself (at stop): repl/files.ts. */
  files?: {ensurePath(asked: string, mode: 'write', source: string): Promise<string>; save(asked: string, bytes: Uint8Array): Promise<unknown>;
    saveOwned(asked: string, bytes: Uint8Array): Promise<{path: string; remove(): Promise<void>}>;
    reserveOwned?(asked: string, source?: string): Promise<VideoReservation>} | undefined;
  now?: () => number;
}
type Options = {path?: string; format?: 'webm' | 'mp4'; size?: {width: number; height: number}; quality?: number; framerate?: number};
const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/** Every recording running in this daemon, so the daemon's stop can end them (agent-server.ts). */
const live = new Set<{discard(): Promise<void>}>();
/** Ends every recording without saving it (the daemon is stopping, and no tool call is there to grant a write). */
export const discardAllVideos = () => Promise.allSettled([...live].map(video => video.discard()));

/** The video of one page. */
export function createVideo(page: VideoPage, {subscribe, launch, files, now = Date.now}: VideoHost) {
  type Recording = {asked: string; reserved?: VideoReservation | undefined; folder: string; out: string; fps: number; last?: Buffer; ffmpeg: Launched; errors: string; stop?: () => void; ticker?: ReturnType<typeof setInterval>;
    copies: string[]; broken?: Error; frames: number; startedAt: number; stoppedAt?: number};
  let recording: Recording | undefined, starting = false, finished: {asked: string; out: string; folder: string} | undefined, written: {path: string; remove(): Promise<void>} | undefined;
  let discarding: Promise<void> | undefined;
  let cleanupFailure: {error: unknown; run: Recording} | undefined;
  const waiting: {resolve(): void; reject(error: Error): void}[] = [];
  const settle = (failure?: Error) => {
    for (const waiter of waiting.splice(0)) failure ? waiter.reject(failure) : waiter.resolve();
  };
  const saveCopy = async (target: string, bytes: Uint8Array) => {
    if (files!.reserveOwned) {
      const reserved = await files!.reserveOwned(target, 'page.video.saveAs');
      // Rewriting its own path creates a new publication; keep that publication's removal owner.
      if (reserved.path === written?.path) written = await reserved.publish(bytes);
      else await reserved.save(bytes);
      return;
    }
    const {local} = await import('../repl/files.ts');
    const destination = await files!.ensurePath(local(target), 'write', 'page.video.saveAs');
    // Rewriting its own path creates a new publication; keep that publication's removal owner.
    if (destination === written?.path) written = await files!.saveOwned(target, bytes);
    else await files!.save(target, bytes);
  };
  /** Keep elapsed time at the chosen frame rate. A full pipe defers frames, without queueing JPEGs in memory. */
  const write = (run: Recording) => {
    const input = run.ffmpeg.stdin;
    if (!run.last || run.broken || !input || input.destroyed || input.writableEnded) return;
    const due = Math.max(1, Math.ceil(((run.stoppedAt ?? now()) - run.startedAt) * run.fps / 1000));
    while (run.frames < due && !input.writableNeedDrain && !input.destroyed && !run.broken) {
      input.write(run.last);
      run.frames++;
    }
  };
  /** ffmpeg closed its input or ended while recording: the recording stops taking frames; stop() says why. */
  const breakOff = (run: Recording, error: Error) => {
    if (run.broken) return;
    run.broken = error;
    clearInterval(run.ticker);
    run.stop?.();
    if (!page.closed) void page.send('Page.stopScreencast').catch(() => undefined);
  };
  const failure = (run: Recording, detail: string) => new Error(`ffmpeg could not encode the video: ${run.errors.trim().split('\n').at(-1) || detail}`);
  /** Ends a recording without a file: ffmpeg stopped, the working folder removed, any saveAs told. */
  const drop = async (run: Recording, why: Error) => {
    try {
      clearInterval(run.ticker);
      run.stop?.();
      run.ffmpeg.stdin?.destroy();
      run.ffmpeg.kill('SIGKILL');
      await run.ffmpeg.done.catch(error => { if (!isProcessNotStarted(error)) throw error; });
      await rm(run.folder, {recursive: true, force: true});
      live.delete(handle);
      settle(why);
    } catch (error) {
      cleanupFailure = {error, run};
      live.add(handle);
      throw error;
    }
  };
  const handle = {discard: () => {
    return discarding ??= (async () => {
      if (cleanupFailure) throw cleanupFailure.error;
      const run = recording;
      // The encoder's exit observer must not launch fresh browser work during disposal.
      recording = undefined;
      if (run) await drop(run, new Error('The video was discarded: its page was let go before it stopped.'));
      if (finished) await rm(finished.folder, {recursive: true, force: true});
      finished = undefined;
    })().finally(() => { discarding = undefined; });
  }};
  const video = {
    describe: () => '[Video]',
    async start(options: Options = {}) {
      if (cleanupFailure) throw cleanupFailure.error;
      // Taken before the first wait, so a second start at the same time is refused, not a second ffmpeg.
      if (recording || starting || discarding) throw new Error(VIDEO_ACTIVE);
      starting = true;
      try {
        if (!files) throw new Error(VIDEO_NO_FILES);
        const format = options.format === 'mp4' || (!options.format && options.path?.endsWith('.mp4')) ? 'mp4' : 'webm';
        const asked = String(options.path ?? `video-${now()}.${format}`);
        let reserved: VideoReservation | undefined;
        if (files.reserveOwned) {
          reserved = await files.reserveOwned(asked, 'page.video');
        } else {
          const {local} = await import('../repl/files.ts');
          await files.ensurePath(local(asked), 'write', 'page.video');
        }
        const searchPath = launch?.bundledFfmpeg ? '/usr/bin:/bin' : await launch?.loginPath().catch(() => undefined) ?? process.env.PATH ?? '';
        const ffmpeg = launch?.bundledFfmpeg ?? (launch ? await findOnPath('ffmpeg', searchPath) : undefined);
        if (!launch || !ffmpeg) throw new Error(VIDEO_NO_FFMPEG);
        const view = await page.viewportSize() as {width: number; height: number};
        const scale = Math.min(1, LONGEST_EDGE / Math.max(view.width, view.height, 1));
        const size = options.size ? {width: even(options.size.width), height: even(options.size.height)} : {width: even(view.width * scale), height: even(view.height * scale)};
        const fps = Math.min(60, Math.max(1, Math.round(Number(options.framerate ?? 25)))), quality = Math.min(100, Math.max(0, Math.round(Number(options.quality ?? 90))));
        // The last finished video's working copy goes with the new recording.
        if (finished) await rm(finished.folder, {recursive: true, force: true});
        finished = undefined;
        written = undefined;
        const folder = await mkdtemp(path.join(tmpdir(), 'aux-video-')), out = path.join(folder, `video.${format}`);
        const h264 = launch.bundledFfmpeg ? ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-b:v', '2M'] : ['-c:v', 'libx264', '-preset', 'veryfast'];
        const codec = format === 'mp4' ? [...h264, '-movflags', '+faststart'] : ['-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime'];
        const run: Recording = {asked, reserved, folder, out, fps, errors: '', copies: [], frames: 0, startedAt: now(),
          ffmpeg: launch.launcher(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', '-',
            '-vf', `scale=${size.width}:${size.height}`, ...codec, '-pix_fmt', 'yuv420p', '-y', out],
            {cwd: folder, env: {PATH: searchPath, HOME: process.env.HOME ?? ''}, stdin: 'pipe', onStdout: () => {}, onStderr: chunk => { run.errors += chunk; }})};
        // A closed input (an encoder ffmpeg lacks, a size it refuses, a full disk) or an early exit ends the recording: an
        // unhandled pipe error would end the daemon.
        run.ffmpeg.stdin?.on('error', error => breakOff(run, failure(run, (error as Error).message)));
        // An ffmpeg that could not be started (its `done` fails) ends the recording the same way.
        void run.ffmpeg.done.then(({exitCode}) => recording === run && breakOff(run, failure(run, `exit ${exitCode}`)),
          (error: Error) => breakOff(run, failure(run, error.message)));
        run.stop = subscribe(({method, params, sessionId}) => {
          if (sessionId !== page.sessionId || recording !== run) return;
          // The page's own session went (a frame's child session detaching is announced here too, with its own id).
          if (method === 'Target.detachedFromTarget') {
            const gone = (params as {sessionId?: string}).sessionId;
            if (gone === undefined || gone === page.sessionId) void video.stop().catch(() => undefined);
            return;
          }
          if (method !== 'Page.screencastFrame') return;
          const frame = params as {data: string; sessionId: number};
          void page.send('Page.screencastFrameAck', {sessionId: frame.sessionId}).catch(() => undefined);
          run.last = Buffer.from(frame.data, 'base64');
        });
        // Repeat the last frame on a still page; catch up after a delayed tick or a full encoder pipe.
        run.ticker = setInterval(() => write(run), 1000 / fps);
        run.ticker.unref?.();
        recording = run;
        live.add(handle);
        try {
          await page.send('Page.startScreencast', {format: 'jpeg', quality, maxWidth: size.width, maxHeight: size.height});
        } catch (error) {
          recording = undefined;
          await drop(run, error as Error);
          throw error;
        }
        return null;
      } finally {
        starting = false;
      }
    },
    async stop({path: copy}: {path?: string} = {}) {
      const run = recording;
      if (!run) throw new Error(VIDEO_NOT_STARTED);
      run.stoppedAt = now();
      recording = undefined;
      clearInterval(run.ticker);
      run.stop?.();
      live.delete(handle);
      try {
        if (run.broken) throw run.broken;
        if (!page.closed) await page.send('Page.stopScreencast').catch(() => undefined);
        // The page as it is now is the last frame.
        const last = page.closed ? undefined : await page.screenshot({type: 'jpeg', quality: 90}).catch(() => undefined);
        if (last) run.last = Buffer.from(last);
        // The limit covers the whole finish: a full pipe waits for room, or for ffmpeg to end or its input to fail.
        let hung = false, encoderEnded = false;
        const timer = setTimeout(() => { hung = true; run.ffmpeg.kill('SIGKILL'); }, ENCODE_MS);
        const ended = run.ffmpeg.done.finally(() => { encoderEnded = true; clearTimeout(timer); });
        const input = run.ffmpeg.stdin;
        do {
          if (input?.writableNeedDrain) await new Promise<void>(resolve => {
            const room = () => {
              for (const event of ['drain', 'error', 'close']) input.off(event, room);
              resolve();
            };
            for (const event of ['drain', 'error', 'close']) input.once(event, room);
            void ended.then(room, room);
          });
          write(run);
        } while (input?.writableNeedDrain && !input.destroyed && !input.writableEnded && !run.broken && !hung && !encoderEnded);
        input?.end();
        const {exitCode} = await ended;
        if (run.broken) throw run.broken;
        if (hung) throw new Error('ffmpeg didn\'t finish within 120 s, so the video wasn\'t saved.');
        if (exitCode !== 0 || !run.frames) throw failure(run, run.frames ? `exit ${exitCode}` : 'no frames');
        const bytes = await readFile(run.out);
        written = run.reserved ? await run.reserved.publish(bytes) : await files!.saveOwned(run.asked, bytes);
        for (const target of [...copy === undefined ? [] : [String(copy)], ...run.copies]) await saveCopy(target, bytes);
        finished = {asked: run.asked, out: run.out, folder: run.folder};
        settle();
        return null;
      } catch (error) {
        // Whatever failed, nothing is left running or waiting, and no folder stays behind.
        await drop(run, error as Error);
        throw error;
      }
    },
    /** The file being written, or the last one. */
    path() {
      return written?.path ?? recording?.asked ?? finished?.asked ?? null;
    },
    /** A copy of the finished video; while recording, made when it stops (and refused if stopping fails). */
    async saveAs(target: string) {
      if (recording) {
        recording.copies.push(String(target));
        await new Promise<void>((resolve, reject) => waiting.push({resolve, reject}));
        return null;
      }
      if (!finished) throw new Error(VIDEO_NOT_STARTED);
      await saveCopy(String(target), await readFile(finished.out));
      return null;
    },
    /** Removes the saved original through its publication owner; saveAs copies remain. */
    async delete() {
      if (recording) await video.stop().catch(() => undefined);
      if (written) {
        await written.remove();
        written = undefined;
      }
      if (finished) await rm(finished.folder, {recursive: true, force: true});
      finished = undefined;
      return null;
    },
    /** The page closed inside a tool call (closeTab): the recording stops and is saved, then the working copy goes. */
    async closed() {
      if (recording) await video.stop().catch(() => undefined);
      if (finished) await rm(finished.folder, {recursive: true, force: true});
      finished = undefined;
    },
    /** Host-only check for whether a recording is currently active or starting. */
    isActive: () => Boolean(recording || starting),
    /** The page was let go (released, the REPL disposed): the recording ends unsaved and its folder goes. */
    discard: () => handle.discard(),
  };
  return video;
}
export type Video = ReturnType<typeof createVideo>;
