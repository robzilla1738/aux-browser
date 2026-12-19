import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtempSync, readFileSync, realpathSync, writeFileSync, symlinkSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {test} from 'node:test';

const {createReplFiles, REPL_FILE_TEXT, UPLOAD_PART_BYTES} = await import(new URL('../src/repl/files.ts', import.meta.url).href);
const TASK = '/home/u/task/chat-1';
/** The native session's streamed reader over `bytes`, `piece` bytes per read; `changed()` makes its close fail. */
const reader = (bytes, {piece = 3, changed = () => false} = {}) => {
  let at = 0;
  return {size: bytes.length, read: () => bytes.subarray(at, at += piece), close() { if (changed()) throw new Error('Selected file close or identity did not settle'); }};
};
const uploaded = async (files, paths) => {
  const parts = [];
  const sent = await files.setInputFiles(paths, async part => { parts.push(part); });
  return {sent, bytes: index => Buffer.concat(parts.filter(part => part.index === index).map(part => part.bytes)).toString(), parts};
};

function standIn({tool = 'call-1', permit = async () => {}} = {}) {
  const published = [], removed = [], asked = [], arities = [], files = new Map([[`${TASK}/notes.txt`, Buffer.from('notes')]]);
  let awaited = 0;
  const scope = {
    publishBrowserDownload(bytes, name, destination) {
      arities.push(arguments.length);
      if (arguments.length === 3 && destination === undefined) throw new Error('Native publication rejects an undefined destination');
      const at = destination ?? `${TASK}/artifacts/browser-download-${'0'.repeat(32)}-${name}`;
      published.push([at, bytes.toString()]);
      files.set(at, bytes);
      return at;
    },
    openReadFile: file => reader(files.get(file)),
    publishOwnedBrowserDownload(bytes, name, destination) {
      const at = scope.publishBrowserDownload(bytes, name, destination), original = files.get(at);
      return Object.freeze({path: at, remove() {
        if (files.has(at) && files.get(at) !== original) throw new Error('Saved browser file identity changed');
        if (files.has(at)) removed.push(at);
        files.delete(at);
      }});
    },
    assertTaskSessionPath() {},
    awaited: async work => (awaited++, work()),
  };
  const state = {tool};
  const made = createReplFiles({scope, taskDir: TASK, permit: async access => (asked.push(access), permit(access)), toolCallId: () => state.tool});
  return {files: made, published, removed, asked, arities, state, awaited: () => awaited};
}

test('save: the chat\'s permission for the path, one receipt, then the native publish; /tmp/ is the chat\'s tmp', async () => {
  const s = standIn();
  assert.equal(await s.files.save('/tmp/page.png', Buffer.from('png')), `${TASK}/tmp/page.png`);
  assert.deepEqual(s.asked, [{toolCallId: 'call-1', path: `${TASK}/tmp/page.png`, mode: 'write', source: 'repl.browse'}]);
  assert.deepEqual(s.published, [[`${TASK}/tmp/page.png`, 'png']]);
  assert.ok(s.awaited() >= 1);
  await assert.rejects(s.files.save('../../escape.txt', Buffer.from('x')), {message: 'Path "../../escape.txt" escapes the session directory'});
  await assert.rejects(standIn({permit: async () => { throw new Error('Permission denied'); }}).files.save('a.txt', Buffer.from('x')), /Permission denied/);
  await assert.rejects(standIn({tool: ''}).files.save('a.txt', Buffer.from('x')), {message: REPL_FILE_TEXT.noHook});
});

test('a screenshot to a path answers its bytes; a finished download is published and can be saved elsewhere and read', async () => {
  const s = standIn();
  assert.equal((await s.files.screenshot('shot.png', async () => Buffer.from('pixels'))).toString(), 'pixels');
  await assert.rejects(s.files.finishedDownload({downloadId: 'd1', filename: 'a.csv', size: 99, chunks: [Buffer.from('a,b').toString('base64')]}), {message: REPL_FILE_TEXT.incomplete});
  const done = await s.files.finishedDownload({downloadId: 'd1', filename: 'a.csv', size: 3, chunks: [Buffer.from('a,b').toString('base64')]});
  assert.match(done.absolutePath, /artifacts\/browser-download-0{32}-a\.csv$/);
  assert.equal(await s.files.saveAs(done.absolutePath, 'report.csv'), `${TASK}/artifacts/report.csv`);
  assert.deepEqual(s.arities, [3, 2, 3]);
  assert.equal(Buffer.concat(await (await s.files.readDownload(done.absolutePath)).toArray()).toString(), 'a,b');
  await assert.rejects(s.files.readDownload(`${TASK}/notes.txt`), {message: REPL_FILE_TEXT.noDownload});
});

test('uploads: each path\'s read permission and receipt, the file read through the native session; a receipt is used once', async () => {
  const s = standIn();
  const upload = await uploaded(s.files, ['notes.txt']);
  assert.deepEqual(upload.sent, [{name: 'notes.txt', size: 5}]);
  assert.equal(upload.bytes(0), 'notes');
  assert.deepEqual(s.asked.map(access => [access.mode, access.source]), [['read', 'locator.setInputFiles']]);
  // load (a screenshot baseline): the read permission and receipt, then the native read.
  assert.equal(Buffer.from(await s.files.load('notes.txt')).toString(), 'notes');
  // A receipt belongs to one tool call: a new call replaces them, and consuming without one is refused.
  await s.files.ensurePath('x.txt', 'write', 'repl.browse');
  s.state.tool = 'call-2';
  await s.files.save('y.txt', Buffer.from('y'));
  assert.equal(s.published.at(-1)[0], `${TASK}/y.txt`);
  await s.files.close();
  await assert.rejects(s.files.save('z.txt', Buffer.from('z')), {message: REPL_FILE_TEXT.closing});
});

test('a recording retains its publication owner; removal asks write permission and refuses a replacement', async () => {
  const s = standIn();
  const original = await s.files.saveOwned('clip.webm', Buffer.from('video'));
  await original.remove();
  assert.deepEqual(s.removed, [`${TASK}/clip.webm`]);
  assert.deepEqual(s.asked.at(-1), {toolCallId: 'call-1', path: `${TASK}/clip.webm`, mode: 'write', source: 'page.video.delete'});
  const old = await s.files.saveOwned('reused.webm', Buffer.from('old'));
  await s.files.saveOwned('reused.webm', Buffer.from('new'));
  await assert.rejects(old.remove(), /Saved browser file identity changed/);
  await assert.rejects(s.files.saveOwned('../../other.webm', Buffer.from('x')), /escapes the session directory/);
  await assert.rejects(standIn({tool: ''}).files.saveOwned('clip.webm', Buffer.from('x')), {message: REPL_FILE_TEXT.noHook});
  assert.deepEqual(s.removed, [`${TASK}/clip.webm`]);
  let allowed = true;
  const changed = standIn({permit: () => { if (!allowed) throw new Error('Write refused'); }});
  const recording = await changed.files.saveOwned('permission.webm', Buffer.from('x'));
  allowed = false;
  await assert.rejects(recording.remove(), /Write refused/);
  assert.deepEqual(changed.removed, []);
});

test('reserveOwned authorizes once at recording start and publishes even after the tool call ends (e.g. tab detach)', async () => {
  let currentTool = 'call-start';
  const asked = [], published = [];
  const files = createReplFiles({
    taskDir: TASK,
    toolCallId: () => currentTool,
    permit: async access => { asked.push(access); },
    scope: {
      assertTaskSessionPath: at => assert.equal(at, TASK),
      awaited: async work => work(),
      publishBrowserDownload: (bytes, _name, dest) => (published.push(['save', dest, bytes.toString()]), dest),
      publishOwnedBrowserDownload: (bytes, _name, dest) => (published.push(['owned', dest, bytes.toString()]), {path: dest, remove() {}}),
      openReadFile() { throw new Error('unused'); },
    },
  });
  const reservation = await files.reserveOwned('clip.webm', 'page.video');
  assert.equal(asked.length, 1, 'ensurePath asked exactly once at start');
  // Simulate tab detaching between REPL steps (no active toolCallId).
  currentTool = undefined;
  const saved = await reservation.publish(Buffer.from('encoded-webm'));
  assert.equal(saved.path, `${TASK}/clip.webm`);
  assert.equal(asked.length, 1, 'publish does not prompt a second time');
  assert.deepEqual(published, [['owned', `${TASK}/clip.webm`, 'encoded-webm']]);
  await assert.rejects(reservation.publish(Buffer.from('replay')), {message: REPL_FILE_TEXT.noReceipt});
});

test('an outside upload uses only the current call’s exact approved PDF on the original selected owner', async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-upload-')));
  const pdf = path.join(dir, 'receipt.pdf'), sibling = path.join(dir, 'other.pdf'), alias = path.join(dir, 'chosen');
  writeFileSync(pdf, '%PDF-fixture'); writeFileSync(sibling, 'other'); symlinkSync(pdf, alias);
  let current = 'one', change;
  const seen = [], reads = [];
  const scoped = createReplFiles({taskDir: TASK, toolCallId: () => current,
    scope: {assertTaskSessionPath: at => assert.equal(at, TASK), awaited: async work => work(), openReadFile(file) {
      reads.push(file); return reader(readFileSync(file));
    }},
    permitOutside: async access => {
      seen.push([access.toolCallId,access.path,access.mode,access.source]);
      if (access.path !== pdf) throw Error('denied');
      change?.();
    }});
  assert.equal((await uploaded(scoped, [alias])).bytes(0), '%PDF-fixture');
  current = 'two';
  assert.equal((await uploaded(scoped, [pdf])).sent[0].name, 'receipt.pdf');
  await assert.rejects(uploaded(scoped, [sibling]), /denied/);
  change = () => { current = 'cancelled'; };
  await assert.rejects(uploaded(scoped, [pdf]), /permission receipt/);
  change = () => { unlinkSync(alias); symlinkSync(sibling, alias); };
  await assert.rejects(uploaded(scoped, [alias]), /permission receipt/);
  assert.deepEqual(reads, [pdf,pdf]);
  assert.deepEqual(seen.slice(0,3), [['one',pdf,'read','locator.setInputFiles'], ['two',pdf,'read','locator.setInputFiles'], ['two',sibling,'read','locator.setInputFiles']]);
});

test('an absolute path outside the chat\'s folders is written after the chat\'s permission for it: a save, a screenshot and a PDF', async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-outside-')));
  const published = [], outside = [];
  const make = refuse => createReplFiles({taskDir: TASK, toolCallId: () => 'call-1', permit: async () => {},
    scope: {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload(bytes, name, destination) { published.push([destination, bytes.toString()]); return destination; }},
    permitOutside: async access => { outside.push([access.mode, access.path, access.source]); if (refuse) throw new Error('Permission denied: writing is not allowed for this chat.'); }});
  const files = make(false);
  assert.equal(await files.save(path.join(dir, 'page.html'), Buffer.from('<p>')), path.join(dir, 'page.html'));
  assert.equal((await files.screenshot(path.join(dir, 'shot.png'), async () => Buffer.from('png'))).toString(), 'png');
  assert.equal((await files.pdf(path.join(dir, 'page.pdf'), async () => Buffer.from('%PDF'))).toString(), '%PDF');
  assert.deepEqual(outside, [['write', path.join(dir, 'page.html'), 'repl.browse'], ['write', path.join(dir, 'shot.png'), 'page.screenshot'], ['write', path.join(dir, 'page.pdf'), 'page.pdf']]);
  assert.deepEqual(published.map(([at]) => at), [path.join(dir, 'page.html'), path.join(dir, 'shot.png'), path.join(dir, 'page.pdf')]);
  // The chat's permission decides: a Read only chat (or a no) writes nothing.
  await assert.rejects(make(true).save(path.join(dir, 'no.txt'), Buffer.from('x')), /Permission denied/);
  // A relative path still stays inside the chat's folders.
  await assert.rejects(files.save('../../escape.txt', Buffer.from('x')), /escapes the session directory/);
});

test('a download streams to disk a segment at a time; a changed snapshot or a gap aborts the stage', async () => {
  const writes = [], log = [];
  const scope = {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload() { throw new Error('whole-file publish used'); },
    openWriteFile(name) {
      const pieces = [];
      writes.push(pieces);
      return {write: bytes => (pieces.push(bytes.toString()), 0), publish: () => (log.push('publish'), `${TASK}/artifacts/browser-download-x-${name}`), abort: () => log.push('abort')};
    }};
  const files = createReplFiles({scope, taskDir: TASK, toolCallId: () => 'call-1'});
  const piece = (text, offset, size, snapshot = 's1') => ({downloadId: 7, filename: 'big.bin', size, snapshot, offset, nextOffset: offset + text.length, eof: offset + text.length === size, chunks: [Buffer.from(text).toString('base64')]});
  const done = await files.streamedDownload(piece('abc', 0, 9), async offset => piece(offset === 3 ? 'def' : 'ghi', offset, 9));
  assert.deepEqual(writes[0], ['abc', 'def', 'ghi']);
  assert.equal(done.absolutePath, `${TASK}/artifacts/browser-download-x-big.bin`);
  await assert.rejects(files.streamedDownload(piece('abc', 0, 9), async offset => piece('def', offset, 9, 's2')), {message: REPL_FILE_TEXT.incomplete});
  await assert.rejects(files.streamedDownload(piece('abc', 0, 9), async () => piece('def', 4, 9)), {message: REPL_FILE_TEXT.incomplete});
  assert.deepEqual(log, ['publish', 'abort', 'abort']);
});

test('an upload of any size goes to the page in parts, never whole; a file that changed while read fails it', async () => {
  const size = 100 * 1024 * 1024 + 5;
  let changed = false, held = 0;
  const files = createReplFiles({taskDir: TASK, toolCallId: () => 'call-1', permit: async () => {},
    scope: {assertTaskSessionPath() {}, awaited: async work => work(),
      // A file past the old 64 MiB whole-file read, given out 512 KiB at a time as the native reader does.
      openReadFile: () => reader(Buffer.alloc(size), {piece: 512 * 1024, changed: () => changed})}});
  const parts = [];
  const sent = await files.setInputFiles(['video.mp4'], async ({index, bytes}) => { parts.push([index, bytes.length]); held = Math.max(held, bytes.length); });
  assert.deepEqual(sent, [{name: 'video.mp4', size}]);
  assert.equal(parts.reduce((sum, [, length]) => sum + length, 0), size);
  assert.equal(held, UPLOAD_PART_BYTES);
  assert.equal(parts.length, Math.ceil(size / UPLOAD_PART_BYTES));
  changed = true;
  await assert.rejects(files.setInputFiles(['video.mp4'], async () => {}), /identity did not settle/);
  // An empty file still sends its one, empty, part.
  const empty = createReplFiles({taskDir: TASK, toolCallId: () => 'call-1', permit: async () => {},
    scope: {assertTaskSessionPath() {}, awaited: async work => work(), openReadFile: () => reader(Buffer.alloc(0))}});
  const none = [];
  await empty.setInputFiles(['empty.txt'], async part => { none.push(part.bytes.length); });
  assert.deepEqual(none, [0]);
});

test('a download is read back as a stream of native pieces; closing the REPL ends a stream still open', async () => {
  let closed = 0;
  const scope = {assertTaskSessionPath() {}, awaited: async work => work(),
    publishBrowserDownload: (bytes, name) => `${TASK}/artifacts/${name}`,
    openReadFile: () => Object.assign(reader(Buffer.from('abcdefgh')), {close() { closed++; }})};
  const files = createReplFiles({scope, taskDir: TASK, toolCallId: () => 'call-1'});
  const {absolutePath} = await files.finishedDownload({downloadId: 1, filename: 'a.txt', size: 8, chunks: [Buffer.from('abcdefgh').toString('base64')]});
  const stream = await files.readDownload(absolutePath);
  assert.deepEqual([stream.read().toString(), stream.read().toString()], ['abc', 'def']);
  assert.equal(Buffer.concat(await stream.toArray()).toString(), 'gh');
  assert.equal(closed, 1);
  const open = await files.readDownload(absolutePath);
  await files.close();
  assert.throws(() => open.read(), {message: REPL_FILE_TEXT.closing});
  assert.equal(closed, 2);
});
