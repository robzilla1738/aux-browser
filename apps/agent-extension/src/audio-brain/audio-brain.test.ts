// Unit tests for Aux Silent Audio Brain extension layer:
// content script media discovery & seeking, worker coordinator lifecycle, prompt builders, and app routing.
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {routeOf} from '../app/chat-row.ts';
import type {Daemon} from '../platform/daemon.ts';
import {createAudioBrainClient, isLinearConnectorEntry} from './api.ts';
import {recordingChoices, recordingTabs} from './recording-source.ts';
import {
  buildFollowUpPrompt,
  buildLinearIssuesPrompt,
  buildSilentAskPrompt,
  formatClock,
  formatTimestamp,
  type AudioBrainSessionDetail,
} from './types.ts';
import {classifyUrlKind, createAudioBrainWorker, type AudioBrainWorkerDeps} from '../worker/audio-brain.ts';

function sampleDetail(): AudioBrainSessionDetail {
  return {
    id: 'rec_01',
    accountId: 0,
    spaceId: 'space-eng',
    spaceName: 'Engineering',
    tabId: 42,
    url: 'https://meet.google.com/abc-defg-hij',
    host: 'meet.google.com',
    pageTitle: 'Q3 Roadmap Sync',
    title: 'Q3 Roadmap Sync',
    kind: 'meeting',
    meetingService: 'google-meet',
    calendarEventUid: 'cal-1',
    calendarSeriesId: 'series-weekly',
    calendarTitle: 'Q3 Roadmap Sync',
    attendees: ['Alice', 'Bob'],
    status: 'completed',
    micEnabled: true,
    autoDistillMemory: true,
    sttBackend: 'apple-on-device',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_001_800_000,
    durationMs: 1_800_000,
    pinned: false,
    tags: ['roadmap'],
    speakerLabels: {tab: 'Call', mic: 'You'},
    notesMarkdown: '- Cutover date is Oct 15\n- Check WAL locking issue',
    summary: {
      overview: 'Aligned on Q3 cutoff and WAL locking follow-up.',
      decisions: ['Freeze schema migrations on Oct 15.'],
      actionItems: [
        {text: 'Investigate WAL locking contention in SQLite store', owner: 'Alice', priority: 'high', due: 'Friday'},
        {text: 'Share Q3 milestone email with partners', owner: 'Bob'},
      ],
      openQuestions: ['Do we ship dark mode tokens in the same cut?'],
      keyMoments: [{segmentId: 'seg-2', elapsedMs: 120_000, mediaTimeSec: null, label: 'Oct 15 cutoff decision'}],
      speakers: ['Call', 'You'],
      generatedAt: '2026-12-09T15:00:00.000Z',
      model: 'claude-opus-5-5',
    },
    memorySavedPath: 'meetings/2026-12-09-q3-roadmap-sync-rec_01.md',
    memorySavedAt: 1_700_001_805_000,
    memoryHistoryId: 'hist-99',
    errorMessage: null,
    segmentCount: 2,
    bookmarkCount: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_001_805_000,
    segments: [
      {
        id: 'seg-1',
        sessionId: 'rec_01',
        seq: 1,
        source: 'tab',
        speaker: 'Call',
        text: 'Let us confirm the Q3 schema cutoff date.',
        elapsedMs: 15_000,
        mediaTimeSec: null,
        mediaDurationSec: null,
        createdAt: 1_700_000_015_000,
      },
      {
        id: 'seg-2',
        sessionId: 'rec_01',
        seq: 2,
        source: 'mic',
        speaker: 'You',
        text: 'October 15 works if we resolve WAL locking first.',
        elapsedMs: 120_000,
        mediaTimeSec: null,
        mediaDurationSec: null,
        createdAt: 1_700_000_120_000,
      },
    ],
    bookmarks: [],
    partials: [],
  };
}

describe('Audio Brain URL classification & formatting', () => {
  it('classifies meeting, video, podcast, and livestream URLs accurately', () => {
    assert.deepEqual(classifyUrlKind('https://meet.google.com/abc-defg-hij'), {kind: 'meeting', meetingService: 'google-meet'});
    assert.deepEqual(classifyUrlKind('https://teams.microsoft.com/l/meetup-join/123'), {kind: 'meeting', meetingService: 'teams'});
    assert.deepEqual(classifyUrlKind('https://us05web.zoom.us/wc/join/12345'), {kind: 'meeting', meetingService: 'zoom'});
    assert.deepEqual(classifyUrlKind('https://app.slack.com/huddle/T1/C2'), {kind: 'meeting', meetingService: 'slack-huddle'});
    assert.deepEqual(classifyUrlKind('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), {kind: 'video', meetingService: null});
    assert.deepEqual(classifyUrlKind('https://www.loom.com/share/abc'), {kind: 'video', meetingService: null});
    assert.deepEqual(classifyUrlKind('https://open.spotify.com/episode/123'), {kind: 'podcast', meetingService: null});
    assert.deepEqual(classifyUrlKind('https://www.twitch.tv/channel'), {kind: 'livestream', meetingService: null});
  });

  it('formats clocks and prefers mediaTimeSec when available', () => {
    assert.equal(formatClock(0), '00:00');
    assert.equal(formatClock(65_000), '01:05');
    assert.equal(formatClock(3_723_000), '1:02:03');
    assert.equal(formatTimestamp(428.4, 90_000), '07:08');
    assert.equal(formatTimestamp(null, 90_000), '01:30');
  });

  it('builds structured prompts for Silent Ask, Linear issues, and follow-up drafts', () => {
    const detail = sampleDetail();
    const ask = buildSilentAskPrompt('What did we decide on Q3 cutoff?', detail);
    assert.match(ask, /What did we decide on Q3 cutoff\?/);
    assert.match(ask, /Q3 Roadmap Sync/);
    assert.match(ask, /October 15 works/);
    assert.match(ask, /audio_brain_transcript/);

    const bulkLinear = buildLinearIssuesPrompt(detail);
    assert.match(bulkLinear, /Investigate WAL locking contention/);
    assert.match(bulkLinear, /Share Q3 milestone email/);

    const singleLinear = buildLinearIssuesPrompt(detail, detail.summary!.actionItems[0]);
    assert.match(singleLinear, /Create a Linear issue for this action item/);
    assert.match(singleLinear, /Investigate WAL locking contention/);
    assert.doesNotMatch(singleLinear, /Share Q3 milestone email/);

    const followUp = buildFollowUpPrompt(detail);
    assert.match(followUp, /Draft a concise, ready-to-send follow-up/);
    assert.match(followUp, /Alice, Bob/);
    assert.match(followUp, /Freeze schema migrations on Oct 15/);
  });

  it('routes #/u/<account>/audio-brain and session detail URLs', () => {
    assert.deepEqual(routeOf('#/u/0/audio-brain'), {accountId: '0', page: 'audio-brain'});
    assert.deepEqual(routeOf('#/u/2/audio-brain/rec_01'), {accountId: '2', page: 'audio-brain', sessionId: 'rec_01'});
  });
});

describe('Full-page recording sources', () => {
  const page = {id: 8, openerTabId: 2, windowId: 3};
  const call = {id: 2, windowId: 3, url: 'https://meet.example.org/room', title: 'Team call'};
  const video = {id: 1, windowId: 3, url: 'http://media.example.org/video', title: 'Watch'};

  it('offers only unchanged pages in the recorder’s own Space, even in a shared window', async () => {
    const browser = {
      tabs: {query: async () => [call, video]},
      auxBrowserPreferences: {
        async commitCommand(req: Record<string, unknown>) {
          if (req.kind === 'chatSpace') {
            assert.equal(req.tabId, page.id);
            return {spaceId: 'work', homeSpaceId: 'home', firstSpaceId: 'work', profileId: 'shared'};
          }
          assert.deepEqual(req, {kind: 'desk', operation: 'snapshot', windowId: page.windowId});
          return {available: true, space, tabs};
        },
      },
    };
    let space = 'work';
    const tabs = [video];
    assert.deepEqual(await recordingTabs(browser, page), [video]);
    assert.equal(recordingChoices(page, await recordingTabs(browser, page)).selected, null);
    tabs.push({...call, url: video.url});
    assert.deepEqual(await recordingTabs(browser, page), [video]);
    space = 'home';
    assert.deepEqual(await recordingTabs(browser, page), []);
  });

  it('drops foreign worker transcripts, intents, and tab context before they reach the UI', async () => {
    const chatSpace = {spaceId: 'work', homeSpaceId: 'home', firstSpaceId: 'work', profileId: 'shared'};
    const daemon = {binding: async () => ({accountId: 1, browserProfile: null, chatSpace})} as Daemon;
    let send: (msg: Record<string, unknown>) => void;
    const client = createAudioBrainClient(daemon, {runtime: {
      connect: () => ({onMessage: {addListener: fn => { send = fn; }}, disconnect() {}}),
      sendMessage: async () => ({tabId: 2, spaceId: 'home'}),
    }});
    assert.equal(await client.getTabContext(2), null);
    const received: unknown[] = [];
    const unsubscribe = client.subscribeWorker(msg => received.push(msg.type), 2);
    send!({type: 'audio-brain:intent', spaceId: 'home', tabId: 2});
    send!({type: 'audio-brain:segment', spaceId: 'home', tabId: 2});
    send!({type: 'audio-brain:segment', tabId: 2});
    send!({type: 'audio-brain:segment', spaceId: 'work', tabId: 2});
    send!({type: 'audio-brain:error', tabId: 2});
    send!({type: 'audio-brain:error', tabId: 3});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, ['audio-brain:segment', 'audio-brain:error']);
    unsubscribe();
  });

  it('preselects only the eligible opener, with a visible host and title', () => {
    const choices = recordingChoices(page, [
      video, call, {...video, id: 3, windowId: 4}, {...call, id: 4, incognito: true},
      {...call, id: 5, discarded: true}, {...call, id: 6, url: 'chrome://settings/'}, {...call, id: 7, pendingUrl: video.url},
    ]);
    assert.deepEqual(choices.tabs.map(tab => tab.id), [1, 2]);
    assert.equal(choices.selected?.label, 'meet.example.org · Team call');
    assert.equal(recordingChoices(page, [video]).selected, null);
  });

  it('retains an explicit choice through title changes, then forgets it after navigation or closure', () => {
    const choices = recordingChoices(page, [call, video]);
    const selected = {...choices, selected: choices.tabs[1]!};
    const renamed = recordingChoices(page, [{...video, title: 'Live'}, call], selected);
    assert.equal(renamed.selected?.label, 'media.example.org · Live');
    const navigated = recordingChoices(page, [{...video, url: call.url}, call], renamed);
    assert.equal(navigated.selected, null);
    assert.equal(recordingChoices(page, [call, video], navigated).selected, null);
    assert.equal(recordingChoices(page, [call], renamed).selected, null);
  });
});

describe('Audio Brain background worker coordinator', () => {
  function makeHarness() {
    const calls: Array<{op: string; path?: string; input?: unknown}> = [];
    const broadcasts: object[] = [];
    let openedWindowId: number | null = null;
    let micDenied = false;

    const deps: AudioBrainWorkerDeps = {
      accountId: async () => 0,
      async query(path, input) {
        calls.push({op: 'query', path, input});
        return {};
      },
      async mutate(path, input) {
        calls.push({op: 'mutate', path, input});
        if (path === 'audioBrain.startSession') {
          const inp = input as {title: string; startedAt: number};
          return {session: {id: 'rec_live_1', title: inp.title, startedAt: inp.startedAt}};
        }
        if (path === 'audioBrain.appendSegment') {
          const inp = input as {source: 'tab' | 'mic'; text: string; elapsedMs: number; mediaTimeSec: number | null};
          return {segment: {id: `seg_${calls.length}`, source: inp.source, speaker: inp.source === 'mic' ? 'You' : 'Call', text: inp.text, elapsedMs: inp.elapsedMs, mediaTimeSec: inp.mediaTimeSec}};
        }
        if (path === 'speech.transcribe') {
          return {text: 'Transcribed via local Whisper'};
        }
        if (path === 'audioBrain.addBookmark') {
          return {bookmark: {id: 'bm_1', elapsedMs: 12_000, label: 'Key moment'}};
        }
        return {};
      },
      native: {
        async startAudioBrain(opts) {
          calls.push({op: 'native.start', input: opts});
          return {success: true, tabId: opts.tabId ?? 7};
        },
        async stopAudioBrain(opts) {
          calls.push({op: 'native.stop', input: opts});
          return {success: true};
        },
        async pauseAudioBrain(opts) {
          calls.push({op: 'native.pause', input: opts});
          return {success: true};
        },
        async resumeAudioBrain(opts) {
          calls.push({op: 'native.resume', input: opts});
          return {success: true};
        },
        async setAudioBrainMic(opts) {
          calls.push({op: 'native.setMic', input: opts});
          if (micDenied) return {success: false, enabled: false, error: 'Microphone permission denied'};
          return {success: true, enabled: opts.enabled};
        },
        async getAudioBrainMeetingHint() {
          return {
            success: true,
            hint: {
              tabId: 7,
              url: 'https://meet.google.com/xyz-1234-abc',
              service: 'google-meet',
              calendarEvent: {
                uid: 'ev-1',
                seriesId: 'ser-1',
                title: 'Weekly Eng Sync',
                startMs: 1000,
                endMs: 2000,
                attendees: ['Alex', 'Maya'],
              },
            },
          };
        },
        async syncAudioBrainUiState(state) {
          calls.push({op: 'native.syncUi', input: state});
          return {success: true};
        },
      },
      async sendToTab(tabId, message) {
        calls.push({op: 'sendToTab', input: {tabId, message}});
        const msg = message as {type: string; seconds?: number};
        if (msg.type === 'audio-brain:media-state') {
          return {hasMedia: true, currentTime: 428.5, duration: 1200, paused: false, isLive: false, title: 'SQLite Deep Dive'};
        }
        if (msg.type === 'audio-brain:seek') {
          return {ok: true, currentTime: msg.seconds ?? 0, duration: 1200};
        }
        return undefined;
      },
      async getTab(tabId) {
        return {id: tabId, windowId: 99, url: 'https://meet.google.com/xyz-1234-abc', title: 'Meet - xyz', audible: true};
      },
      async spaceForTab() {
        return {spaceId: 'space-work', spaceName: 'Work'};
      },
      async openSidePanel(windowId) {
        openedWindowId = windowId;
      },
      broadcastToPanels(message) {
        broadcasts.push(message);
      },
      warn() {},
    };

    return {
      deps,
      worker: createAudioBrainWorker(deps),
      calls,
      broadcasts,
      getOpenedWindowId: () => openedWindowId,
      setMicDenied: (v: boolean) => { micDenied = v; },
    };
  }

  it('keeps a page recording in its tab and reopens an existing session without restarting', async () => {
    const h = makeHarness();
    const source = {windowId: 99, url: 'https://meet.google.com/xyz-1234-abc'};
    const request = {tabId: 7, source, openPanel: false};
    assert.equal((await h.worker.startForTab(request)).sessionId, 'rec_live_1');
    assert.equal((await h.worker.startForTab(request)).sessionId, 'rec_live_1');
    const starts = h.calls.filter(call => call.op === 'native.start');
    assert.equal(starts.length, 1);
    assert.equal((starts[0]!.input as {openPanel: boolean}).openPanel, false);
    assert.equal(h.getOpenedWindowId(), null);
  });

  it('never guesses a replacement for a moved, navigated or vanished page', async () => {
    const h = makeHarness();
    const request = {tabId: 7, openPanel: false};
    const source = {windowId: 99, url: 'https://meet.google.com/xyz-1234-abc'};
    const attempts: Array<number | undefined> = [];
    h.deps.native.startAudioBrain = async options => {
      attempts.push(options.tabId);
      return {success: false, error: 'No eligible tab'};
    };
    assert.equal((await h.worker.startForTab({...request, source: {...source, windowId: 88}})).ok, false);
    assert.equal((await h.worker.startForTab({...request, source: {...source, url: 'https://example.org/'}})).ok, false);
    assert.equal((await h.worker.startForTab({...request, source})).ok, false);
    assert.deepEqual(attempts, [7]);
    await h.worker.startForTab(request);
    assert.deepEqual(attempts, [7, 7, undefined], 'existing non-picker behavior is unchanged');
  });

  it('starts tab-only session with calendar metadata, appends media-timestamped segments, and seeks tab', async () => {
    const h = makeHarness();
    const started = await h.worker.startForTab({tabId: 7, includeMic: false, openPanel: true});
    assert.equal(started.ok, true);
    assert.equal(started.sessionId, 'rec_live_1');
    assert.equal(h.getOpenedWindowId(), 99);

    const startCall = h.calls.find(c => c.path === 'audioBrain.startSession');
    assert.ok(startCall);
    assert.equal((startCall.input as {title: string}).title, 'Weekly Eng Sync');
    assert.equal((startCall.input as {spaceId: string}).spaceId, 'space-work');
    assert.equal((startCall.input as {micEnabled: boolean}).micEnabled, false);

    // Final segment carries exact HTMLMediaElement currentTime (428.5s)
    await h.worker.handleNativeEvent({
      kind: 'segment',
      tabId: 7,
      source: 'tab',
      text: 'WAL locking prevents concurrent writes.',
      isFinal: true,
      elapsedMs: 12_000,
    });
    const appendCall = h.calls.find(c => c.path === 'audioBrain.appendSegment');
    assert.ok(appendCall);
    assert.equal((appendCall.input as {mediaTimeSec: number}).mediaTimeSec, 428.5);

    // PCM chunk routes through speech.transcribe with accountId
    await h.worker.handleNativeEvent({
      kind: 'pcm-chunk',
      tabId: 7,
      source: 'tab',
      wavBase64: 'UklGRg==',
      elapsedMs: 18_000,
    });
    const sttCall = h.calls.find(c => c.path === 'speech.transcribe');
    assert.ok(sttCall);
    assert.equal((sttCall.input as {accountId: number}).accountId, 0);

    // Seek reaches content script cleanly
    const seekReply = await h.worker.seekTab(7, 428.5, true);
    assert.equal(seekReply.ok, true);
    assert.equal(seekReply.currentTime, 428.5);
  });

  it('handles mic permission denial without stopping tab capture, and stops cleanly on tab close', async () => {
    const h = makeHarness();
    await h.worker.startForTab({tabId: 7, includeMic: false, openPanel: false});
    h.setMicDenied(true);
    const micRes = await h.worker.setMicForTab(7, true);
    assert.equal(micRes.ok, false);
    assert.match(micRes.error ?? '', /denied/i);
    assert.ok(h.worker.activeSessionForTab(7), 'session must continue Call-only');

    await h.worker.handleNativeEvent({kind: 'ui-action', tabId: 7, action: 'ask-aux'});
    const intent = h.worker.takeIntent();
    assert.equal(intent?.mode, 'ask-aux');
    assert.equal(intent?.sessionId, 'rec_live_1');

    h.worker.tabClosed(7);
    await new Promise(resolve => setTimeout(resolve, 10));
    const stopCall = h.calls.find(c => c.path === 'audioBrain.stopSession');
    assert.ok(stopCall);
    assert.equal((stopCall.input as {reason: string}).reason, 'tab-closed');
  });

  it('falls back to tab-only capture when mic is denied at start without blocking recording', async () => {
    const h = makeHarness();
    // Override startAudioBrain to reject includeMic:true with mic permission error, succeed on includeMic:false.
    let startCalls = 0;
    const worker = createAudioBrainWorker({
      accountId: async () => 0,
      query: async () => ({}),
      mutate: async (path, input) => {
        if (path === 'audioBrain.startSession') {
          const inp = input as {title: string; startedAt: number; micEnabled: boolean};
          assert.equal(inp.micEnabled, false, 'session must start Call-only when mic denied');
          return {session: {id: 'rec_fallback', title: inp.title, startedAt: inp.startedAt}};
        }
        return {};
      },
      native: {
        async startAudioBrain(opts) {
          startCalls += 1;
          if (opts.includeMic) return {success: false, error: 'Microphone permission denied'};
          return {success: true, tabId: opts.tabId ?? 8};
        },
        async getAudioBrainMeetingHint() { return {success: true, hint: null}; },
        async syncAudioBrainUiState() { return {success: true}; },
      },
      sendToTab: async () => undefined,
      getTab: async tabId => ({id: tabId, windowId: 1, url: 'https://meet.google.com/abc', title: 'Call'}),
      spaceForTab: async () => ({spaceId: 's1', spaceName: 'Work'}),
      openSidePanel: async () => {},
      broadcastToPanels: () => {},
      warn: () => {},
    });
    const res = await worker.startForTab({tabId: 8, includeMic: true, openPanel: false});
    assert.equal(res.ok, true);
    assert.equal(res.micDenied, true);
    assert.equal(res.sessionId, 'rec_fallback');
    assert.equal(startCalls, 2);
    void h;
  });

  it('honors Settings › Voice Custom STT backend and language, and broadcasts pcm-chunk errors instead of swallowing them', async () => {
    const calls: Array<{op: string; path?: string; input?: unknown}> = [];
    const broadcasts: object[] = [];
    const warnings: string[] = [];
    const worker = createAudioBrainWorker({
      accountId: async () => 2,
      async query(path, input) {
        calls.push({op: 'query', path, input});
        if (path === 'speech.status') {
          return {
            config: {
              stt: {
                mode: 'custom',
                modelId: 'parakeet-tdt-0.6b-v3',
                language: 'en',
                custom: {baseUrl: 'https://api.groq.com/openai/v1', language: 'fr'},
              },
            },
          };
        }
        return {};
      },
      async mutate(path, input) {
        calls.push({op: 'mutate', path, input});
        if (path === 'audioBrain.startSession') {
          const inp = input as {title: string; startedAt: number};
          return {session: {id: 'rec_custom_1', title: inp.title, startedAt: inp.startedAt}};
        }
        if (path === 'speech.transcribe') {
          throw new Error('401 from api.groq.com: the key was refused.');
        }
        return {};
      },
      native: {
        async startAudioBrain(opts) {
          calls.push({op: 'native.start', input: opts});
          return {success: true, tabId: opts.tabId ?? 11};
        },
        async getAudioBrainMeetingHint() { return {success: true, hint: null}; },
        async syncAudioBrainUiState() { return {success: true}; },
      },
      sendToTab: async () => undefined,
      getTab: async tabId => ({id: tabId, windowId: 5, url: 'https://meet.google.com/abc', title: 'Sync'}),
      spaceForTab: async () => ({spaceId: 's1', spaceName: 'Work'}),
      openSidePanel: async () => {},
      broadcastToPanels: msg => broadcasts.push(msg),
      warn: msg => warnings.push(msg),
    });

    const started = await worker.startForTab({tabId: 11, includeMic: false, openPanel: false});
    assert.equal(started.ok, true);
    const nativeStart = calls.find(c => c.op === 'native.start');
    assert.ok(nativeStart);
    assert.equal((nativeStart.input as {sttMode?: string; language?: string}).sttMode, 'pcm-bridge');
    assert.equal((nativeStart.input as {sttMode?: string; language?: string}).language, 'fr');
    const sessionStart = calls.find(c => c.path === 'audioBrain.startSession');
    assert.ok(sessionStart);
    assert.equal((sessionStart.input as {sttBackend?: string}).sttBackend, 'custom-api');

    await worker.handleNativeEvent({kind: 'pcm-chunk', tabId: 11, source: 'tab', wavBase64: 'UklGRg==', elapsedMs: 5_000});
    const sttCall = calls.find(c => c.path === 'speech.transcribe');
    assert.ok(sttCall);
    assert.equal((sttCall.input as {engine?: string; language?: string}).engine, 'custom');
    assert.equal((sttCall.input as {engine?: string; language?: string}).language, 'fr');
    assert.equal(warnings.length, 1);
    const errBroadcast = broadcasts.find(m => (m as {type?: string}).type === 'audio-brain:error') as {message?: string} | undefined;
    assert.ok(errBroadcast?.message?.includes('401 from api.groq.com'));
  });

  it('detects Linear MCP connectors by exact ID or parsed URL host only', () => {
    assert.equal(isLinearConnectorEntry('linear'), true);
    assert.equal(isLinearConnectorEntry('Linear'), true);
    assert.equal(isLinearConnectorEntry('linear-mcp'), true);
    assert.equal(isLinearConnectorEntry('work-issues', 'https://mcp.linear.app/sse'), true);
    assert.equal(isLinearConnectorEntry('work-issues', 'https://linear.app/mcp'), true);
    assert.equal(isLinearConnectorEntry('non-linear-solver', 'https://solver.example.com'), false);
    assert.equal(isLinearConnectorEntry('evil', 'https://notlinear.app/mcp'), false);
    assert.equal(isLinearConnectorEntry('evil', 'https://example.com/?next=linear.app'), false);
  });
});
