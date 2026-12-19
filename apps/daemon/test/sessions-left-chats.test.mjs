import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const home = mkdtempSync(path.join(os.tmpdir(), 'aux-left-chats-'));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'control/u/0'), marker = path.join(account, '.chats-left-by-delete-removed'), sync = path.join(account, 'sync');

/** A daemon on the home; `work` gets its caller and the account's database. */
async function on(work) {
  const server = await startTestDaemon({env: {AUX_HOME: home}}), api = await server.running.api();
  try {
    return await work(api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined}), (await api.bindings()).stateDb(0).$client, api);
  } finally {
    await server.close();
  }
}
const ids = database => database.prepare('SELECT id FROM sessions').all().map(row => row.id);
/** Until the start's pass has ended: its marker, or (while a restore is unfinished) a moment for it to have looked. */
const settle = async (wait = 2000) => { for (let waited = 0; waited < wait && !existsSync(marker); waited += 25) await new Promise(resolve => setTimeout(resolve, 25)); };

test('the chats an earlier delete left behind go once, through the delete, never one chat sync knows, and not while a restore is unfinished', async () => {
  const made = await on(async (caller, database) => {
    const create = parentId => caller.sessions.create({accountId: 0, ...parentId ? {parentId} : {}});
    const parent = await create(), left = await create(parent.id), below = await create(left.id), kept = await create();
    // A pull cut short: a synced sub-agent here before its parent, which the next discovery brings.
    const pulled = await create(parent.id);
    // A conflict copy's child: it points at the cloud id of a parent that is here under another id.
    const copy = await create(), copied = await create(copy.id);
    database.prepare('UPDATE sessions SET parent_id = ? WHERE id = ?').run('cloud-parent', copied.id);
    // Another user of this slot synced one too, in their own index; and an owner before them, whose index start-up retired.
    const theirs = await create(parent.id), retired = await create(parent.id);
    // As a delete before the fix left them: the chat's row alone gone, and no marker yet.
    database.prepare('DELETE FROM sessions WHERE id = ?').run(parent.id);
    return {left, below, kept, pulled, copied, theirs, retired};
  });
  mkdirSync(sync, {recursive: true});
  // The index a build before 709 kept for the slot, and each user's own.
  writeFileSync(path.join(sync, 'cloud-session-index-v1.json'), JSON.stringify({version: 1, userId: 'u1', generation: 1, sessions: {[made.pulled.id]: {cloudId: made.pulled.id, revision: 3}}}));
  writeFileSync(path.join(sync, `cloud-session-index-v1-${'1'.repeat(16)}.json`), JSON.stringify({version: 1, userId: 'u1', generation: 1, sessions: {[made.copied.id]: {cloudId: made.copied.id, revision: 2}}}));
  writeFileSync(path.join(sync, `cloud-session-index-v1-${'2'.repeat(16)}.json`), JSON.stringify({version: 1, userId: 'u2', generation: 4, sessions: {[made.theirs.id]: {cloudId: made.theirs.id, revision: 1}}}));
  writeFileSync(path.join(sync, 'cloud-session-index-v1.json.retired-1764200000000'), JSON.stringify({version: 1, userId: 'u0', generation: 1, sessions: {[made.retired.id]: {cloudId: made.retired.id, revision: 5}}}));
  // A restore under way: nothing goes, and the pass is left to the next start.
  const unfinished = path.join(sync, `cloud-restore-${'a'.repeat(64)}.json`);
  writeFileSync(unfinished, JSON.stringify({version: 1, identity: 'u1:1', id: 'restoring-chat'}));
  rmSync(marker, {force: true});
  await on(async (_caller, database, api) => {
    await api.warm(['sessions']);
    await settle();
    assert.deepEqual([existsSync(marker), ids(database).includes(made.left.id)], [false, true], 'nothing while the restore is unfinished');
  });
  rmSync(unfinished);
  await on(async (_caller, database, api) => {
    await api.warm(['sessions']);
    await settle();
    assert.ok(existsSync(marker), 'it ran');
    const remaining = ids(database);
    assert.deepEqual([made.left, made.below, made.kept, made.pulled, made.copied, made.theirs, made.retired].map(chat => remaining.includes(chat.id)), [false, false, true, true, true, true, true],
      'the chats sync never knew went; the kept chat, the pulled one, the conflict copy\'s, another user\'s and a retired index\'s stayed');
    assert.deepEqual(readdirSync(sync).filter(name => name.startsWith('cloud-delete-')), [], 'no deletion was queued for the cloud');
  });
});
