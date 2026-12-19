// Comprehensive end-to-end tests for Silent Audio Brain (daemon store, FTS5 search, sorting/filtering,
// CoreML semantic jump-to-timestamp, Space Memory distillation + revert, Markdown export, and agent tools).
import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {exportFilename, formatSummaryMarkdown, formatTimestampUrl, formatTranscriptMarkdown} from '../src/audio-brain/export.ts';
import {lexicalScore, semanticJumpSearch} from '../src/audio-brain/search.ts';
import {createAudioBrainStore, isAcousticEcho} from '../src/audio-brain/store.ts';
import {createAudioBrainTools} from '../src/audio-brain/tools.ts';

function encodeTestVector(values) {
  const norm = Math.sqrt(values.reduce((acc, v) => acc + v * v, 0)) || 1;
  const unit = values.map(v => v / norm);
  const maxAbs = Math.max(...unit.map(v => Math.abs(v))) || 1;
  const scale = maxAbs / 127;
  const bytes = Int8Array.from(unit.map(v => Math.max(-127, Math.min(127, Math.round(v / scale)))));
  return {vectorSq8: Buffer.from(bytes.buffer).toString('base64'), scale};
}

const server = await startTestDaemon();
after(() => server.close());

const api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({
  honoCtx: undefined,
  clientKind: undefined,
  remoteAddress: '127.0.0.1',
});

test('acoustic echo deduplication catches overlapping mic/tab bleed without dropping distinct turns', () => {
  assert.equal(isAcousticEcho('We need to lock Q3 launch cutoff by Friday.', 'we need to lock q3 launch cutoff by friday'), true);
  assert.equal(isAcousticEcho('Yes, let us ship it by Friday afternoon.', 'Actually let us push QA to Monday.'), false);
  assert.equal(isAcousticEcho('okay', 'okay'), false); // short acknowledgement kept
});

test('timestamp URL formatting handles YouTube, Loom, Vimeo, Twitch, and generic URLs', () => {
  assert.equal(formatTimestampUrl('https://www.youtube.com/watch?v=abc123', 142.9), 'https://www.youtube.com/watch?v=abc123&t=142');
  assert.equal(formatTimestampUrl('https://www.loom.com/share/xyz', 65), 'https://www.loom.com/share/xyz?t=65');
  assert.equal(formatTimestampUrl('https://vimeo.com/123456', 90), 'https://vimeo.com/123456#t=90s');
  assert.equal(formatTimestampUrl('https://www.twitch.tv/videos/999', 3665), 'https://www.twitch.tv/videos/999?t=1h1m5s');
  assert.equal(formatTimestampUrl('https://example.com/talk', 30), 'https://example.com/talk#t=30');
});

test('end-to-end audioBrain tRPC: recording lifecycle, echo dedupe, notes, bookmarks, sorting, filtering & FTS5 search', async () => {
  // 1. Start a Google Meet recording in Work Space with Calendar metadata.
  const {session: meet} = await caller.audioBrain.startSession({
    accountId: 0,
    spaceId: 'space-work-12345678',
    spaceName: 'Work',
    tabId: 42,
    url: 'https://meet.google.com/abc-defg-hij',
    pageTitle: 'Meet - abc-defg-hij',
    title: 'Q3 Roadmap Sync',
    kind: 'meeting',
    meetingService: 'google-meet',
    calendarEventUid: 'cal-uid-1',
    calendarSeriesId: 'series-roadmap',
    calendarTitle: 'Q3 Roadmap Sync',
    attendees: ['Dana Chen', 'Marcus Lee'],
    micEnabled: true,
    autoDistillMemory: true,
    startedAt: Date.UTC(2026, 11, 9, 15, 0, 0),
  });
  assert.equal(meet.status, 'recording');
  assert.equal(meet.speakerLabels.tab, 'Call');
  assert.equal(meet.speakerLabels.mic, 'You');

  // Stream partial + final segments (including echo bleed from opposite channel).
  const {partial} = await caller.audioBrain.updatePartial({
    accountId: 0,
    sessionId: meet.id,
    source: 'tab',
    text: 'The Q3 cutoff is…',
    elapsedMs: 12_000,
  });
  assert.equal(partial?.text, 'The Q3 cutoff is…');

  const s1 = await caller.audioBrain.appendSegment({
    accountId: 0,
    sessionId: meet.id,
    source: 'tab',
    text: 'We decided the Q3 launch cutoff is December 18th for all core features.',
    elapsedMs: 14_000,
  });
  assert.ok(s1.segment);
  assert.equal(s1.deduplicated, false);

  // Near-identical mic bleed within 1.5s is deduplicated cleanly.
  const bleed = await caller.audioBrain.appendSegment({
    accountId: 0,
    sessionId: meet.id,
    source: 'mic',
    text: 'We decided the Q3 launch cutoff is December 18th for all core features',
    elapsedMs: 14_600,
  });
  assert.equal(bleed.segment, null);
  assert.equal(bleed.deduplicated, true);

  const s2 = await caller.audioBrain.appendSegment({
    accountId: 0,
    sessionId: meet.id,
    source: 'mic',
    text: 'I will create a Linear issue for ENG-412 and draft the follow-up email by Friday.',
    elapsedMs: 42_000,
  });
  assert.equal(s2.segment?.speaker, 'You');

  // Pause & resume.
  const paused = await caller.audioBrain.pauseSession({accountId: 0, sessionId: meet.id});
  assert.equal(paused.session.status, 'paused');
  const resumed = await caller.audioBrain.resumeSession({accountId: 0, sessionId: meet.id});
  assert.equal(resumed.session.status, 'recording');

  // Add Granola-style notes, tags, pin, custom speaker rename, and a Key Moment bookmark.
  await caller.audioBrain.updateSession({
    accountId: 0,
    sessionId: meet.id,
    pinned: true,
    tags: ['Q3', 'Roadmap', 'q3'], // deduplicated case-insensitively
    notesMarkdown: '- Q3 cutoff confirmed for Dec 18\n- Follow up with Dana on ENG-412',
    speakerLabels: {tab: 'Dana (Call)'},
  });
  const {bookmark} = await caller.audioBrain.addBookmark({
    accountId: 0,
    sessionId: meet.id,
    segmentId: s1.segment.id,
    elapsedMs: 14_000,
    label: 'Q3 Cutoff Date',
  });
  assert.equal(bookmark.label, 'Q3 Cutoff Date');
  assert.match(bookmark.excerpt, /December 18th/);

  // 2. Create a second recording: a YouTube tech talk in Personal Space (longer duration, with mediaTimeSec).
  const {session: video} = await caller.audioBrain.startSession({
    accountId: 0,
    spaceId: 'space-personal-9999',
    spaceName: 'Personal',
    tabId: 77,
    url: 'https://www.youtube.com/watch?v=sqlitewal',
    pageTitle: 'SQLite Internals Deep Dive',
    title: 'Alpha: SQLite WAL Locking Talk',
    kind: 'video',
    autoDistillMemory: false,
    startedAt: Date.UTC(2026, 11, 9, 14, 0, 0),
  });
  await caller.audioBrain.appendSegment({
    accountId: 0,
    sessionId: video.id,
    source: 'tab',
    text: 'Welcome to the SQLite storage architecture overview.',
    elapsedMs: 5_000,
    mediaTimeSec: 12.5,
    mediaDurationSec: 1800,
  });
  await caller.audioBrain.appendSegment({
    accountId: 0,
    sessionId: video.id,
    source: 'tab',
    text: 'Write-ahead logging uses shared memory frames and readers never block writers during WAL locking checkpoints.',
    elapsedMs: 180_000,
    mediaTimeSec: 428.0,
    mediaDurationSec: 1800,
  });
  await caller.audioBrain.stopSession({
    accountId: 0,
    sessionId: video.id,
    durationMs: 600_000,
    distill: false,
  });

  // Verify sorting modes & pinned-first grouping.
  const newestPinned = await caller.audioBrain.list({accountId: 0, sort: 'newest', pinFirst: true});
  assert.equal(newestPinned.total, 2);
  assert.equal(newestPinned.sessions[0].id, meet.id);

  const byTitleUnpinned = await caller.audioBrain.list({accountId: 0, sort: 'title_asc', pinFirst: false});
  assert.equal(byTitleUnpinned.sessions[0].id, video.id); // "Alpha: ..." before "Q3..."

  const byDurationDesc = await caller.audioBrain.list({accountId: 0, sort: 'duration_desc', pinFirst: false});
  assert.equal(byDurationDesc.sessions[0].id, video.id); // 600s > 42s

  const bySpace = await caller.audioBrain.list({accountId: 0, sort: 'space', pinFirst: false});
  assert.equal(bySpace.sessions[0].spaceName, 'Personal');

  // Verify Space, Kind, Tag, Series, Pinned filters.
  const workOnly = await caller.audioBrain.list({accountId: 0, spaceId: 'space-work-12345678'});
  assert.equal(workOnly.total, 1);
  assert.equal(workOnly.sessions[0].id, meet.id);

  const videosOnly = await caller.audioBrain.list({accountId: 0, kind: 'videos_all'});
  assert.equal(videosOnly.total, 1);
  assert.equal(videosOnly.sessions[0].id, video.id);

  const tagFiltered = await caller.audioBrain.list({accountId: 0, tag: 'roadmap'});
  assert.equal(tagFiltered.total, 1);
  assert.equal(tagFiltered.sessions[0].id, meet.id);

  const seriesFiltered = await caller.audioBrain.list({accountId: 0, seriesId: 'series-roadmap'});
  assert.equal(seriesFiltered.total, 1);

  const {tags, series} = await caller.audioBrain.tags({accountId: 0});
  assert.ok(tags.some(t => t.name === 'Q3' && t.count === 1));
  assert.ok(series.some(s => s.id === 'series-roadmap' && s.count === 1));

  // Cross-recording FTS5 search with matched jumpable timestamp snippets (matches both title & segment).
  const walHits = await caller.audioBrain.search({accountId: 0, query: 'WAL locking'});
  assert.ok(walHits.hits.length >= 1);
  assert.ok(walHits.hits.every(h => h.sessionId === video.id));
  const segHit = walHits.hits.find(h => h.fieldKind === 'segment');
  assert.ok(segHit);
  assert.equal(segHit.mediaTimeSec, 428);
  assert.match(segHit.snippet, /WAL locking/i);

  // Speaker rename propagated cleanly to existing segments.
  const meetDetail = await caller.audioBrain.get({accountId: 0, sessionId: meet.id});
  assert.equal(meetDetail.segments[0].speaker, 'Dana (Call)');
  assert.deepEqual(meetDetail.tags, ['Q3', 'Roadmap']);

  // Distill into THAT Space's Memory (`spaces/work-spacewor/...`) and verify Memory History + Space isolation!
  const dreamDir = path.join(server.home, 'control/u/0/memory-private');
  mkdirSync(dreamDir, {recursive: true});
  writeFileSync(path.join(dreamDir, '.dream-state.json'), JSON.stringify({
    aux: {
      spaces: {
        home: 'space-home-0000',
        folders: {'space-work-12345678': 'spaces/work-12345678'},
        names: {'space-home-0000': 'Home', 'space-work-12345678': 'Work'},
      },
    },
  }));

  await caller.audioBrain.stopSession({accountId: 0, sessionId: meet.id, durationMs: 45_000, distill: false});
  const distilled = await caller.audioBrain.distill({accountId: 0, sessionId: meet.id, saveToMemory: true});
  assert.ok(distilled.summary.decisions.length >= 1);
  assert.ok(distilled.summary.actionItems.length >= 1);
  assert.ok(distilled.memorySavedPath?.startsWith('spaces/work-12345678/meetings/'), `Expected Work Space path, got ${distilled.memorySavedPath}`);

  // Verify the Space Memory file actually exists on disk and contains the distilled decisions + action items.
  const savedAbs = path.join(server.home, 'task/u/0/memory', distilled.memorySavedPath);
  const savedContent = readFileSync(savedAbs, 'utf8');
  assert.match(savedContent, /Q3 Roadmap Sync/);
  assert.match(savedContent, /December 18th|Dec 18/);
  assert.match(savedContent, /ENG-412/);

  // Verify Markdown export & filename helpers.
  const exported = await caller.audioBrain.exportMarkdown({accountId: 0, sessionId: meet.id, mode: 'full'});
  assert.match(exported.filename, /^2026-12-09-q3-roadmap-sync\.md$/);
  assert.match(exported.markdown, /## Key Decisions/);
  assert.match(exported.markdown, /## Transcript/);
  assert.ok(formatSummaryMarkdown(meetDetail).includes('# Q3 Roadmap Sync'));
  assert.ok(formatTranscriptMarkdown(meetDetail).includes('Dana (Call)'));
  assert.equal(exportFilename('Q3 Planning / Review!', Date.UTC(2026, 11, 9)), '2026-12-09-q3-planning-review.md');

  // Verify STT backend listing reflects active speech.json config cleanly.
  const stt = await caller.audioBrain.sttBackends();
  assert.equal(stt.active, 'apple-on-device');
  assert.ok(stt.available.some(b => b.id === 'apple-on-device' && b.ready));
  assert.ok(stt.available.some(b => b.id === 'custom-api' && !b.ready));

  await caller.speech.updateConfig({
    accountId: 0,
    stt: {mode: 'custom', custom: {baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo'}},
  });
  const sttCustom = await caller.audioBrain.sttBackends();
  assert.equal(sttCustom.active, 'custom-api');
  assert.ok(sttCustom.available.some(b => b.id === 'custom-api' && b.ready && b.detail.includes('api.groq.com')));
  await caller.speech.updateConfig({accountId: 0, stt: {mode: 'system', custom: {baseUrl: ''}}});

  // Verify delete removes recording + FTS rows cleanly.
  const del = await caller.audioBrain.delete({accountId: 0, sessionId: video.id});
  assert.equal(del.deleted, true);
  const afterDel = await caller.audioBrain.search({accountId: 0, query: 'WAL locking'});
  assert.equal(afterDel.hits.length, 0);
});

test('hybrid CoreML semantic jump-to-timestamp & agent tools (audio_brain_transcript/search/jump)', async () => {
  const store = createAudioBrainStore({
    accountRoot: () => path.join(server.home, 'task/u/99'),
    syncWrite: fn => fn(),
  });
  try {
    const session = store.createSession({
      accountId: 99,
      spaceId: 'space-eng',
      spaceName: 'Engineering',
      tabId: 108,
      url: 'https://www.loom.com/share/wal-demo',
      title: 'Database Concurrency Lecture',
      kind: 'video',
    });
    store.appendSegment(99, {
      sessionId: session.id,
      source: 'tab',
      text: 'First we review B-tree page layouts and cache eviction.',
      elapsedMs: 10_000,
      mediaTimeSec: 15,
    });
    store.appendSegment(99, {
      sessionId: session.id,
      source: 'tab',
      text: 'Next we cover how concurrent readers stay unblocked when log frames commit atomically.',
      elapsedMs: 95_000,
      mediaTimeSec: 214,
    });

    // Deterministic fake local CoreML embedder where "WAL locking" aligns with the concurrent log frames segment!
    const embedder = async texts => texts.map(t => {
      if (/wal|locking|concurrent|log frames/i.test(t)) return encodeTestVector([0.95, 0.05, 0.0]);
      return encodeTestVector([0.05, 0.95, 0.0]);
    });

    assert.ok(lexicalScore('WAL locking', 'WAL locking checkpoints', 'WAL locking checkpoints') > 1.0);
    const {matches, usedSemantic} = await semanticJumpSearch({
      accountId: 99,
      sessionId: session.id,
      query: 'where they explain WAL locking',
      store,
      embedder,
    });
    assert.equal(usedSemantic, true);
    assert.equal(matches.length >= 1, true);
    assert.equal(matches[0].mediaTimeSec, 214);
    assert.equal(matches[0].matchKind, 'semantic');

    // Exercise all 3 agent tools with live tab seek callback!
    const seeks = [];
    const tools = createAudioBrainTools({
      accountId: 99,
      spaceId: 'space-eng',
      store,
      embedder,
      seekTab: async (tabId, seconds, play) => {
        seeks.push({tabId, seconds, play});
        return {ok: true, currentTime: seconds};
      },
    });
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));

    const transcriptRes = await byName.audio_brain_transcript.execute('c1', {last_seconds: 120});
    assert.match(transcriptRes.content[0].text, /Database Concurrency Lecture/);
    assert.match(transcriptRes.content[0].text, /concurrent readers/);

    const searchRes = await byName.audio_brain_search.execute('c2', {query: 'WAL locking', session_id: session.id});
    assert.match(searchRes.content[0].text, /03:34/);

    const jumpRes = await byName.audio_brain_jump.execute('c3', {query: 'where they explain WAL locking'});
    assert.equal(jumpRes.details?.ok, true);
    assert.equal(jumpRes.details?.seconds, 214);
    assert.deepEqual(seeks, [{tabId: 108, seconds: 214, play: true}]);
  } finally {
    store.close();
  }
});
