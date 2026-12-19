// OC-03, session side: the staged rewind's machine (stores/rewind.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import {REWIND_PHASES, initialRewind, persistedRewind, restoredRewind, rewindView, stepRewind} from './stores/rewind.mjs';

const boundary = (offset, messageId = String(offset)) => ({messageId, turnRowId: offset, turnId: `t${offset}`, offset, stagedAt: offset});

test('a rewind is staged, undoable to the one before it, and commits once', () => {
  assert.deepEqual(REWIND_PHASES, ['idle', 'staged', 'committing']);
  let state = initialRewind();
  const step = (event, effects) => {
    const move = stepRewind(state, event);
    assert.deepEqual(move.effects, effects, JSON.stringify(event));
    state = move.state;
    return state;
  };
  step({type: 'undo'}, ['refuse']);
  step({type: 'commit'}, []);
  assert.equal(step({type: 'stage', boundary: boundary(500)}, ['hide']).phase, 'staged');
  step({type: 'stage', boundary: boundary(800)}, ['refuse']);
  step({type: 'stage', boundary: boundary(200)}, ['hide']);
  assert.deepEqual([state.boundary.offset, state.priors.map(each => each.offset)], [200, [500]]);
  assert.deepEqual(rewindView(state), {messageId: '200', turnId: 't200', stagedAt: 200, steps: 2, files: false});
  step({type: 'undo'}, ['hide']);
  assert.deepEqual([state.boundary.offset, state.priors], [500, []], 'undo goes back to the earlier boundary');
  step({type: 'commit'}, ['cut']);
  assert.equal(state.phase, 'committing');
  step({type: 'commit'}, ['wait']);
  step({type: 'stage', boundary: boundary(100)}, ['refuse']);
  step({type: 'undo'}, ['refuse']);
  step({type: 'committed', attempt: state.attempt - 1}, []);
  step({type: 'failed', attempt: state.attempt}, ['fail']);
  assert.equal(state.phase, 'staged', 'a failed commit stays staged');
  step({type: 'commit'}, ['cut']);
  step({type: 'timed-out', attempt: state.attempt}, ['fail']);
  step({type: 'commit'}, ['cut']);
  step({type: 'committed', attempt: state.attempt}, ['show']);
  assert.deepEqual(state, {...initialRewind(), attempt: 3});
  assert.equal(rewindView(state), null);
  step({type: 'stage', boundary: boundary(50)}, ['hide']);
  step({type: 'undo'}, ['show']);
  step({type: 'stage', boundary: boundary(50)}, ['hide']);
  step({type: 'drop'}, ['show']);
  step({type: 'drop'}, []);
});

test('undo steps back a turn at a time and redo walks forward through every one', () => {
  let state = initialRewind();
  for (const offset of [900, 600, 300]) state = stepRewind(state, {type: 'stage', boundary: {...boundary(offset), files: offset !== 600}}).state;
  assert.deepEqual(rewindView(state), {messageId: '300', turnId: 't300', stagedAt: 300, steps: 3, files: true});
  const walked = [];
  for (let move = stepRewind(state, {type: 'undo'}); ; move = stepRewind(move.state, {type: 'undo'})) {
    walked.push([move.effects[0], rewindView(move.state)?.messageId ?? null, rewindView(move.state)?.files ?? null]);
    if (move.state.phase === 'idle') break;
  }
  assert.deepEqual(walked, [['hide', '600', false], ['hide', '900', true], ['show', null, null]]);
});

test('notification grants normalize origins on read and revoke', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const {create: createInbox} = await import('./stores/inbox.mjs');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE notification_grants (origin TEXT PRIMARY KEY, granted_at TEXT NOT NULL, granted_by_session_id TEXT, revoked_at TEXT)');
  const inbox = createInbox({stateDb: () => ({$client: db})});
  inbox.syncNotificationGrantFromPermission({accountId: 0, origin: 'https://Example.COM/app', permission: 'allow_for_ai'});
  assert.equal(inbox.getNotificationGrant(0, 'https://example.com/')?.origin, 'https://example.com');
  inbox.revokeNotificationGrant(0, 'https://EXAMPLE.com/');
  assert.equal(inbox.getNotificationGrant(0, 'https://example.com'), undefined);
  assert.equal(inbox.listNotificationGrants(0).length, 0);
  inbox.revokeNotificationGrant(0, 'not a url');
  assert.equal(db.prepare('SELECT count(*) AS n FROM notification_grants').get().n, 1);
});

test('a staged rewind is kept with its chat and read back as staged; a commit cut short is staged again, and a kept one this build can’t trust is none', () => {
  const at = (offset, messageId) => ({messageId, turnRowId: offset, turnId: `t${offset}`, offset, stagedAt: 1, files: offset === 200});
  let state = stepRewind(initialRewind(), {type: 'stage', boundary: at(200, '200')}).state;
  state = stepRewind(state, {type: 'stage', boundary: at(100, '100')}).state;
  const kept = JSON.parse(JSON.stringify(persistedRewind(state)));
  assert.deepEqual(kept, {version: 1, boundary: at(100, '100'), priors: [at(200, '200')]});
  assert.deepEqual(restoredRewind(kept), {phase: 'staged', attempt: 0, boundary: at(100, '100'), priors: [at(200, '200')]});
  assert.deepEqual(persistedRewind(stepRewind(state, {type: 'commit'}).state), persistedRewind(state), 'committing is kept as staged');
  assert.equal(persistedRewind(initialRewind()), null);
  assert.equal(restoredRewind(null), null);
  assert.equal(restoredRewind({...kept, version: 2}), null, 'a newer build’s');
  assert.equal(restoredRewind({...kept, priors: [at(50, '50')]}), null, 'boundaries out of order');
  assert.equal(restoredRewind({...kept, boundary: {...kept.boundary, offset: 'x'}}), null, 'damaged');
});
