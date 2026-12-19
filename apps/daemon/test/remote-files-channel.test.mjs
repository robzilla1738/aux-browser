import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createFilesChannel, FILE_TEXT, CHUNK_BYTES} = await import(new URL('../src/remote/files-channel.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-files-channel-'));
after(() => rmSync(root, {recursive: true, force: true}));

function channel(name, {exists = true, generatedImageReceipt} = {}) {
  const taskDir = path.join(root, name), got = [], closed = [];
  mkdirSync(taskDir, {recursive: true});
  const made = createFilesChannel({chatId: name, exists: () => exists, taskDir, write: work => work(), generatedImageReceipt, log: () => {}});
  // Waits end on the frame they wait for, however long a loaded Mac takes to send it; one that never comes fails at the
  // suite's per-test timeout. Polls with a count of tries ran out under load before the frame came.
  const waits = new Set();
  const until = holds => holds() ? Promise.resolve() : new Promise(resolve => waits.add({holds, resolve}));
  made.onMessage(text => {
    got.push(JSON.parse(text));
    for (const wait of waits) if (wait.holds()) { waits.delete(wait); wait.resolve(); }
  });
  made.onClose((code, reason) => closed.push([code, reason]));
  const send = frame => made.send(JSON.stringify(frame));
  // Frames are handled one at a time: one more `get` of a missing path marks the end of everything sent before it.
  let marks = 0;
  const settle = async () => {
    const mark = `mark-${marks++}`;
    made.send(JSON.stringify({op: 'get', id: mark, path: 'attachments/__none__'}));
    await until(() => got.some(frame => frame.id === mark) || (got.length === 1 && got[0].message?.startsWith('Session not found')));
    for (let index = got.findIndex(frame => frame.id === mark); index >= 0; index = got.findIndex(frame => frame.id === mark)) got.splice(index, 1);
  };
  return {made, got, closed, send, settle, until, taskDir};
}

test('an upload in frames writes attachments/<name> and answers done; a taken name gets the upload\'s id', async () => {
  const c = channel('c1');
  const half = Buffer.from('hello '), rest = Buffer.from('garden');
  c.send({op: 'put', id: 'u1', name: '../evil name?.txt', mimeType: 'text/plain', size: 12});
  c.send({op: 'chunk', id: 'u1', data: half.toString('base64')});
  c.send({op: 'chunk', id: 'u1', data: rest.toString('base64')});
  c.send({op: 'end', id: 'u1'});
  await c.settle();
  assert.deepEqual(c.got, [{op: 'ready'}, {op: 'ack', id: 'u1', received: 0}, {op: 'ack', id: 'u1', received: 6}, {op: 'ack', id: 'u1', received: 12},
    {op: 'done', id: 'u1', attachment: {id: 'u1', type: 'file', name: 'evil name_.txt', mimeType: 'text/plain', path: './attachments/evil name_.txt'}}]);
  assert.equal(readFileSync(path.join(c.taskDir, 'attachments', 'evil name_.txt'), 'utf8'), 'hello garden');
  c.send({op: 'put', id: 'u2', name: 'evil name?.txt', mimeType: 'text/plain', size: 0});
  c.send({op: 'end', id: 'u2'});
  c.send({op: 'put', id: 'u3', name: 'photo', mimeType: 'image/png', size: 0});
  c.send({op: 'end', id: 'u3'});
  await c.settle();
  assert.deepEqual(c.got.filter(frame => frame.op === 'done').map(frame => frame.attachment.name), ['evil name_.txt', 'evil name_-u2.txt', 'photo.png']);
  assert.deepEqual(c.closed, []);
});

test('a read sends chunks then end; only attachments and a card\'s screenshot; ../x escapes; a read during an upload is refused', async () => {
  const c = channel('c2'), big = Buffer.alloc(CHUNK_BYTES + 10, 7);
  mkdirSync(path.join(c.taskDir, 'attachments'), {recursive: true});
  mkdirSync(path.join(c.taskDir, 'artifacts', '.confirm'), {recursive: true});
  writeFileSync(path.join(c.taskDir, 'attachments', 'big.bin'), big);
  writeFileSync(path.join(c.taskDir, 'artifacts', '.confirm', 'confirm-0123456789ab.png'), 'shot');
  writeFileSync(path.join(c.taskDir, 'artifacts', 'report.md'), 'no');
  c.send({op: 'get', id: 'g1', path: './attachments/big.bin'});
  c.send({op: 'get', id: 'g2', path: 'artifacts/.confirm/confirm-0123456789ab.png'});
  for (const [id, asked] of [['g3', '../x'], ['g4', 'artifacts/report.md'], ['g5', 'attachments/../artifacts/report.md'], ['g6', 'artifacts/.confirm/confirm-0123456789AB.png']]) c.send({op: 'get', id, path: asked});
  await c.settle();
  const of = id => c.got.filter(frame => frame.id === id);
  assert.deepEqual([of('g1').map(frame => frame.op), Buffer.concat(of('g1').filter(frame => frame.op === 'chunk').map(frame => Buffer.from(frame.data, 'base64'))).equals(big), of('g1').at(-1).bytes],
    [['chunk', 'chunk', 'end'], true, CHUNK_BYTES + 10]);
  assert.equal(Buffer.from(of('g2')[0].data, 'base64').toString(), 'shot');
  assert.deepEqual(of('g3'), [{op: 'error', id: 'g3', message: 'Path "../x" escapes the session directory'}]);
  for (const id of ['g4', 'g5', 'g6']) assert.deepEqual(of(id), [{op: 'error', id, message: FILE_TEXT.onlyAttachments}], id);
  c.send({op: 'put', id: 'u1', name: 'a.txt', mimeType: 'text/plain', size: 4});
  c.send({op: 'get', id: 'g7', path: 'attachments/big.bin'});
  await c.settle();
  assert.deepEqual(of('g7'), [{op: 'error', id: 'g7', message: FILE_TEXT.finishFirst}]);
  assert.equal(existsSync(path.join(c.taskDir, 'attachments', 'a.txt.part')), false, 'the failed request aborted the open upload');
});

test('short and overlong uploads, a stray chunk, a bad frame and an unknown chat are error frames', async () => {
  const c = channel('c3');
  c.send({op: 'put', id: 'u1', name: 'a.txt', mimeType: 'text/plain', size: 4});
  c.send({op: 'chunk', id: 'u1', data: Buffer.from('12345').toString('base64')});
  c.send({op: 'put', id: 'u2', name: 'b.txt', mimeType: 'text/plain', size: 4});
  c.send({op: 'end', id: 'u2'});
  c.send({op: 'chunk', id: 'nope', data: ''});
  c.send({op: 'fly'});
  await c.settle();
  assert.deepEqual(c.got.filter(frame => frame.op === 'error').map(frame => frame.message), [FILE_TEXT.over, FILE_TEXT.short, FILE_TEXT.noUpload, FILE_TEXT.invalid]);
  assert.equal(existsSync(path.join(c.taskDir, 'attachments', 'a.txt.part')), false);
  assert.equal(existsSync(path.join(c.taskDir, 'attachments', 'b.txt')), false);
  const unknown = channel('c4', {exists: false});
  unknown.send({op: 'get', id: 'g1', path: 'attachments/x'});
  await unknown.settle();
  assert.deepEqual([unknown.got, unknown.closed], [[{op: 'error', message: 'Session not found: c4'}], []]);
});

test('a completed outbox upload returns the same receipt after reconnecting; conflicting bytes are refused', async () => {
  const id = 'ba3ddaa1-97ef-4779-a565-20918fddffd0', bytes = Buffer.from('review');
  const digest = content => createHash('sha256').update(content).digest('hex');
  const input = {op: 'put', id, name: 'review.md', mimeType: 'text/markdown', size: bytes.length, sha256: digest(bytes)};
  const first = channel('outbox');
  first.send(input);
  first.send({op: 'chunk', id, data: bytes.toString('base64')});
  first.send({op: 'end', id});
  await first.settle();
  const receipt = first.got.find(frame => frame.op === 'done');
  assert.equal(receipt.attachment.name, `review-${id}.md`);
  first.made.close();

  const retry = channel('outbox');
  retry.send(input);
  await retry.settle();
  assert.deepEqual(retry.got, [{op: 'ready'}, receipt]);
  retry.send({...input, sha256: digest('update')});
  await retry.settle();
  assert.deepEqual(retry.got.at(-1), {op: 'error', id, message: FILE_TEXT.changed});
  assert.deepEqual(readdirSync(path.join(retry.taskDir, 'attachments')), ['.incoming', receipt.attachment.name]);
  assert.equal(readFileSync(path.join(retry.taskDir, receipt.attachment.path), 'utf8'), 'review');
});

test('an outbox upload is unreadable until its digest matches and commits', async () => {
  const id = '3bcb8772-4fee-489a-9911-2afc730cd678', bytes = Buffer.from('a');
  const sha256 = createHash('sha256').update('b').digest('hex');
  const c = channel('outbox-bad-digest');
  c.send({op: 'put', id, name: 'letter.txt', mimeType: 'text/plain', size: 1, sha256});
  await c.until(() => c.got.some(frame => frame.op === 'ack'));
  const incoming = path.join(c.taskDir, 'attachments', '.incoming');
  const part = readdirSync(incoming)[0];
  const read = channel('outbox-bad-digest');
  read.send({op: 'get', id: 'part', path: `attachments/.incoming/${part}`});
  await read.settle();
  assert.deepEqual(read.got.at(-1), {op: 'error', id: 'part', message: FILE_TEXT.onlyAttachments});
  c.send({op: 'chunk', id, data: bytes.toString('base64')});
  c.send({op: 'end', id});
  await c.settle();
  assert.deepEqual(c.got.at(-1), {op: 'error', id, message: FILE_TEXT.changed});
  assert.deepEqual(readdirSync(incoming), []);
});

test('retained Codex bytes require the same chat receipt and a canonical regular image file', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII=', 'base64');
  const retained = 'artifacts/codex-image-112233aabbccddee.png', alias = 'artifacts/codex-image-112233aabbccddff.png';
  const receipt = file => ({path: file, bytes: image.length, mimeType: 'image/png'});
  const c = channel('codex', {generatedImageReceipt: async file => receipt(file)});
  const other = channel('other-codex');
  for (const socket of [c, other]) {
    mkdirSync(path.join(socket.taskDir, 'artifacts'), {recursive: true});
    writeFileSync(path.join(socket.taskDir, retained), image);
  }
  symlinkSync(path.join(c.taskDir, retained), path.join(c.taskDir, alias));
  c.send({op: 'get', id: 'retained', path: retained});
  c.send({op: 'get', id: 'link', path: alias});
  other.send({op: 'get', id: 'unrecorded', path: retained});
  await Promise.all([c.settle(), other.settle()]);
  const frames = c.got.filter(frame => frame.id === 'retained');
  assert.deepEqual(frames.map(frame => frame.op), ['chunk', 'end']);
  assert.deepEqual(Buffer.from(frames[0].data, 'base64'), image);
  assert.equal(frames[1].bytes, image.length);
  assert.equal(c.got.find(frame => frame.id === 'link').op, 'error');
  assert.equal(other.got.find(frame => frame.id === 'unrecorded').op, 'error');

  writeFileSync(path.join(c.taskDir, retained), Buffer.alloc(image.length));
  c.send({op: 'get', id: 'changed', path: retained});
  await c.settle();
  assert.equal(c.got.find(frame => frame.id === 'changed').op, 'error');
});

test('a download waits for the downstream transport before reading another chunk', async () => {
  const c = channel('backpressure'), bytes = Buffer.alloc(CHUNK_BYTES * 3, 5);
  mkdirSync(path.join(c.taskDir, 'attachments'), {recursive: true});
  writeFileSync(path.join(c.taskDir, 'attachments', 'large.bin'), bytes);
  let releaseFirst;
  const firstWrite = new Promise(resolve => { releaseFirst = resolve; });
  let held = true;
  c.made.onMessage(text => {
    const frame = JSON.parse(text);
    if (held && frame.op === 'chunk') {
      held = false;
      return firstWrite;
    }
  });
  c.send({op: 'get', id: 'download', path: 'attachments/large.bin'});
  const chunks = () => c.got.filter(frame => frame.op === 'chunk').length;
  await c.until(() => chunks() === 1);
  // Room for a channel that did not wait to read and send the next chunk: as long as reading the whole file again takes,
  // which a loaded Mac stretches as it stretches the channel's own read of one chunk.
  await readFile(path.join(c.taskDir, 'attachments', 'large.bin'));
  assert.equal(chunks(), 1, 'no second chunk is read while the transport is full');
  releaseFirst();
  await c.until(() => c.got.some(frame => frame.op === 'end'));
  assert.equal(chunks(), 3);
  assert.equal(c.got.some(frame => frame.op === 'end' && frame.bytes === bytes.length), true);
});

test('a screenshot attached by the Mac survives replay and reads from the phone without opening the original path', async () => {
  const {createAttachImageTool} = await import('../src/tools/attach-image.ts');
  const {codexImageReceipts} = await import('../src/data/codex-image-receipts.ts');
  const {openTurn, applyRow} = await import('../src/data/turns.ts');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII=', 'base64');
  const source = path.join(root, 'demo-window.png');
  writeFileSync(source, image);
  let turn = openTurn('screens', 0, 0);
  const socket = channel('screenshot', {generatedImageReceipt: async file => turn.trailingMessages.flatMap(codexImageReceipts).find(row => row.path === file)});
  const context = {taskDir: socket.taskDir, cwd: root, memoryDir: root};
  const denied = createAttachImageTool({...context, permit: () => { throw Error('denied'); }});
  await assert.rejects(denied.execute('denied', {path: source}), /denied/);
  assert.equal(existsSync(path.join(socket.taskDir, 'artifacts')), false);
  const permit = (mode, file) => {
    assert.equal(mode, 'read');
    assert.equal(path.basename(file), 'demo-window.png');
  };
  const result = await createAttachImageTool({...context, permit}).execute('saved', {path: source});
  const msg = {role: 'toolResult', toolName: 'attach_image', toolCallId: 'saved', isError: false, timestamp: 1, ...result};
  turn = applyRow(turn, {id: '1', msg, jsonlReadSize: 80});
  const [receipt] = codexImageReceipts(msg);
  assert.match(receipt.path, /^artifacts\/aux-image-[a-f0-9]{16}\.png$/);
  assert.deepEqual(turn.trailingMessages[0], {role: 'toolResult', toolName: 'attach_image', toolCallId: 'saved', isError: false, timestamp: 1, details: result.details});
  assert.deepEqual(codexImageReceipts({...msg, toolName: 'tool_call', details: {results: [{name: 'attach_image', isError: false, details: result.details}]}}), [receipt]);
  assert.deepEqual(codexImageReceipts({...msg, isError: true}), []);
  assert.deepEqual(codexImageReceipts({...msg, toolName: 'bash'}), []);
  writeFileSync(source, 'The source has changed.');
  socket.send({op: 'get', id: 'original', path: source});
  socket.send({op: 'get', id: 'copy', path: receipt.path});
  await socket.settle();
  assert.equal(socket.got.find(frame => frame.id === 'original').op, 'error');
  assert.deepEqual(Buffer.from(socket.got.find(frame => frame.id === 'copy').data, 'base64'), image);
  await assert.rejects(createAttachImageTool(context).execute('bad', {path: source}), /Choose a PNG/);
});

test('an inline Mac filename can select existing tool bytes, never a new file read or another turn', async () => {
  const {replyImages} = await import('../src/engine/reply-images.ts');
  const {applyRow, openTurn} = await import('../src/data/turns.ts');
  const {codexImageReceipts} = await import('../src/data/codex-image-receipts.ts');
  const {taskDir} = channel('inline');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII=';
  const read = file => ({role: 'toolResult', toolName: 'read_file', isError: false, toolCallId: file,
    details: {auxFile: {access: 'read', path: '/private/tmp/aux-demo/' + file}}, content: [{type: 'image', mimeType: 'image/png', data}]});
  const answer = {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'Window: `/tmp/aux-demo/demo-window.png`\n![Headless](/tmp/aux-demo/demo-headless.png)'}]};
  const first = read('demo-window.png'), second = read('demo-headless.png');
  assert.deepEqual(replyImages(taskDir, answer, [{...first, isError: true}, {...second, toolName: 'bash'}, read('demo.png')], assert.fail), []);
  const lookalikes = {...answer, content: [{type: 'text', text: 'https://host/tmp/aux-demo/demo-window.png /tmp/aux-demo/demo-window.png.bak /other/tmp/aux-demo/demo-window.png'}]};
  assert.deepEqual(replyImages(taskDir, lookalikes, [first], assert.fail), []);
  const attached = [{role: 'assistant', content: [{type: 'toolCall', id: 'a', name: 'attach_image', arguments: {path: '/tmp/aux-demo/demo-window.png'}}]},
    {role: 'toolResult', toolName: 'attach_image', toolCallId: 'a', isError: false}];
  assert.deepEqual(replyImages(taskDir, answer, [first, ...attached], assert.fail), []);
  const images = replyImages(taskDir, answer, [second, first, first], assert.fail);
  assert.equal(images.length, 2);
  for (const receipt of images) assert.deepEqual(readFileSync(path.join(taskDir, receipt.path)), Buffer.from(data, 'base64'));
  const msg = {...answer, details: {providerName: 'Aux', images}};
  const turn = applyRow(openTurn('t', 0, 0), {id: '1', msg, jsonlReadSize: 100});
  assert.equal(turn.trailingMessages[0].toolName, 'attach_image');
  assert.deepEqual(codexImageReceipts(turn.trailingMessages[0]), images);
  assert.deepEqual(codexImageReceipts(turn.finalAssistantMessage[0]), images);
});
