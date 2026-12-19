import {copyFile, link, mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Launcher} from '../tools/shell.ts';
import type {CdpEvent} from './network.ts';

export interface RecordedPage {targetId: string; sessionId: string; closed?: boolean; ensureAttached?(): Promise<void>; send(method: string, params?: Record<string, unknown>): Promise<unknown>}
export interface RecordingLaunch {
  launcher: Launcher;
  loginPath(): Promise<string | undefined>;
  bundledFfmpeg?: string;
}
/** One spooled frame: its JPEG on disk, when it was shown, and its size. */
type Frame = {file: string; at: number; bytes: number};

const MAX_BYTES = 2 * 1024 * 1024 * 1024, ENCODE_MS = 120_000;
export const NO_FFMPEG = 'recorder.save needs ffmpeg on this Mac (brew install ffmpeg).';
export const HUNG = "ffmpeg didn't finish within 120 s, so the recording wasn't saved.";
export const NOTHING = 'Nothing recorded yet. Call recorder.start(page) first.';

/** A fixed sibling in the sealed app, never an executable in the private task home. */
export function bundledRecordingEncoder(executable: string): string {
  if (!executable.endsWith('/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon')) throw new Error('The packaged recording runtime could not be located.');
  return path.resolve(path.dirname(executable), '../../../../../agent-runtime/native/bin/ffmpeg');
}

/** The encoder: the frames (JPEG files, in order) as a WebM (VP8, 1 Mb/s, realtime) at the recording's own rate, through
 * the launcher. */
export interface Encoder {encode(frames: readonly string[], fps: number): Promise<Uint8Array>}
export function ffmpegEncoder({launch, loginPath, bundledFfmpeg, limitMs = ENCODE_MS}: {launch: Launcher; loginPath: () => Promise<string | undefined>; bundledFfmpeg?: string; limitMs?: number}): Encoder {
  return {
    async encode(frames, fps) {
      const searchPath = bundledFfmpeg ? '/usr/bin:/bin' : await loginPath().catch(() => undefined) ?? process.env.PATH ?? '';
      const ffmpeg = bundledFfmpeg ?? await findOnPath('ffmpeg', searchPath);
      if (!ffmpeg) throw new Error(NO_FFMPEG);
      const folder = await mkdtemp(path.join(tmpdir(), 'aux-recording-'));
      try {
        // ffmpeg reads a numbered sequence: each frame is linked in (copied across volumes), never read into memory.
        await Promise.all(frames.map((frame, index) => {
          const numbered = path.join(folder, `${String(index).padStart(6, '0')}.jpg`);
          return link(frame, numbered).catch(() => copyFile(frame, numbered));
        }));
        const out = path.join(folder, 'out.webm');
        let errors = '';
        const launched = launch(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-framerate', String(fps), '-i', path.join(folder, '%06d.jpg'), '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime',
          '-pix_fmt', 'yuv420p', '-y', out], {cwd: folder, env: {PATH: searchPath, HOME: process.env.HOME ?? ''}, onStdout: () => {}, onStderr: chunk => { errors += chunk; }});
        let hung = false;
        const timer = setTimeout(() => { hung = true; launched.kill('SIGKILL'); }, limitMs);
        const {exitCode} = await launched.done.finally(() => clearTimeout(timer));
        if (hung) throw new Error(HUNG);
        if (exitCode !== 0) throw new Error(`ffmpeg could not encode the recording: ${errors.trim().split('\n').at(-1) || `exit ${exitCode}`}`);
        return await readFile(out);
      } finally {
        await rm(folder, {recursive: true, force: true});
      }
    },
  };
}
/** A program on a search path (`:`-separated), as the login shell would find it. */
export async function findOnPath(name: string, searchPath: string): Promise<string | undefined> {
  const {access} = await import('node:fs/promises'), {constants} = await import('node:fs');
  for (const folder of searchPath.split(':').filter(Boolean)) {
    const candidate = path.join(folder, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

const recorderActive = new WeakMap<object, (targetId: string) => boolean>();
/** Host-only check for whether screen recording is active on `targetId`. */
export const isRecorderActive = (recorder: object, targetId: string): boolean => recorderActive.get(recorder)?.(targetId) ?? false;

/** The REPL's `recorder` global. */
export function createRecorder({currentPage, subscribe, save, encoder}: {currentPage(): RecordedPage | null; subscribe(listener: (event: CdpEvent) => void): () => void;
  save?: (path: string, bytes: Uint8Array) => Promise<unknown>; encoder?: Encoder}) {
  type Recording = {page: RecordedPage; seconds: number; frames: Frame[]; bytes: number; folder: Promise<string>; written: number;
    /** Writes and removals in order, so a frame is never removed before it is written. */
    disk: Promise<unknown>;
    /** While a save stages the frames, those that age out are removed after it. */
    saving: number; later: Frame[]; ended?: boolean};
  const recordings = new Map<string, Recording>();
  let unsubscribe: (() => void) | undefined;
  const pageOf = (page?: RecordedPage | null) => {
    const found = page ?? currentPage();
    if (!found) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    return found;
  };
  const onDisk = (recording: Recording, work: (folder: string) => Promise<unknown>) =>
    (recording.disk = recording.disk.then(() => recording.folder).then(work).catch(error => console.warn(`[recorder] ${(error as Error).message}`)));
  const drop = (recording: Recording, frame: Frame) => {
    recording.bytes -= frame.bytes;
    if (recording.saving) recording.later.push(frame);
    else void onDisk(recording, () => frame.file ? unlink(frame.file) : Promise.resolve());
  };
  const end = async (targetId: string) => {
    const recording = recordings.get(targetId);
    recordings.delete(targetId);
    if (!recordings.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
    if (!recording) return;
    if (!recording.page.closed) await recording.page.send('Page.stopScreencast').catch(() => undefined);
    // A save in progress keeps its frames; it removes them when it ends.
    if (recording.saving) recording.ended = true;
    else await onDisk(recording, folder => rm(folder, {recursive: true, force: true}));
  };
  const listen = () => {
    unsubscribe ??= subscribe(({method, params, sessionId}) => {
      const recording = [...recordings.values()].find(item => item.page.sessionId === sessionId);
      if (!recording) return;
      const detached = method === 'Target.detachedFromTarget' &&
        ((params as {sessionId?: string}).sessionId === undefined || (params as {sessionId?: string}).sessionId === recording.page.sessionId);
      if (detached || recording.page.closed) return void end(recording.page.targetId);
      if (method !== 'Page.screencastFrame') return;
      const frame = params as {data: string; sessionId: number; metadata?: {timestamp?: number}};
      void recording.page.send('Page.screencastFrameAck', {sessionId: frame.sessionId}).catch(() => undefined);
      const data = Buffer.from(frame.data, 'base64'), at = (frame.metadata?.timestamp ?? Date.now() / 1000) * 1000;
      const kept: Frame = {file: '', at, bytes: data.length};
      void onDisk(recording, folder => writeFile(kept.file = path.join(folder, `${String(recording.written++).padStart(8, '0')}.jpg`), data));
      recording.frames.push(kept);
      recording.bytes += data.length;
      // The last `seconds`, within the disk guard.
      while (recording.frames.length > 1 && (at - recording.frames[0]!.at > recording.seconds * 1000 || recording.bytes > MAX_BYTES)) drop(recording, recording.frames.shift()!);
    });
  };
  const api = {
    async start(page?: RecordedPage, {seconds = 60}: {seconds?: number} = {}) {
      const found = pageOf(page), keep = Math.min(300, Math.max(5, Number(seconds) || 60));
      await found.ensureAttached?.();
      const existing = recordings.get(found.targetId);
      if (existing) {
        existing.seconds = keep;
        return {recording: true, seconds: keep};
      }
      const folder = mkdtemp(path.join(tmpdir(), 'aux-recording-frames-'));
      const recording: Recording = {page: found, seconds: keep, frames: [], bytes: 0, folder, written: 0, disk: folder, saving: 0, later: []};
      recordings.set(found.targetId, recording);
      listen();
      try {
        await found.send('Page.startScreencast', {format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2});
      } catch (error) {
        if (recordings.get(found.targetId) === recording) {
          recordings.delete(found.targetId);
          if (!recordings.size) {
            unsubscribe?.();
            unsubscribe = undefined;
          }
        }
        await onDisk(recording, dir => rm(dir, {recursive: true, force: true})).catch(() => undefined);
        throw error;
      }
      return {recording: true, seconds: keep};
    },
    async save(page?: RecordedPage | string, file?: string) {
      const [found, target] = typeof page === 'string' ? [pageOf(), page] : [pageOf(page), file];
      if (!target) throw new Error('recorder.save needs a path, such as recorder.save(page, "run.webm").');
      const recording = recordings.get(found.targetId);
      if (!recording?.frames.length) throw new Error(NOTHING);
      if (!save || !encoder) throw new Error('Here recorder.save cannot save a recording.');
      const frames = [...recording.frames], span = Math.max(1, (frames.at(-1)!.at - frames[0]!.at) / 1000);
      // The recording's own frame rate, 1 to 30.
      const fps = Math.min(30, Math.max(1, Math.round(frames.length / span)));
      recording.saving++;
      let savedPath = target;
      try {
        await recording.disk;
        const written = await save(target, await encoder.encode(frames.map(frame => frame.file), fps));
        if (typeof written === 'string' && written) savedPath = written;
      } finally {
        if (!--recording.saving) {
          if (recording.ended) void onDisk(recording, folder => rm(folder, {recursive: true, force: true}));
          else for (const aged of recording.later.splice(0)) void onDisk(recording, () => aged.file ? unlink(aged.file) : Promise.resolve());
        }
      }
      return {path: savedPath, seconds: Math.round(span)};
    },
    async stop(page?: RecordedPage) {
      const found = pageOf(page);
      await end(found.targetId);
      return {recording: false};
    },
    /** Ends every recording and its screencast when the owning REPL session closes. */
    async close() {
      await Promise.all([...recordings.keys()].map(end));
    },
  };
  recorderActive.set(api, targetId => recordings.has(targetId));
  return api;
}
