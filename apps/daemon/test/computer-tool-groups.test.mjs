import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {IMAGE_ROUTE, toolsForModel} from '../src/engine/model-tools.ts';
import {MODEL, call, reply, scripted, text} from './engine-fixtures.mjs';

const user = content => ({role: 'user', content, timestamp: Date.now()});
const NAMES = ['read_file', 'browser_open', 'browser_observe', 'browser_act', 'browser_look', 'browser_close', 'mac_windows', 'mac_open', 'mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'computer_handoff'];
/** Stand-in tools: `results` gives a tool's details, and `ran` records what executed. */
function toolsWith(results = {}, ran = [], names = NAMES) {
  return names.map(name => ({name, label: name, description: `${name}.`, parameters: {type: 'object', properties: {}},
    async execute() { ran.push(name); return {content: [{type: 'text', text: 'ok'}], details: results[name] ?? {}}; }}));
}
const declared = seen => seen.map(request => request.messages[0].toolsAdded.map(tool => tool.name));
const session = (tools, replies, seen, extra = {}) => new ChatSession({model: MODEL, tools, systemPrompt: () => 'Work.', streamFn: scripted({advance() {}}, replies, seen), store: memoryChatStore().store, ...extra});

test('the first request declares working Computer Use tools before the chat opens a page or app', async () => {
  const seen = [], ran = [], checked = [];
  const model = {...MODEL, api: 'openai-responses', compat: {supportsAdditionalTools: true}};
  const made = session(toolsWith({}, ran), [
    reply([call('a', 'mac_act', {windowId: 7}), call('b', 'browser_act', {handle: 's1'})], 'toolUse'),
    reply([text('Done.')]), reply([text('Yes.')]),
  ], seen, {model, permit: ({tool}) => (checked.push(tool), 'allow')});
  await made.prompt(user('Use these open surfaces.'));
  await made.prompt(user('Confirm.'));
  assert.deepEqual(declared(seen), [NAMES, NAMES, NAMES]);
  assert.deepEqual(ran, ['mac_act', 'browser_act']);
  assert.deepEqual(checked, ran);
  assert.ok(seen.every(request => request.messages.filter(message => message.role === 'system').length === 1));
});

test('a chat without Computer Use tools is told what it always was, and a run with its own tools is left alone', async () => {
  const plain = ['read_file', 'websearch'], seen = [];
  await session(toolsWith({}, [], plain), [reply([call('a', 'read_file', {})], 'toolUse'), reply([text('Read.')])], seen).prompt(user('Read it.'));
  assert.deepEqual(declared(seen), [plain, plain]);
  // A research run's own tools are the whole of what it is told.
  const own = [], overridden = session(toolsWith(), [reply([text('Found.')])], own);
  await overridden.prompt(user('Research it.'), {tools: toolsWith({}, [], ['browser_act', 'websearch'])});
  assert.deepEqual(declared(own), [['browser_act', 'websearch']]);
});

test('a compaction tells the tools to forget what the model read, and stands whatever they make of it', async () => {
  const summarize = async () => 'The chat so far.', compaction = {enabled: true, reserveTokens: 1, keepRecentTokens: 0};
  const transcript = 'Keep track of the meetings on this calendar and flag the ones with no agenda.';
  let told = 0;
  const made = session(toolsWith(), [reply([text('Hi.')])], [], {summarize, compaction, onCompacted: () => void told++});
  await made.prompt(user(transcript));
  assert.equal(told, 0);
  assert.equal(await made.compact(), true);
  assert.equal(told, 1);
  // Nothing to compact: nothing is told.
  const small = session(toolsWith(), [], [], {summarize, compaction, onCompacted: () => void told++});
  assert.equal(await small.compact(), false);
  assert.equal(told, 1);
  // A tool's failure is not the compaction's.
  const failing = session(toolsWith(), [reply([text('Hi.')])], [], {summarize, compaction, onCompacted: () => { throw Error('helper gone'); }});
  await failing.prompt(user(transcript));
  assert.equal(await failing.compact(), true);
  assert.ok(failing.messages.some(message => message.role === 'compaction'));

  // The chat's toolset passes it to Computer Use when the host has it, and is quiet when it has not.
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const {chatToolset} = await import('../src/engine/toolset.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-compacted-')), cwd = path.join(root, 'task', 'u', '0', 'sessions', 'c1');
  fs.mkdirSync(cwd, {recursive: true});
  const host = {accountRoot: path.join(root, 'task', 'u', '0'), controlHome: path.join(root, 'control'), taskHome: path.join(root, 'task'), saveToolState() {}, accountPermission: undefined};
  let forgotten = 0;
  chatToolset({id: 'c1', cwd, permissionMode: 'full-access', permission: null}, {...host, forgetComputerSeen: () => void forgotten++}).compacted();
  chatToolset({id: 'c1', cwd, permissionMode: 'full-access', permission: null}, host).compacted();
  assert.equal(forgotten, 1);
  fs.rmSync(root, {recursive: true, force: true});
});

test('a model that takes no pictures is not told about one a tool added unasked', async () => {
  const image = {type: 'image', mimeType: 'image/png', data: 'AAAA'};
  const tool = (name, result) => ({name, label: name, description: '', parameters: {type: 'object', properties: {}}, execute: async () => result});
  const [draw, look] = toolsForModel([
    tool('mac_pointer', {content: [{type: 'text', text: 'Sent 2 strokes.'}, {type: 'text', text: 'Notes window 7, 400×300.'}, image], details: {autoPicture: 2}}),
    tool('mac_act', {content: [{type: 'text', text: 'Applied.'}, image], details: {}})], {input: ['text']});
  assert.deepEqual((await draw.execute('1', {})).content, [{type: 'text', text: 'Sent 2 strokes.'}], 'the picture and its caption are left off');
  assert.deepEqual((await look.execute('2', {})).content, [{type: 'text', text: 'Applied.'}, {type: 'text', text: IMAGE_ROUTE}], 'one it asked for is answered as before');
  const [seeing] = toolsForModel([tool('mac_pointer', {content: [{type: 'text', text: 'Sent.'}, image], details: {autoPicture: 2}})], {input: ['text', 'image']});
  assert.equal((await seeing.execute('3', {})).content.length, 2, 'a model that takes pictures gets it');
});
