import assert from 'node:assert/strict';

import {mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync} from 'node:fs';

import path from 'node:path';

import {after, test} from 'node:test';

import {REPO, loadBundle, tempHome} from './helpers.mjs';

const tools = await (await loadBundle()).loadTools();

const {home, remove} = tempHome('aux-daemon-tools-');

after(remove);

const cwd = path.join(home, 'task/u/0/projects/demo'), taskDir = path.join(home, 'task/u/0/sessions/chat-1'), memoryDir = path.join(home, 'task/u/0/memory');

for (const folder of [cwd, taskDir, memoryDir]) mkdirSync(folder, {recursive: true});

const asked = [], context = {cwd, taskDir, memoryDir, permit: (access, file) => void asked.push([access, path.relative(home, file)])};

const put = (name, content) => writeFileSync(path.join(cwd, name), content);

const run = async (tool, args) => {
  try {
    const result = await tool.execute('call-1', args), {auxFile, ...details} = result.details ?? {};
    return {content: result.content.map(part => part.type === 'text' ? part.text : {type: 'image', mimeType: part.mimeType}), details};
  } catch (error) {
    return {thrown: error.message};
  }
};

const read = tools.createReadFileTool(context), edit = tools.createEditFileTool(context), write = tools.createWriteFileTool(context), overwrite = tools.createWriteFileTool(context, {overwrite: true});

test('read_file describes a binary file (type, size, how to look inside) instead of showing its bytes; text is shown whole', async () => {
  const noise = Buffer.alloc(200 * 1024);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761 >>> 13) & 0xff;
  put('blob.bin', noise);
  assert.deepEqual((await run(read, {path: 'blob.bin'})).content,
    ['Binary file (.bin file, 200.0KB): blob.bin. Its bytes are not text, so they are not shown. Inspect it with bash, e.g. `file \'blob.bin\'` or `xxd \'blob.bin\' | head -n 32`.']);
  put('archive.zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), noise.subarray(0, 60)]));
  assert.match((await run(read, {path: 'archive.zip'})).content[0], /^Binary file \(application\/zip, 64B\)/);
  put('nul.txt', 'text\0with a NUL');
  assert.match((await run(read, {path: 'nul.txt'})).content[0], /^Binary file/);
  // Text that is long, and whose sniffed head ends inside a character, is still text, and shown.
  const text = `a${'é'.repeat(4097)}\nend`;
  put('accents.txt', text);
  assert.equal((await run(read, {path: 'accents.txt', offset: 2})).content[0], 'end');
});

test('read_file reads UTF-16 and Windows-1252 (Latin-1) text as text, and says which', async () => {
  const lines = 'naïve café\nzweite Zeile €\nend';
  const le = Buffer.from(lines, 'utf16le');
  put('bom-le.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
  assert.equal((await run(read, {path: 'bom-le.txt'})).content[0], `[Read as UTF-16LE text.]\n${lines}`);
  put('bom-be.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
  assert.equal((await run(read, {path: 'bom-be.txt'})).content[0], `[Read as UTF-16BE text.]\n${lines}`);
  put('no-bom.txt', Buffer.from('plain ASCII in UTF-16\nsecond line', 'utf16le'));
  assert.equal((await run(read, {path: 'no-bom.txt', offset: 2})).content[0], '[Read as UTF-16LE text.]\nsecond line', 'found by its NULs, and paged');
  put('latin1.txt', Buffer.from([...Buffer.from('Gr', 'latin1'), 0xfc, 0xdf, 0x65, 0x0a, 0x80, 0x20, 0x35, 0x20, 0x93, 0x71, 0x94]));
  assert.equal((await run(read, {path: 'latin1.txt'})).content[0], '[Read as Windows-1252 text.]\nGrüße\n€ 5 “q”');
  assert.match((await run(read, {path: 'blob.bin'})).content[0], /^Binary file/, 'binary is still described');
});

test('read_file pages a long UTF-8 line on character boundaries and resumes beyond it', async () => {
  const first = 'x'.repeat(36_863), text = `${first}🧰${'y'.repeat(90_000)}\r\nlast`;
  put('multibyte.txt', text);
  const firstPage = (await run(read, {path: 'multibyte.txt'})).content[0];
  assert.equal(firstPage, `${first}\n\n[Line 1 continues: use offset=1, byte_offset=36863 to read the next part.]`);
  const next = (await run(read, {path: 'multibyte.txt', offset: 1, byte_offset: 36_863})).content[0];
  assert.ok(next.startsWith('🧰y'));
  assert.match((await run(read, {path: 'multibyte.txt', byte_offset: 36_864})).thrown, /splits a UTF-8 character/);
  assert.equal((await run(read, {path: 'multibyte.txt', offset: 2})).content[0], 'last');
});

test('a successful read or write reports the file it reached, links followed; a refused or failed call reports none', async () => {
  const reached = async (tool, args) => (await tool.execute('call-1', args)).details.auxFile;
  const record = (file, access) => {
    const location = realpathSync(path.join(cwd, file)), {dev, ino, birthtimeMs} = statSync(location);
    return {path: location, access, identity: {dev, ino, birthtimeMs}};
  };
  put('dot.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  put('seen.txt', 'one\n');
  symlinkSync(path.join(cwd, 'seen.txt'), path.join(cwd, 'seen-link.txt'));
  assert.deepEqual(await reached(read, {path: 'seen.txt'}), record('seen.txt', 'read'));
  assert.deepEqual(await reached(read, {path: 'seen-link.txt'}), record('seen.txt', 'read'));
  assert.deepEqual(await reached(read, {path: 'dot.png'}), record('dot.png', 'read'));
  assert.equal(await reached(read, {path: 'nope.txt'}), undefined);
  assert.deepEqual(await reached(write, {file_path: 'made.txt', content: 'x'}), record('made.txt', 'written'));
  assert.deepEqual(await reached(edit, {path: 'made.txt', appendText: 'y'}), record('made.txt', 'written'));
  const refused = tools.createReadFileTool({...context, permit: () => { throw new Error('denied'); }});
  await assert.rejects(refused.execute('call-1', {path: 'seen.txt'}), /denied/);
});

test('write_file also takes `path`, the name read_file and edit_file use: through the agent loop\'s check, as the file\'s path', async () => {
  const {validateToolArguments} = await import('@earendil-works/pi-ai');
  const prepared = write.prepareArguments({path: 'aliased.txt', content: 'by path'});
  assert.deepEqual(validateToolArguments(write, {type: 'toolCall', id: 'c', name: 'write_file', arguments: prepared}), {file_path: 'aliased.txt', content: 'by path'});
  await run(write, prepared);
  assert.equal(readFileSync(path.join(cwd, 'aliased.txt'), 'utf8'), 'by path');
  // The contract's name wins when both are given; anything else is left for the check to refuse.
  assert.deepEqual(write.prepareArguments({file_path: 'a', path: 'b', content: ''}), {file_path: 'a', path: 'b', content: ''});
  assert.deepEqual(write.prepareArguments({content: 'x'}), {content: 'x'});
});

test('edit_file writes only the matched region, shows the diff from the file as it was, and leaves a file that is not UTF-8 alone', async () => {
  put('spaced.txt', 'keep  \nthree “quoted”\nend\t\n');
  const edited = await run(edit, {path: 'spaced.txt', edits: [{oldText: 'three "quoted"', newText: 'three'}]});
  assert.equal(readFileSync(path.join(cwd, 'spaced.txt'), 'utf8'), 'keep  \nthree\nend\t\n');
  assert.deepEqual(edited.details.diff.split('\n').filter(line => /^[-+][^-+]/.test(line)), ['-three “quoted”', '+three']);
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  put('latin1.txt', latin);
  assert.match((await run(edit, {path: 'latin1.txt', edits: [{oldText: 'caf', newText: 'tea'}]})).thrown, /not valid UTF-8/);
  assert.deepEqual(readFileSync(path.join(cwd, 'latin1.txt')), latin);
});

test('tool-result text is budgeted per assistant message; what does not fit is saved and previewed', () => {
  const budget = tools.createResultBudget(context), result = value => ({content: [{type: 'text', text: value}, {type: 'image', data: 'AA==', mimeType: 'image/png'}], details: {kept: true}});
  const small = budget.fit('bash', 'c1', result('ok\n'.repeat(100)));
  assert.equal(small.content[0].text.length, 300);
  const filling = budget.fit('bash', 'c2', result('y'.repeat(40_000)));
  assert.equal(filling.content[0].text.length, 40_000, 'a result that fits the budget was shortened');
  const body = `${Array.from({length: 3000}, (_, index) => `row ${index}`).join('\n')}\nexit code 3`, over = budget.fit('bash', 'call/3', result(body));
  const [note, ...rest] = over.content[0].text.split('\n');
  assert.match(note, /^\[Output too large for this turn: \d+\.\dKB\. The full text is in tmp\/bash-result-call_3\.txt; read it with read_file and offset\/limit\.\]$/);
  assert.deepEqual([rest[0], rest.at(-1), rest.at(-2), over.content[1].type, over.details.kept], ['row 0', 'exit code 3', '[… more follows in the file]', 'image', true]);
  assert.ok(Buffer.byteLength(over.content[0].text) < 1400, 'with the budget spent, the preview is the minimum');
  assert.equal(readFileSync(path.join(taskDir, 'tmp/bash-result-call_3.txt'), 'utf8'), body);
  // A small result always goes through, even with the budget spent.
  assert.equal(budget.fit('get_time', 'c4', result('12:00')).content[0].text, '12:00');
});

test('a REPL result is budgeted by what the model is sent; one shortened loses its compact form, so the note is sent', () => {
  const budget = tools.createResultBudget(context), full = 'z'.repeat(30_000);
  // Stored whole for the person, sent cut to its compact form: the compact form is what counts against the budget.
  const repl = text => ({content: [{type: 'text', text}], details: {elapsedMs: 1, contextContent: [{type: 'text', text: text.slice(0, 16_000)}]}});
  assert.equal(budget.fit('repl', 'r1', repl(full)).details.contextContent[0].text.length, 16_000);
  assert.equal(budget.fit('repl', 'r2', repl(full)).details.contextContent[0].text.length, 16_000, 'a result whose sent form fits was shortened');
  const over = budget.fit('repl', 'r3', repl(full));
  assert.equal(over.details.contextContent, undefined, 'the compact form would be sent instead of the note');
  assert.match(over.content[0].text, /^\[Output too large for this turn: 29\.3KB\. The full text is in tmp\/repl-result-r3\.txt/);
  assert.deepEqual([over.details.elapsedMs, over.details.fullOutputBytes, readFileSync(over.details.fullOutputPath, 'utf8').length], [1, 30_000, 30_000]);
});

test('bash refuses the session form without exec sessions; a PDF read follows the same line rules as a text file', async () => {
  const bash = tools.createBashTool({shell: {cwd}});
  for (const extra of [{tty: true}, {yield_ms: 500}]) await assert.rejects(bash.execute('c', {title: 'serve', command: 'true', ...extra}), /tty and yield_ms are not available in this chat/);
  writeFileSync(path.join(cwd, 'book.pdf'), '%PDF-1.4\n');
  const pages = Array.from({length: 30}, (_, page) => Array.from({length: 100}, (_, line) => `page ${page + 1} line ${line + 1}`).join('\n'));
  const pdf = tools.createReadFileTool(context, {pdfText: async () => pages}), first = (await pdf.execute('c', {path: 'book.pdf'})).content[0].text.split('\n');
  // 30 pages of a header and 100 lines, with a blank line between pages: 3,059 lines.
  assert.equal(first.at(-1), '[Showing lines 1-2000 of 3059. Use offset=2001 to continue.]');
  assert.equal((await pdf.execute('c', {path: 'book.pdf', offset: 3058})).content[0].text, 'page 30 line 99\npage 30 line 100');
});

test('the direct launcher gives a program an input only when asked (a terminal\'s shell, a Project\'s script)', async () => {
  let printed = '';
  const piped = tools.directLauncher('/bin/cat', [], {cwd, env: {PATH: '/bin'}, onStdout: chunk => { printed += chunk; }, onStderr: () => {}, stdin: 'pipe'});
  piped.stdin.end('through the pipe\n');
  assert.deepEqual([await piped.done, printed], [{exitCode: 0, signal: null}, 'through the pipe\n']);
  const closed = tools.directLauncher('/bin/cat', [], {cwd, env: {PATH: '/bin'}, onStdout: () => {}, onStderr: () => {}});
  assert.deepEqual([closed.stdin, await closed.done], [undefined, {exitCode: 0, signal: null}]);
});

