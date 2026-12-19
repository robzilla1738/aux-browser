// The catalog kept between runs (catalog.mjs): what one daemon listed, the next has before it scans, line by line from
// the cache home; each store's sessions show as soon as that store is listed.
import assert from 'node:assert/strict';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createCatalog} from '../../src/native-sessions/catalog.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-ns-catalog-'))), home = path.join(scratch, 'home'), project = path.join(scratch, 'app');
const cacheFile = path.join(scratch, 'cache', 'native-sessions.jsonl');
test.after(() => rmSync(scratch, {recursive: true, force: true}));

const sessions = path.join(home, '.claude', 'projects', project.replace(/[^A-Za-z0-9-]/g, '-'));
const session = (id, prompt) => {
  const folder = sessions;
  mkdirSync(folder, {recursive: true});
  const record = (uuid, parentUuid, type, message, at) => JSON.stringify({uuid, parentUuid, sessionId: id, cwd: project, entrypoint: 'cli', type, timestamp: new Date(at).toISOString(), message});
  writeFileSync(path.join(folder, `${id}.jsonl`), `${record('u1', null, 'user', {role: 'user', content: prompt}, Date.parse('2026-12-01'))}\n${
    record('a1', 'u1', 'assistant', {id: 'm1', model: 'claude-sonnet-5', role: 'assistant', content: [{type: 'text', text: 'Done.'}]}, Date.parse('2026-12-01') + 1000)}\n`);
};
/** A catalog of the test home; `listings` gets what each listing after a write found (the catalog's debug log). */
const catalogOf = (changes, listings) => createCatalog({ctx: () => ({home, env: {}, runRoot: path.join(scratch, 'runs'), auxLogins: {claude: [], codex: []}}), agentOf: async () => undefined,
  cacheFile, changed: stores => changes?.push(stores), log: {debug: (message, id, found) => listings?.push(found)}});

test('a scan is kept as JSON lines and read back by the next run before it scans', async () => {
  mkdirSync(project, {recursive: true});
  session('s-1', 'Fix the build');
  session('s-2', `Ship it\n${'and a long pasted log '.repeat(2000)}`);
  const changes = [], first = catalogOf(changes);
  await first.scan({refresh: true});
  await first.settled();
  first.stop();
  assert.ok(changes.some(stores => stores?.length === 1 && stores[0].startsWith('claude:')), 'the Claude store showed on its own, before the scan ended');
  const lines = readFileSync(cacheFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines[0].version, 2);
  assert.deepEqual(lines.filter(line => line.entry).map(line => line.entry.nativeId).sort(), ['s-1', 's-2']);

  const next = catalogOf();
  await next.ready();
  const rows = next.rows().map(row => [row.key, row.title, row.folderKey]).sort();
  assert.deepEqual(rows, [['claude:s-1', 'Fix the build', project], ['claude:s-2', 'Ship it', project]]);
  assert.match(next.rows().find(row => row.key === 'claude:s-2').firstPrompt, /long pasted log/, 'the whole first prompt is kept for search');
  next.stop();
});

/** Waits for `ready()` to hold (a write settled and listed takes a second and a half; a loaded machine, longer). */
async function until(ready) {
  for (let waited = 0; !ready() && waited < 30_000; waited += 50) await sleep(50);
  assert.ok(ready(), 'it came in time');
}
const byKey = rows => [...rows].sort((a, b) => a.key.localeCompare(b.key));

test('a session that changes is added to the end of the saved catalog, which loads as the catalog stands; a write that changes none changes nothing', async () => {
  mkdirSync(project, {recursive: true});
  session('s-1', 'Fix the build');
  const changes = [], listings = [], live = catalogOf(changes, listings);
  try {
    await live.scan({refresh: true});
    await live.settled();
    await live.watch();
    const saved = readFileSync(cacheFile, 'utf8'), was = live.rows().find(row => row.key === 'claude:s-1');
    changes.length = 0;
    // Claude Code writes on in one session, at once: before the watch just made is live, which the catalog's listing of
    // its stores once their watches have settled takes in.
    appendFileSync(path.join(sessions, 's-1.jsonl'), `${JSON.stringify({uuid: 'u2', parentUuid: 'a1', sessionId: 's-1', cwd: project, entrypoint: 'cli', type: 'user',
      timestamp: new Date(Date.parse('2026-12-02')).toISOString(), message: {role: 'user', content: 'And the tests'}})}\n`);
    await until(() => changes.length);
    const after = readFileSync(cacheFile, 'utf8'), added = after.slice(saved.length).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(after.startsWith(saved), 'the saved catalog is added to, not written anew');
    assert.deepEqual(added.map(line => line.entry.nativeId), ['s-1']);
    const next = catalogOf();
    await next.ready();
    assert.deepEqual(byKey(next.rows()), byKey(live.rows()));
    assert.ok(next.rows().find(row => row.key === 'claude:s-1').lastActive > was.lastActive, 'the change is what loads');
    next.stop();

    // A file that is no session: listed again, nothing changed, nothing told or saved.
    changes.length = 0;
    const before = listings.length;
    writeFileSync(path.join(sessions, 'notes.txt'), 'not a session');
    await until(() => listings.length > before);
    assert.deepEqual(listings.at(-1), {changed: 0, removed: false});
    assert.deepEqual(changes, []);
    assert.equal(readFileSync(cacheFile, 'utf8'), after);
  } finally { live.stop(); }
});
