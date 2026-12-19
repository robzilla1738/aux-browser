import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
after(() => server.close());
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});

test('upload: original names, a stored one answered as it is, and each refusal', async () => {
  const made = await caller.sessions.create({accountId: 0}), sessionId = made.session?.id ?? made.id;
  const folder = path.join(server.running.daemon.data.paths.accountTaskRoot(0), 'sessions', sessionId);
  const upload = attachment => caller.sessions.files.uploadAttachment({accountId: 0, sessionId, attachment: {type: 'file', mimeType: 'image/png', ...attachment}});
  const data = Buffer.from('png').toString('base64');
  assert.deepEqual(await upload({id: 'a1', name: 'my photo?', data}), {id: 'a1', type: 'file', mimeType: 'image/png', name: 'my photo?', path: './attachments/my photo_.png'});
  assert.equal((await upload({id: 'a2', name: 'my photo?', data})).path, './attachments/my photo_-a2.png');
  assert.equal(readFileSync(path.join(folder, 'attachments', 'my photo_-a2.png'), 'utf8'), 'png');
  const stored = {id: 'a1', name: 'my photo?', path: './attachments/my photo_.png'};
  assert.deepEqual(await upload(stored), {type: 'file', mimeType: 'image/png', ...stored});
  await assert.rejects(upload({id: 'x', name: 'x', path: 'attachments/../../../etc/hosts'}), /escapes the session directory/);
  await assert.rejects(upload({id: 'x', name: 'gone', path: 'attachments/gone.png'}), /ENOENT/);
  await assert.rejects(upload({id: 'x', name: 'note'}), {message: 'Missing file data for "note": either "data" or "path" must be provided'});
  // A file in Aux's own folders (another chat's, the account's) is not attached by its path.
  const REFUSED = {message: 'Only a regular file outside Aux\'s own folders can be attached by its path.'};
  mkdirSync(path.join(folder, 'outside'), {recursive: true});
  writeFileSync(path.join(folder, 'outside', 'secret.txt'), 'secret');
  await assert.rejects(upload({id: 'x', name: 'secret', path: path.join(folder, 'outside', 'secret.txt')}), REFUSED);
  // The person's own file elsewhere is copied in; a relative path, a link or a folder is not.
  const mine = mkdtempSync(path.join(os.tmpdir(), 'aux-attach-'));
  try {
    writeFileSync(path.join(mine, 'report.rs'), 'fn main() {}');
    symlinkSync(path.join(mine, 'report.rs'), path.join(mine, 'link.rs'));
    const copied = await upload({id: 'p1', name: 'report.rs', mimeType: 'text/plain', path: path.join(mine, 'report.rs')});
    assert.equal(readFileSync(path.join(folder, copied.path), 'utf8'), 'fn main() {}');
    for (const given of [path.join(mine, 'link.rs'), mine, 'report.rs']) await assert.rejects(upload({id: 'p2', name: 'x', path: given}), REFUSED, given);
  } finally {
    rmSync(mine, {recursive: true, force: true});
  }
});
