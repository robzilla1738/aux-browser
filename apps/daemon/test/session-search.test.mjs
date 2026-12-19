// Tests for upgraded async FTS5 chat-search (titles, intermediate assistant/tool metadata, chunked async backfill,
// 2-char/CJK queries) and the agent-callable `session_search` tool (DISCOVERY, SCROLL, SEARCH-IN-SESSION, READ, BROWSE,
// relative time bounds, Space/incognito scoping, routine demotion, search-echo filtering, adaptive hydration).
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';

const {createChatSearch, SEARCH_INDEX, TITLE_SEARCH_INDEX} = await import(
  new URL('../../../vendor/aux-daemon/chat-search.mjs', import.meta.url).href
);
const {
  createSessionSearchTool,
  isSearchEcho,
  parseRelativeTimeBound,
} = await import(new URL('../src/tools/session-search.ts', import.meta.url).href);

function makeRichDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      parent_id TEXT,
      title TEXT NOT NULL DEFAULT 'New Session',
      routine_id TEXT,
      trigger TEXT,
      incognito INTEGER NOT NULL DEFAULT 0,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE session_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      user_message TEXT NOT NULL,
      steering_messages TEXT NOT NULL DEFAULT '[]',
      final_assistant_message TEXT,
      activity_messages TEXT,
      trailing_messages TEXT NOT NULL DEFAULT '[]',
      started_at INTEGER NOT NULL DEFAULT 0,
      last_message_timestamp INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

const userMsg = text => JSON.stringify([{role: 'user', content: text}]);
const assistantMsg = text => JSON.stringify([{role: 'assistant', content: [{type: 'text', text}]}]);

test('chat-search indexes sessions.title, intermediate assistant/tool activity, 2-char & CJK, and backfills in async chunks', async () => {
  const db = makeRichDb();
  const nowSec = Math.floor(Date.now() / 1000);
  const insSession = db.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)');
  const insTurn = db.prepare(
    'INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, activity_messages, trailing_messages, started_at, last_message_timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );

  // Seed >20 turns to exercise multi-chunk async backfill with chunkSize=5.
  insSession.run('title-only', 'Quarterly OKR Architecture', nowSec - 100, nowSec - 100);
  insTurn.run('title-only', 't-title', userMsg('Hello'), assistantMsg('Ready to begin.'), '[]', '[]', nowSec - 100, nowSec - 100);

  insSession.run('tool-meta', 'Build debug', nowSec - 50, nowSec - 50);
  insTurn.run(
    'tool-meta',
    't-tool',
    userMsg('Run the build'),
    assistantMsg('Finished.'),
    JSON.stringify([
      {role: 'assistant', content: [{type: 'toolCall', id: 'tc1', name: 'bash', arguments: {command: 'xcodebuild -scheme QuantumFlux'}}]},
      {role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{type: 'text', text: 'Linked libQuantumFlux.dylib cleanly'}]},
    ]),
    JSON.stringify([{role: 'assistant', content: [{type: 'text', text: 'Intermediate note: checked DerivedData cache.'}]}]),
    nowSec - 50,
    nowSec - 50,
  );

  insSession.run('cjk-chat', '東京設定', nowSec - 20, nowSec - 20);
  insTurn.run('cjk-chat', 't-cjk', userMsg('猫と東京の天気'), assistantMsg('晴れです。'), '[]', '[]', nowSec - 20, nowSec - 20);

  for (let i = 0; i < 18; i++) {
    insSession.run(`filler-${i}`, `Filler ${i}`, nowSec - 500 + i, nowSec - 500 + i);
    insTurn.run(`filler-${i}`, `t-f-${i}`, userMsg(`Routine filler item ${i}`), assistantMsg(`Ack ${i}`), '[]', '[]', nowSec - 500 + i, nowSec - 500 + i);
  }

  const search = createChatSearch(() => db, {chunkSize: 5});

  // First cold query with small chunkSize runs 1 chunk synchronously + schedules async backfill without blocking.
  const firstHits = search.search(0, 'QuantumFlux');
  assert.deepEqual(firstHits.map(item => item.sessionId), ['tool-meta']);
  assert.equal(search.backfillStatus(0).inProgress, true, 'remaining chunks backfill asynchronously');

  const done = await search.waitForBackfill(0);
  assert.equal(done, true);
  assert.equal(search.backfillStatus(0).ready, true);
  assert.ok(db.prepare(`SELECT count(*) AS count FROM ${SEARCH_INDEX}`).get().count > 20);
  assert.ok(db.prepare(`SELECT count(*) AS count FROM ${TITLE_SEARCH_INDEX}`).get().count >= 21);

  // Default search() stays message-only (preserving /session/for-chrome/search-chats & chats.search contracts);
  // title matching works via FTS5 when opted in (`includeTitles: true`) and inside `session_search`.
  assert.deepEqual(search.search(0, 'Architecture'), []);
  const titleHits = search.search(0, 'Architecture', {includeTitles: true});
  assert.equal(titleHits[0].sessionId, 'title-only');
  assert.equal(titleHits[0].match.role, 'title');

  // Intermediate assistant trailing text & tool call args are indexed.
  assert.equal(search.search(0, 'DerivedData')[0].sessionId, 'tool-meta');
  assert.equal(search.search(0, 'QuantumFlux')[0].match.role, 'activity');

  // 1-char & 2-char CJK queries work cleanly.
  assert.equal(search.search(0, '猫')[0].sessionId, 'cjk-chat');
  assert.equal(search.search(0, '東京')[0].sessionId, 'cjk-chat');
  db.close();
});

test('session_search supports DISCOVERY (routine demotion, echo filter, adaptive hydration, relative time, incognito), SCROLL, SEARCH-IN-SESSION, READ, BROWSE', async () => {
  const db = makeRichDb();
  const now = Date.UTC(2026, 11, 8, 18, 0, 0);
  const hour = 3_600_000;
  const day = 24 * hour;

  const insSession = db.prepare(
    'INSERT INTO sessions (id, parent_id, title, routine_id, trigger, incognito, ephemeral, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insTurn = db.prepare(
    'INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, activity_messages, started_at, last_message_timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  // 1. Repetitive routine matching "deployment" 4 times very recently (must be DEMOTED below interactive chat!).
  insSession.run('routine-chat', null, 'Hourly deployment monitor', 'rt-1', JSON.stringify({type: 'routine'}), 0, 0, null, now - 2 * hour, now - hour);
  for (let i = 1; i <= 4; i++) {
    insTurn.run('routine-chat', `rt-t${i}`, userMsg(`Check deployment pipeline ${i}`), assistantMsg(`Deployment status ${i}: green`), '[]', now - hour, now - hour);
  }

  // 2. Interactive chat matching "deployment" once 2 days ago (must rank #1 and get hydrated!).
  insSession.run('human-chat', null, 'Production deployment checklist', null, null, 0, 0, null, now - 2 * day, now - 2 * day);
  insTurn.run('human-chat', 'h-t1', userMsg('Prepare staging build'), assistantMsg('Staging build passed.'), '[]', now - 2 * day, now - 2 * day);
  insTurn.run(
    'human-chat',
    'h-t2',
    userMsg('What is our deployment rollback command?'),
    assistantMsg('Run `pnpm release:rollback --slot blue` after verifying health.'),
    JSON.stringify([{role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'read_file', arguments: {path: 'docs/deploy.md', blob: 'x'.repeat(600)}}]}]),
    now - 2 * day + 60_000,
    now - 2 * day + 60_000,
  );
  insTurn.run('human-chat', 'h-t3', userMsg('Thanks, lock that in.'), assistantMsg('Saved for next release.'), '[]', now - 2 * day + 120_000, now - 2 * day + 120_000);

  // 3. Old chat outside 7d window.
  insSession.run('old-chat', null, 'Ancient deployment notes', null, null, 0, 0, null, now - 30 * day, now - 30 * day);
  insTurn.run('old-chat', 'old-t1', userMsg('Legacy deployment script'), assistantMsg('Deprecated.'), '[]', now - 30 * day, now - 30 * day);

  // 4. Search-echo-only chat (must be filtered out of DISCOVERY!).
  insSession.run('echo-chat', null, 'Meta search chat', null, null, 0, 0, null, now - 30 * 60_000, now - 30 * 60_000);
  insTurn.run(
    'echo-chat',
    'e-t1',
    userMsg('session_search(query: "deployment")'),
    assistantMsg('[session_search discovery] Found 2 matching Space chat(s) for "deployment"'),
    '[]',
    now - 30 * 60_000,
    now - 30 * 60_000,
  );

  // 5. Incognito chat (must NEVER surface!).
  insSession.run('incog-chat', null, 'Private deployment secret', null, null, 1, 0, null, now - 10 * 60_000, now - 10 * 60_000);
  insTurn.run('incog-chat', 'i-t1', userMsg('Secret deployment token'), assistantMsg('Hidden.'), '[]', now - 10 * 60_000, now - 10 * 60_000);

  assert.equal(isSearchEcho('session_search(query: "foo")'), true);
  assert.equal(isSearchEcho('Normal deployment discussion'), false);
  assert.equal(parseRelativeTimeBound('24h', now), now - 24 * hour);
  assert.equal(parseRelativeTimeBound('2w', now), now - 14 * day);

  const tool = createSessionSearchTool({
    database: () => db,
    accountId: 0,
    currentSessionId: 'current-chat',
    now: () => now,
  });

  // DISCOVERY with 7d bound: interactive human-chat ranks #1 over routine-chat; old-chat, echo-chat & incog-chat excluded!
  const discovery = await tool.execute('s1', {query: 'deployment', since: '7d'});
  const out = discovery.content[0].text;
  assert.deepEqual(
    discovery.details.results.map(item => [item.sessionId, item.isRoutine, item.hydrated]),
    [['human-chat', false, true], ['routine-chat', true, false]],
  );
  // Top hit is adaptively hydrated with surrounding turns (h-t1, h-t2, h-t3) and capped tool-arg previews (<300 chars of 'x').
  assert.match(out, /Top Match \(hydrated\): "Production deployment checklist"/);
  assert.match(out, /Staging build passed\./);
  assert.match(out, /pnpm release:rollback --slot blue/);
  assert.match(out, /Saved for next release\./);
  assert.ok(!out.includes('x'.repeat(300)), 'tool-arg preview must be capped');
  assert.ok(!out.includes('incog-chat'), 'incognito chats never leak');
  assert.ok(!out.includes('echo-chat'), 'search echoes filtered');
  assert.ok(!out.includes('old-chat'), 'relative time bound respected');

  // SCROLL around h-t2 with window=1.
  const scrolled = await tool.execute('s2', {session_id: 'human-chat', around_message_id: 'h-t2', window: 1});
  assert.equal(scrolled.details.mode, 'scroll');
  assert.match(scrolled.content[0].text, /Turn h-t2 .*\[MATCH\]/);
  assert.match(scrolled.content[0].text, /Turn h-t1/);
  assert.match(scrolled.content[0].text, /Turn h-t3/);

  // SEARCH-IN-SESSION inside human-chat.
  const inSession = await tool.execute('s3', {session_id: 'human-chat', query: 'rollback'});
  assert.equal(inSession.details.mode, 'search_in_session');
  assert.equal(inSession.details.matches.length, 1);
  assert.equal(inSession.details.matches[0].turnId, 'h-t2');

  // READ with pagination.
  const readRes = await tool.execute('s4', {session_id: 'human-chat', offset: 1, limit: 1});
  assert.equal(readRes.details.mode, 'read');
  assert.equal(readRes.details.returned, 1);
  assert.match(readRes.content[0].text, /h-t2/);

  // BROWSE lists interactive chats first, excludes incognito.
  const browse = await tool.execute('s5', {since: '7d'});
  assert.equal(browse.details.mode, 'browse');
  const browseIds = browse.details.sessions.map(item => item.sessionId);
  assert.ok(!browseIds.includes('incog-chat'));
  assert.ok(browseIds.indexOf('human-chat') < browseIds.indexOf('routine-chat'));

  // Direct read of an incognito session is refused.
  const denied = await tool.execute('s6', {session_id: 'incog-chat'});
  assert.equal(denied.isError, true);
  db.close();
});

test('session_search DISCOVERY prevents routine-flood recall blindness and include_routines:false / until starvation', async () => {
  const db = makeRichDb();
  const now = Date.UTC(2026, 11, 8, 18, 0, 0);
  const hour = 3_600_000;
  const day = 24 * hour;

  const insSession = db.prepare(
    'INSERT INTO sessions (id, parent_id, title, routine_id, trigger, incognito, ephemeral, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insTurn = db.prepare(
    'INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, activity_messages, started_at, last_message_timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  // Older interactive chat (10 days ago) + older title-only interactive chat (12 days ago).
  insSession.run('interactive-old', null, 'Migrating telemetry exporter', null, null, 0, 0, null, now - 10 * day, now - 10 * day);
  insTurn.run('interactive-old', 'int-t1', userMsg('Debug phoenix deployment timeout'), assistantMsg('Raised phoenix timeout to 90s.'), '[]', now - 10 * day, now - 10 * day);

  insSession.run('interactive-title-only', null, 'Phoenix release runbook', null, null, 0, 0, null, now - 12 * day, now - 12 * day);
  insTurn.run('interactive-title-only', 'int-t2', userMsg('Update checklist'), assistantMsg('Updated.'), '[]', now - 12 * day, now - 12 * day);

  // Flood with 95 recent routine runs (all newer than 2 days, matching "phoenix" multiple times).
  for (let i = 0; i < 95; i++) {
    const ts = now - (95 - i) * 10 * 60_000;
    insSession.run(`routine-flood-${i}`, null, `Hourly phoenix check ${i}`, 'rt-phoenix', JSON.stringify({type: 'routine'}), 0, 0, null, ts, ts);
    insTurn.run(`routine-flood-${i}`, `rf-t-${i}`, userMsg(`Check phoenix health #${i}`), assistantMsg(`Phoenix status ok #${i}`), '[]', ts, ts);
  }

  const tool = createSessionSearchTool({
    database: () => db,
    accountId: 0,
    now: () => now,
  });

  // 1. Default DISCOVERY ranks BOTH older interactive chats ahead of all 95 recent routines.
  const def = await tool.execute('f1', {query: 'phoenix', limit: 5});
  const defIds = def.details.results.map(item => item.sessionId);
  assert.ok(defIds.includes('interactive-old'), `interactive-old missing from default DISCOVERY: ${defIds}`);
  assert.ok(defIds.includes('interactive-title-only'), `interactive-title-only missing from default DISCOVERY: ${defIds}`);
  assert.equal(def.details.results[0].isRoutine, false);
  assert.equal(def.details.results[1].isRoutine, false);

  // 2. include_routines: false returns the interactive chats without being starved by 95 routines.
  const noRoutines = await tool.execute('f2', {query: 'phoenix', include_routines: false});
  assert.deepEqual(
    new Set(noRoutines.details.results.map(item => item.sessionId)),
    new Set(['interactive-old', 'interactive-title-only']),
  );

  // 3. until: "5d" finds the 10d-old and 12d-old interactive chats without being starved by 95 newer routines.
  const olderOnly = await tool.execute('f3', {query: 'phoenix', until: '5d'});
  assert.deepEqual(
    new Set(olderOnly.details.results.map(item => item.sessionId)),
    new Set(['interactive-old', 'interactive-title-only']),
  );
  db.close();
});
