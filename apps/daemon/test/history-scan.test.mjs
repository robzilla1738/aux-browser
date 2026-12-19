import assert from 'node:assert/strict';
import {createCipheriv, createHash} from 'node:crypto';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

process.env.TZ = 'America/Chicago';
const TEST_EVIDENCE_KEY = Buffer.alloc(32, 7), at = (hour, minute = 0, second = 0) => Date.UTC(2025, 11, 31, hour + 6, minute, second);
const encrypt = (id, text) => {
  const iv = createHash('sha256').update(`iv:${id}`).digest().subarray(0, 12), cipher = createCipheriv('aes-256-gcm', TEST_EVIDENCE_KEY, iv);
  const body = Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
};
/** More rows with stored text than one search reads (6,000), all newer than the page the search is for. */
const FILLER = 6100;
function seedLedger(db) {
  const blob = db.prepare('INSERT INTO context_awareness_blobs (id, content_hash, content, redacted_bytes, created_at, last_seen_at, frame_id, frame_index) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)');
  const event = db.prepare('INSERT INTO context_awareness_events (id, occurred_at, source, kind, app_name, bundle_id, window_title, url, domain, target, payload, blob_id, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)');
  const add = (id, when, source, app, bundle, title, url, text, payload = {shape: 'text'}, target = {}) => {
    blob.run(`blob-${id}`, createHash('sha256').update(text).digest('hex'), encrypt(id, text), Buffer.byteLength(text), when, when);
    event.run(id, when, source, 'content.snapshot', app, bundle, title, url, url ? new URL(url).hostname : null, JSON.stringify(target), JSON.stringify(payload), `blob-${id}`);
  };
  db.exec('BEGIN');
  // Read months of pages ago, by its title; everything after it is other work.
  add('ev-deep', at(1), 'aux_dom', 'Aux', 'dev.aux.browser', 'Quarterly zebra report', 'https://docs.example/reports/q4', 'The zebra budget is twelve thousand.', {shape: 'text'}, {targetId: 'T1'});
  for (let index = 0; index < FILLER; index++) add(`ev-fill-${index}`, at(2, 0, index), 'mac_ax', 'Filler', 'com.example.Filler', `Window ${index}`, null, `Unrelated line ${index}.`);
  // Another browser's window, one title, two addresses in one stay.
  add('ev-walrus-1', at(8, 0), 'mac_ax', 'Safari', 'com.apple.Safari', 'Research', 'https://a.example/walrus', 'Walrus facts: they weigh a ton.');
  add('ev-walrus-2', at(8, 2), 'mac_ax', 'Safari', 'com.apple.Safari', 'Research', 'https://b.example/walrus', 'Walrus facts: they live on ice.');
  // A full capture, and half an hour later (a new stay) only what changed.
  add('ev-otter-full', at(9, 0), 'mac_ax', 'Editor', 'com.example.Editor', 'Draft', null, 'Otter chapter.\n\nOtters keep stones in a pocket.');
  add('ev-otter-change', at(9, 30), 'mac_ax', 'Editor', 'com.example.Editor', 'Draft', null, 'Otters also juggle stones.', {shape: 'text', axMode: 'diffFromPrevious'});
  db.exec('COMMIT');
}
const CASES = [['deep', {queries: ['zebra report']}], ['partial', {queries: ['walrus facts'], app: 'Safari'}], ['change', {queries: ['otters stones'], app: 'Editor'}]];
const cases = {TEST_EVIDENCE_KEY, seedLedger, browserHistoryStandIn: () => ({items: []}),
  async runHistory(toolsOf, setBridge) {
    setBridge(true);
    const record = {}, tool = (await toolsOf()).history_search;
    for (const [label, input] of CASES) record[label] = (await tool.execute(`call-${label}`, input, new AbortController().signal)).content.map(part => part.text).join('\n');
    return record;
  }};

const server = await startTestDaemon();
after(() => server.close());
const ran = await server.running.daemon.historySearch.runSeeded(cases);

test('a page named by its title is read before the pages of a long history, which runs out of budget first', () => {
  assert.match(ran.deep, /⟨e:ev-deep⟩/);
  assert.match(ran.deep, /The zebra budget is twelve thousand\./);
  assert.match(ran.deep, /\[more: /, 'the page scan stopped at what one search reads');
});

test('another app\'s window that went through several addresses gives the anchor alone, marked partial', () => {
  const blocks = ran.partial.split('\n').filter(line => /⟨e:ev-walrus-\d⟩ \d{4}-\d\d-\d\d \d\d:\d\d:\d\d /.test(line));
  assert.equal(blocks.length, 1, ran.partial);
  assert.match(blocks[0], /\(partial capture\)$/);
});

test('a change capture leads with the full capture before it, found up to an hour back', () => {
  const blocks = ran.change.split('\n').filter(line => /⟨e:ev-otter-\w+⟩ \d{4}-\d\d-\d\d \d\d:\d\d:\d\d /.test(line)).map(line => line.trim());
  assert.deepEqual(blocks.slice(0, 2).map(line => [/⟨e:([\w-]+)⟩/.exec(line)[1], / changes$/.test(line)]), [['ev-otter-full', false], ['ev-otter-change', true]], ran.change);
});
