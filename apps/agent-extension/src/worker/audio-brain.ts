// Background worker coordinator for Aux Silent Audio Brain.
// Bridges native Chromium tab-audio/mic/calendar events -> Daemon `audioBrain.*` -> Side Panel live UI,
// reads `<video>`/`<audio>` currentTime on demand, and handles `Aux.audioBrainSeek` media seeking.
import type {MediaPlaybackState, MediaSeekReply} from '../content/audio-brain.ts';

export interface NativeMeetingHint {
  tabId: number;
  url: string;
  service?: 'google-meet' | 'teams' | 'zoom' | 'slack-huddle' | 'webex' | 'other';
  calendarEvent?: {
    uid: string;
    seriesId?: string;
    title: string;
    startMs: number;
    endMs: number;
    attendees?: string[];
    joinUrl?: string;
  };
  suggestedTitle?: string;
  kind?: 'meeting' | 'video' | 'podcast' | 'livestream' | 'audio';
  dismissed?: boolean;
}

export interface NativeAudioBrainEvent {
  kind: 'started' | 'segment' | 'level' | 'pcm-chunk' | 'paused' | 'resumed' | 'mic-changed' | 'stopped' | 'meeting-nudge' | 'ui-action';
  tabId: number;
  url?: string;
  title?: string;
  language?: string;
  micEnabled?: boolean;
  paused?: boolean;
  startedAtMs?: number;
  source?: 'tab' | 'mic';
  text?: string;
  isFinal?: boolean;
  elapsedMs?: number;
  durationMs?: number;
  wavBase64?: string;
  tabLevel?: number;
  micLevel?: number;
  reason?: 'user' | 'tab-closed' | 'navigated' | 'error';
  error?: string;
  action?: 'toggle' | 'start' | 'stop' | 'open-panel' | 'ask-aux' | 'mark-moment';
  hint?: NativeMeetingHint;
  meetingHint?: NativeMeetingHint;
}

export interface NativeAudioBrainApi {
  startAudioBrain?(options: {tabId?: number; openPanel?: boolean; includeMic?: boolean; language?: string; sttMode?: 'apple' | 'pcm-bridge'}): Promise<{success?: boolean; error?: string; tabId?: number}>;
  stopAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
  pauseAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
  resumeAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
  setAudioBrainMic?(options: {tabId?: number; enabled: boolean}): Promise<{success?: boolean; enabled?: boolean; error?: string}>;
  getAudioBrainStatus?(options?: {tabId?: number}): Promise<{success?: boolean; sessions?: unknown[]; speechAuthorized?: string; micAuthorized?: string; onDeviceSupported?: boolean}>;
  getAudioBrainMeetingHint?(options?: {tabId?: number}): Promise<{success?: boolean; hint?: NativeMeetingHint | null}>;
  dismissAudioBrainNudge?(options?: {tabId?: number}): Promise<{success?: boolean}>;
  syncAudioBrainUiState?(state: {tabId: number; status: string; elapsedMs?: number; micEnabled?: boolean; segmentCount?: number; title?: string}): Promise<{success?: boolean}>;
}

export interface AudioBrainPanelIntent {
  spaceId?: string;
  mode: 'live' | 'library' | 'ask-aux';
  sessionId?: string;
  tabId?: number;
  at: number;
}

export interface AudioBrainWorkerDeps {
  forTab?(tabId: number): Promise<Pick<import('../platform/daemon.ts').Daemon, 'binding' | 'mutate'>>;
  accountId(): Promise<number>;
  query(path: string, input: object): Promise<unknown>;
  mutate(path: string, input: object): Promise<unknown>;
  native: NativeAudioBrainApi;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  getTab(tabId: number): Promise<{id?: number; windowId?: number; url?: string; pendingUrl?: string; discarded?: boolean; title?: string; audible?: boolean} | undefined>;
  spaceForTab(tabId: number): Promise<{spaceId: string | null; spaceName: string}>;
  openSidePanel(windowId: number): Promise<void>;
  broadcastToPanels(message: object): void;
  warn(message: string, detail?: unknown): void;
}

interface ActiveTabSession {
  // A recording can outlive its source tab. Finish it in its original Space.
  mutate: AudioBrainWorkerDeps['mutate'];
  spaceId: string | null;
  sessionId: string;
  tabId: number;
  title: string;
  status: 'recording' | 'paused';
  micEnabled: boolean;
  sttBackend: 'apple-on-device' | 'whisper-local' | 'custom-api';
  language?: string | undefined;
  segmentCount: number;
  startedAt: number;
  lastPartialSentAt: number;
  lastErrorNotifiedAt: number;
  cachedMedia?: {state: MediaPlaybackState; at: number};
}

const PARTIAL_THROTTLE_MS = 180;
const MEDIA_CACHE_MS = 900;
const ERROR_NOTIFY_THROTTLE_MS = 10_000;

interface SpeechStatusSnapshot {
  hasLocalStt?: boolean;
  detectedCliStt?: string | null;
  runtime?: {installed?: boolean};
  catalog?: {stt?: Array<{id: string; installed?: boolean}>};
  config?: {
    stt?: {
      mode?: string;
      modelId?: string;
      language?: string;
      custom?: {baseUrl?: string; language?: string};
    };
  };
}

export function classifyUrlKind(url: string): {
  kind: 'meeting' | 'video' | 'podcast' | 'livestream' | 'audio';
  meetingService: 'google-meet' | 'teams' | 'zoom' | 'slack-huddle' | 'webex' | null;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {kind: 'audio', meetingService: null};
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const p = parsed.pathname.toLowerCase();
  if (host === 'meet.google.com') return {kind: 'meeting', meetingService: 'google-meet'};
  if (host === 'teams.microsoft.com' || host === 'teams.live.com') return {kind: 'meeting', meetingService: 'teams'};
  if (host === 'zoom.us' || host.endsWith('.zoom.us')) return {kind: 'meeting', meetingService: 'zoom'};
  if (host === 'app.slack.com' && p.includes('/huddle')) return {kind: 'meeting', meetingService: 'slack-huddle'};
  if (host.endsWith('.webex.com') || host === 'webex.com') return {kind: 'meeting', meetingService: 'webex'};
  if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) return {kind: 'livestream', meetingService: null};
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be' || host === 'loom.com' || host === 'vimeo.com') {
    return {kind: 'video', meetingService: null};
  }
  if (host === 'open.spotify.com' || host === 'podcasts.apple.com' || host === 'pocketcasts.com' || host === 'overcast.fm') {
    return {kind: 'podcast', meetingService: null};
  }
  return {kind: 'audio', meetingService: null};
}

export function createAudioBrainWorker(deps: AudioBrainWorkerDeps) {
  const byTab = new Map<number, ActiveTabSession>();
  const starting = new Map<number, Promise<ActiveTabSession | null>>();
  let pendingIntent: AudioBrainPanelIntent | null = null;

  async function readMediaState(tabId: number, active?: ActiveTabSession): Promise<MediaPlaybackState | null> {
    const now = Date.now();
    if (active?.cachedMedia && now - active.cachedMedia.at < MEDIA_CACHE_MS) {
      return active.cachedMedia.state;
    }
    const raw = await deps.sendToTab(tabId, {type: 'audio-brain:media-state'}).catch(() => undefined) as Partial<MediaPlaybackState> | undefined;
    if (!raw || typeof raw.hasMedia !== 'boolean') return null;
    const state: MediaPlaybackState = {
      hasMedia: raw.hasMedia,
      currentTime: typeof raw.currentTime === 'number' ? raw.currentTime : null,
      duration: typeof raw.duration === 'number' ? raw.duration : null,
      paused: raw.paused === true,
      isLive: raw.isLive === true,
      title: typeof raw.title === 'string' ? raw.title : '',
    };
    if (active) active.cachedMedia = {state, at: now};
    return state;
  }

  function syncPill(active: ActiveTabSession, elapsedMs = Math.max(0, Date.now() - active.startedAt)) {
    void deps.native.syncAudioBrainUiState?.({
      tabId: active.tabId,
      status: active.status,
      elapsedMs,
      micEnabled: active.micEnabled,
      segmentCount: active.segmentCount,
      title: active.title,
    }).catch(() => undefined);
  }

  async function resolveConfiguredSpeech(accountId: number): Promise<{
    sttBackend: 'apple-on-device' | 'whisper-local' | 'custom-api';
    language?: string;
  }> {
    try {
      const raw = await deps.query('speech.status', {accountId}) as SpeechStatusSnapshot | undefined;
      const stt = raw?.config?.stt;
      if (!stt?.mode) return {sttBackend: 'apple-on-device'};
      const baseLang = stt.language?.trim() || undefined;
      if (stt.mode === 'custom' && stt.custom?.baseUrl?.trim()) {
        const customLang = stt.custom.language?.trim() || baseLang;
        return {sttBackend: 'custom-api', ...(customLang ? {language: customLang} : {})};
      }
      if (stt.mode === 'local' || stt.mode === 'local-cli') {
        const hasLocal = Boolean(
          raw?.hasLocalStt
          || (raw?.runtime?.installed && raw?.catalog?.stt?.some(m => m.id === stt.modelId && m.installed))
          || raw?.detectedCliStt,
        );
        if (hasLocal) return {sttBackend: 'whisper-local', ...(baseLang ? {language: baseLang} : {})};
      }
      return {sttBackend: 'apple-on-device', ...(baseLang ? {language: baseLang} : {})};
    } catch {
      return {sttBackend: 'apple-on-device'};
    }
  }

  async function ensureDaemonSession(
    tabId: number,
    options: {
      url?: string;
      title?: string;
      micEnabled?: boolean;
      sttBackend?: 'apple-on-device' | 'whisper-local' | 'custom-api';
      language?: string;
      startedAt?: number;
      meetingHint?: NativeMeetingHint | null;
    } = {},
  ): Promise<ActiveTabSession | null> {
    const existing = byTab.get(tabId);
    if (existing) return existing;
    const inFlight = starting.get(tabId);
    if (inFlight) return inFlight;

    const work = (async (): Promise<ActiveTabSession | null> => {
      try {
        const [accountId, tab, space, hintRes] = await Promise.all([
          deps.accountId(),
          deps.getTab(tabId).catch(() => undefined),
          deps.spaceForTab(tabId).catch(() => ({spaceId: null, spaceName: ''})),
          options.meetingHint !== undefined
            ? Promise.resolve({hint: options.meetingHint})
            : deps.native.getAudioBrainMeetingHint?.({tabId}).catch(() => ({hint: null})) ?? Promise.resolve({hint: null}),
        ]);
        const url = options.url || tab?.url || '';
        const pageTitle = options.title || tab?.title || '';
        const hint = hintRes?.hint ?? null;
        const classified = classifyUrlKind(url);
        const kind = hint?.kind ?? classified.kind;
        const meetingService = hint?.service ?? classified.meetingService;
        const cal = hint?.calendarEvent;
        const title = (cal?.title || hint?.suggestedTitle || pageTitle || url || 'Untitled recording').trim();
        let sttBackend = options.sttBackend;
        let language = options.language;
        if (!sttBackend || !language) {
          const configured = await resolveConfiguredSpeech(accountId);
          sttBackend ??= configured.sttBackend;
          language ??= configured.language;
        }

        const client = await deps.forTab?.(tabId);
        const owner = (await client?.binding())?.chatSpace;
        if (owner && owner.spaceId !== space.spaceId) throw new Error('The recording tab changed Spaces.');
        const mutate = client?.mutate ?? deps.mutate;
        const created = await mutate('audioBrain.startSession', {
          accountId,
          spaceId: space.spaceId,
          spaceName: space.spaceName,
          tabId,
          url,
          pageTitle,
          title,
          kind,
          meetingService,
          calendarEventUid: cal?.uid ?? null,
          calendarSeriesId: cal?.seriesId ?? null,
          calendarTitle: cal?.title ?? null,
          attendees: cal?.attendees ?? [],
          micEnabled: options.micEnabled === true,
          autoDistillMemory: true,
          sttBackend,
          startedAt: options.startedAt ?? Date.now(),
        }) as {session: {id: string; title: string; startedAt: number}};

        const active: ActiveTabSession = {
          mutate,
          spaceId: space.spaceId,
          sessionId: created.session.id,
          tabId,
          title: created.session.title,
          status: 'recording',
          micEnabled: options.micEnabled === true,
          sttBackend,
          ...(language ? {language} : {}),
          segmentCount: 0,
          startedAt: created.session.startedAt,
          lastPartialSentAt: 0,
          lastErrorNotifiedAt: 0,
        };
        byTab.set(tabId, active);
        syncPill(active, 0);
        deps.broadcastToPanels({type: 'audio-brain:state', tabId, spaceId: active.spaceId, sessionId: active.sessionId, status: 'recording'});
        return active;
      } catch (error) {
        deps.warn('Audio Brain could not start daemon session', error);
        return null;
      } finally {
        starting.delete(tabId);
      }
    })();

    starting.set(tabId, work);
    return work;
  }

  async function openPanelWithIntent(tabId: number | undefined, intent: AudioBrainPanelIntent) {
    const spaceId = tabId === undefined ? undefined : byTab.get(tabId)?.spaceId ?? (await deps.spaceForTab(tabId))?.spaceId;
    if (spaceId) intent = {...intent, spaceId};
    pendingIntent = intent;
    if (tabId !== undefined) {
      const tab = await deps.getTab(tabId).catch(() => undefined);
      if (tab?.windowId !== undefined) {
        await deps.openSidePanel(tab.windowId).catch(() => undefined);
      }
    }
    deps.broadcastToPanels({type: 'audio-brain:intent', intent, spaceId, tabId});
  }

  return {
    async startForTab(options: {
      tabId: number;
      source?: {url: string; windowId: number};
      includeMic?: boolean;
      language?: string;
      sttBackend?: 'apple-on-device' | 'whisper-local' | 'custom-api';
      openPanel?: boolean;
    }): Promise<{ok: boolean; sessionId?: string; micDenied?: boolean; error?: string}> {
      if (options.source) {
        const live = byTab.get(options.tabId);
        if (live) return {ok: true, sessionId: live.sessionId};
        if (!deps.native.startAudioBrain) return {ok: false};
      }
      let sttBackend = options.sttBackend;
      let language = options.language;
      if (!sttBackend || !language) {
        const accountId = await deps.accountId();
        const configured = await resolveConfiguredSpeech(accountId);
        sttBackend ??= configured.sttBackend;
        language ??= configured.language;
      }
      const sttMode = sttBackend === 'apple-on-device' ? 'apple' : 'pcm-bridge';
      let effectiveMic = options.includeMic === true;
      let effectiveTabId = options.tabId;
      let micDenied = false;
      if (deps.native.startAudioBrain) {
        const invokeStart = async (tabId: number | undefined, includeMic: boolean) => {
          try {
            // An explicit page selection belongs to this window and URL, including on a mic retry.
            if (options.source) {
              const tab = await deps.getTab(options.tabId).catch(() => undefined);
              if (!tab || tab.windowId !== options.source.windowId || tab.url !== options.source.url ||
                  tab.discarded || (tab.pendingUrl && tab.pendingUrl !== tab.url)) {
                return {success: false, error: 'The selected tab changed. Choose a tab again.'};
              }
            }
            return await deps.native.startAudioBrain!({
              ...(options.openPanel === false ? {openPanel: false} : {}),
              ...(tabId !== undefined ? {tabId} : {}),
              includeMic,
              ...(language ? {language} : {}),
              sttMode,
            });
          } catch (error) {
            return {success: false, error: error instanceof Error ? error.message : String(error)};
          }
        };
        let res = await invokeStart(effectiveTabId, effectiveMic);
        // If the requested tabId wasn't eligible/resolved yet on first click, let native ResolveTargetTab pick the active tab.
        if (!options.source && res?.success === false && /No eligible tab/i.test(res.error ?? '')) {
          res = await invokeStart(undefined, effectiveMic);
        }
        // If user opted into mic at start but macOS mic permission is off, fall back cleanly to Call-only
        // so recording is never blocked (Pass 2 #7).
        if (res?.success === false && effectiveMic && /mic/i.test(res.error ?? '')) {
          micDenied = true;
          effectiveMic = false;
          res = await invokeStart(effectiveTabId, false);
        }
        if (res?.success === false) {
          return {ok: false, error: res.error || 'Could not start on-device audio capture.'};
        }
        if (typeof res?.tabId === 'number') {
          effectiveTabId = res.tabId;
        }
      }
      let active = await ensureDaemonSession(effectiveTabId, {
        micEnabled: effectiveMic,
        sttBackend,
        ...(language ? {language} : {}),
      });
      if (!active) {
        await new Promise(resolve => setTimeout(resolve, 200));
        active = await ensureDaemonSession(effectiveTabId, {
          micEnabled: effectiveMic,
          sttBackend,
          ...(language ? {language} : {}),
        });
      }
      if (!active) {
        if (deps.native.stopAudioBrain) {
          await deps.native.stopAudioBrain({tabId: effectiveTabId}).catch(() => undefined);
        }
        return {ok: false, error: 'Could not initialize Audio Brain session.'};
      }
      if (options.openPanel !== false) {
        await openPanelWithIntent(effectiveTabId, {mode: 'live', sessionId: active.sessionId, tabId: effectiveTabId, at: Date.now()});
      }
      return {ok: true, sessionId: active.sessionId, ...(micDenied ? {micDenied: true} : {})};
    },

    async stopForTab(tabId: number, reason: 'user' | 'tab-closed' | 'navigated' | 'error' = 'user', errorMessage?: string): Promise<{ok: boolean; sessionId?: string}> {
      if (reason === 'user' && deps.native.stopAudioBrain) {
        await deps.native.stopAudioBrain({tabId}).catch(() => undefined);
      }
      const active = byTab.get(tabId);
      if (!active) return {ok: true};
      byTab.delete(tabId);
      const durationMs = Math.max(0, Date.now() - active.startedAt);
      const accountId = await deps.accountId();
      await active.mutate('audioBrain.stopSession', {
        accountId,
        sessionId: active.sessionId,
        durationMs,
        reason,
        ...(errorMessage ? {errorMessage} : {}),
      }).catch(err => deps.warn('Audio Brain stop failed', err));
      void deps.native.syncAudioBrainUiState?.({tabId, status: 'idle'}).catch(() => undefined);
      deps.broadcastToPanels({type: 'audio-brain:state', tabId, spaceId: active.spaceId, sessionId: active.sessionId, status: 'completed', reason});
      return {ok: true, sessionId: active.sessionId};
    },

    async pauseForTab(tabId: number): Promise<{ok: boolean}> {
      const active = byTab.get(tabId);
      if (!active) return {ok: false};
      await deps.native.pauseAudioBrain?.({tabId}).catch(() => undefined);
      active.status = 'paused';
      const accountId = await deps.accountId();
      await active.mutate('audioBrain.pauseSession', {accountId, sessionId: active.sessionId}).catch(() => undefined);
      syncPill(active);
      deps.broadcastToPanels({type: 'audio-brain:state', tabId, spaceId: active.spaceId, sessionId: active.sessionId, status: 'paused'});
      return {ok: true};
    },

    async resumeForTab(tabId: number): Promise<{ok: boolean}> {
      const active = byTab.get(tabId);
      if (!active) return {ok: false};
      await deps.native.resumeAudioBrain?.({tabId}).catch(() => undefined);
      active.status = 'recording';
      const accountId = await deps.accountId();
      await active.mutate('audioBrain.resumeSession', {accountId, sessionId: active.sessionId}).catch(() => undefined);
      syncPill(active);
      deps.broadcastToPanels({type: 'audio-brain:state', tabId, spaceId: active.spaceId, sessionId: active.sessionId, status: 'recording'});
      return {ok: true};
    },

    async setMicForTab(tabId: number, enabled: boolean): Promise<{ok: boolean; enabled: boolean; error?: string}> {
      const active = byTab.get(tabId);
      if (deps.native.setAudioBrainMic) {
        const res = await deps.native.setAudioBrainMic({tabId, enabled});
        if (res?.success === false) {
          return {ok: false, enabled: active?.micEnabled ?? false, error: res.error || 'Microphone permission is off in System Settings.'};
        }
      }
      if (active) {
        active.micEnabled = enabled;
        const accountId = await deps.accountId();
        await active.mutate('audioBrain.updateSession', {accountId, sessionId: active.sessionId, micEnabled: enabled}).catch(() => undefined);
        syncPill(active);
        deps.broadcastToPanels({type: 'audio-brain:mic', tabId, spaceId: active.spaceId, sessionId: active.sessionId, micEnabled: enabled});
      }
      return {ok: true, enabled};
    },

    async markMomentForTab(tabId: number, label?: string): Promise<{ok: boolean; bookmark?: unknown}> {
      const active = byTab.get(tabId);
      if (!active) return {ok: false};
      const [accountId, media] = await Promise.all([deps.accountId(), readMediaState(tabId, active)]);
      const elapsedMs = Math.max(0, Date.now() - active.startedAt);
      const res = await active.mutate('audioBrain.addBookmark', {
        accountId,
        sessionId: active.sessionId,
        elapsedMs,
        mediaTimeSec: media?.currentTime ?? null,
        ...(label?.trim() ? {label: label.trim()} : {}),
      }) as {bookmark?: unknown};
      deps.broadcastToPanels({type: 'audio-brain:bookmark', tabId, spaceId: active.spaceId, sessionId: active.sessionId, bookmark: res.bookmark});
      return {ok: true, bookmark: res.bookmark};
    },

    async seekTab(tabId: number, seconds: number, play = true): Promise<MediaSeekReply> {
      const reply = await deps.sendToTab(tabId, {type: 'audio-brain:seek', seconds, play}).catch(err => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })) as MediaSeekReply | undefined;
      return reply && typeof reply.ok === 'boolean' ? reply : {ok: false, error: 'Tab could not be reached for seeking.'};
    },

    async getTabContext(tabId: number) {
      const recording = byTab.get(tabId);
      const [space, hintRes, statusRes, media] = await Promise.all([
        deps.spaceForTab(tabId).catch(() => ({spaceId: null, spaceName: ''})),
        deps.native.getAudioBrainMeetingHint?.({tabId}).catch(() => ({hint: null})) ?? Promise.resolve({hint: null}),
        deps.native.getAudioBrainStatus?.({tabId}).catch(() => null) ?? Promise.resolve(null),
        readMediaState(tabId, recording),
      ]);
      const active = recording?.spaceId === space.spaceId ? recording : undefined;
      return {
        tabId,
        spaceId: space.spaceId,
        spaceName: space.spaceName,
        activeSessionId: active?.sessionId ?? null,
        status: active?.status ?? 'idle',
        micEnabled: active?.micEnabled ?? false,
        meetingHint: hintRes?.hint ?? null,
        media,
        nativeCapabilities: statusRes ? {
          speechAuthorized: statusRes.speechAuthorized ?? 'unknown',
          micAuthorized: statusRes.micAuthorized ?? 'unknown',
          onDeviceSupported: statusRes.onDeviceSupported !== false,
        } : null,
      };
    },

    takeIntent(spaceId?: string): AudioBrainPanelIntent | null {
      if (spaceId && pendingIntent?.spaceId !== spaceId) return null;
      const current = pendingIntent;
      pendingIntent = null;
      return current;
    },

    async handleNativeEvent(raw: unknown): Promise<void> {
      const event = raw as Partial<NativeAudioBrainEvent> | null;
      if (!event || typeof event.kind !== 'string' || typeof event.tabId !== 'number') return;
      const {tabId} = event;

      switch (event.kind) {
        case 'started': {
          await ensureDaemonSession(tabId, {
            ...(event.url !== undefined ? {url: event.url} : {}),
            ...(event.title !== undefined ? {title: event.title} : {}),
            micEnabled: event.micEnabled === true,
            ...(typeof event.startedAtMs === 'number' ? {startedAt: event.startedAtMs} : {}),
            ...(event.meetingHint !== undefined ? {meetingHint: event.meetingHint} : {}),
          });
          return;
        }
        case 'segment': {
          const active = byTab.get(tabId) ?? await ensureDaemonSession(tabId);
          if (!active || typeof event.text !== 'string' || !event.text.trim()) return;
          const source = event.source === 'mic' ? 'mic' : 'tab';
          const elapsedMs = typeof event.elapsedMs === 'number' ? event.elapsedMs : Math.max(0, Date.now() - active.startedAt);
          const media = await readMediaState(tabId, active);
          const accountId = await deps.accountId();

          if (event.isFinal) {
            const res = await active.mutate('audioBrain.appendSegment', {
              accountId,
              sessionId: active.sessionId,
              source,
              text: event.text,
              elapsedMs,
              mediaTimeSec: media?.currentTime ?? null,
              mediaDurationSec: media?.duration ?? null,
            }) as {segment?: unknown};
            if (res?.segment) {
              active.segmentCount += 1;
              syncPill(active, elapsedMs);
              deps.broadcastToPanels({type: 'audio-brain:segment', tabId, spaceId: active.spaceId, sessionId: active.sessionId, segment: res.segment});
            }
          } else {
            const now = Date.now();
            if (now - active.lastPartialSentAt < PARTIAL_THROTTLE_MS) return;
            active.lastPartialSentAt = now;
            await active.mutate('audioBrain.updatePartial', {
              accountId,
              sessionId: active.sessionId,
              source,
              text: event.text,
              elapsedMs,
              mediaTimeSec: media?.currentTime ?? null,
            }).catch(() => undefined);
            deps.broadcastToPanels({
              type: 'audio-brain:partial', spaceId: active.spaceId,
              tabId,
              sessionId: active.sessionId,
              source,
              text: event.text,
              elapsedMs,
              mediaTimeSec: media?.currentTime ?? null,
            });
          }
          return;
        }
        case 'pcm-chunk': {
          const active = byTab.get(tabId);
          if (!active || !event.wavBase64) return;
          const source = event.source === 'mic' ? 'mic' : 'tab';
          const elapsedMs = typeof event.elapsedMs === 'number' ? event.elapsedMs : Math.max(0, Date.now() - active.startedAt);
          const [accountId, media] = await Promise.all([deps.accountId(), readMediaState(tabId, active)]);
          let transcribed: {text?: string} | null = null;
          try {
            transcribed = await deps.mutate('speech.transcribe', {
              accountId,
              audioBase64: event.wavBase64,
              ...(active.sttBackend === 'custom-api' ? {engine: 'custom'} : {}),
              ...(active.language ? {language: active.language} : {}),
              trimSilence: true,
            }) as {text?: string} | null;
          } catch (error) {
            deps.warn('Audio Brain transcription chunk failed', error);
            const now = Date.now();
            if (now - active.lastErrorNotifiedAt >= ERROR_NOTIFY_THROTTLE_MS) {
              active.lastErrorNotifiedAt = now;
              const message = error instanceof Error && error.message
                ? error.message
                : 'Audio Brain transcription failed. Check Settings › Voice.';
              deps.broadcastToPanels({type: 'audio-brain:error', tabId, spaceId: active.spaceId, sessionId: active.sessionId, message});
            }
            return;
          }
          if (transcribed?.text?.trim()) {
            const res = await active.mutate('audioBrain.appendSegment', {
              accountId,
              sessionId: active.sessionId,
              source,
              text: transcribed.text.trim(),
              elapsedMs,
              mediaTimeSec: media?.currentTime ?? null,
              mediaDurationSec: media?.duration ?? null,
            }) as {segment?: unknown};
            if (res?.segment) {
              active.segmentCount += 1;
              syncPill(active, elapsedMs);
              deps.broadcastToPanels({type: 'audio-brain:segment', tabId, spaceId: active.spaceId, sessionId: active.sessionId, segment: res.segment});
            }
          }
          return;
        }
        case 'level': {
          const active = byTab.get(tabId);
          if (!active) return;
          deps.broadcastToPanels({
            type: 'audio-brain:level', spaceId: active.spaceId,
            tabId,
            sessionId: active.sessionId,
            tabLevel: Number(event.tabLevel) || 0,
            micLevel: Number(event.micLevel) || 0,
          });
          return;
        }
        case 'paused':
          await this.pauseForTab(tabId);
          return;
        case 'resumed':
          await this.resumeForTab(tabId);
          return;
        case 'mic-changed': {
          const active = byTab.get(tabId);
          if (active && typeof event.micEnabled === 'boolean') {
            active.micEnabled = event.micEnabled;
            syncPill(active);
            deps.broadcastToPanels({type: 'audio-brain:mic', tabId, spaceId: active.spaceId, sessionId: active.sessionId, micEnabled: event.micEnabled});
          }
          return;
        }
        case 'stopped':
          await this.stopForTab(tabId, event.reason ?? 'user', event.error);
          return;
        case 'meeting-nudge':
          deps.broadcastToPanels({type: 'audio-brain:meeting-nudge', tabId, hint: event.hint ?? null});
          return;
        case 'ui-action': {
          const action = event.action;
          const active = byTab.get(tabId);
          if (action === 'start') {
            await this.startForTab({tabId, includeMic: false, openPanel: true});
          } else if (action === 'toggle') {
            if (active) {
              await openPanelWithIntent(tabId, {mode: 'live', sessionId: active.sessionId, tabId, at: Date.now()});
            } else {
              await this.startForTab({tabId, includeMic: false, openPanel: true});
            }
          } else if (action === 'stop') {
            await this.stopForTab(tabId, 'user');
          } else if (action === 'open-panel') {
            await openPanelWithIntent(tabId, {
              mode: active ? 'live' : 'library',
              ...(active ? {sessionId: active.sessionId} : {}),
              tabId,
              at: Date.now(),
            });
          } else if (action === 'ask-aux') {
            await openPanelWithIntent(tabId, {
              mode: 'ask-aux',
              ...(active ? {sessionId: active.sessionId} : {}),
              tabId,
              at: Date.now(),
            });
          } else if (action === 'mark-moment') {
            await this.markMomentForTab(tabId);
          }
          return;
        }
      }
    },

    tabClosed(tabId: number): void {
      if (byTab.has(tabId)) {
        void this.stopForTab(tabId, 'tab-closed');
      }
    },

    activeSessionForTab(tabId: number): ActiveTabSession | undefined {
      return byTab.get(tabId);
    },
  };
}
