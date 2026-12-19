// Typed daemon + worker client for Aux Silent Audio Brain surfaces (Side Panel & Full-Page Library).
import type {Daemon} from '../platform/daemon.ts';
import type {
  AudioBrainBookmark,
  AudioBrainJumpMatch,
  AudioBrainKind,
  AudioBrainSearchHit,
  AudioBrainSession,
  AudioBrainSessionDetail,
  AudioBrainSort,
  AudioBrainSummary,
  AudioBrainTabContext,
} from './types.ts';

type RuntimeChrome = {
  runtime?: {
    sendMessage?(msg: object): Promise<unknown>;
    connect?(info: {name: string}): {
      onMessage: {addListener(fn: (msg: Record<string, unknown>) => void): void};
      disconnect(): void;
    };
  };
};

export interface AudioBrainClient {
  accountId(): Promise<number>;
  list(filter?: {
    sort?: AudioBrainSort;
    pinFirst?: boolean;
    kind?: AudioBrainKind | 'videos_all' | 'all';
    pinnedOnly?: boolean;
    tag?: string;
    seriesId?: string;
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{sessions: AudioBrainSession[]; total: number}>;
  get(sessionId: string): Promise<AudioBrainSessionDetail>;
  active(): Promise<{sessions: AudioBrainSession[]}>;
  tags(): Promise<{tags: Array<{name: string; count: number}>; series: Array<{id: string; title: string; count: number}>}>;
  search(query: string, opts?: {sessionId?: string; kind?: AudioBrainKind | 'videos_all' | 'all'; limit?: number}): Promise<{hits: AudioBrainSearchHit[]}>;
  semanticJump(sessionId: string, query: string, opts?: {seek?: boolean; play?: boolean; limit?: number}): Promise<{matches: AudioBrainJumpMatch[]; usedSemantic: boolean; seeked: boolean; seekError?: string}>;
  seek(sessionId: string, seconds: number, play?: boolean): Promise<{ok: boolean; currentTime?: number; timestampUrl?: string; error?: string}>;
  updateSession(sessionId: string, patch: {
    title?: string;
    pinned?: boolean;
    tags?: string[];
    notesMarkdown?: string;
    speakerLabels?: {tab?: string; mic?: string};
    autoDistillMemory?: boolean;
  }): Promise<{session: AudioBrainSession}>;
  addBookmark(sessionId: string, input: {segmentId?: string | null; elapsedMs: number; mediaTimeSec?: number | null; label?: string; excerpt?: string}): Promise<{bookmark: AudioBrainBookmark}>;
  removeBookmark(sessionId: string, bookmarkId: string): Promise<{removed: boolean}>;
  distill(sessionId: string, saveToMemory?: boolean): Promise<{session: AudioBrainSession; summary: AudioBrainSummary; memorySavedPath: string | null}>;
  exportMarkdown(sessionId: string, mode?: 'summary' | 'transcript' | 'full'): Promise<{filename: string; markdown: string}>;
  delete(sessionId: string): Promise<{deleted: boolean}>;
  revertMemoryEntry(historyId: string): Promise<boolean>;
  hasLinearConnector(): Promise<boolean>;
  // Worker / native tab controls:
  startTab(opts: {tabId?: number; sourceUrl?: string; includeMic?: boolean; sttBackend?: string; openPanel?: boolean}): Promise<{ok: boolean; sessionId?: string; micDenied?: boolean; error?: string}>;
  stopTab(tabId?: number): Promise<{ok: boolean; sessionId?: string}>;
  pauseTab(tabId?: number): Promise<{ok: boolean}>;
  resumeTab(tabId?: number): Promise<{ok: boolean}>;
  setMic(tabId: number | undefined, enabled: boolean): Promise<{ok: boolean; enabled: boolean; error?: string}>;
  markMoment(tabId?: number, label?: string): Promise<{ok: boolean; bookmark?: AudioBrainBookmark}>;
  getTabContext(tabId?: number): Promise<AudioBrainTabContext | null>;
  dismissNudge(tabId?: number): Promise<void>;
  takeIntent(): Promise<{mode: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number} | null>;
  subscribeWorker(listener: (msg: Record<string, unknown>) => void, tabId?: number): () => void;
}

/** Exact ID or parsed URL host match for a configured Linear MCP connector (no substring matching). */
export function isLinearConnectorEntry(name: string, url?: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (normalized === 'linear' || normalized === 'linear-mcp') return true;
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'linear.app' || host.endsWith('.linear.app');
  } catch {
    return false;
  }
}

export function createAudioBrainClient(daemon: Daemon, chromeApi: RuntimeChrome = (globalThis as {chrome?: RuntimeChrome}).chrome ?? {}): AudioBrainClient {
  const accountId = async () => (await daemon.binding()).accountId;
  const sendWorker = (msg: object) => chromeApi.runtime?.sendMessage?.(msg).catch(() => undefined) ?? Promise.resolve(undefined);

  return {
    accountId,
    async list(filter = {}) {
      return (await daemon.query('audioBrain.list', {accountId: await accountId(), ...filter})) as {sessions: AudioBrainSession[]; total: number};
    },
    async get(sessionId) {
      return (await daemon.query('audioBrain.get', {accountId: await accountId(), sessionId})) as AudioBrainSessionDetail;
    },
    async active() {
      return (await daemon.query('audioBrain.active', {accountId: await accountId()})) as {sessions: AudioBrainSession[]};
    },
    async tags() {
      return (await daemon.query('audioBrain.tags', {accountId: await accountId()})) as {tags: Array<{name: string; count: number}>; series: Array<{id: string; title: string; count: number}>};
    },
    async search(query, opts = {}) {
      return (await daemon.query('audioBrain.search', {accountId: await accountId(), query, ...opts})) as {hits: AudioBrainSearchHit[]};
    },
    async semanticJump(sessionId, query, opts = {}) {
      return (await daemon.mutate('audioBrain.semanticJump', {accountId: await accountId(), sessionId, query, ...opts})) as {matches: AudioBrainJumpMatch[]; usedSemantic: boolean; seeked: boolean; seekError?: string};
    },
    async seek(sessionId, seconds, play = true) {
      return (await daemon.mutate('audioBrain.seek', {accountId: await accountId(), sessionId, seconds, play})) as {ok: boolean; currentTime?: number; timestampUrl?: string; error?: string};
    },
    async updateSession(sessionId, patch) {
      return (await daemon.mutate('audioBrain.updateSession', {accountId: await accountId(), sessionId, ...patch})) as {session: AudioBrainSession};
    },
    async addBookmark(sessionId, input) {
      return (await daemon.mutate('audioBrain.addBookmark', {accountId: await accountId(), sessionId, ...input})) as {bookmark: AudioBrainBookmark};
    },
    async removeBookmark(sessionId, bookmarkId) {
      return (await daemon.mutate('audioBrain.removeBookmark', {accountId: await accountId(), sessionId, bookmarkId})) as {removed: boolean};
    },
    async distill(sessionId, saveToMemory) {
      return (await daemon.mutate('audioBrain.distill', {accountId: await accountId(), sessionId, ...(saveToMemory !== undefined ? {saveToMemory} : {})})) as {session: AudioBrainSession; summary: AudioBrainSummary; memorySavedPath: string | null};
    },
    async exportMarkdown(sessionId, mode = 'full') {
      return (await daemon.query('audioBrain.exportMarkdown', {accountId: await accountId(), sessionId, mode})) as {filename: string; markdown: string};
    },
    async delete(sessionId) {
      return (await daemon.mutate('audioBrain.delete', {accountId: await accountId(), sessionId})) as {deleted: boolean};
    },
    async revertMemoryEntry(historyId) {
      try {
        await daemon.mutate('memory.revertHistoryEntry', {accountId: await accountId(), historyEntryId: historyId});
        return true;
      } catch {
        return false;
      }
    },
    async hasLinearConnector() {
      try {
        const id = await accountId();
        const mcp = await daemon.query('settings.get', {accountId: id, key: 'mcp'}) as {servers?: Record<string, {enabled?: boolean; url?: string}>} | null;
        if (mcp?.servers) {
          for (const [name, server] of Object.entries(mcp.servers)) {
            if (server?.enabled !== false && isLinearConnectorEntry(name, server?.url)) {
              return true;
            }
          }
        }
        return false;
      } catch {
        return false;
      }
    },
    async startTab(opts) {
      const res = await sendWorker({type: 'audio-brain:start', ...opts}) as {ok?: boolean; sessionId?: string; micDenied?: boolean; error?: string} | undefined;
      return {ok: res?.ok === true, ...(res?.sessionId ? {sessionId: res.sessionId} : {}), ...(res?.micDenied ? {micDenied: true} : {}), ...(res?.error ? {error: res.error} : {})};
    },
    async stopTab(tabId) {
      const res = await sendWorker({type: 'audio-brain:stop', ...(tabId !== undefined ? {tabId} : {})}) as {ok?: boolean; sessionId?: string} | undefined;
      return {ok: res?.ok === true, ...(res?.sessionId ? {sessionId: res.sessionId} : {})};
    },
    async pauseTab(tabId) {
      const res = await sendWorker({type: 'audio-brain:pause', ...(tabId !== undefined ? {tabId} : {})}) as {ok?: boolean} | undefined;
      return {ok: res?.ok === true};
    },
    async resumeTab(tabId) {
      const res = await sendWorker({type: 'audio-brain:resume', ...(tabId !== undefined ? {tabId} : {})}) as {ok?: boolean} | undefined;
      return {ok: res?.ok === true};
    },
    async setMic(tabId, enabled) {
      const res = await sendWorker({type: 'audio-brain:set-mic', ...(tabId !== undefined ? {tabId} : {}), enabled}) as {ok?: boolean; enabled?: boolean; error?: string} | undefined;
      return {ok: res?.ok === true, enabled: res?.enabled === true, ...(res?.error ? {error: res.error} : {})};
    },
    async markMoment(tabId, label) {
      const res = await sendWorker({type: 'audio-brain:mark-moment', ...(tabId !== undefined ? {tabId} : {}), ...(label ? {label} : {})}) as {ok?: boolean; bookmark?: AudioBrainBookmark} | undefined;
      return {ok: res?.ok === true, ...(res?.bookmark ? {bookmark: res.bookmark} : {})};
    },
    async getTabContext(tabId) {
      const {chatSpace} = await daemon.binding();
      if (!chatSpace) return null;
      const res = await sendWorker({type: 'audio-brain:get-tab-context', ...(tabId !== undefined ? {tabId} : {})}) as AudioBrainTabContext | null | undefined;
      if (res?.spaceId !== chatSpace.spaceId || (tabId !== undefined && res.tabId !== tabId)) return null;
      return res;
    },
    async dismissNudge(tabId) {
      await sendWorker({type: 'audio-brain:dismiss-nudge', ...(tabId !== undefined ? {tabId} : {})});
    },
    async takeIntent() {
      const {chatSpace} = await daemon.binding();
      if (!chatSpace) return null;
      const res = await sendWorker({type: 'audio-brain:take-intent', spaceId: chatSpace.spaceId}) as {intent?: {mode: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number} | null} | undefined;
      return res?.intent ?? null;
    },
    subscribeWorker(listener, tabId) {
      if (!chromeApi.runtime?.connect) return () => {};
      const port = chromeApi.runtime.connect({name: 'audio-brain:subscribe'});
      const owner = daemon.binding().then(binding => binding.chatSpace?.spaceId).catch(() => undefined);
      let closed = false;
      port.onMessage.addListener(async msg => {
        const spaceId = await owner;
        if (closed || !spaceId) return;
        // Worker ports share a profile. Only tab-local errors before a
        // recording starts can arrive without a session's Space.
        if (msg.spaceId == null) {
          if (msg.type !== 'audio-brain:error' || tabId === undefined || msg.tabId !== tabId) return;
        } else if (msg.spaceId !== spaceId) return;
        listener(msg);
      });
      return () => {
        closed = true;
        try {
          port.disconnect();
        } catch {
          // Ignore already disconnected port.
        }
      };
    },
  };
}
