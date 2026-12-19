import {createInterface} from 'node:readline';
import {z} from 'zod';
import type {ComputerUseProcess} from './bridge.ts';
import type {LiveTarget} from './live-actions.ts';
import {createLiveCoordinator, hasCorrectionPrefix, parseLiveIntent, type LiveAction, type LiveClick, type LiveTaskSnapshot} from './live-intent.ts';
import {preserveSpokenIntent, voiceChannel, voiceEvents, type liveVoice} from './live-voice.ts';
import {cleanTranscriptText} from '../speech/stt.ts';

const targetFields = {
  bundleId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  windowId: z.number().int().positive().optional(),
  appName: z.string().min(1).max(256).optional(),
  windowTitle: z.string().min(1).max(512).optional(),
  selectedText: z.string().min(1).max(1024).optional(),
};

const utterance = z.number().int().positive();
const input = z.discriminatedUnion('event', [
  ...voiceEvents,
  z.object({type: z.literal('live'), event: z.enum(['stop', 'interrupt', 'ready'])}).strict(),
  z.object({type: z.literal('live'), event: z.literal('cursor'), motion: z.enum(['default', 'glide', 'instant'])}).strict(),
  z.object({type: z.literal('live'), event: z.literal('speechStart'), utterance: utterance.optional(), ...targetFields}).strict(),
  z.object({type: z.literal('live'), event: z.literal('speechDiscard'), utterance}).strict(),
  z.object({type: z.literal('live'), event: z.literal('cancelTask'), taskId: z.string().min(1).max(64)}).strict(),
  z.object({type: z.literal('live'), event: z.literal('submit'), utterance: utterance.optional(), text: z.string().min(1), spoken: z.boolean().optional(), ...targetFields}).strict(),
]);

export type LiveState = 'ready' | 'working' | 'done' | 'error';
export type LiveProgress = (text: string) => void;
export interface LiveExecution {
  perform(action: LiveAction, target: LiveTarget, signal: AbortSignal, progress?: LiveProgress): Promise<'done' | 'unresolved'>;
  performBatch?(actions: readonly LiveAction[], target: LiveTarget, signal: AbortSignal, progress?: LiveProgress): Promise<'done' | 'unresolved'>;
  watch?(action: LiveClick, target: LiveTarget, signal: AbortSignal, progress?: LiveProgress): Promise<'done' | 'unresolved'>;
  ask(text: string, target: LiveTarget, signal: AbortSignal, progress: LiveProgress): Promise<string>;
  captureTarget?(target: LiveTarget): Promise<LiveTarget>;
  prefetch?(target: LiveTarget): void;
  setDodge?(dodge: (hide: boolean) => void): void;
  dispose?(): void;
}

type LiveVoice = ReturnType<typeof liveVoice> & {
  prewarm?(): Promise<void> | void;
  cleanSpoken?(text: string): Promise<string> | string;
  cleanSpokenCommand?(text: string): Promise<string> | string;
};

/** Clamps a string to at most `maxBytes` UTF-8 bytes and `maxBytes` UTF-16 code units without splitting surrogate pairs. */
function clampUtf8(value: string, maxBytes: number): string {
  if (value.length <= maxBytes && Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (out.length + ch.length + suffix.length > maxBytes || bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  return out + suffix;
}

/** A dedicated observer pipe. Voice input stays on the authenticated panel pipe, separate from Context Awareness. */
export function openLivePanel(
  child: ComputerUseProcess,
  execute: LiveExecution,
  onClose: () => void,
  cursor?: (mode: 'default' | 'glide' | 'instant') => void,
  voice?: LiveVoice,
) {
  const opened = Promise.withResolvers<void>();
  const reader = createInterface({input: child.stdout});
  let closed = false, visible = false, dodged = false;
  // Start browser selection capture alongside recognition. Keep the result
  // with the utterance even when speech from another window finishes first.
  const captures = new Map<number, {
    target: Promise<LiveTarget | undefined>;
    submitted?: boolean;
    supersededBy?: LiveTarget;
    watchStopped?: boolean;
  }>();
  let generation = 0;
  let microphoneGeneration = 0;
  let typedWatchGeneration = 0;
  let submissions = Promise.resolve();
  let lastTasksJson = '[]';

  const send = (payload: object) => {
    if (!closed) child.stdin.write(JSON.stringify(payload) + '\n');
  };
  const speech = voice && voiceChannel(voice, reply => send(reply));
  const write = (state: LiveState, text: string) => {
    send({command: 'live', state, text: clampUtf8(text, 4096)});
  };
  const writeTasks = (tasks: LiveTaskSnapshot[]) => {
    const normalized = tasks.slice(0, 16).map(task => ({
      id: clampUtf8(task.id, 64),
      label: clampUtf8(task.label, 160),
      state: task.state,
      text: clampUtf8(task.text, 4096),
    }));
    const serialized = JSON.stringify(normalized);
    if (serialized === lastTasksJson) return;
    lastTasksJson = serialized;
    send({command: 'liveTasks', tasks: normalized});
  };
  const dodge = (hide: boolean) => {
    if (closed || hide === dodged) return;
    dodged = hide;
    send({command: 'liveDodge', hide});
  };

  const controller = createLiveCoordinator({
    perform: (action, target, signal, progress) => execute.perform(action, target, signal, progress),
    ...(execute.performBatch ? {performBatch: (actions, target, signal, progress) => execute.performBatch!(actions, target, signal, progress)} : {}),
    ...(execute.watch ? {watch: (action, target, signal, progress) => execute.watch!(action, target, signal, progress)} : {}),
    ask: (text, target, signal, progress) => execute.ask(text, target, signal, progress),
    stop: () => close(),
    onTasksChange: writeTasks,
    onStatus: write,
  });

  async function cleanSpoken(rawText: string): Promise<string> {
    const cleaned = voice?.cleanSpoken
      ? await voice.cleanSpoken(rawText)
      : voice?.cleanSpokenCommand
        ? await voice.cleanSpokenCommand(rawText)
        : (await cleanTranscriptText(rawText)).text;
    return preserveSpokenIntent(rawText, cleaned);
  }

  function close(error?: Error) {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    captures.clear();
    speech?.cancel();
    controller.stop();
    execute.dispose?.();
    reader.close();
    if (!visible) opened.reject(error ?? new Error('Slipstream by Aux closed before it was ready.'));
    child.auxClose();
    onClose();
  }

  const timeout = setTimeout(() => close(new Error('Slipstream did not open.')), 10_000);
  child.on('error', close);
  child.stdin.on('error', close);
  child.once('close', () => close());
  child.stderr.resume();
  reader.on('close', () => close());
  reader.on('line', line => {
    if (closed) return;
    let data: unknown;
    try { data = JSON.parse(line); } catch { return close(new Error('Invalid Live event.')); }
    if (typeof data !== 'object' || !data || !('type' in data)) return;
    if (data.type === 'protocol-error') return close(new Error('This helper does not support Slipstream by Aux.'));
    if (data.type !== 'live') return;
    const parsed = input.safeParse(data);
    if (!parsed.success) return close(new Error('Invalid Live event.'));
    const event = parsed.data;
    if (event.event === 'stop') return close();
    if (event.event === 'ready') {
      visible = true;
      clearTimeout(timeout);
      return opened.resolve();
    }
    if (!visible) return;
    if (event.event === 'cursor') return cursor?.(event.motion);
    if (event.event === 'voice' || event.event === 'transcribe' || event.event === 'mute' || event.event === 'cancelTranscription') {
      if (!speech) return close(new Error('Voice unavailable.'));
      if (event.event !== 'transcribe') {
        captures.clear();
        microphoneGeneration++;
      }
      return void speech.receive(event);
    }
    if (event.event === 'speechDiscard') {
      captures.delete(event.utterance);
      return;
    }
    if (event.event === 'speechStart') {
      const {event: _event, type: _type, utterance, ...speechTarget} = event;
      if (utterance === undefined) return execute.prefetch?.(speechTarget);
      const target = Promise.resolve(execute.captureTarget?.(speechTarget) ?? speechTarget).catch(() => undefined);
      captures.set(utterance, {target});
      void target.then(origin => {
        if (origin && !closed && captures.has(utterance)) execute.prefetch?.(origin);
      });
      return;
    }
    if (event.event === 'cancelTask') {
      controller.cancelTask(event.taskId);
      return;
    }
    if (event.event === 'interrupt') {
      generation++;
      captures.clear();
      controller.interrupt();
      return write('ready', 'Paused');
    }
    if (event.event !== 'submit') return;
    const {text, spoken, utterance, event: _event, type: _type, ...nextTarget} = event;
    const capture = utterance === undefined ? undefined : captures.get(utterance);
    if (utterance !== undefined) {
      if (!capture || capture.submitted) return; // Cancelled, expired or already delivered.
      capture.submitted = true;
    }
    const intent = parseLiveIntent(text);
    if (intent.kind === 'interrupt' || intent.kind === 'stop' || intent.kind === 'stopWatch') {
      if (utterance !== undefined) captures.delete(utterance);
      if (intent.kind === 'stopWatch') typedWatchGeneration++;
      else generation++;
      for (const [id, pending] of captures) {
        if (utterance !== undefined && id > utterance) continue;
        if (intent.kind === 'stopWatch') pending.watchStopped = true;
        else captures.delete(id);
      }
      void controller.submit(text, nextTarget).catch(() => {});
      return;
    }
    // Only order the hand-off, never wait for an unrelated model turn or watch.
    const current = generation, microphone = microphoneGeneration, typedWatch = typedWatchGeneration;
    const submit = Promise.all([
      spoken ? cleanSpoken(text) : text,
      capture ? capture.target : execute.captureTarget?.(nextTarget) ?? nextTarget,
      submissions,
    ]);
    submissions = submit.then(([cleaned, origin]) => {
      if (closed || current !== generation || (capture && microphone !== microphoneGeneration)) return;
      if (!cleaned) return controller.resumeStatus('Ask Aux');
      if (!origin) return write('error', 'Could not read the selected window. Try again.');
      const target: LiveTarget = {...origin, ...nextTarget};
      const parsed = parseLiveIntent(cleaned);
      const corrected = capture?.supersededBy;
      // Speech has an onset sequence. Typed watches can still be waiting for
      // the selected tab when Stop watching bypasses the submission queue.
      const watchStopped = capture ? capture.watchStopped : typedWatch !== typedWatchGeneration;
      if ((watchStopped && parsed.kind === 'watch') || (corrected && corrected.pid === target.pid
          && corrected.bundleId === target.bundleId && corrected.windowId === target.windowId
          && corrected.browserTab?.id === target.browserTab?.id)) {
        controller.resumeStatus('Ask Aux');
        return;
      }
      // A later correction may have crossed the native reorder window. An
      // older transcript on that same surface must not replay over it.
      if (parsed.isCorrection || intent.isCorrection) {
        for (const [id, pending] of captures) {
          if (utterance === undefined || id < utterance) pending.supersededBy = target;
        }
      }
      void controller.submit(cleaned, target, {forceCorrection: Boolean(spoken && hasCorrectionPrefix(text))}).catch(() => {});
    }).catch(() => {
      if (!closed && current === generation) write('error', 'Could not read the selected window. Try again.');
    }).finally(() => {
      if (utterance !== undefined) captures.delete(utterance);
    });
  });
  write('ready', 'Ask Aux');
  return {ready: opened.promise, close, dodge};
}
