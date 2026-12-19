import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {tempHome} from './helpers.mjs';
import {createApplyPatchTool, parsePatch, patchPaths} from '../src/tools/patch.ts';
import {editsWithPatch, modelFamily, toolsForModel} from '../src/engine/model-tools.ts';
import {requestsOf} from '../src/engine/toolset.ts';
import {modelNotes, promptForModel, buildSystemPrompt} from '../src/prompts/system.ts';
import {SAMPLE_CODER} from '../src/prompts/inventory.ts';

const {home, remove} = tempHome('aux-apply-patch-');
after(remove);
const cwd = path.join(home, 'project'), taskDir = path.join(home, 'sessions/chat-1');
for (const folder of [cwd, taskDir]) mkdirSync(folder, {recursive: true});
const asked = [], context = {cwd, taskDir, memoryDir: path.join(home, 'memory'), permit: (access, file) => void asked.push([access, path.relative(cwd, file)])};
const put = (name, content) => writeFileSync(path.join(cwd, name), content), get = name => readFileSync(path.join(cwd, name), 'utf8');
const patch = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
const run = async (tool, input) => {
  try {
    return await tool.execute('call-1', {input});
  } catch (error) {
    return {thrown: error.message};
  }
};
const agent = createApplyPatchTool(context), coder = createApplyPatchTool(context, {overwrite: true});

test('the patch language: its operations, and a refusal that names the wrong line', () => {
  assert.deepEqual(parsePatch(patch('*** Add File: a.txt', '+one', '+two', '*** Update File: b.txt', '*** Move to: c.txt', '@@ def f():', '-x', '+y', ' z', '*** Delete File: d.txt')), [
    {type: 'add', path: 'a.txt', contents: 'one\ntwo'},
    {type: 'update', path: 'b.txt', movePath: 'c.txt', chunks: [{oldLines: ['x', 'z'], newLines: ['y', 'z'], changeContext: 'def f():'}]},
    {type: 'delete', path: 'd.txt'},
  ]);
  assert.throws(() => parsePatch('*** Add File: a.txt\n+x\n*** End Patch'), /first line of the patch/);
  assert.throws(() => parsePatch(patch('*** Add File: a.txt', 'x')), /line 3: every line of Add File 'a.txt' starts with '\+'/);
  assert.throws(() => parsePatch(patch('*** Change File: a.txt')), /line 2: '\*\*\* Change File: a.txt' is not a file header/);
  assert.throws(() => parsePatch(patch()), /no file operations/);
  // Sent as a shell heredoc, it is the heredoc's body.
  assert.equal(parsePatch(`cat <<'EOF'\n${patch('*** Delete File: x')}\nEOF`)[0].path, 'x');
  assert.deepEqual(patchPaths(patch('*** Update File: b.txt', '*** Move to: c.txt', '@@', '-x', '+y')), ['b.txt', 'c.txt']);
  assert.deepEqual(patchPaths('not a patch'), []);
});

test('an update changes only its lines, each keeping its line ending, and reports as edit_file does', async () => {
  put('mixed.txt', 'one\r\ntwo  \r\nthree\nfour\r\nfive');
  const result = await run(agent, patch('*** Update File: mixed.txt', '@@', ' one', '-two', '+TWO', '+2b', ' three', '@@', '-five', '+FIVE'));
  assert.equal(get('mixed.txt'), 'one\r\nTWO\r\n2b\r\nthree\nfour\r\nFIVE', 'a new line takes the file\'s ending, the last line still has none');
  assert.equal(result.content[0].text, 'Success. Updated the following files:\nM mixed.txt');
  assert.equal(result.details.firstChangedLine, 2);
  assert.match(result.details.diff, /-two {2}\n\+TWO\n\+2b/);
  assert.equal(result.details.auxFile.access, 'written');
  assert.deepEqual(asked.at(-1), ['write', 'mixed.txt'], 'each file passes the write gate');
});

test('added lines alone go after their context line; without one, or at End of File, at the end', async () => {
  put('app.py', 'def greet():\n    pass\ndef bye():\n    pass\n');
  await run(agent, patch('*** Update File: app.py', '@@ def greet():', '+    import logging', '@@', '+tail', '@@ def bye():', '+    first', '+    second', '*** End of File'));
  assert.equal(get('app.py'), 'def greet():\n    import logging\n    pass\ndef bye():\n    pass\ntail\n    first\n    second\n');
  put('ctx.py', 'a\nb\nc');
  await run(agent, patch('*** Update File: ctx.py', '@@ a', '+a2', '@@', '-b', '+B'));
  assert.equal(get('ctx.py'), 'a\na2\nB\nc', 'an insertion and the next change at the same line keep their order');
});

test('every file is prepared first: a patch that fails anywhere changes nothing', async () => {
  put('keep.txt', 'a\nb\n');
  const failed = await run(agent, patch('*** Update File: keep.txt', '@@', '-a', '+A', '*** Update File: keep.txt', '@@', '-missing', '+x'));
  assert.match(failed.thrown, /Could not find these lines in keep.txt/);
  assert.equal(get('keep.txt'), 'a\nb\n');
  // Two operations on one file: the second sees the first.
  await run(agent, patch('*** Update File: keep.txt', '@@', '-a', '+A', '*** Update File: keep.txt', '@@', '-A', '+AA'));
  assert.equal(get('keep.txt'), 'AA\nb\n');
});

test('outside Aux Code a patch makes and changes files, as edit_file and write_file do; Aux Code may also replace, move and delete', async () => {
  const made = await run(agent, patch('*** Add File: new/deep.md', '+# Title'));
  assert.equal(get('new/deep.md'), '# Title\n');
  assert.equal(made.content[0].text, 'Success. Updated the following files:\nA new/deep.md');
  assert.match((await run(agent, patch('*** Add File: keep.txt', '+x'))).thrown, /already exists/);
  assert.match((await run(agent, patch('*** Delete File: keep.txt'))).thrown, /Deleting a file is not possible in this chat/);
  assert.match((await run(agent, patch('*** Update File: keep.txt', '*** Move to: moved.txt', '@@', '-b', '+B'))).thrown, /Moving a file is not possible/);
  assert.equal(get('keep.txt'), 'AA\nb\n');
  await run(coder, patch('*** Update File: keep.txt', '*** Move to: moved.txt', '@@', '-b', '+B', '*** Delete File: new/deep.md'));
  assert.deepEqual([existsSync(path.join(cwd, 'keep.txt')), get('moved.txt'), existsSync(path.join(cwd, 'new/deep.md'))], [false, 'AA\nB\n', false]);
  put('latin1.txt', Buffer.from([0x63, 0xe9, 0x0a]));
  assert.match((await run(agent, patch('*** Update File: latin1.txt', '@@', '-c', '+d'))).thrown, /not valid UTF-8/);
});

test('the gate asks for each file a patch writes; a GPT-5 model is told of apply_patch in place of edit_file and write_file', () => {
  const requests = requestsOf('/work', 'apply_patch', {input: patch('*** Add File: a.txt', '+x', '*** Update File: b.txt', '*** Move to: c.txt', '@@', '-x', '+y')});
  assert.deepEqual(requests.slice(1), ['a.txt', 'b.txt', 'c.txt'].map(name => ({type: 'file', path: `/work/${name}`, mode: 'write'})));
  const tools = ['read_file', 'edit_file', 'write_file', 'apply_patch', 'webfetch'].map(name => ({name}));
  const names = model => toolsForModel(tools, {input: ['text', 'image'], ...model}).map(tool => tool.name);
  assert.deepEqual(names({id: 'gpt-5.1-codex', provider: 'openai'}), ['read_file', 'apply_patch', 'webfetch']);
  assert.deepEqual(names({id: 'openai/gpt-5-mini', provider: 'openrouter'}), ['read_file', 'apply_patch', 'webfetch']);
  for (const id of ['gpt-4.1', 'gpt-oss-120b', 'claude-sonnet-5', 'gemini-3-pro']) assert.deepEqual(names({id, provider: 'x'}), ['read_file', 'edit_file', 'write_file', 'apply_patch', 'webfetch'], id);
  assert.deepEqual(names({id: 'gpt-5.1', provider: 'codex', api: 'aux-provider-cli'}), ['read_file', 'edit_file', 'write_file', 'webfetch'], 'a local CLI keeps Aux\'s tools as they are');
  assert.deepEqual([editsWithPatch({id: 'gpt-6'}), modelFamily({id: 'kimi-k2.5', provider: 'moonshot'}), modelFamily({id: 'muse-ember', provider: 'meta'}), modelFamily({id: 'x', provider: 'anthropic'}), modelFamily({id: 'gemini-3'}),
    modelFamily({id: 'grok-4.7'}), modelFamily({id: 'openrouter/qwen3-coder'}), modelFamily({id: 'deepseek-v4'})], [true, 'kimi', 'muse', 'claude', 'gemini', 'grok', 'qwen', undefined]);
});

test('the prompt names the file tool the model has, and a family\'s notes name only tools the chat has', () => {
  const built = buildSystemPrompt(SAMPLE_CODER);
  assert.match(built, /Change files with `edit_file`; `write_file` is for new files and full rewrites\./);
  const patched = promptForModel(built, SAMPLE_CODER.tools.filter(name => name !== 'edit_file' && name !== 'write_file').concat('apply_patch'), 200_000);
  assert.match(patched, /Change files with `apply_patch`\./);
  assert.doesNotMatch(patched, /`edit_file`/);
  assert.match(modelNotes('gpt', ['apply_patch']), /^## Working with this model\n- Lead the final answer with the outcome/);
  assert.match(modelNotes('muse', ['edit_file']), /compare each `oldText`/);
  assert.doesNotMatch(modelNotes('muse', ['read_file']), /edit_file/);
  assert.equal(modelNotes('claude', ['read_file']), '');
  assert.equal(modelNotes(undefined, ['edit_file']), '');
  assert.match(modelNotes('gemini', []), /say in one line which reading you take, then answer it/);
  assert.doesNotMatch(modelNotes('qwen', ['read_file']), /code shown in a reply/, 'the edit note goes only to a chat that edits');
});
