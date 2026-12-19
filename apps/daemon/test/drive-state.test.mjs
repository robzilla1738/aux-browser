import assert from 'node:assert/strict';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const bundle = await loadBundle();

test('drive.db keeps the head, merge bases and conflicts, and reads an old manifest entry as an unknown ETag', async () => {
  const {home, remove} = tempHome(), homes = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
  const file = path.join(homes.controlHome, 'u/0/sync/drive.db');
  const data = bundle.createDataLayer(homes, {registryLock: fn => fn()});
  data.accounts.ensureInitial();
  await data.loadDriveState();
  assert.equal(existsSync(file), false, 'made only when sync first touches the account');
  // An older layout: merge bases by collection.
  mkdirSync(path.dirname(file), {recursive: true});
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE merge_bases (collection TEXT, path TEXT, sha256 TEXT, bytes BLOB); INSERT INTO merge_bases VALUES ('memory', 'a.md', 'x', x'00');");
  old.close();
  const state = data.driveState(0);
  assert.equal(state.mergeBase('a.md'), undefined, 'the older layout is dropped');
  state.saveMeta({etag: 'e1', liveSet: [{path: 'AGENTS.md', sha256: 'aa'}]});
  assert.deepEqual(state.meta(), {etag: 'e1', liveSet: [{path: 'AGENTS.md', sha256: 'aa'}]});
  state.setMergeBase('AGENTS.md', 'aa', Buffer.from('hello'));
  assert.equal(Buffer.from(state.mergeBase('AGENTS.md').bytes).toString(), 'hello');
  state.addConflict('memory/MEMORY.md', 'bb', Buffer.from('mine'));
  assert.deepEqual(state.conflicts().map(({path: file, remoteSha256}) => [file, remoteSha256]), [['memory/MEMORY.md', 'bb']]);
  assert.equal(Buffer.from(state.conflict('memory/MEMORY.md').localBytes).toString(), 'mine');
  state.removeConflict('memory/MEMORY.md');
  assert.deepEqual(state.conflicts(), []);
  state.saveMeta({etag: 'e2', liveSet: [{path: 'AGENTS.md', sha256: 'aa'}, {collection: 'memory', path: 'x'}]});
  assert.deepEqual(state.meta(), {etag: null, liveSet: [{path: 'AGENTS.md', sha256: 'aa'}]});
  data.close();
  remove();
});
