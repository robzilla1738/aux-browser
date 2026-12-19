// Per-daemon Audio Brain service coordinator: owns the SQLite store, local embedder wiring,
// bridge media-seek helper, post-call Space Memory distillation, and EventBus notifications.
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {memoryManager} from '../memory/index.ts';
import {endpointHostOf, readSpeechConfig} from '../speech/config.ts';
import {detectLocalSttEngines} from '../speech/stt.ts';
import {distillRecordingSummary, saveDistilledSummaryToSpaceMemory} from './distill.ts';
import {semanticJumpSearch} from './search.ts';
import {createAudioBrainStore, type AudioBrainStore} from './store.ts';
import type {AudioBrainSession, AudioBrainSummary} from './types.ts';

export interface AudioBrainService {
  readonly store: AudioBrainStore;
  embedderFor(accountId: number): (texts: string[]) => Promise<Array<{vectorSq8: string; scale: number}>>;
  seekTab(accountId: number, tabId: number, seconds: number, play?: boolean): Promise<{ok: boolean; currentTime?: number; error?: string}>;
  semanticJump(accountId: number, sessionId: string, query: string, options?: {seek?: boolean; play?: boolean; limit?: number}): Promise<{
    matches: Awaited<ReturnType<typeof semanticJumpSearch>>['matches'];
    usedSemantic: boolean;
    seeked: boolean;
    seekError?: string;
  }>;
  distill(accountId: number, sessionId: string, options?: {saveToMemory?: boolean}): Promise<{
    session: AudioBrainSession;
    summary: AudioBrainSummary;
    memorySavedPath: string | null;
  }>;
  emitUpdate(accountId: number, sessionId: string, kind: string, extra?: Record<string, unknown>): void;
  sttBackends(): {
    active: 'apple-on-device' | 'whisper-local' | 'custom-api';
    available: Array<{id: 'apple-on-device' | 'whisper-local' | 'custom-api'; label: string; ready: boolean; detail: string}>;
  };
}

const services = new WeakMap<Daemon, AudioBrainService>();

export function audioBrainService(daemon: Daemon, bindings?: Bindings): AudioBrainService {
  let existing = services.get(daemon);
  if (existing) return existing;

  const store = createAudioBrainStore({
    accountRoot: accountId => daemon.data.paths.accountTaskRoot(accountId),
    syncWrite: work => daemon.boundary.sync(work),
  });
  daemon.boundary.registerProducerStop(() => store.close());

  const embedderFor = (accountId: number) => (texts: string[]) =>
    memoryManager(daemon).forAccount(accountId).embedBatch(texts);

  const emitUpdate = (accountId: number, sessionId: string, kind: string, extra: Record<string, unknown> = {}) => {
    void daemon.bus.emit('audio-brain:updated', {accountId, sessionId, kind, spaceId: store.getSession(accountId, sessionId)?.spaceId, ...extra}).catch(() => undefined);
  };

  async function seekTab(accountId: number, tabId: number, seconds: number, play = true) {
    const profiles = daemon.bridge.listConnectedProfiles(accountId, 'default');
    let lastError = 'No connected browser profile available to seek this tab.';
    for (const profile of profiles) {
      try {
        const res = await daemon.bridge.runCommand(
          {method: 'Aux.audioBrainSeek', params: {tabId, seconds, play}},
          {accountId, profileId: profile.profileId, browserMode: 'default'},
        ) as {ok?: boolean; currentTime?: number; error?: string} | undefined;
        if (res?.ok) return {ok: true, ...(typeof res.currentTime === 'number' ? {currentTime: res.currentTime} : {})};
        if (res?.error) lastError = res.error;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    return {ok: false, error: lastError};
  }

  const distilling = new Set<string>();

  const service: AudioBrainService = {
    store,
    embedderFor,
    seekTab,
    emitUpdate,

    async semanticJump(accountId, sessionId, query, options = {}) {
      const result = await semanticJumpSearch({
        accountId,
        sessionId,
        query,
        limit: options.limit ?? 5,
        store,
        embedder: embedderFor(accountId),
      });
      let seeked = false;
      let seekError: string | undefined;
      if (options.seek && result.matches.length) {
        const session = store.getSession(accountId, sessionId);
        const best = result.matches[0]!;
        const seconds = best.mediaTimeSec ?? best.elapsedMs / 1000;
        if (session?.tabId !== null && session?.tabId !== undefined) {
          const seekRes = await seekTab(accountId, session.tabId, seconds, options.play !== false);
          seeked = seekRes.ok;
          if (!seekRes.ok) seekError = seekRes.error;
        }
      }
      return {...result, seeked, ...(seekError ? {seekError} : {})};
    },

    async distill(accountId, sessionId, options = {}) {
      const key = `${accountId}:${sessionId}`;
      if (distilling.has(key)) {
        const current = store.getSession(accountId, sessionId);
        if (current?.summary) {
          return {session: current, summary: current.summary, memorySavedPath: current.memorySavedPath};
        }
      }
      const detail = store.getSessionDetail(accountId, sessionId);
      if (!detail) throw new Error('Audio Brain recording not found.');

      distilling.add(key);
      store.setStatus(accountId, sessionId, 'distilling');
      emitUpdate(accountId, sessionId, 'distilling');
      try {
        const summary = bindings
          ? await distillRecordingSummary(daemon, bindings, detail)
          : (await import('./distill.ts')).buildExtractiveSummary(detail);

        const shouldSaveMemory = (options.saveToMemory ?? detail.autoDistillMemory)
          && (detail.segments.length > 0 || detail.notesMarkdown.trim().length > 0);
        let memoryInfo: {path: string; savedAt: number; historyId?: string | null} | undefined;
        if (shouldSaveMemory && bindings) {
          try {
            const saved = await saveDistilledSummaryToSpaceMemory(daemon, bindings, detail, summary);
            memoryInfo = {path: saved.memoryPath, savedAt: saved.savedAt, historyId: saved.historyId};
          } catch (error) {
            daemon.logger.warn('[AudioBrain] Failed to persist summary into Space Memory', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const updated = store.setSummary(accountId, sessionId, summary, memoryInfo);
        emitUpdate(accountId, sessionId, 'distilled', {memorySavedPath: updated.memorySavedPath});
        return {session: updated, summary, memorySavedPath: updated.memorySavedPath};
      } catch (error) {
        store.setStatus(accountId, sessionId, 'completed');
        emitUpdate(accountId, sessionId, 'updated');
        throw error;
      } finally {
        distilling.delete(key);
      }
    },

    sttBackends() {
      const localEngines = detectLocalSttEngines(daemon);
      const detectedLocal = localEngines.filter(e => e !== 'macos-native');
      const hasWhisper = detectedLocal.length > 0;
      const sttConfig = readSpeechConfig(daemon).stt;
      const customBaseUrl = sttConfig.custom.baseUrl.trim();
      const hasCustom = Boolean(customBaseUrl);
      const active: 'apple-on-device' | 'whisper-local' | 'custom-api' =
        sttConfig.mode === 'custom' && hasCustom ? 'custom-api'
        : (sttConfig.mode === 'local' || sttConfig.mode === 'local-cli') && hasWhisper ? 'whisper-local'
        : 'apple-on-device';
      return {
        active,
        available: [
          {
            id: 'apple-on-device',
            label: 'Apple On-Device Speech',
            ready: true,
            detail: 'Instant zero-setup streaming directly on macOS',
          },
          {
            id: 'whisper-local',
            label: 'Local Whisper (speech.*)',
            ready: hasWhisper,
            detail: hasWhisper ? `Detected ${detectedLocal.join(', ')}` : 'Download a local Whisper model in Settings › Voice',
          },
          {
            id: 'custom-api',
            label: 'Custom STT Endpoint (speech.*)',
            ready: hasCustom,
            detail: hasCustom
              ? `Configured (${endpointHostOf(customBaseUrl)})`
              : 'Configure a custom transcription endpoint in Settings › Voice',
          },
        ],
      };
    },
  };

  services.set(daemon, service);
  return service;
}
