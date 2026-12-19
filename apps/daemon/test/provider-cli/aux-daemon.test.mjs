// Hermetic: the daemon glue against fake CLIs and stubbed daemon hooks. No real CLI, no prompt.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {admitChildren} from '../../src/provider-cli/process.mjs';
import {API, DAEMON_PROVIDERS, MCP_TOOLS, aboutAux, outputText, patchOf, stepOf, unwrapOutput, workCall, buildPrompt, cliSystemPrompt, createAuxProviderCli, systemPromptOf} from '../../src/provider-cli/aux-daemon.mjs';
import {buildCliPrompt, cliGrantedFolders, cliMemory} from '../../src/prompts/cli.ts';
import {handoff, handoffBudget, readHistory} from '../../src/provider-cli/handoff.mjs';
import {acpModels} from '../../src/provider-cli/acp.mjs';
import {acpTranscript} from '../../src/native-sessions/readers/acp.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';
import {codexParser, cursorParser} from '../../src/provider-cli/stream.mjs';
import {modelSpecs, providerById} from '../../src/provider-cli/catalog.mjs';
import {PROVIDERS, childEnvironment, detectAll, liveChildren, runTurn, terminateAll} from '../../src/provider-cli/index.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-provider-daemon-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
// Whatever a test leaves running goes with it, so one failure can't fail the tests after it.
// Every glue a test made stops after it, so none's idle timer or processes reach into a later test (a second stop is a no-op).
const made = [];
test.afterEach(async () => {
  for (const cli of made.splice(0)) await cli.stop();
  admitChildren(true);
  await terminateAll(500);
});
const bin = path.join(scratch, 'bin'), runs = path.join(scratch, 'runs');
for (const directory of [bin, runs]) mkdirSync(directory);
for (const name of ['codex', 'claude', 'cursor-agent', 'grok', 'opencode']) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${name} "$@"\n`);
  chmodSync(path.join(bin, name), 0o755);
}

/** pi-ai's AssistantMessageEventStream contract: push events, end, result() is the final message. */
class TestStream {
  events = [];
  ended = false;
  #resolve;
  #result = new Promise(resolve => { this.#resolve = resolve; });
  push(event) { this.events.push(event); if (event.type === 'done') this.#resolve(event.message); if (event.type === 'error') this.#resolve(event.error); }
  end() { this.ended = true; }
  result() { return this.#result; }
}

let mode = 'ready', detections = 0;
// A fake CLI answers a probe the same way each time, so each distinct probe (the environment, binary, what the last check
// found and whether models are read afresh) runs once in this file: later detections take its result through detectAll's
// own `reuse`, after the glue's, instead of starting a dozen fake CLIs for each test's glue. The probes themselves are
// provider-cli.test.mjs's. A result that erred (a loaded Mac's timeout) is probed again.
const probed = new Map();
const detectFakes = async args => {
  detections++;
  const keys = new Map();
  const reuse = (id, file, binary) => {
    const kept = args.reuse?.(id, file, binary);
    if (kept) return kept;
    const before = args.previous?.find(found => found.id === id);
    keys.set(id, JSON.stringify([args.env, id, file, binary, !!args.freshModels, before && [before.state, before.version, before.modelCatalogUnavailable]]));
    return structuredClone(probed.get(keys.get(id)));
  };
  const result = await detectAll({...args, reuse, searchDirectories: [bin, '/usr/bin', '/bin'], statusTimeoutMs: 15000, versionTimeoutMs: 15000});
  for (const found of result.providers) if (keys.has(found.id) && found.state !== 'error' && !found.modelCatalogUnavailable) probed.set(keys.get(found.id), structuredClone(found));
  return result;
};
const instance = (options = {}) => {
  const cli = createAuxProviderCli({
    detect: detectFakes,
    env: () => ({...process.env, FAKE_CLI_MODE: mode, AUX_SECRET_SAMPLE: 'x'}),
    log: {warn() {}},
    ...options,
  });
  made.push(cli);
  return cli;
};
const SIGNED_OUT_CLAUDE = 'Authentication error: Claude Code is not signed in. Run claude auth login in Terminal, then check again in Settings › Models.';
const piStream = async (cli, model, context, options = {}) => {
  const stream = cli.stream(model, context, options, () => new TestStream());
  const message = await stream.result();
  await new Promise(resolve => setImmediate(resolve));
  return {stream, message, types: stream.events.map(event => event.type)};
};

test('two named Codex connections detect and run the same model in separate homes and resume only their own native history', async () => {
  const root = mkdtempSync(path.join(scratch, 'codex-logins-'));
  const homes = path.join(root, 'connections'), defaultHome = path.join(root, 'default'), logs = path.join(root, 'fixture.log');
  const existingHome = path.join(root, 'Existing Personal Home'), alias = path.join(root, 'another spelling');
  mkdirSync(defaultHome);
  mkdirSync(existingHome);
  symlinkSync(existingHome, alias);
  const env = () => ({...process.env, FAKE_CLI_MODE: 'named-login', FAKE_CLI_LOG: logs, CODEX_HOME: defaultHome, CODEX_API_KEY: 'synthetic'});
  const config = {runRoot: runs, codexLoginsRoot: homes, codexLoginsFile: path.join(root, 'logins.json'), sessionsFile: path.join(root, 'sessions.json')};
  const records = () => readFileSync(logs, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // Detection stands in for its probes, from the environment each probe is given (the entry's own configureEnvironment
  // over the child environment, as detection builds it): a Codex home is ready when it holds the fixture's sign-in file,
  // which is what the fixture's `codex login status` answers (provider-cli.test.mjs runs the probes themselves). Started
  // for real, a detection's dozens of probes raced their 15 s against a loaded Mac's process starts and read "error".
  const probes = [];
  const detect = async ({env: given, providers = PROVIDERS}) => ({directories: [bin], providers: providers.filter(entry => entry.id === 'codex').map(entry => {
    const base = childEnvironment(given, [bin, '/usr/bin', '/bin']), probe = entry.configureEnvironment ? entry.configureEnvironment(base) : base;
    const id = entry.detectionId ?? entry.id, ready = !!probe.CODEX_HOME && existsSync(path.join(probe.CODEX_HOME, 'fixture-signed-in'));
    probes.push({id, home: probe.CODEX_HOME, inheritedKey: !!probe.CODEX_API_KEY});
    return {id, path: path.join(bin, 'codex'), version: '0.169.0', state: ready ? 'ready' : 'signed-out',
      ...ready ? {account: {method: 'ChatGPT'}, models: [{id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low', 'medium', 'high'], vision: true}]} : {}};
  })});
  const start = () => { const cli = instance({env, detect}); cli.start(config); return cli; };
  let cli = start();
  const work = cli.addCodexLogin('Work').id, personal = cli.addCodexLogin('Personal', alias).id;
  const named = id => realpathSync(id === personal ? existingHome : path.join(homes, id));
  const ask = (model, messages) => piStream(cli, model, {messages}, {sessionId: 'named-chat', auxProviderCli: {tools: () => []}});
  const first = {role: 'user', content: 'First question', timestamp: 1};
  try {
    assert.throws(() => cli.addCodexLogin(' work '), /different connection name/);
    assert.throws(() => cli.addCodexLogin('Duplicate', existingHome), /separate Codex home/);
    assert.throws(() => cli.addCodexLogin('Default alias', defaultHome), /separate Codex home/);
    assert.equal(statSync(named(work)).mode & 0o777, 0o700);
    writeFileSync(path.join(named(work), 'fixture-signed-in'), '');
    const before = await cli.codexLogins({refresh: true});
    assert.deepEqual(before.logins.map(({id, name, state}) => ({id, name, state})), [
      {id: work, name: 'Work', state: 'ready'}, {id: personal, name: 'Personal', state: 'signed-out'},
    ]);
    assert.match(before.logins[1].login, /'CODEX_HOME=.*Existing Personal Home' codex login$/);
    assert.equal(await cli.resolveModel('gpt-5.5', personal), undefined);
    writeFileSync(path.join(named(personal), 'fixture-signed-in'), '');
    await cli.codexLogins({refresh: true});
    assert.deepEqual(cli.decorateModels([]).filter(row => row.id === 'gpt-5.5' && [work, personal].includes(row.provider))
      .map(row => [row.provider, row.providerName]), [[work, 'Work'], [personal, 'Personal']]);
    const workModel = (await cli.resolveModel('gpt-5.5', work)).model, personalModel = (await cli.resolveModel('gpt-5.5', personal)).model;
    const result = await ask(workModel, [first]);
    assert.equal(result.message.stopReason, 'stop', result.message.errorMessage);
    const follow = {role: 'user', content: 'Follow-up question', timestamp: 2};
    const switched = await ask(personalModel, [first, result.message, follow]);
    assert.equal(switched.message.stopReason, 'stop', switched.message.errorMessage);
    assert.equal(records().filter(row => row.home === named(personal) && row.rpc === 'thread/resume').length, 0);
    assert.equal(records().filter(row => row.home === named(personal) && row.rpc === 'thread/start').length, 1);
    await cli.stop();
    cli = start();
    await cli.codexLogins({refresh: true});
    const continuation = await ask(workModel, [first, result.message, follow]);
    assert.equal(continuation.message.stopReason, 'stop', continuation.message.errorMessage);
    assert.equal(records().filter(row => row.home === named(work) && row.rpc === 'thread/resume').length, 1);
    // The person's own Codex keeps the inherited key; a named connection's probe and turns never get it.
    assert.ok(probes.some(probe => probe.id === 'codex' && probe.home === defaultHome && probe.inheritedKey));
    assert.deepEqual([...new Set(probes.filter(probe => probe.id !== 'codex').map(({id, home, inheritedKey}) => `${id} ${home} ${inheritedKey}`))].sort(),
      [`${personal} ${named(personal)} false`, `${work} ${named(work)} false`].sort());
    assert.ok(records().filter(row => [named(work), named(personal)].includes(row.home)).every(row => !row.inheritedKey));
    cli.removeCodexLogin(work);
    assert.equal(await cli.resolveModel('gpt-5.5', work), undefined);
    assert.ok(existsSync(path.join(named(work), 'fixture-signed-in')));
    assert.equal((await cli.codexLogins()).logins.length, 1);
  } finally { await cli.stop(); }
});

test('prompt and system prompt come from both pi context shapes', () => {
  assert.equal(systemPromptOf({systemPrompt: 'Be brief.'}), 'Be brief.');
  assert.equal(systemPromptOf({messages: [{role: 'system', content: 'From message'}]}), 'From message');
  assert.equal(buildPrompt({messages: [{role: 'system', content: 'x'}, {role: 'user', content: [{type: 'text', text: 'Open example.com'}]}]}), 'Open example.com');
  assert.equal(buildPrompt({messages: [{role: 'user', content: [{type: 'text', text: 'What is this?'}, {type: 'image', data: 'x'}]}]}, {attached: true}), 'What is this?');
  const prompt = buildPrompt({messages: [
    {role: 'user', content: 'First'}, {role: 'assistant', content: [{type: 'thinking', thinking: 'hm'}, {type: 'text', text: 'Answer'}]},
    {role: 'toolResult', toolName: 'repl', content: [{type: 'text', text: 'page'}]}, {role: 'user', content: [{type: 'text', text: 'Second'}, {type: 'image', data: 'x'}]}]});
  assert.match(prompt, /^Conversation so far:\n\n\[1\] User: First\n\n\[2\] Assistant: Answer\n\n\[3\] Tool: Result of repl: page\n\nReply to the latest message:\n\nSecond\n\[image omitted\]$/);
});

test('ACP full messages replace streamed text and preserve resource references in live and imported chats', async () => {
  const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'acp-full-reply'})});
  cli.start({runRoot: runs});
  try {
    const out = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'},
      {messages: [{role: 'user', content: 'Show the report'}]});
    assert.equal(out.message.stopReason, 'stop', out.message.errorMessage);
    const answer = 'Finished.\nReport\nhttps://example.com/report';
    assert.deepEqual(out.message.content, [{type: 'text', text: answer}, {type: 'text', text: 'Complete only.'}]);

    const live = [];
    for (const event of out.stream.events) {
      if (event.type === 'text_start') live[event.contentIndex] = '';
      if (event.type === 'text_delta') live[event.contentIndex] += event.delta;
    }
    assert.deepEqual(live, [answer, 'Complete only.']);

    // A replayed session (Continue in Aux) draws the same: a whole message replaces its chunks, and links read as text.
    const turns = acpTranscript([{sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'Show the report'}},
      {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Not final'}},
      {sessionUpdate: 'agent_message', messageId: 'answer', content: [{type: 'text', text: 'Finished.'}, {type: 'resource_link', name: 'Report', uri: 'https://example.com/report'}]},
      {sessionUpdate: 'agent_message_chunk', messageId: 'link', content: {type: 'resource_link', name: 'Build log', uri: 'file:///repo/build.log'}}], {provider: 'opencode-cli'});
    const said = rowsOf(turns).filter(row => row.role === 'assistant').flatMap(row => row.content.filter(block => block.type === 'text').map(block => block.text));
    assert.deepEqual(said, [answer, 'Build log\nfile:///repo/build.log']);
  } finally { await cli.stop(); }
});

test('ACP snapshots complete a long streamed reply without replacing its visible prefix', async () => {
  const {acpParser} = await import('../../src/provider-cli/stream.mjs');
  const first = 'a'.repeat(65_535), tail = '😀 plus the rest';
  const blocks = [{type: 'text', text: first + tail}, ...Array.from({length: 130}, () => ({type: 'text', text: 'line'}))];
  const answer = blocks.map(block => block.text).join('\n');
  const cli = instance({run: async function* () {
    const parser = acpParser();
    const update = (sessionUpdate, content) => parser.push({method: 'session/update', params: {update: {sessionUpdate, messageId: 'answer', content}}});
    yield* update('agent_message_chunk', {type: 'text', text: first + '😀'});
    yield* update('agent_message', blocks);
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  try {
    const {stream, message} = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'},
      {messages: [{role: 'user', content: 'Show the report'}]});
    assert.equal(message.content[0].text.length, answer.length);
    assert.equal(message.content[0].text, answer);
    assert.equal(stream.events.filter(event => event.type === 'text_start').length, 1);
    assert.equal(stream.events.filter(event => event.type === 'text_delta').map(event => event.delta).join(''), answer);
  } finally { await cli.stop(); }
});

test('Codex and Muse reconcile completed text by item when replies interleave', async () => {
  const {codexParser, museParser} = await import('../../src/provider-cli/stream.mjs');
  const {growAssistant} = await import('../../../shared/assistant-stream.ts');
  for (const makeParser of [codexParser, museParser]) {
    const parser = makeParser(), codex = makeParser === codexParser;
    const item = (id, text) => codex ? {type: 'agentMessage', id, text} : {kind: 'agentMessage', itemId: id, text};
    const update = (method, params) => parser.push({method, params});
    const start = id => update('item/started', {item: item(id, '')});
    const delta = (id, text) => update(codex ? 'item/agentMessage/delta' : 'item/delta', {itemId: id, field: 'text', delta: text});
    const complete = (id, text) => update('item/completed', {item: item(id, text)});
    const cli = instance({run: async function* () {
      yield* start('first');
      yield* delta('first', 'One');
      yield* start('second');
      yield* delta('second', 'Early draft');
      yield* complete('first', 'One complete');
      yield* complete('second', 'Revised answer');
      yield* complete('first', 'One complete');
      yield* complete('second', 'Revised answer');
      yield {type: 'done', reason: 'end'};
    }});
    cli.start({runRoot: runs});
    try {
      const {stream, message} = await piStream(cli, {id: 'gpt', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'Reply'}]});
      const expected = [{type: 'text', text: 'One complete'}, {type: 'text', text: 'Revised answer'}];
      assert.deepEqual(message.content, expected);
      const updates = stream.events.filter(event => 'contentIndex' in event);
      const live = updates.reduce((state, event) => growAssistant(state, event), {role: 'assistant', content: []});
      assert.deepEqual(live.content, expected);
      assert.deepEqual(updates.filter(event => event.type === 'text_delta').map(event => event.delta), ['One', 'Early draft', ' complete', 'Revised answer']);
    } finally { await cli.stop(); }
  }
});

test('ACP option choices persist per chat and provider model and an old generation cannot mutate the reopened session', async () => {
  const sessionsFile = path.join(scratch, 'runtime-controls-sessions.json'), runRoot = path.join(scratch, 'controls-runs');
  const model = {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'};
  const context = {messages: [{role: 'user', content: 'Review the changes.'}]};
  const scope = {sessionId: 'controls-chat', auxProviderCli: {tools: () => []}};
  const start = () => {
    const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'runtime-controls'}),
      detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.2.5'}]})}), statuses = [];
    cli.watchStatus(status => statuses.push(status));
    cli.start({runRoot, sessionsFile});
    return {cli, statuses};
  };
  const first = start();
  let generation;
  try {
    const result = await piStream(first.cli, model, context, scope);
    assert.equal(result.message.stopReason, 'stop', result.message.errorMessage);
    const runtime = first.statuses.findLast(status => status.runtime).runtime;
    generation = runtime.generation;
    const change = {provider: model.provider, modelId: model.id, sessionId: scope.sessionId, generation, optionId: 'backend', value: 'muse'};
    await assert.rejects(first.cli.setThreadOption({...change, modelId: 'another-model'}), /session changed/);
    await assert.rejects(first.cli.setThreadOption({...change, sessionId: 'another-chat'}), /session changed/);
    assert.equal((await first.cli.setThreadOption(change)).options.find(option => option.id === 'backend').value, 'muse');
    const saved = Object.values(JSON.parse(readFileSync(sessionsFile, 'utf8')));
    assert.deepEqual(saved[0].threadOptions, [{modelId: model.id, values: [{id: 'backend', value: 'muse'}]}]);
  } finally {
    await first.cli.stop();
  }
  const persisted = JSON.parse(readFileSync(sessionsFile, 'utf8'));
  const others = Array.from({length: 12}, (_, i) => ({modelId: String(i), values: Array.from({length: 21}, (_, j) => ({id: String(j), value: 'saved'}))}));
  Object.values(persisted)[0].threadOptions.unshift(...others);
  writeFileSync(sessionsFile, JSON.stringify(persisted));
  const next = start();
  try {
    await piStream(next.cli, model, context, scope);
    const runtime = next.statuses.findLast(status => status.runtime).runtime;
    assert.notEqual(runtime.generation, generation);
    assert.equal(runtime.options.find(option => option.id === 'backend').value, 'muse');
    await next.cli.setThreadOption({provider: model.provider, modelId: model.id, sessionId: scope.sessionId, generation: runtime.generation, optionId: 'backend', value: 'openai'});
    assert.deepEqual(Object.values(JSON.parse(readFileSync(sessionsFile, 'utf8')))[0].threadOptions.slice(0, 12), others);
    await assert.rejects(next.cli.setThreadOption({provider: model.provider, modelId: model.id, sessionId: scope.sessionId, generation, optionId: 'backend', value: 'openai'}), /session changed/);
  } finally {
    await next.cli.stop();
  }
});

test('a native Codex image finishing after the text is kept as one durable chat artifact', async () => {
  const home = path.join(scratch, 'codex-images'), dir = path.join(home, 'generated_images', 'thr_1');
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII=', 'base64');
  const file = path.join(dir, 'ig_demo.png'), linked = path.join(dir, 'ig_symlink.png');
  mkdirSync(dir, {recursive: true});
  writeFileSync(file, picture);
  symlinkSync(file, linked);
  let source = file;
  const cli = instance({env: () => ({...process.env, CODEX_HOME: home, FAKE_CLI_MODE: 'native-image', FAKE_CODEX_IMAGE: source})});
  cli.start({runRoot: runs});
  const files = path.join(scratch, 'native-image-artifacts');
  mkdirSync(files);
  const model = {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, context = {messages: [{role: 'user', content: 'Generate a blue tile'}]};
  const messages = [], auxProviderCli = {
    emit: event => { if (event.type === 'message_end') messages.push(event.message); },
    saveArtifact: (name, data) => { writeFileSync(path.join(files, name), data, {flag: 'wx'}); return `artifacts/${name}`; },
  };
  try {
    const out = await piStream(cli, model, context, {auxProviderCli});
    assert.equal(out.message.stopReason, 'stop', out.message.errorMessage);
    assert.equal([...messages, out.message].filter(message => message.role === 'assistant')
      .flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text)).join(''), 'Made it.');
    const result = messages.filter(message => message.role === 'toolResult' && message.toolName === 'generate_image');
    assert.equal(result.length, 1);
    const [saved] = result[0].details.images;
    assert.equal(saved.mimeType, 'image/png');
    assert.deepEqual(readFileSync(path.join(files, path.basename(saved.path))), picture);
    source = linked;
    messages.length = 0;
    await piStream(cli, model, context, {auxProviderCli});
    assert.equal(messages.find(message => message.role === 'toolResult')?.details.images, undefined);
    assert.equal(readdirSync(files).length, 1);
  } finally { await cli.stop(); }
});

test('a CLI turn gets the native prompt without Aux\'s folders, skills list or artifacts', () => {
  const native = ['You are Aux.', '# Goal\n\n- Act.', '## Artifacts\n\nWrite artifact files under the artifact directory.',
    '## Special Response Formats\n\nDrafts.', '# Action Policy\n\n- Ground answers.\n- Skills provide a good strategy. Read skills.\n- Prefer parallel calls.',
    '# Working directory\n\nYour current working directory is: /Users/x/Library/Application Support/Aux/s\n\n# Filesystem Access\n\nrules\n\n'
      + 'Your account context root is: /a\n\n# Memory\n\nYou wake up fresh.',
    '<skills_instructions>\n# Skills\n- draft-preview: drafts (path: /a/skills/draft-preview/SKILL.md)\n</skills_instructions>',
    '<contexts>\n# Context\n<prompt path="/a/memory/USER.md">Likes tea.</prompt>\n</contexts>',
    'Project memory: /p/MEMORY.md (empty). Write what later sessions need.', '# Later\n\nkept'].join('\n\n');
  const prompt = cliSystemPrompt(native);
  for (const gone of ['Artifacts', 'Working directory', 'Filesystem Access', 'wake up fresh', 'skills_instructions', 'draft-preview', 'Skills provide', 'Project memory'])
    assert.equal(prompt.includes(gone), false, gone);
  for (const kept of ['You are Aux.', '# Goal', '## Special Response Formats', '- Ground answers.\n- Prefer parallel calls.', 'Likes tea.', '# Later\n\nkept'])
    assert.ok(prompt.includes(kept), kept);
  assert.equal(cliSystemPrompt(undefined), undefined);
});

test('a CLI turn removes generated instructions it replaces and keeps the skills list, file and memory context', () => {
  const skills = '## Skills\nA skill is a set of instructions for one kind of task. When a task matches one, read its file first, then follow it.\n- draft: Write a draft (`/aux/skills/draft/SKILL.md`)';
  const memory = '## Memory\nYour memory of the user is in `/Aux/memory`. `USER.md` and `MEMORY.md` are below.\nAux saves what matters from a chat itself.';
  const briefing = '<memory path="/Aux/memory/MEMORY.md">\nThe site is hosted in Chicago.\n</memory>';
  const project = 'The project is `/project`; relative paths start there.';
  const attachment = 'What the user attached is in `/aux/chat/attachments/`.';
  const custom = `## Agent: Editor\nThe user chose this agent for the work.\n\n${skills}`;
  const prompt = [skills, memory, briefing, `## Files\n${project}\n${attachment}`, custom].join('\n\n');
  // The skills list stays for every CLI (it names each SKILL.md by full path); a chosen skill's line points into it.
  assert.equal(cliSystemPrompt(prompt, {nativeFolder: '/project'}), [skills, briefing, `## Files\n${attachment}`, custom].join('\n\n'));
  assert.equal(cliSystemPrompt(prompt), [skills, briefing, `## Files\n${project}\n${attachment}`, custom].join('\n\n'));
});

test('refreshing one connection probes just its CLI and retains other detections', async () => {
  const batches = [];
  const cli = instance({detect: async options => {
    const ids = options.providers?.map(provider => provider.id) ?? ['codex', 'claude'];
    batches.push(ids);
    return {directories: [bin], providers: ids.map(id => ({id, state: 'ready', path: path.join(bin, id), models: ['m']}))};
  }});
  try {
    await cli.status();
    const {rows} = await cli.status({refresh: true, providerId: 'claude-code'});
    assert.deepEqual(batches, [['codex', 'claude'], ['claude']]);
    assert.equal(rows['openai-codex'].state, 'ready');
    assert.equal(rows['claude-code'].authVerified, true);
  } finally { await cli.stop(); }
});

test('setup\'s check probes one CLI now without its models, reads the PATH again while it is missing, and says when it turns ready', async () => {
  const calls = [];
  let claude = {state: 'not-installed', path: null};
  const cli = instance({detect: async options => {
    const ids = options.providers?.map(provider => provider.id) ?? ['codex', 'claude'];
    calls.push({ids, freshModels: options.freshModels, path: options.searchDirectories ? 'kept' : 'read'});
    return {directories: [bin], providers: ids.map(id => id === 'claude' ? {id, ...claude} : {id, state: 'ready', path: path.join(bin, id), models: ['m']})};
  }});
  try {
    await cli.status();
    const missing = await cli.check('claude-code');
    assert.deepEqual([missing.row.state, missing.changed, missing.row.install.command], ['not-installed', false, 'curl -fsSL https://claude.ai/install.sh | bash'], 'no Homebrew in its PATH: the vendor\'s script');
    claude = {state: 'signed-out', path: path.join(bin, 'claude'), version: '2.1.311'};
    assert.deepEqual([(await cli.check('claude-code')).row.login], ['claude auth login']);
    claude = {state: 'ready', path: path.join(bin, 'claude'), version: '2.1.311'};
    const ready = await cli.check('claude-code');
    assert.deepEqual([ready.row.state, ready.row.version, ready.changed], ['ready', '2.1.311', true]);
    assert.deepEqual(calls.slice(1), [{ids: ['claude'], freshModels: false, path: 'read'}, {ids: ['claude'], freshModels: false, path: 'read'}, {ids: ['claude'], freshModels: false, path: 'kept'}]);
    await assert.rejects(cli.check('openai'), /Unknown CLI provider/);
  } finally { await cli.stop(); }
});

test('status rows, inventory, models and resolution follow detection', async () => {
  mode = 'ready';
  const cli = instance(), notified = [];
  const status = await cli.status();
  assert.deepEqual(Object.keys(status.rows), Object.keys(DAEMON_PROVIDERS));
  for (const id of ['openai-codex', 'claude-code', 'cursor-cli', 'grok-cli', 'opencode-cli']) assert.equal(status.rows[id].state, 'ready', id);
  assert.equal(status.rows['claude-code'].account.email, 'p…@example.com');
  assert.equal(status.rows['copilot-cli'].hidden, true);
  assert.equal(JSON.stringify(status).includes(bin), false, 'no binary path reaches the extension');

  const supplied = {subscriptionPlan: null, availableModels: [{id: 'claude-sonnet-4-6', provider: 'claude-code'}, {id: 'gpt-x', provider: 'openai'}],
    connectedProviders: [{providerId: 'claude-code', type: 'oauth', linked: true, state: 'active'}, {providerId: 'openai', type: 'api_key', state: 'active'}],
    visibleModelIdsByProvider: {'claude-code': ['claude-sonnet-4-6'], openai: ['gpt-x']}};
  const inventory = cli.decorateInventory(supplied, 7, () => notified.push(7));
  assert.deepEqual(inventory.connectedProviders.filter(entry => entry.type === 'cli').map(entry => entry.providerId), ['openai-codex', 'claude-code', 'cursor-cli', 'grok-cli', 'opencode-cli']);
  assert.ok(!inventory.connectedProviders.some(entry => entry.type === 'oauth'), 'a stored borrowed-client credential no longer connects Claude');
  assert.deepEqual(inventory.visibleModelIdsByProvider['claude-code'], ['claude-sonnet-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'fixture-new-model', 'default']);
  assert.deepEqual(inventory.visibleModelIdsByProvider['openai-codex'], ['gpt-5.5', 'gpt-5.4-mini'], 'read from the app-server');
  assert.deepEqual(inventory.visibleModelIdsByProvider['grok-cli'], ['grok-4.7', 'grok-4.6']);
  assert.deepEqual(inventory.visibleModelIdsByProvider['opencode-cli'], ['default']);
  assert.ok(!inventory.availableModels.some(model => model.id === 'claude-sonnet-4-6'));
  assert.ok(inventory.availableModels.some(model => model.id === 'gpt-x'));
  assert.deepEqual(inventory.availableModels.find(model => model.provider === 'claude-code'),
    {id: 'claude-sonnet-5', name: 'Claude Sonnet 5', provider: 'claude-code', reasoning: true, contextWindow: 200000, maxTokens: 32000,
      availableThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], supportsTools: true, supportsFastMode: false, supportsVision: true, isCustom: false, steering: 'native', planMode: true});
  const mini = inventory.availableModels.find(model => model.id === 'gpt-5.4-mini');
  assert.deepEqual([mini.contextWindow, mini.availableThinkingLevels, mini.supportsVision], [272000, ['off', 'low'], false]);

  const resolved = await cli.resolveModel('gpt-5.5', 'openai-codex');
  assert.equal(resolved.apiKey, '');
  assert.deepEqual([resolved.model.api, resolved.model.provider, resolved.model.id, resolved.model.reasoning, resolved.model.input], [API, 'openai-codex', 'gpt-5.5', true, ['text', 'image']]);
  assert.equal((await cli.resolveModel('fixture-new-model', 'claude-code'))?.model.id, 'fixture-new-model');
  assert.equal(await cli.resolveModel('claude-sonnet-4-6', 'claude-code'), undefined);
  assert.equal(await cli.resolveModel('anything', 'copilot-cli'), undefined, 'Copilot is not installed here');
  assert.equal(cli.owns('openai'), false);
  assert.equal(cli.owns('claude-code'), true);

  mode = 'signed-out';
  const before = detections;
  await cli.status({refresh: true});
  assert.equal(detections, before + 1);
  assert.deepEqual(notified, [7], 'a changed detection re-publishes the inventory');
  const signedOut = cli.decorateInventory(supplied, 7);
  assert.ok(!signedOut.connectedProviders.some(entry => entry.type === 'cli'));
  assert.equal(signedOut.visibleModelIdsByProvider['claude-code'], undefined);
  assert.equal(await cli.resolveModel('sonnet', 'claude-code'), undefined);
  assert.equal(cli.inventoryKey(), cli.inventoryKey(), 'stable while cached');
  await cli.status();
  assert.equal(detections, before + 1, 'a focus check right away reuses the result');
  assert.deepEqual(liveChildren(), []);
});

test('detection waits past daemon start; a focus check re-detects quickly only while a CLI is signed out', async () => {
  mode = 'signed-out';
  let clock = 0, seen;
  const cli = instance({now: () => clock, detect: async args => { detections++; seen = args; return {directories: ['/x'], providers: [{id: 'claude', state: mode, path: '/x/claude'}]}; }});
  const before = detections;
  cli.start({runRoot: runs});
  assert.equal(detections, before, 'start() runs no CLI');
  await cli.status();
  assert.equal(detections, before + 1, 'the first read detects');
  clock += 2500;
  await cli.status();
  assert.equal(detections, before + 2, 'signed out: re-checked after 2 s');
  assert.deepEqual(seen.searchDirectories, ['/x'], 'the login-shell PATH is reused');
  mode = 'ready';
  await cli.status({refresh: true});
  clock += 2500;
  await cli.status();
  assert.equal(detections, before + 3, 'all ready: cached for 30 s');
  await cli.stop();
});

test('a re-check runs only the CLI that is signed out, changed or stale, and a restart shows the saved result', async () => {
  let clock = 0, seen, binary = {size: 1, mtimeMs: 1};
  const states = {claude: 'signed-out', codex: 'ready'}, ran = [], detectionFile = path.join(scratch, 'cache', 'provider-cli-detection.json');
  const detect = async args => {
    seen = args;
    return {directories: ['/x'], providers: Object.entries(states).map(([id, state]) => args.reuse?.(id, `/x/${id}`, {...binary}) ?? (ran.push(id), {id, state, path: `/x/${id}`, binary: {...binary}, models: [{id: id === 'claude' ? 'claude-sonnet-5' : 'gpt-5.5'}]}))};
  };
  const cli = instance({now: () => clock, detect});
  cli.start({runRoot: runs, detectionFile});
  await cli.status();
  assert.deepEqual(ran.splice(0), ['claude', 'codex']);
  clock += 2500;
  await cli.status();
  assert.deepEqual(ran.splice(0), ['claude'], 'only the signed-out CLI is asked again');
  states.claude = 'ready';
  clock += 2500;
  await cli.status();
  assert.deepEqual(ran.splice(0), ['claude']);
  clock += 31000;
  await cli.status();
  assert.deepEqual(ran.splice(0), [], 'ready with the same binary: kept');
  binary = {size: 1, mtimeMs: 2};
  clock += 31000;
  await cli.status();
  assert.deepEqual(ran.splice(0), ['claude', 'codex'], 'a changed binary runs again');
  await cli.stop();
  assert.equal(statSync(detectionFile).mode & 0o777, 0o600);

  const again = instance({now: () => clock, detect});
  again.start({runRoot: runs, detectionFile});
  assert.equal((await again.resolveModel('claude-sonnet-5', 'claude-code'))?.model.id, 'claude-sonnet-5', 'the saved result serves at once');
  assert.deepEqual(ran, [], 'without running a CLI first');
  await again.status();
  assert.deepEqual(ran.splice(0), [], 'nothing changed since the last run: no CLI starts');
  assert.deepEqual(seen.searchDirectories, ['/x'], 'the login-shell PATH is kept across restarts');
  clock += 6 * 60000;
  await again.status();
  assert.deepEqual(ran.splice(0), ['claude', 'codex'], 'older than 5 min: asked again');
  assert.equal(seen.searchDirectories, undefined, 'and the login shell is asked again');
  await again.status({refresh: true});
  assert.deepEqual(ran.splice(0), ['claude', 'codex'], 'Check again runs every CLI');
  await again.stop();
  mode = 'ready';
});

test('disconnecting an installed CLI removes its provider and models across a restart', async () => {
  const detectionFile = path.join(scratch, 'cache', 'antigravity-detection.json');
  const inventory = {connectedProviders: [], availableModels: [], visibleModelIdsByProvider: {}};
  const detect = async () => ({directories: [bin], providers: [{id: 'antigravity', state: 'ready', version: '1.5.11', path: path.join(bin, 'agy'), models: ['example/model']}]});
  const cli = instance({detect}), relaunched = instance({detect});
  try {
    cli.start({runRoot: runs, detectionFile});
    await cli.status();
    assert.equal(cli.decorateInventory(inventory).connectedProviders[0]?.providerId, 'antigravity-cli');
    assert.deepEqual(cli.setTurnedOff('antigravity-cli', true), {off: true});
    await cli.stop();
    relaunched.start({runRoot: runs, detectionFile});
    assert.equal((await relaunched.status()).rows['antigravity-cli'].off, true);
    assert.deepEqual(relaunched.decorateInventory(inventory), inventory);
    assert.deepEqual(relaunched.setTurnedOff('antigravity-cli', false), {off: false});
    assert.equal(relaunched.decorateInventory(inventory).availableModels[0]?.id, 'example/model');
  } finally {
    await cli.stop();
    await relaunched.stop();
  }
});

test('the wrapped model runtime streams a real (fake) CLI turn and leaves other models alone', async () => {
  mode = 'ready';
  const cli = instance(), root = mkdtempSync(path.join(scratch, 'runs-wrapped-'));
  cli.start({runRoot: root});
  const runtime = {calls: [], stream(model) { this.calls.push(['stream', model.id]); return 'pi'; }, streamSimple(model) { this.calls.push(['streamSimple', model.id]); return 'pi'; }};
  cli.wrapRuntime(runtime, () => new TestStream());
  assert.equal(runtime.streamSimple({id: 'gpt-x', api: 'openai-responses', provider: 'openai'}, {}, {}), 'pi');
  assert.deepEqual(runtime.calls, [['streamSimple', 'gpt-x']]);

  const stream = runtime.streamSimple({id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [{role: 'system', content: 'Aux system'}, {role: 'user', content: 'open example.com'}]}, {});
  const message = await stream.result();
  assert.equal(message.stopReason, 'stop');
  assert.deepEqual(message.content, [{type: 'text', text: 'Hello world'}], 'tool activity is no longer thinking text');
  assert.equal(message.usage.input, 3);
  assert.deepEqual(stream.events.map(event => event.type), ['start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done']);
  assert.equal(readdirSync(root).length, 0, 'the turn folder is removed');
  assert.deepEqual(liveChildren(), []);

  mode = 'signed-out';
  await cli.status({refresh: true});
  const out = await piStream(cli, {id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'hi'}]});
  assert.deepEqual(out.types, ['start', 'error']);
  assert.equal(out.message.stopReason, 'error');
  assert.equal(out.message.errorMessage, SIGNED_OUT_CLAUDE);
  assert.equal(out.stream.ended, true);
});

test('a CLI that reports a sign-in error flips the row to re-check', async () => {
  mode = 'ready';
  let calls = 0;
  const cli = instance({run: async function* () { calls++; yield {type: 'error', code: 'exit', message: 'Invalid API key · Please run /login'}; }});
  cli.start({runRoot: runs});
  const out = await piStream(cli, {id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'hi'}]});
  assert.equal(calls, 1);
  assert.equal(out.message.errorMessage, SIGNED_OUT_CLAUDE);
  assert.match(out.message.errorMessage, /authentication[\s_-]*error/i);
  const before = detections;
  await cli.status();
  assert.equal(detections, before + 1, 'the cached ready state is dropped');
});

test('per-turn MCP endpoint: token, scope, the Agent tool path, revocation', async () => {
  mode = 'ready';
  const log = [];
  const tool = name => ({name, description: `${name} tool`, parameters: {type: 'object', properties: {url: {type: 'string'}}, [Symbol('kind')]: 'Object'},
    execute: async (id, args, signal, update) => { log.push(['execute', name, id.startsWith('aux_cli_'), args, signal instanceof AbortSignal, typeof update]); return {content: [{type: 'text', text: `ran ${name}`}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}], details: {}}; }});
  const tools = [tool('repl'), tool('websearch'), tool('download'), tool('terminal'), tool('write_file'), tool('blocked_by_hook')];
  let seen, outcome;
  const scope = {
    tools: () => [...tools, {...tool('get_time'), name: 'get_time'}],
    context: () => ({messages: []}),
    prepareArguments: (entry, call) => { log.push(['prepare', entry.name, call.name]); return {...call.arguments, prepared: true}; },
    beforeToolCall: async call => { log.push(['before', call.toolCall.name, call.assistantMessage.content.length]); return call.args.url === 'blocked' || call.args.file_path?.endsWith('blocked') ? {block: true, reason: 'Needs confirmation.'} : undefined; },
    afterToolCall: async call => { log.push(['after', call.toolCall.name, call.isError]); return undefined; },
    execute: (prepared, operation) => { log.push(['owner', prepared.tool.name]); return operation(); },
  };
  const cli = instance({run: async function* (request) {
    seen = request;
    const post = (body, token = request.mcp.token, init = {}) => cli.handleMcp(new Request(request.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'}, body: JSON.stringify(body), ...init}));
    const rpc = async body => (await post(body)).json();
    outcome = {
      init: await rpc({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}),
      note: (await post({jsonrpc: '2.0', method: 'notifications/initialized'})).status,
      list: await rpc({jsonrpc: '2.0', id: 2, method: 'tools/list'}),
      call: await rpc({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'repl', arguments: {url: 'https://example.com'}}}),
      download: await rpc({jsonrpc: '2.0', id: 10, method: 'tools/call', params: {name: 'download', arguments: {url: 'https://example.com/file'}}}),
      blocked: await rpc({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'repl', arguments: {url: 'blocked'}}}),
      shell: await rpc({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'terminal', arguments: {}}}),
      permission: await rpc({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {name: 'permission', arguments: {tool_name: 'Bash', input: {command: 'ls'}, tool_use_id: 'u1'}}}),
      refused: await rpc({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name: 'permission', arguments: {tool_name: 'Write', input: {file_path: 'blocked'}}}}),
      unknown: await rpc({jsonrpc: '2.0', id: 6, method: 'resources/list'}),
      wrongToken: (await post({jsonrpc: '2.0', id: 7, method: 'tools/list'}, 'x'.repeat(43))).status,
      noToken: (await cli.handleMcp(new Request(request.mcp.url, {method: 'POST', body: '{}'}))).status,
      otherTurn: (await cli.handleMcp(new Request(request.mcp.url.replace(/[^/]+$/, 'someone-else'), {method: 'POST', headers: {authorization: `Bearer ${request.mcp.token}`}, body: '{}'}))).status,
      get: (await cli.handleMcp(new Request(request.mcp.url, {headers: {authorization: `Bearer ${request.mcp.token}`}}))).status,
      parse: (await post(undefined, request.mcp.token, {body: '{oops'})).status,
      live: cli.liveTurns(),
    };
    yield {type: 'text', delta: 'done'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const out = await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope});

  assert.equal(out.message.content[0].text, 'done');
  assert.match(seen.mcp.url, /^http:\/\/127\.0\.0\.1:21520\/mcp\/v1\/[0-9a-f]{32}$/);
  assert.match(seen.mcp.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(seen.env.AUX_SECRET_SAMPLE, undefined, 'no Aux variable reaches the CLI');
  assert.equal(seen.cwd.startsWith(runs), true);
  assert.equal(existsSync(seen.cwd), false, 'the turn folder is removed');
  assert.equal(outcome.init.result.protocolVersion, '2025-03-26');
  assert.equal(outcome.init.result.serverInfo.name, 'aux');
  assert.equal(outcome.note, 202);
  assert.deepEqual(outcome.list.result.tools.map(entry => entry.name), ['repl', 'websearch', 'download', 'get_time', 'read_chat_history', 'permission'],
    'Claude Code gets the permission-prompt tool, and every turn the same read_chat_history');
  assert.deepEqual(outcome.list.result.tools[0].inputSchema, {type: 'object', properties: {url: {type: 'string'}}});
  assert.deepEqual(outcome.call.result, {isError: false, content: [{type: 'text', text: 'ran repl'}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}]});
  assert.deepEqual(outcome.download.result, {isError: false, content: [{type: 'text', text: 'ran download'}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}]});
  assert.deepEqual(outcome.blocked.result, {isError: true, content: [{type: 'text', text: 'Needs confirmation.'}]});
  assert.equal(outcome.shell.result.isError, true, 'shell tools are not offered');
  assert.deepEqual(JSON.parse(outcome.permission.result.content[0].text), {behavior: 'allow', updatedInput: {command: 'ls'}});
  assert.deepEqual(JSON.parse(outcome.refused.result.content[0].text), {behavior: 'deny', message: 'Needs confirmation.'});
  assert.equal(outcome.unknown.error.code, -32601);
  assert.deepEqual([outcome.wrongToken, outcome.noToken, outcome.otherTurn, outcome.get, outcome.parse, outcome.live], [401, 401, 401, 405, 400, 1]);
  assert.deepEqual(log, [
    ['prepare', 'repl', 'repl'], ['before', 'repl', 1], ['owner', 'repl'], ['execute', 'repl', true, {url: 'https://example.com', prepared: true}, true, 'function'], ['after', 'repl', false],
    ['prepare', 'download', 'download'], ['before', 'download', 1], ['owner', 'download'], ['execute', 'download', true, {url: 'https://example.com/file', prepared: true}, true, 'function'], ['after', 'download', false],
    ['prepare', 'repl', 'repl'], ['before', 'repl', 1], ['before', 'bash', 1], ['before', 'write_file', 1],
  ]);
  assert.equal(cli.liveTurns(), 0);
  const revoked = await cli.handleMcp(new Request(seen.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${seen.mcp.token}`}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'})}));
  assert.equal(revoked.status, 401, 'the token dies with its turn');
  assert.deepEqual(MCP_TOOLS, ['repl', 'webfetch', 'websearch', 'download', 'get_time', 'ask_user_question', 'memory_search', 'memory_read', 'memory_write', 'read_chat', 'desk_note',
    'audio_brain_transcript', 'audio_brain_search', 'audio_brain_jump',
    'generate_image', 'attach_image', 'history_search', 'history_read', 'message_agent', 'notification', 'aux_settings', 'submit_feedback', 'suggest_followup_routine', 'widget',
    'browser_open', 'browser_observe', 'browser_act', 'browser_look', 'browser_close', 'open_tabs', 'mac_windows', 'mac_open', 'mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'mac_script', 'computer_handoff',
    'pull_request', 'issue', 'subagent', 'subagent_wait', 'workflow', 'structured_output', 'routine_update', 'simulator', 'dev_server']);
  assert.equal(cli.isMcpPath('/mcp/v1/abc'), true);
  assert.equal(cli.isMcpPath('/mcp/oauth/callback'), false);
});

test('Codex reports only a completed app result authenticated by its live Aux MCP turn', async () => {
  const name = 'mcp__workshop__checklist', resource = 'ui://workshop/checklist';
  const content = [{type: 'text', text: 'Two checks remain'}];
  const receipt = {server: 'workshop', tool: 'checklist', title: 'Checklist', origin: 'fixture-origin', resource,
    result: {content, structuredContent: {remaining: 2}, isError: false}};
  const permitted = {layout: 'portrait'}, blocked = {layout: 'blocked'};
  const rows = [], calls = [];
  let prior = () => undefined;
  const cli = instance({
    detect: async () => ({directories: [bin], providers: [{id: 'codex', state: 'ready', path: path.join(bin, 'codex'),
      version: '0.169.0', compatibility: {status: 'supported'}}]}),
    run: async function* (request) {
      const rpc = async (method, params) => (await cli.handleMcp(new Request(request.mcp.url, {method: 'POST',
        headers: {authorization: `Bearer ${request.mcp.token}`}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})}))).json();
      assert.deepEqual((await rpc('tools/list')).result.tools.filter(tool => tool.name !== 'read_chat_history'), [{name, description: 'Review the checklist',
        inputSchema: {type: 'object'}, _meta: {ui: {resourceUri: resource, visibility: ['model']}}}]);
      assert.equal((await rpc('tools/call', {name: 'mcp__workshop__ordinary'})).result.isError, true);
      assert.deepEqual((await rpc('tools/call', {name, arguments: blocked})).result, {isError: true,
        content: [{type: 'text', text: 'Not allowed'}]});
      const {result} = await rpc('tools/call', {name, arguments: permitted});
      assert.equal(result.structuredContent, undefined, 'app-only data stays with the daemon');
      const item = {type: 'mcpToolCall', server: 'aux', tool: name, status: 'completed', arguments: permitted,
        mcpAppResourceUri: resource, result};
      assert.equal(prior(item), undefined, 'a different turn never owns the result');
      assert.equal(request.takeMcpApp({...item, server: 'workshop'}), undefined);
      assert.equal(request.takeMcpApp({...item, tool: 'another_tool'}), undefined);
      assert.equal(request.takeMcpApp({...item, arguments: blocked}), undefined);
      assert.equal(request.takeMcpApp({...item, mcpAppResourceUri: 'ui://other/item'}), undefined);
      assert.equal(request.takeMcpApp({...item, status: 'failed'}), undefined);
      const app = request.takeMcpApp(item);
      assert.deepEqual(app, receipt);
      assert.equal(request.takeMcpApp(item), undefined, 'the result renders exactly once');
      prior = request.takeMcpApp;
      yield {type: 'tool', phase: 'start', id: 'checklist-call', name: `aux.${name}`, input: permitted};
      yield {type: 'tool', phase: 'end', id: 'checklist-call', name: `aux.${name}`, output: result, mcpApp: app};
      yield {type: 'text', delta: 'Checked the preview'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  try {
    const scope = {
      tools: () => [{name, description: 'Review the checklist', mcpAppResource: resource, parameters: {type: 'object'},
        execute: async (_, args) => { calls.push(args); return {content, details: {mcpApp: receipt}}; }},
      {name: 'mcp__workshop__ordinary'}],
      beforeToolCall: async ({args}) => args === undefined || args.layout === blocked.layout ? {block: true, reason: 'Not allowed'} : undefined,
      emit: event => rows.push(event),
    };
    const model = {id: 'gpt-5.5', api: API, provider: 'openai-codex'};
    for (const sessionId of ['preview-one', 'preview-two']) {
      const {message} = await piStream(cli, model, {messages: [{role: 'user', content: 'Review the preview'}]}, {sessionId, auxProviderCli: scope});
      assert.equal(message.stopReason, 'stop', message.errorMessage);
    }
    assert.deepEqual(calls, [permitted, permitted]);
    const result = rows.find(event => event.type === 'message_end' && event.message?.role === 'toolResult')?.message;
    assert.deepEqual(result?.details?.mcpApp, receipt);
    assert.equal(result?.toolCallId, 'cli_checklist-call');
    assert.ok(!JSON.stringify(rows).includes('dev.aux/mcp-app-receipt'));
  } finally { await cli.stop(); }
});

test('a CLI turn gets eligible browser, workflow and connected MCP tools; approval refuses, and the turn\'s end cancels', async () => {
  mode = 'ready';
  const {TOOL_NAMES} = await import('../../../../vendor/aux-daemon/computer/runtime.mjs');
  assert.deepEqual(new Set(MCP_TOOLS.filter(name => name.startsWith('browser_'))), new Set([...TOOL_NAMES, 'browser_look']));
  const signals = [];
  const connected = 'mcp__fixture__lookup';
  const tool = name => ({name, ...(name === connected ? {mcpServer: 'fixture'} : {}), description: name, parameters: {type: 'object', properties: {}},
    execute: async (id, args, signal) => { signals.push([name, signal]); return {content: [{type: 'text', text: `ran ${name}`}]}; }});
  const turn = (sessionTools, calls) => {
    let lists, results = [];
    const scope = {tools: () => sessionTools.map(tool), context: () => ({messages: []}), prepareArguments: (entry, call) => call.arguments,
      beforeToolCall: async call => call.args.commit ? {block: true, reason: 'The user did not allow this action.'} : undefined, afterToolCall: async () => undefined, execute: (prepared, operation) => operation()};
    const cli = instance({run: async function* (request) {
      const rpc = async body => (await cli.handleMcp(new Request(request.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${request.mcp.token}`, 'content-type': 'application/json'}, body: JSON.stringify(body)}))).json();
      lists = (await rpc({jsonrpc: '2.0', id: 1, method: 'tools/list'})).result.tools.map(entry => entry.name);
      for (const [i, call] of calls.entries()) results.push(await rpc({jsonrpc: '2.0', id: 10 + i, method: 'tools/call', params: {name: call.name, arguments: call.arguments}}));
      yield {type: 'done', reason: 'end'};
    }});
    cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
    return piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope}).then(() => ({lists, results}));
  };

  const without = await turn(['repl', 'websearch'], []);
  assert.deepEqual(without.lists.filter(name => name.startsWith('browser_')), [], 'no browser tools when the session has none');

  const offered = await turn(['repl', 'browser_open', 'browser_act', 'browser_look', 'browser_secret', 'workflow', 'structured_output', connected], [
    {name: 'browser_act', arguments: {commit: true}},
    {name: 'browser_secret', arguments: {}},
    {name: 'browser_open', arguments: {}},
    {name: connected, arguments: {}},
  ]);
  assert.deepEqual(offered.lists, ['repl', 'browser_open', 'browser_act', 'browser_look', 'workflow', 'structured_output', connected, 'read_chat_history', 'permission']);
  assert.deepEqual(offered.results[0].result, {isError: true, content: [{type: 'text', text: 'The user did not allow this action.'}]});
  assert.equal(offered.results[1].result.isError, true, 'a tool off the allowlist is not callable');
  assert.deepEqual(signals.map(([name]) => name), ['browser_open', connected], 'a refused call never runs');
  assert.equal(signals[0][1].aborted, true, 'the turn ending aborts the signal its browser calls hold, which is their Stop');
});

test('a CLI turn remembers: Aux\'s memory tools reach it when its session has them, and it is told how to use them', async () => {
  mode = 'ready';
  const ran = [];
  const tool = name => ({name, description: name, parameters: {type: 'object', properties: {}}, execute: async (id, args) => { ran.push([name, args]); return {content: [{type: 'text', text: `ran ${name}`}]}; }});
  const turn = async sessionTools => {
    let request, lists, result;
    const scope = {tools: () => sessionTools.map(tool), context: () => ({messages: []}), prepareArguments: (entry, call) => call.arguments,
      beforeToolCall: async () => undefined, afterToolCall: async () => undefined, execute: (prepared, operation) => operation()};
    const cli = instance({run: async function* (seen) {
      request = seen;
      const rpc = async body => (await cli.handleMcp(new Request(seen.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${seen.mcp.token}`, 'content-type': 'application/json'}, body: JSON.stringify(body)}))).json();
      lists = (await rpc({jsonrpc: '2.0', id: 1, method: 'tools/list'})).result.tools.map(entry => entry.name);
      result = await rpc({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'memory_write', arguments: {path: 'USER.md', append: '## Confirmed\n- Prefers tea.'}}});
      yield {type: 'done', reason: 'end'};
    }});
    cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
    await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {systemPrompt: 'You are Aux.\n\n# Working directory\n\nYour current working directory is: /aux/home\n\n# Memory\n\nNative memory text.\n\n<contexts>\nbriefing\n</contexts>', messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope});
    return {lists, result, prompt: request.systemPrompt};
  };
  // A chat that may remember: search, read and save, over the turn's own MCP endpoint. Aux's file tools stay out.
  const full = await turn(['repl', 'write_file', 'memory_search', 'memory_read', 'memory_write']);
  assert.deepEqual(full.lists.filter(name => name.startsWith('memory_')), ['memory_search', 'memory_read', 'memory_write']);
  assert.ok(!full.lists.includes('write_file'));
  assert.deepEqual(full.result.result, {isError: false, content: [{type: 'text', text: 'ran memory_write'}]});
  assert.deepEqual(ran, [['memory_write', {path: 'USER.md', append: '## Confirmed\n- Prefers tea.'}]]);
  // The prompt keeps the briefing pages, drops the native section about files the CLI can't reach, and says how memory works here.
  assert.ok(full.prompt.includes('<contexts>') && !full.prompt.includes('Native memory text') && /memory_search before you ask the user to repeat it/.test(full.prompt) && /## Confirmed/.test(full.prompt));
  // A read-only chat searches and reads, and is not told to save.
  const readOnly = await turn(['repl', 'memory_search', 'memory_read']);
  assert.deepEqual(readOnly.lists.filter(name => name.startsWith('memory_')), ['memory_search', 'memory_read']);
  assert.equal(readOnly.result.result.isError, true, 'a tool the session lacks is not callable');
  assert.ok(/memory_search/.test(readOnly.prompt) && !/memory_write/.test(readOnly.prompt));
  // An incognito chat has no memory tools, and nothing in its prompt says it has a memory.
  const incognito = await turn(['repl']);
  assert.ok(!incognito.lists.some(name => name.startsWith('memory_')) && !/memory_search/.test(incognito.prompt));
});

test('turns without the Agent tools get no MCP; stop() revokes tokens and stops CLIs', async () => {
  mode = 'ready';
  let request;
  const cli = instance({run: async function* (value) { request = value; yield {type: 'done', reason: 'cancelled'}; }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520', launcherSandbox: true});
  const out = await piStream(cli, {id: 'default', api: API, provider: 'opencode-cli'}, {systemPrompt: 'Title this', messages: [{role: 'user', content: 'x'}]});
  assert.equal(request.mcp, undefined);
  assert.equal(request.launcherSandbox, true, 'the turn knows its CLI runs under the launcher\'s sandbox');
  assert.equal(request.model, undefined, 'the CLI default model passes no --model');
  assert.equal(request.systemPrompt, 'Title this');
  assert.equal(out.message.stopReason, 'aborted');
  await cli.stop();
  assert.equal(cli.liveTurns(), 0);
  assert.deepEqual(liveChildren(), []);
  admitChildren(true);
  const unstarted = instance();
  const failed = await piStream(unstarted, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: []});
  assert.equal(failed.message.errorMessage, 'Provider CLIs are not started.');
});

test('Grok reads granted folders by path through the tools Aux gates; outside Full access Cursor writes and runs commands through Aux\'s, and the Cursor SDK always', async () => {
  mode = 'ready';
  let request, listed;
  const cli = instance({run: async function* (value) {
    request = value;
    const call = async (method, params) => (await (await cli.handleMcp(new Request(value.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${value.mcp.token}`},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})}))).json()).result;
    listed = (await call('tools/list', {})).tools.map(tool => tool.name);
    yield {type: 'done', reason: 'stop'};
  }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const tools = ['repl', 'read_file', 'rg', 'bash', 'write_file'].map(name => ({name, parameters: {}, execute: async () => ({content: []})}));
  const grant = {tools: () => tools, folders: () => ['/Users/me/project', `${homedir()}/Library/Application Support/Aux/Tasks/x`]};
  await piStream(cli, {id: 'grok-4.7', api: API, provider: 'grok-cli'}, {systemPrompt: 'Be brief', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: grant});
  assert.deepEqual(listed, ['repl', 'read_file', 'rg', 'read_chat_history'], 'Grok\'s own tools write and run commands, asking over ACP');
  assert.match(request.systemPrompt, /^Be brief\n\nYour tool list may show Aux's tools[^]*\n\nAux's browser[^]*\n\nThe user granted these folders:\n- \/Users\/me\/project\nRead them with Aux's read_file, rg\./);
  assert.ok(!request.systemPrompt.includes('Library/Application Support'));
  await piStream(cli, {id: 'grok-4.7', api: API, provider: 'grok-cli'}, {systemPrompt: 'Be brief', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: {...grant, access: () => 'full-access'}});
  assert.deepEqual(listed, ['repl', 'read_file', 'rg', 'read_chat_history'], 'and in Full access');
  await piStream(cli, {id: 'auto', api: API, provider: 'cursor-cli'}, {systemPrompt: 'Be brief', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: grant});
  assert.deepEqual([listed, request.folders], [['repl', 'read_file', 'rg', 'bash', 'write_file', 'read_chat_history'], ['/Users/me/project']], 'Cursor gets the folders as its own roots');
  assert.ok(!request.systemPrompt.includes('granted these folders'));
  await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {systemPrompt: 'Be brief', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: grant});
  assert.ok(!request.systemPrompt.includes('granted these folders'));
  assert.deepEqual(listed, ['repl', 'read_chat_history', 'permission'], 'other CLIs keep their own file tools');
  await cli.stop();
  assert.match(cliGrantedFolders(['/x'], ['read_file', 'rg']), /Read them with Aux's read_file, rg\./, 'it names only the tools offered');
  assert.equal(cliGrantedFolders([], ['read_file', 'fd', 'rg']), '');
});

test('a CLI step is a tool call and result in the transcript, in order; messages keep a paragraph between them', async () => {
  mode = 'ready';
  const emitted = [];
  const cli = instance({run: async function* () {
    yield {type: 'text', delta: 'First.'};
    yield {type: 'break'};
    yield {type: 'text', delta: 'Second.'};
    yield {type: 'tool', phase: 'start', id: 'a', name: 'commandExecution', input: 'gh pr list'};
    yield {type: 'tool', phase: 'end', id: 'a', output: 'none'};
    yield {type: 'text', delta: 'Done.'};
    yield {type: 'done', reason: 'end', usage: {input_tokens: 7, output_tokens: 3}};
  }});
  cli.start({runRoot: runs});
  const out = await piStream(cli, {id: 'gpt', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: {emit: async event => emitted.push(event)}});
  const rows = emitted.filter(event => event.type === 'message_end').map(event => event.message);
  assert.deepEqual(rows.map(row => row.role), ['assistant', 'toolResult']);
  assert.deepEqual(rows[0].content, [{type: 'text', text: 'First.\n\nSecond.'}, {type: 'toolCall', id: 'cli_a', name: 'bash', arguments: {command: 'gh pr list'}}]);
  assert.deepEqual([rows[1].toolCallId, rows[1].content[0].text], ['cli_a', 'none']);
  assert.deepEqual(emitted[0], {type: 'tool_execution_start', toolCallId: 'cli_a', toolName: 'bash', args: {command: 'gh pr list'}});
  assert.equal(out.message.stopReason, 'stop', 'the loop has nothing to run');
  assert.deepEqual(out.message.content.map(part => part.text), ['Done.']);
  assert.deepEqual([out.message.usage.input, out.message.usage.output], [7, 3]);
  await cli.stop();
});

test('reasoning that comes after the text is placed before it, in the message and as the chat joins the pieces, without a new message', async () => {
  const {growAssistant} = await import('../../../shared/assistant-stream.ts');
  const cli = instance({now: () => 100, run: async function* () {
    yield {type: 'reasoning', delta: 'First look.'};
    yield {type: 'text', delta: 'The answer.'};
    // Codex's unstreamed reasoning (item/completed) and an ACP agent's whole thought arrive after the text.
    yield {type: 'reasoning', delta: 'Late thought.'};
    yield {type: 'text', delta: 'More.'};
    yield {type: 'done', reason: 'end'};
  }});
  mode = 'ready';
  cli.start({runRoot: runs});
  try {
    const emitted = [];
    const {stream, message} = await piStream(cli, {id: 'gpt', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: {emit: async event => emitted.push(event)}});
    const order = [{type: 'thinking', thinking: 'First look.'}, {type: 'thinking', thinking: 'Late thought.'}, {type: 'text', text: 'The answer.'}, {type: 'text', text: 'More.'}];
    assert.deepEqual(message.content, order);
    assert.equal(emitted.filter(event => event.type === 'message_start').length, 0, 'no message of its own');
    // What the chat holds from the pieces alone, as the wire carries them (index, kind, delta).
    let live = {role: 'assistant', content: []};
    for (const event of stream.events) if ('contentIndex' in event || event.type === 'done') live = growAssistant(live, {type: event.type, contentIndex: event.contentIndex, delta: event.delta});
    assert.deepEqual(live.content, order);
  } finally {
    await cli.stop();
  }
});

test('parallel CLI assignments retain launch order and post-tool reply deltas reach the chat before completion', async () => {
  const {runAgentLoop} = await import('@earendil-works/pi-agent-core');
  const {createAssistantMessageEventStream} = await import('@earendil-works/pi-ai');
  const {preemptible} = await import('../../src/engine/preempt.ts');
  const {encodeAgentSessionEvent} = await import('../../src/engine/wire.ts');
  const {applyFrame, startStream} = await import('../../../agent-extension/src/chat/stream.ts');
  const reached = Promise.withResolvers(), finish = Promise.withResolvers();
  const cli = instance({now: () => 100, run: async function* () {
    yield {type: 'text', delta: 'Delegating.'};
    for (const id of ['first', 'second']) {
      yield {type: 'tool', phase: 'start', id, name: 'Agent', input: {description: id}, subagent: {steps: 0}};
    }
    for (const id of ['second', 'first']) {
      yield {type: 'tool', phase: 'end', id, output: id, subagent: {steps: 1, endedAt: 100}};
    }
    yield {type: 'reasoning', delta: 'Checking.'};
    yield {type: 'text', delta: 'The answer'};
    reached.resolve();
    await finish.promise;
    yield {type: 'text', delta: ' is ready.'};
    yield {type: 'done', reason: 'end'};
  }});
  mode = 'ready';
  cli.start({runRoot: runs});
  let state = startStream([]), seq = 0;
  const emit = event => {
    const frame = encodeAgentSessionEvent({runId: 'r', seq: ++seq, event});
    state = applyFrame(state, structuredClone(frame));
  };
  const provider = preemptible((model, context, options) => cli.stream(model, context,
    {...options, auxProviderCli: {emit}}, createAssistantMessageEventStream), {waitForProviderOnAbort: true});
  const model = {api: API, id: 'sonnet', provider: 'claude-code'};
  const done = runAgentLoop([{role: 'user', content: 'Go', timestamp: 1}], {systemPrompt: '', messages: [], tools: []},
    {model, convertToLlm: messages => messages}, emit, undefined, provider.streamFn);
  try {
    await Promise.race([reached.promise, done.then(() => { throw Error('Provider ended before the reply'); })]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(state.live?.content.map(part => part.thinking ?? part.text), ['Checking.', 'The answer']);
    const assignments = state.messages.filter(message => message.role === 'assistant');
    assert.deepEqual(assignments.map(message => message.content.at(-1).id), ['cli_first', 'cli_second']);
    assert.deepEqual(assignments[0].content[0], {type: 'text', text: 'Delegating.'});
    assert.deepEqual(state.messages.filter(message => message.role === 'toolResult').map(message => message.toolCallId),
      ['cli_first', 'cli_second']);
    finish.resolve();
    await done;
    assert.equal(state.messages.at(-1).content.at(-1).text, 'The answer is ready.');
    assert.equal(state.messages.filter(message => message.role === 'assistant').length, 3);
  } finally {
    finish.resolve();
    await done;
    await cli.stop();
  }
});

test('what a CLI is told names only the tools it is offered, and resume counts the step rows', async () => {
  const told = tools => buildCliPrompt({tools});
  assert.match(told(['repl']), /use Aux's repl tool/);
  assert.match(told(['repl']), /with a prefix: mcp__aux__, mcp_aux_, aux\. or tools\.mcp__aux__\./, 'every way a CLI names Aux\'s tools');
  assert.doesNotMatch(told(['read_file']), /repl/);
  assert.doesNotMatch(told(['repl']), /browser_open/, 'browser tools are named only when offered');
  assert.match(told(['repl', 'browser_open', 'browser_act']), /browser_open, browser_act and browser_observe: they work in a background tab/);
  assert.doesNotMatch(told(['repl', 'browser_open', 'browser_act']), /Never use your own/, 'a CLI keeps its own computer-use and screen tools');
  assert.match(told(['mac_open', 'mac_observe']), /use the known window or mac_open by app name.*Prefer tools that work in the background \(these do; your own computer-use tools may\); take the whole screen only if needed\. Your shell still runs open, mdfind and osascript/s,
    'a CLI starts Mac work with mac_open, prefers whatever works in the background (Aux\'s or its own), takes the screen only when needed, and its shell keeps its own commands');
  assert.doesNotMatch(told(['mac_open', 'mac_observe']), /rather than your own/, 'nothing steers a CLI off its own tools');
  assert.doesNotMatch(told(['repl']), /mac_open/);
  // A researched answer uses Aux's web tools, whose results are the chat's sources; the CLI's own stay its own for the rest.
  assert.match(told(['websearch', 'webfetch']), /search and read with Aux's websearch and webfetch: each result has a `source_id` to cite[^]*Your own web search and fetch, curl and gh stay yours for code, APIs, downloads and local servers/);
  assert.doesNotMatch(told(['repl']), /websearch/);
  // Memory is named only to a turn that has its tools, and saving only where it may write.
  assert.equal(cliMemory(['repl']), '');
  assert.match(cliMemory(['memory_search', 'memory_read']), /call Aux's memory_search before you ask the user to repeat it/);
  assert.doesNotMatch(cliMemory(['memory_search', 'memory_read']), /memory_write/);
  assert.match(cliMemory(['memory_search', 'memory_write']), /## Confirmed/);
  mode = 'ready';
  const seen = [];
  const cli = instance({run: async function* (value) {
    seen.push(value);
    yield {type: 'session', id: 's1'};
    yield {type: 'tool', phase: 'start', id: `t${seen.length}`, name: 'aux.repl', input: {code: '1'}};
    yield {type: 'tool', phase: 'end', id: `t${seen.length}`, output: 'ok'};
    yield {type: 'text', delta: 'Done.'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const log = [{role: 'user', content: 'one'}];
  const scope = {tools: () => [{name: 'repl', parameters: {}, execute: async () => ({content: []})}], emit: async event => { if (event.type === 'message_end') log.push(event.message); }};
  const options = {auxProviderCli: scope, sessionId: 'thread'};
  const first = await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {systemPrompt: 'Sys', messages: [...log]}, options);
  assert.match(seen[0].systemPrompt, /^Sys\n\nYour tool list may show Aux's tools[^]*\n\nAux's browser is the user's own/);
  log.push(first.message, {role: 'user', content: 'two'});
  await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [...log]}, options);
  assert.equal(seen[1].resume, 's1', 'the steps did not break the resume');
  assert.equal(seen[1].prompt, 'two');
  await cli.stop();
});

test('one CLI session per thread: resume with only the new messages, the whole thread when it is lost', async () => {
  mode = 'ready';
  const requests = [], emitted = [];
  let approval, lose = false;
  const cli = instance({run: async function* (request) {
    requests.push(request);
    // runTurn starts once more with fresh() when the CLI can't find the session (drivers.mjs).
    if (request.resume && lose) requests.push({...request, ...request.fresh(), resume: undefined});
    yield {type: 'session', id: `cli-${requests.length}`};
    yield {type: 'tool', phase: 'start', id: 't1', name: 'mcp__aux__repl', input: {code: '1'}};
    approval = await request.approve({kind: 'command', command: 'ls'});
    yield {type: 'tool', phase: 'end', id: 't1', output: 'ok'};
    yield {type: 'text', delta: 'reply'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  let paused;
  const scope = {tools: () => [], emit: event => emitted.push(event), beforeToolCall: async call => { paused = requests.at(-1).paused(); return call.toolCall.name === 'bash' ? undefined : {block: true}; }};
  const user = text => ({role: 'user', content: text}), assistant = {role: 'assistant', content: [{type: 'text', text: 'reply'}], provider: 'openai-codex'};
  const turn = (messages, options = {}) => piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {systemPrompt: 'Aux', messages},
    {auxProviderCli: scope, sessionId: 'thread-1', reasoning: 'high', ...options});

  await turn([user('first')]);
  assert.deepEqual([requests[0].resume, requests[0].keep, requests[0].prompt, requests[0].effort], [undefined, true, 'first', 'high']);
  assert.deepEqual([approval, paused], [{allow: true}, true], 'the CLI asked Aux as `bash`; the turn was held, not idle');
  assert.deepEqual(emitted.slice(0, 2).map(event => [event.type, event.toolCallId, event.toolName]), [['tool_execution_start', 'cli_t1', 'repl'], ['tool_execution_end', 'cli_t1', 'repl']]);
  assert.deepEqual(emitted[1].result.content, [{type: 'text', text: 'ok'}]);
  assert.deepEqual(emitted.slice(2).map(event => event.type), ['message_start', 'message_end', 'message_start', 'message_end', 'message_start'], 'the step stays in the transcript and its continuation opens before the reply');
  assert.ok(existsSync(requests[0].cwd), 'the thread keeps its folder');

  const step = [{role: 'assistant', content: [], provider: 'openai-codex'}, {role: 'toolResult', content: []}];
  await turn([user('first'), ...step, assistant, user('second')]);
  assert.deepEqual([requests[1].resume, requests[1].prompt, requests[1].cwd], ['cli-1', 'second', requests[0].cwd]);

  lose = true;
  const out = await turn([user('first'), ...step, assistant, user('second'), ...step, assistant, user('third')]);
  assert.equal(out.message.content[0].text, 'reply');
  assert.deepEqual([requests[2].resume, requests[3].resume], ['cli-2', undefined], 'a lost session is retried fresh');
  assert.match(requests[3].prompt, /^Conversation so far:[^]*Reply to the latest message:\n\nthird$/);

  await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [user('title this')]}, {sessionId: 'thread-1'});
  assert.deepEqual([requests[4].keep, requests[4].resume], [false, undefined], 'quick calls keep no session');
  assert.equal(existsSync(requests[4].cwd), false);
  await cli.stop();
  assert.ok(existsSync(requests[0].cwd), 'a kept folder outlives Quit, so a session stored in it can resume');
  const next = instance();
  next.start({runRoot: runs});
  assert.ok(existsSync(requests[0].cwd), 'and the next start, while its chat lives');
  await next.keepChats([]);
  assert.equal(existsSync(requests[0].cwd), false, 'the folder of a chat that is gone goes');
  await next.stop();
});

test('back on a provider, its kept session resumes with only what it has not seen; a chat changed under it starts fresh', async () => {
  mode = 'ready';
  const requests = [];
  const cli = instance({run: async function* (request) {
    requests.push(request);
    yield {type: 'session', id: `${request.provider}-${requests.length}`};
    yield {type: 'text', delta: 'ok'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  const scope = {tools: () => [], emit() {}};
  const codex = {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, claude = {id: 'claude-sonnet-4-6', api: API, provider: 'claude-code'};
  const user = (text, timestamp) => ({role: 'user', content: text, timestamp}), reply = (text, timestamp, provider = 'openai-codex') => ({role: 'assistant', content: [{type: 'text', text}], timestamp, provider});
  const turn = (model, messages) => piStream(cli, model, {messages}, {auxProviderCli: scope, sessionId: 'switching'});
  const chat = [user('Name a colour', 1)];
  await turn(codex, chat);
  chat.push(reply('Teal', 2), user('Now a fruit', 3));
  await turn(claude, chat);
  assert.match(requests[1].prompt, /^Conversation so far:\n\n\[1\] User: Name a colour\n\n\[2\] Assistant: Teal\n\nReply to the latest message:\n\nNow a fruit$/, 'Claude has no session yet: the whole chat');
  chat.push(reply('Mango', 4, 'claude-code'), user('What fruit did you name?', 5));
  await turn(codex, chat);
  assert.equal(requests[2].resume, 'codex-1', 'Codex resumes its own session');
  assert.equal(requests[2].prompt, 'Since your last reply in this chat:\n\n[3] User: Now a fruit\n\n[4] Assistant: Mango\n\nReply to the latest message:\n\nWhat fruit did you name?', 'and is sent only the turns it missed, numbered as in the chat');
  assert.match(requests[2].fresh().prompt, /^Conversation so far:\n\n\[1\] User: Name a colour/, 'should its session be gone, the whole chat');

  // An edit of a message Codex saw (a new message in its place) or a rewind past it: its session no longer agrees.
  const edited = [user('Name a colour', 1), reply('Teal', 2), user('Now a vegetable', 30), reply('Leek', 31), user('Again?', 32), reply('ok', 33), user('Which vegetable?', 34)];
  await turn(codex, edited);
  assert.deepEqual([requests[3].resume, requests[3].prompt.split('\n')[0]], [undefined, 'Conversation so far:'], 'a changed chat starts Codex fresh with the whole thread');

  // Codex's own reply replaced by another provider's (a rewind, then a run on Claude Code): what Codex holds is no longer the chat.
  const replied = (text, provider) => turn(codex, [user(text, 100)]).then(() => [user(text, 100), reply('Teal', 101, provider), user('And?', 102)]);
  await turn(codex, await replied('Name a colour, again', 'claude-code'));
  assert.equal(requests.at(-1).resume, undefined, 'a reply of Codex\'s that another provider replaced is not resumed past');
  await cli.stop();

  // A session kept before turn records were kept can't show what it saw: it starts afresh, not as a match.
  const sessionsFile = path.join(scratch, 'state', 'legacy-sessions.json'), key = createHash('sha256').update('openai-codex\0legacy-chat').digest('hex').slice(0, 32);
  mkdirSync(path.dirname(sessionsFile), {recursive: true});
  writeFileSync(sessionsFile, JSON.stringify({[key]: {cli: 'old-thread', sent: 2}}));
  const legacy = instance({run: async function* (request) { requests.push(request); yield {type: 'session', id: 'new-thread'}; yield {type: 'text', delta: 'ok'}; yield {type: 'done', reason: 'end'}; }});
  legacy.start({runRoot: runs, sessionsFile});
  await piStream(legacy, codex, {messages: [user('Hi', 1), reply('Hello', 2), user('Again', 3)]}, {auxProviderCli: scope, sessionId: 'legacy-chat'});
  assert.deepEqual([requests.at(-1).resume, requests.at(-1).prompt.split('\n')[0]], [undefined, 'Conversation so far:']);
  await legacy.stop();
});

test('a provider last seen ready starts at once; a removed CLI says install; kept sessions survive a restart', async () => {
  let clock = 0, gate, found = {id: 'codex', state: 'ready', path: path.join(bin, 'codex')};
  const requests = [], sessionsFile = path.join(scratch, 'state', 'provider-cli-sessions.json');
  const options = {now: () => clock, detect: async () => { detections++; await gate; return {directories: [bin], providers: [found]}; },
    run: async function* (request) { requests.push(request); yield {type: 'session', id: 'cli-a'}; yield {type: 'text', delta: 'ok'}; yield {type: 'done', reason: 'end'}; }};
  const cli = instance(options);
  cli.start({runRoot: runs, sessionsFile});
  await cli.refresh();
  clock += 6 * 60000;
  let open;
  gate = new Promise(resolve => { open = resolve; });
  const model = {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, scope = {tools: () => [], emit() {}};
  const user = text => ({role: 'user', content: text}), assistant = {role: 'assistant', content: [{type: 'text', text: 'ok'}], provider: 'openai-codex'};
  const out = await piStream(cli, model, {messages: [user('first')]}, {auxProviderCli: scope, sessionId: 'chat-1'});
  assert.equal(out.message.stopReason, 'stop', 'the turn ran while the stale check was still going');
  open();
  await cli.stop();
  assert.equal(statSync(sessionsFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(sessionsFile, 'utf8').includes('chat-1'), false, 'the file holds hashed keys only');

  const again = instance(options);
  again.start({runRoot: runs, sessionsFile});
  await again.refresh();
  await piStream(again, model, {messages: [user('first'), assistant, user('second')]}, {auxProviderCli: scope, sessionId: 'chat-1'});
  assert.deepEqual([requests[1].resume, requests[1].prompt], ['cli-a', 'second'], 'resumed after the restart with only the new message');

  found = {...found, path: path.join(scratch, 'gone', 'codex')};
  await again.refresh({force: true});
  const failing = instance({...options, run: async function* () { yield {type: 'error', code: 'exit', message: 'aux-cli: 1: exec: not found'}; }});
  failing.start({runRoot: runs});
  await failing.refresh();
  const missing = await piStream(failing, model, {messages: [user('hi')]});
  assert.equal(missing.message.errorMessage, 'Install Codex CLI to use your ChatGPT plan in Aux.');
  await again.stop();
  await failing.stop();
});

test('Follow recovers an appended turn after a failed session save with and without a restart', async () => {
  for (const restart of [false, true]) {
    const sessionsFile = path.join(scratch, 'state', 'follow-' + restart + '.json');
    const blocked = sessionsFile + '.' + process.pid + '.tmp';
    const providerId = 'opencode-cli', chatId = 'followed-chat', cwd = scratch;
    const previous = {given: 1, digest: 'a'.repeat(32), sent: 2, native: 'first'};
    const partial = {given: 3, digest: 'b'.repeat(32), sent: 3, native: 'draft', partial: true};
    const complete = {given: 3, digest: partial.digest, sent: 4, native: 'finished'};
    const rows = [{role: 'assistant', timestamp: 4, content: 'private native reply'}];
    const transcript = [{}, {}, {}, ...rows];
    let cli = instance();
    cli.start({runRoot: runs, sessionsFile});
    await cli.attachNative({providerId, chatId, nativeId: 'native-1', cwd, turns: [previous, partial], sent: 3});
    await cli.release(providerId, chatId);
    const before = cli.nativeOf(providerId, chatId);
    assert.equal(await cli.prepareNativeFollow({accountId: 7, providerId, chatId, previous: before,
      at: 3, rows, turns: [complete], sent: 4, replace: true, cwd}), true);
    const staged = readFileSync(sessionsFile, 'utf8');
    assert.equal(staged.includes('private native reply'), false);
    // Block the atomic write after the append, leaving only the staged record on disk.
    mkdirSync(blocked);
    await assert.rejects(cli.recoverNativeFollow(providerId, chatId, transcript), /could not keep/);
    assert.equal(readFileSync(sessionsFile, 'utf8'), staged);
    if (restart) {
      await cli.stop();
      cli = instance();
      cli.start({runRoot: runs, sessionsFile});
      assert.equal(cli.nativeOf(providerId, chatId).sent, 3);
      assert.deepEqual(cli.pendingNativeFollows(), [{accountId: 7, providerId, chatId}]);
    }
    await assert.rejects(cli.recoverNativeFollow(providerId, chatId, transcript), /could not keep/);
    rmSync(blocked, {recursive: true});
    assert.equal(await cli.recoverNativeFollow(providerId, chatId, transcript), true);
    assert.equal(await cli.recoverNativeFollow(providerId, chatId, transcript), true);
    const [saved] = Object.values(JSON.parse(readFileSync(sessionsFile, 'utf8')));
    assert.deepEqual([saved.turns, saved.sent, saved.follow], [[previous, complete], 4, undefined]);
    assert.deepEqual(cli.handedBack(), [{providerId, chatId, nativeId: 'native-1'}]);
    assert.deepEqual(cli.pendingNativeFollows(), []);
    await cli.stop();
  }
});

test('Follow leaves a missing or edited append, a later turn and a fork alone', async () => {
  const sessionsFile = path.join(scratch, 'state', 'follow-rewritten.json');
  const providerId = 'opencode-cli', chatId = 'followed-chat', cwd = scratch;
  const cli = instance();
  cli.start({runRoot: runs, sessionsFile});
  const first = {given: 1, digest: 'a'.repeat(32), sent: 2, native: 'first'};
  const next = {given: 3, digest: 'b'.repeat(32), sent: 4, native: 'next'};
  await cli.attachNative({providerId, chatId, nativeId: 'native-1', cwd, turns: [first], sent: 2});
  const rows = [{role: 'user', timestamp: 3, content: 'question'}, {role: 'assistant', timestamp: 4, content: 'answer'}];
  const prepared = {accountId: 7, providerId, chatId, previous: cli.nativeOf(providerId, chatId), at: 2, rows, turns: [next], sent: 4, replace: false, cwd};
  for (const changed of [[], [{...rows[0], content: 'edited'}, rows[1]]]) {
    assert.equal(await cli.prepareNativeFollow(prepared), true);
    await cli.recoverNativeFollow(providerId, chatId, [{}, {}, ...changed]);
    assert.deepEqual(cli.nativeOf(providerId, chatId).turns, [first]);
  }
  assert.equal(await cli.prepareNativeFollow(prepared), true);
  const local = {...next, native: 'user-turn'};
  await cli.attachNative({providerId, chatId, nativeId: 'fork', cwd, turns: [first, local], sent: 4});
  assert.equal(await cli.prepareNativeFollow(prepared), false);
  await cli.recoverNativeFollow(providerId, chatId, [{}, {}, ...rows]);
  assert.deepEqual(cli.nativeOf(providerId, chatId).turns, [first, local]);
  assert.equal(cli.nativeOf(providerId, chatId).nativeId, 'fork');
});

test('an imported native ACP session survives restart and resumes in its original folder without resending history', async () => {
  const nativeCwd = path.join(scratch, 'native-project'), sessionsFile = path.join(scratch, 'state', 'native-sessions.json'), requests = [];
  mkdirSync(nativeCwd, {recursive: true});
  const options = {detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), models: [{id: 'anthropic/sonnet', name: 'Sonnet'}]}]}),
    run: async function* (request) { requests.push(request); yield {type: 'session', id: 'native-1'}; yield {type: 'text', delta: 'continued'}; yield {type: 'done', reason: 'end'}; }};
  const before = instance(options);
  before.start({runRoot: runs, sessionsFile});
  await before.attachNative({providerId: 'opencode-cli', chatId: 'imported-chat', nativeId: 'native-1', cwd: nativeCwd, turns: [], sent: 0});
  await before.stop();
  const after = instance(options);
  after.start({runRoot: runs, sessionsFile});
  await after.refresh();
  const model = {id: 'anthropic/sonnet', api: API, provider: 'opencode-cli'};
  await piStream(after, model, {messages: [{role: 'user', content: [{type: 'text', text: 'Continue'}]}]},
    {auxProviderCli: {tools: () => [], emit() {}, cwd: () => nativeCwd}, sessionId: 'imported-chat'});
  assert.deepEqual([requests[0].resume, requests[0].cwd, requests[0].prompt], ['native-1', nativeCwd, 'Continue']);
  await after.stop();
  // A turn that fails on a fresh start never takes the chat's link to its imported session.
  const failing = instance({...options, run: async function* (request) { requests.push(request); yield {type: 'error', code: 'exit', message: 'The provider ended unexpectedly.'}; }});
  failing.start({runRoot: runs, sessionsFile});
  await failing.refresh();
  await piStream(failing, model, {messages: [{role: 'user', content: [{type: 'text', text: 'Other'}], timestamp: 9}]},
    {auxProviderCli: {tools: () => [], emit() {}, cwd: () => nativeCwd}, sessionId: 'imported-chat'});
  await failing.stop();
  assert.deepEqual(Object.values(JSON.parse(readFileSync(sessionsFile, 'utf8'))).map(row => [row.cli, row.native]), [['native-1', true]]);
});

test('an added local agent is a model, runs its exact argv and only stays if it answers ACP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-local-agents-'));
  const program = path.join(dir, 'my-agent');
  writeFileSync(program, '#!/bin/sh\n', {mode: 0o755});
  let answering = false;
  const runs = [];
  const cli = createAuxProviderCli({detect: async () => ({directories: [dir], providers: []}), answers: async () => answering,
    run: async function* (request) { runs.push(request); yield {type: 'done'}; }});
  made.push(cli);
  cli.start({runRoot: path.join(dir, 'runs'), localAgentsFile: path.join(dir, 'agents.json')});
  assert.equal((await cli.status()).rows['local-agent-cli'].hidden, true, 'hidden until one is added');
  // Only the home folder at a word's start is expanded; any other shell character outside quotes is refused.
  for (const command of ['my-agent; rm -rf ~', 'my-agent $(whoami)', 'my-agent `id`', 'my-agent | cat', 'my-agent > out', 'my-agent a~/x'])
    await assert.rejects(cli.checkLocalAgent(command), /without a shell/, command);
  await assert.rejects(cli.checkLocalAgent('missing-agent --acp'), /can’t find missing-agent/);
  await assert.rejects(cli.checkLocalAgent('../my-agent'), /full path/);
  const checked = await cli.checkLocalAgent(`my-agent --acp --name 'two words; $HOME'`);
  assert.deepEqual([checked.file, checked.args], [program, ['--acp', '--name', 'two words; $HOME']]);
  assert.equal(checked.command, `${program} --acp --name 'two words; $HOME'`, 'shows the exact command');
  await assert.rejects(cli.addLocalAgent({name: 'Mine', command: 'my-agent'}), /didn’t answer as an ACP agent/);
  assert.deepEqual(cli.localAgents(), [], 'a command that fails the check is not kept');
  answering = true;
  const {id} = await cli.addLocalAgent({name: 'Mine', command: 'my-agent --acp'});
  assert.deepEqual(cli.localAgents(), [{id, name: 'Mine', command: `${program} --acp`}]);
  assert.equal((await cli.status()).rows['local-agent-cli'].hidden, false);
  const {model} = await cli.resolveModel(id, 'local-agent-cli');
  assert.equal(model.name, 'Mine');
  const {types} = await piStream(cli, model, {messages: [{role: 'user', content: 'hi'}]});
  assert.equal(types.at(-1), 'done');
  assert.deepEqual([runs[0].file, runs[0].acpArgs], [program, ['--acp']]);
  assert.equal(cli.isRemovedModel('local-agent-cli', id), false);
  await cli.removeLocalAgent(id);
  assert.deepEqual(cli.localAgents(), []);
  assert.equal(await cli.resolveModel(id, 'local-agent-cli'), undefined);
  // Gone for good, so routing upkeep moves a default off it; another CLI's model is never called removed.
  assert.deepEqual([cli.isRemovedModel('local-agent-cli', id), cli.isRemovedModel('claude-code', 'claude-opus-5-5')], [true, false]);
  // An agents file that can't be read says nothing of any agent: none is called removed, so no choice is dropped for it.
  for (const unreadable of ['{not json', JSON.stringify({version: 1, agents: 'none'})]) {
    writeFileSync(path.join(dir, 'agents.json'), unreadable);
    assert.deepEqual([cli.isRemovedModel('local-agent-cli', id), cli.localAgents()], [false, []], unreadable);
  }
  rmSync(dir, {recursive: true, force: true});
});

test('quick calls use the CLI’s fast model, and stay put where it has none', async () => {
  const cli = createAuxProviderCli({detect: async () => ({directories: [], providers: [
    {id: 'claude', state: 'ready', path: '/bin/claude', models: ['claude-opus-5-5', 'claude-haiku-5-5']}, {id: 'grok', state: 'ready', path: '/bin/grok', models: ['grok-4', 'grok-code-fast-1']},
    {id: 'cursor', state: 'ready', path: '/bin/agent'},
    // OpenCode's list is alphabetical: an old flash-lite and another maker's mini come before the current flash.
    {id: 'opencode', state: 'ready', path: '/bin/opencode', models: ['google/gemini-2.5-flash-lite', 'google/gemini-3.8-flash', 'google/gemini-4-neon', 'openai/gpt-5-mini', 'openai/gpt-5.4-mini', 'openai/gpt-6-astra', 'zai/glm-5']}]})});
  await cli.refresh();
  assert.deepEqual(cli.quickModel({provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'high'}), {provider: 'claude-code', modelId: 'claude-haiku-5-5', thinkingLevel: 'high'});
  assert.equal(cli.quickModel({provider: 'opencode-cli', modelId: 'google/gemini-4-neon'}).modelId, 'google/gemini-3.8-flash', 'the chat model’s maker’s newest fast model');
  assert.equal(cli.quickModel({provider: 'opencode-cli', modelId: 'openai/gpt-6-astra'}).modelId, 'openai/gpt-5.4-mini', 'not gpt-5-mini, which models.dev marks deprecated');
  assert.equal(cli.quickModel({provider: 'opencode-cli', modelId: 'zai/glm-5'}).modelId, 'zai/glm-5', 'a maker with no fast model listed keeps the chat’s');
  assert.equal(cli.quickModel({provider: 'grok-cli', modelId: 'grok-4'}).modelId, 'grok-code-fast-1');
  assert.equal(cli.quickModel({provider: 'cursor-cli', modelId: 'auto'}).modelId, 'auto');
  assert.deepEqual(cli.quickModel({provider: 'anthropic', modelId: 'x'}), {provider: 'anthropic', modelId: 'x'});
  assert.equal(cli.quickModel(undefined), undefined);
});

test('Claude Code, Codex and OpenCode work in the chat folder; only Claude Code in a folder the person never trusted gets its instructions from Aux', async t => {
  mode = 'ready';
  // Ancestor instructions stop at HOME, even when the test runs inside a developer workspace.
  const before = process.env.HOME;
  t.after(() => { if (before === undefined) delete process.env.HOME; else process.env.HOME = before; });
  process.env.HOME = realpathSync(mkdtempSync(path.join(scratch, 'project-home-')));
  const repo = mkdtempSync(path.join(process.env.HOME, 'aux-repo-')), folder = path.join(repo, 'app');
  for (const directory of ['.git', 'app', 'docs']) mkdirSync(path.join(repo, directory));
  writeFileSync(path.join(repo, 'CLAUDE.md'), 'Use tabs.\n@./docs/more.md\n');
  writeFileSync(path.join(repo, 'docs', 'more.md'), 'More rules.');
  writeFileSync(path.join(repo, 'AGENTS.md'), 'Run pnpm test.');
  writeFileSync(path.join(folder, 'AGENTS.md'), 'App rules.');
  const requests = [];
  const cli = instance({run: async function* (request) { requests.push(request); yield {type: 'done', reason: 'end'}; }});
  cli.start({runRoot: runs});
  const scope = {tools: () => [], cwd: () => folder, folders: () => [folder, '/elsewhere']};
  for (const [id, provider] of [['claude-sonnet-5', 'claude-code'], ['gpt-5.5', 'openai-codex'], ['default', 'opencode-cli']])
    await piStream(cli, {id, api: API, provider}, {systemPrompt: 'Sys', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope});
  const [claude, codex, opencode] = requests;
  assert.deepEqual([claude.cwd, codex.cwd], [folder, folder]);
  assert.ok(claude.runDir.startsWith(runs), "Aux's own files stay in its run folder");
  assert.match(claude.systemPrompt, /# Project instructions\n\nInstructions from: \S+\/CLAUDE\.md\nUse tabs\.\nMore rules\.\n\nInstructions from: \S+\/AGENTS\.md\nRun pnpm test\.\n\nInstructions from: \S+\/app\/AGENTS\.md\nApp rules\./);
  assert.equal(claude.projectTrusted, false);
  assert.ok(!codex.systemPrompt.includes('# Project instructions'), 'Codex reads its AGENTS.md itself');
  assert.deepEqual(claude.folders, [folder, '/elsewhere']);
  assert.deepEqual([opencode.cwd, opencode.folders], [folder, [folder, '/elsewhere']], 'OpenCode works in the folder: its saved grants there are the person\'s');
  assert.ok(!opencode.systemPrompt.includes('# Project instructions'), 'OpenCode reads its AGENTS.md itself');
  assert.deepEqual(readdirSync(folder), ['AGENTS.md'], 'nothing is written into the chat folder');
  await cli.stop();
  rmSync(repo, {recursive: true, force: true});
});

test('in a no-Project chat\'s own folder and in a Project every CLI but Cursor works, Muse included; work a CLI left in its run folder moves over', async () => {
  const chats = mkdtempSync(path.join(scratch, 'Chats-')), own = path.join(chats, 'site'), project = path.join(chats, 'made-a-project');
  for (const folder of [own, project]) mkdirSync(folder);
  const requests = [], emitted = [];
  const cli = createAuxProviderCli({log: {warn() {}, info() {}}, detect: async () => ({directories: [bin], providers: ['muse', 'copilot', 'opencode', 'cursor'].map(id => ({id, state: 'ready', path: path.join(bin, 'opencode')}))}),
    run: async function* (request) {
      requests.push(request);
      if (request.cwd === request.runDir) {
        for (const name of ['index.html', 'aux-mcp-bridge.sh']) writeFileSync(path.join(request.runDir, name), name);
        mkdirSync(path.join(request.runDir, '.venv'), {recursive: true});
        writeFileSync(path.join(request.runDir, '.venv', 'pyvenv.cfg'), 'home = /usr/bin');
      }
      yield {type: 'done', reason: 'end'};
    }});
  cli.start({runRoot: runs});
  await cli.refresh();
  // `workFolder` answers the chat's own folder only while it has one and no Project.
  const turn = (provider, folder, chat, mine) => piStream(cli, {id: 'default', api: API, provider}, {messages: [{role: 'user', content: 'Make a site'}]},
    {sessionId: chat, auxProviderCli: {tools: () => [], cwd: () => folder, folders: () => folder ? [folder] : [], workFolder: async () => mine ? folder : undefined, emit: event => emitted.push(event)}});
  for (const provider of ['muse-cli', 'copilot-cli']) await turn(provider, project, `project-${provider}`, false);
  assert.deepEqual(requests.map(request => request.cwd === project), [true, true], 'a Project on a folder under ~/Aux/Chats is the person\'s: Muse and Copilot work in it');
  requests.length = 0;
  // A Muse chat whose first turn had no folder, so its CLI built in the run folder (as a 708 chat did).
  await turn('muse-cli', undefined, 'legacy-muse-cli', false);
  const museRun = requests[0].runDir;
  assert.equal(requests[0].cwd, museRun);
  requests.length = 0;
  // The same Muse chat once it has a folder of its own, where
  // the person already keeps an index.html of their own, and where a move a crash cut short left the placeholder it had taken
  // for .venv (noted in the run folder).
  writeFileSync(path.join(own, 'index.html'), 'mine');
  mkdirSync(path.join(own, '.venv'));
  writeFileSync(path.join(museRun, '.aux-moving.json'), JSON.stringify({target: '.venv', directory: true, ino: statSync(path.join(own, '.venv')).ino}));
  await turn('muse-cli', own, 'legacy-muse-cli', true);
  const notice = emitted.find(event => event.type === 'tool_execution_start' && event.toolName === 'notification')?.args;
  assert.equal(notice?.title, 'Aux moved this chat’s files');
  assert.match(notice.message, /index\.html → index \(moved\)\.html[^]*Make the Python environment \.venv again/);
  for (const provider of ['copilot-cli', 'opencode-cli', 'cursor-cli']) await turn(provider, own, `own-${provider}`, true);
  assert.deepEqual(requests.map(request => request.cwd === own), [true, true, true, false],
    'Muse, Copilot and OpenCode work in it; Cursor keeps the private folder, where Aux\'s MCP server is, told of it');
  assert.deepEqual([readdirSync(own).sort(), readFileSync(path.join(own, 'index.html'), 'utf8')], [['.venv', 'index (moved).html', 'index.html'], 'mine'],
    'what the CLI made moved over beside the person\'s, nothing replaced; Aux\'s own file stayed behind');
  assert.equal(emitted.filter(event => event.type === 'tool_execution_start' && event.toolName === 'notification').length, 1, 'said once');
  await cli.stop();
});

test('OpenCode 2.5 shell over ACP: asked in its workdir, saved with its command and output, its usage whole, and its warm process keeps its event stream', async () => {
  const folder = realpathSync(mkdtempSync(path.join(scratch, 'opencode-shell-'))), lab = path.join(folder, 'lab'), emitted = [], asked = [];
  let seen;
  const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'opencode-shell'}),
    detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1'}]}),
    run: async function* (request) { seen = request; yield* runTurn(request); }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const scope = {tools: () => [], cwd: () => folder, folders: () => [folder], workFolder: async () => folder, emit: event => emitted.push(event),
    beforeToolCall: async call => { asked.push(call.args); return undefined; }};
  const {message} = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'Run the tests'}]},
    {sessionId: 'opencode-shell', auxProviderCli: scope});
  assert.equal(message.stopReason, 'stop', message.errorMessage);
  assert.deepEqual(asked.map(args => [args.command, args.cwd]), [['npm test', lab]], 'the card, its grant and the command rules see the folder the command runs in');
  const rows = emitted.filter(event => event.type === 'message_end').map(event => event.message);
  const calls = rows.flatMap(row => row.role === 'assistant' ? row.content.filter(block => block.type === 'toolCall') : []);
  assert.deepEqual(calls.map(call => [call.name, call.arguments.command, call.arguments.workdir]), [['bash', 'npm test', 'lab']], 'one row, with the command it ran');
  const result = rows.find(row => row.role === 'toolResult');
  assert.deepEqual([result.content, result.details.cwd, result.details.exitCode, result.isError], [[{type: 'text', text: '> lab@1.0.0 test\n4 passing'}], lab, 0, false]);
  assert.deepEqual(message.usage && [message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite, message.usage.totalTokens], [100, 35, 40, 10, 185],
    'reasoning tokens counted as output, and cache reads and writes kept');
  // Between turns the warm process's event stream stays open, so it never reconnects with a token no turn holds; its
  // tool calls are refused until the next turn.
  const headers = {authorization: `Bearer ${seen.mcp.token}`};
  const stream = await cli.handleMcp(new Request(seen.mcp.url, {headers: {...headers, accept: 'text/event-stream'}}));
  assert.equal(stream.status, 200);
  const post = await cli.handleMcp(new Request(seen.mcp.url, {method: 'POST', headers, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'})}));
  assert.equal(post.status, 401);
  const other = await cli.handleMcp(new Request(seen.mcp.url, {headers: {authorization: `Bearer ${'x'.repeat(43)}`, accept: 'text/event-stream'}}));
  assert.equal(other.status, 401);
  // Once the process is gone, so is its stream.
  const reader = stream.body.getReader();
  await cli.stop();
  assert.equal((await reader.read()).done, true);
  assert.equal((await cli.handleMcp(new Request(seen.mcp.url, {headers: {...headers, accept: 'text/event-stream'}}))).status, 401);
});

test('a declined OpenCode call refuses that call alone: the agent goes on in the same turn, told what was declined, and the result reads as the refusal', async () => {
  const folder = realpathSync(mkdtempSync(path.join(scratch, 'opencode-decline-'))), emitted = [];
  const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'opencode-decline'}),
    detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1'}]})});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const scope = {tools: () => [], cwd: () => folder, folders: () => [folder], workFolder: async () => folder, emit: event => emitted.push(event),
    beforeToolCall: async () => ({block: true, decision: 'decline'})};
  const {message} = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'Clean the build'}]},
    {sessionId: 'opencode-decline', auxProviderCli: scope});
  assert.equal(message.stopReason, 'stop', message.errorMessage);
  assert.match(message.content.filter(block => block.type === 'text').map(block => block.text).join(''), /Went on: true/);
  const result = emitted.filter(event => event.type === 'message_end').map(event => event.message).find(row => row.role === 'toolResult');
  assert.deepEqual([result.content, result.isError], [[{type: 'text', text: 'The user declined this tool call'}], true]);
  assert.deepEqual([message.usage.input, message.usage.output], [150, 15], 'both prompts counted');
  await cli.stop();
});

test('a Stop while an ACP agent\'s permission is pending settles it on the agent\'s side as cancelled, and the turn ends as stopped', async () => {
  const folder = realpathSync(mkdtempSync(path.join(scratch, 'acp-stop-'))), log = path.join(folder, 'log.jsonl'), controller = new AbortController();
  const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'acp-stop-pending', FAKE_CLI_LOG: log}),
    detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1'}]})});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  // The card stays open until the hook's signal says the turn stopped.
  const scope = {tools: () => [], cwd: () => folder, folders: () => [folder], workFolder: async () => folder, access: () => 'guard',
    beforeToolCall: (_call, signal) => { setTimeout(() => controller.abort(), 50); return new Promise(resolve => signal.addEventListener('abort', () => resolve({block: true, decision: 'decline'}), {once: true})); }};
  const {message} = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'Test it'}]},
    {sessionId: 'acp-stop', auxProviderCli: scope, signal: controller.signal});
  assert.equal(message.stopReason, 'aborted', message.errorMessage);
  const asked = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(record => record.permission);
  assert.deepEqual(asked.map(record => record.permission), [{outcome: 'cancelled'}], 'answered once, as ACP asks after session/cancel');
  await cli.stop();
});

test('other ACP agents\' shell calls: each asked in its real folder, drawn as Aux\'s bash step with its command, folder and exit code, saved once with its input, its usage whole', async () => {
  const cases = {
    antigravity: {folder: 'lab', input: {CommandLine: 'npm test', Cwd: 'lab'}, output: 'Command exited with code 0.\n\nCommand output:\n4 passing', exitCode: 0},
    grok: {folder: '.', input: {command: 'npm test', description: 'Run the tests'}, output: '4 passing\n', exitCode: 0},
    gemini: {folder: '.', input: {}, output: '4 passing\n'},
    'input-later': {folder: 'lab', input: {command: 'npm test', cwd: 'lab'}, output: '4 passing\n'},
  };
  for (const [shape, expected] of Object.entries(cases)) {
    const folder = realpathSync(mkdtempSync(path.join(scratch, `acp-shell-${shape}-`))), emitted = [], asked = [];
    const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'acp-shell-shapes', FAKE_SHAPE: shape}),
      detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1'}]})});
    cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
    const scope = {tools: () => [], cwd: () => folder, folders: () => [folder], workFolder: async () => folder, emit: event => emitted.push(event),
      beforeToolCall: async call => { asked.push(call.args); return undefined; }};
    const {message} = await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'Run the tests'}]},
      {sessionId: `acp-shell-${shape}`, auxProviderCli: scope});
    assert.equal(message.stopReason, 'stop', `${shape}: ${message.errorMessage}`);
    assert.deepEqual(asked.map(args => [args.command, args.cwd]), [['npm test', path.resolve(folder, expected.folder)]], `${shape}: asked in the folder the command runs in`);
    const rows = emitted.filter(event => event.type === 'message_end').map(event => event.message);
    const calls = rows.flatMap(row => row.role === 'assistant' ? row.content.filter(block => block.type === 'toolCall') : []);
    assert.equal(calls.length, 1, `${shape}: one row`);
    assert.deepEqual([calls[0].name, calls[0].arguments.command], ['bash', 'npm test'], `${shape}: Aux's bash step, with its command`);
    assert.deepEqual(Object.fromEntries(Object.keys(expected.input).map(key => [key, calls[0].arguments[key]])), expected.input, `${shape}: saved with its real input`);
    const result = rows.find(row => row.role === 'toolResult');
    assert.deepEqual([result.toolName, result.content, result.details.cwd, result.details.exitCode], ['bash', [{type: 'text', text: expected.output}], path.resolve(folder, expected.folder), expected.exitCode],
      `${shape}: its output as the terminal's, in its folder, with its exit code`);
    assert.deepEqual([message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.totalTokens], [100, 20, 40, 160], `${shape}: its usage`);
    await cli.stop();
  }
});

test('a model that takes no images gets the text alone, and the chat says so, for every CLI', async () => {
  const emitted = [], requests = [];
  const cli = createAuxProviderCli({log: {warn() {}}, detect: async () => ({directories: [bin], providers: [{id: 'cursor', state: 'ready', path: path.join(bin, 'cursor-agent')}]}),
    run: async function* (request) { requests.push(request); yield {type: 'done', reason: 'end'}; }});
  cli.start({runRoot: runs});
  await cli.refresh();
  await piStream(cli, {id: 'auto', api: API, provider: 'cursor-cli'}, {messages: [{role: 'user', content: [{type: 'text', text: 'What is this?'}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}]}]},
    {auxProviderCli: {tools: () => [], emit: event => emitted.push(event)}});
  const notice = emitted.find(event => event.type === 'tool_execution_start' && event.toolName === 'notification');
  assert.deepEqual([requests[0].images, notice?.args?.title], [[], 'Aux left out an image']);
  await cli.stop();
});

test('a turn keeps its MCP token however long it runs; a Stop answers its open approval at once', async () => {
  mode = 'ready';
  let clock = 0;
  const holds = [], results = {}, controller = new AbortController();
  const cli = instance({now: () => clock, run: async function* (value) {
    value.watchHolds(change => holds.push(change.approvals));
    const post = body => cli.handleMcp(new Request(value.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${value.mcp.token}`}, body}));
    clock += 31 * 60000;
    results.late = (await post(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}))).status;
    results.big = (await post('x'.repeat((32 << 20) + 1))).status;
    const asked = value.approve({kind: 'command', command: 'rm -rf build'});
    results.paused = value.paused();
    controller.abort();
    results.answer = await asked;
    yield {type: 'done', reason: 'cancelled'};
  }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  const scope = {tools: () => [], beforeToolCall: () => new Promise(() => {})};
  const out = await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, signal: controller.signal});
  assert.equal(results.late, 200, '31 minutes in, the token still works');
  assert.equal(results.big, 413, 'a body past the cap is refused before it is all read');
  assert.equal(results.paused, true, 'an open card holds the turn');
  assert.deepEqual(results.answer, {allow: false, reason: 'Stopped.'});
  assert.deepEqual(holds, [1, 0]);
  assert.equal(out.message.stopReason, 'aborted');
  await cli.stop();
});

test('Check again runs after a background check already under way, not inside it; a stuck one gives up', async () => {
  let release, count = 0;
  const cli = createAuxProviderCli({log: {warn() {}}, detect: async () => {
    if (++count === 1) await new Promise(resolve => { release = resolve; });
    return {directories: [], providers: []};
  }});
  const passive = cli.refresh();
  const forced = cli.refresh({force: true});
  assert.equal(cli.refresh({force: true}), forced, 'two clicks share one forced run');
  release();
  await Promise.all([passive, forced]);
  assert.equal(count, 2);
  const stuck = createAuxProviderCli({log: {warn() {}}, detect: () => new Promise(() => {}), detectDeadlineMs: 50});
  assert.deepEqual((await stuck.refresh()).providers, [], 'a detection past its deadline keeps what it knew');
});

test('a handoff keeps whole messages within the target window: the first request, the last exchange, then the newest', () => {
  const user = text => ({role: 'user', content: text}), assistant = text => ({role: 'assistant', content: [{type: 'text', text}]});
  const messages = [user('Build the parser'), assistant('a'.repeat(30000)), user('b'.repeat(30000)), assistant('c'.repeat(30000)), user('Now the tests'), assistant('Done with tests'), user('Ship it')];
  assert.equal(handoffBudget({window: 128000, request: 'x'}), 128000 - 3 - 32000, 'the window less the request and a quarter kept free: no fixed cap');
  assert.equal(handoffBudget({window: 40000, request: 'x'}), 40000 - 3 - 16000, 'at least 16,000 tokens stay free');
  assert.equal(handoffBudget({window: 200000, request: 'x', images: 2}), 200000 - 3 - 2 * 8192 - 50000);
  const {prompt, omitted, total} = handoff(messages, {window: 80000});
  assert.deepEqual([omitted, total], [2, 6]);
  assert.match(prompt, /^Conversation so far \(4 of 6 earlier messages; read the others with the read_chat_history tool by their numbers\):\n\n\[1\] User: Build the parser\n\n\[4\] Assistant: c+\n\n\[5\] User: Now the tests\n\n\[6\] Assistant: Done with tests\n\nReply to the latest message:\n\nShip it$/);
  assert.match(readHistory(messages, {from: 2, count: 1, maxChars: 1000}), /^\[2\] Assistant: a{1000}\n\(29000 more characters: offset 1000\)\n\n\(4 more messages after these\)$/);
});

test('a CLI command is asked as confined only when its process runs under the launcher\'s sandbox: outside Full access, in a packaged Aux', async () => {
  mode = 'ready';
  const asked = async (launcherSandbox, access) => {
    const asks = [];
    const scope = {tools: () => [], access: () => access, beforeToolCall: async call => { asks.push(call.toolCall); return {decision: 'once'}; }, steering: {watch: () => () => {}, take: async () => [], requeue: () => {}}};
    const cli = instance({run: async function* (request) { await request.approve({kind: 'command', command: 'npm test', cwd: '/repo'}); yield {type: 'done', reason: 'end'}; }});
    cli.start({runRoot: runs, launcherSandbox});
    try { await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: `confined-${launcherSandbox}-${access}`}); }
    finally { await cli.stop(); }
    return asks[0]?.arguments.auxApproval.confined;
  };
  assert.deepEqual([await asked(true, 'guard'), await asked(true, 'read-only'), await asked(true, 'full-access'), await asked(false, 'guard')], [true, true, undefined, undefined]);
});

test('a card\'s answer: always for this chat, cancel stops the turn, a reply reaches the agent, and a Stop is an answer', async () => {
  mode = 'ready';
  const asks = [], requeued = [], results = {};
  let verdict, stopAfter = false;
  const controller = new AbortController();
  const scope = {tools: () => [], access: () => 'guard', beforeToolCall: async (call, signal) => {
    asks.push(call.toolCall);
    if (stopAfter) { controller.abort(); throw Error('No active suspension to resolve.'); }
    return verdict;
  }, steering: {watch: () => () => {}, take: async () => [], requeue: message => requeued.push(message)}};
  const cli = instance({run: async function* (request) {
    const command = {kind: 'command', command: 'pnpm test', cwd: '/repo'};
    verdict = {decision: 'always-for-this-chat'};
    results.always = [await request.approve(command), await request.approve(command)];
    verdict = {block: true, decision: 'reply', message: 'Use pnpm -w'};
    results.reply = await request.approve({kind: 'command', command: 'npm test'});
    stopAfter = true;
    results.stopped = await request.approve({kind: 'write', path: '/repo/a', changes: [{path: '/repo/a', kind: 'update', oldText: 'a', newText: 'b'}]});
    results.after = await request.approve({kind: 'command', command: 'rm -rf /'});
    yield {type: 'done', reason: 'cancelled'};
  }});
  cli.start({runRoot: runs});
  await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-a', signal: controller.signal});
  assert.deepEqual(results.always, [{allow: true, always: true}, {allow: true}]);
  assert.deepEqual(results.reply, {allow: false, reply: 'Use pnpm -w', reason: 'Use pnpm -w'});
  assert.deepEqual(requeued.map(message => message.content[0].text), ['Use pnpm -w'], 'Codex takes no deny reason: the reply goes to the agent next');
  assert.deepEqual(results.stopped, {allow: false, reason: 'Stopped.'}, "the hook's own Stop answer is the answer, not an error");
  assert.deepEqual(results.after, {allow: false, reason: 'Stopped.'});
  assert.equal(asks.length, 3, 'the remembered action and anything after the Stop ask no card');
  assert.deepEqual(asks[0].arguments, {command: 'pnpm test', cwd: '/repo', auxApproval: {source: 'cli', product: 'Codex CLI', kind: 'command', command: 'pnpm test', cwd: '/repo',
    options: ['once', 'always-for-this-chat', 'decline', 'cancel', 'reply']}});
  assert.deepEqual([asks[2].name, asks[2].arguments.edits], ['edit_file', [{oldText: 'a', newText: 'b'}]], 'an edit asks as the native edit_file');
  // A "cancel" answer stops the turn.
  let seen;
  const stopping = instance({run: async function* (request) {
    seen = request;
    verdict = {block: true, decision: 'cancel'};
    stopAfter = false;
    await request.approve({kind: 'command', command: 'x'});
    yield {type: 'done', reason: seen.signal.aborted ? 'cancelled' : 'end'};
  }});
  stopping.start({runRoot: runs});
  const out = await piStream(stopping, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-b'});
  assert.equal(seen.signal.aborted, true);
  assert.equal(out.message.errorMessage, 'Stopped.');
  await cli.stop();
  await stopping.stop();
});

test('an action Aux has no tool to check as follows the chat\'s access: Read only refuses it, Auto and Full access take it to the hooks', async () => {
  mode = 'ready';
  let access;
  const asks = [], results = {};
  const scope = {tools: () => [], access: () => access, beforeToolCall: async call => { asks.push(call.toolCall); }};
  // A tool of the CLI's own under one of Aux's names, a file change that names no file, a read with an empty path, and a
  // fetch that names no address (Muse's network request with no host).
  const own = {kind: 'tool', name: 'read_file', input: {path: '/etc/hosts'}}, write = {kind: 'write', name: 'Edit', changes: []}, read = {kind: 'read', path: ''}, fetch = {kind: 'fetch', url: undefined};
  const cli = instance({run: async function* (request) {
    for (access of ['read-only', undefined, 'guard', 'full-access']) results[access] = [await request.approve(own), await request.approve(write), await request.approve(read), await request.approve(fetch)];
    access = 'read-only';
    results.checked = await request.approve({kind: 'read', path: '/repo/a.txt'});
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-access'});
  for (const answer of results['read-only']) assert.deepEqual([answer.allow, /^This chat is Read only/.test(answer.reason)], [false, true]);
  assert.deepEqual(results.undefined, Array(4).fill({allow: false, reason: 'Aux cannot ask for approval here.'}), 'a chat whose access is not known is not taken for Auto');
  assert.deepEqual([...results.guard, ...results['full-access']], Array(8).fill({allow: true}), 'the hooks answered: they ask in Auto and allow in Full access');
  assert.deepEqual(asks.map(call => [call.name, call.arguments.auxApproval.kind]), [...Array(2).fill([['read_file (Codex CLI)', 'tool'], ['Edit (Codex CLI)', 'tool'], ['read (Codex CLI)', 'tool'], ['fetch (Codex CLI)', 'tool']]).flat(), ['read_file', 'read']],
    'never under a bare name the hooks could take for one of Aux\'s tools, and only where the access lets it ask');
  assert.deepEqual(asks[0].arguments.path, '/etc/hosts', "the CLI's own input stays on the card");
  assert.deepEqual(results.checked, {allow: true}, 'a read that names its file is the hooks\' to decide in every access');
  await cli.stop();
});

test('a remembered "always for this chat" holds only under the access it was given in: Read only asks the hooks again', async () => {
  mode = 'ready';
  let access = 'guard', verdict = {decision: 'always-for-this-chat'};
  const asks = [], results = {};
  const scope = {tools: () => [], access: () => access, beforeToolCall: async call => { asks.push(call.toolCall.name); return verdict; }};
  const write = {kind: 'write', path: '/repo/a.txt', changes: [{path: '/repo/a.txt', kind: 'update', oldText: 'a', newText: 'b'}]};
  const cli = instance({run: async function* (request) {
    results.auto = [await request.approve(write), await request.approve(write)];
    // The person switches the chat to Read only while the turn runs: the hooks, which know it, decide again.
    access = 'read-only';
    verdict = {block: true, reason: 'Permission denied: edit_file is blocked by policy.'};
    results.readOnly = await request.approve(write);
    access = 'guard';
    results.back = await request.approve(write);
    access = undefined;
    verdict = undefined;
    results.unknown = await request.approve(write);
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-switch'});
  assert.deepEqual(results.auto, [{allow: true, always: true}, {allow: true}]);
  assert.deepEqual(results.readOnly, {allow: false, reason: 'Permission denied: edit_file is blocked by policy.'}, 'the answer Auto was given does not write in Read only');
  assert.deepEqual(results.back, {allow: true}, 'back in Auto it holds again');
  assert.deepEqual(results.unknown, {allow: true}, 'with no known access the hooks are asked');
  assert.deepEqual(asks, ['edit_file', 'edit_file', 'edit_file'], 'asked in Auto once, again in Read only, and again where the access is not known');
  assert.deepEqual(cli.grants().map(grant => [grant.sessionId, grant.what, grant.access]), [['chat-switch', '/repo/a.txt', 'guard']]);
  await cli.stop();
});

test('a CLI subagent is drawn as Aux\'s spawn step; a suggestion rides on the reply only when asked for and on a plan; a woken turn with nothing to show ends', async () => {
  mode = 'ready';
  const emitted = [], asked = [];
  let suggestions = false;
  const scope = {tools: () => [], emit: event => emitted.push(event), suggestions: () => suggestions, woken: () => false};
  const cli = instance({run: async function* (request) {
    asked.push(request.suggest);
    yield {type: 'tool', phase: 'start', id: 't1', name: 'Agent', input: {description: 'Read package.json', prompt: 'Read it.', subagent_type: 'general-purpose'}, subagent: {steps: 0, startedAt: 1}};
    yield {type: 'tool', phase: 'progress', id: 't1', subagent: {steps: 1, latestAction: 'Read', startedAt: 1}};
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(emitted.filter(event => event.type === 'tool_execution_update').slice(-2).map(event => [event.toolCallId, event.args.description, event.partialResult.details.cliAgent.steps]), [['cli_t1', 'Read package.json', 0], ['cli_t1', 'Read package.json', 1]]);
    yield {type: 'tool', phase: 'end', id: 't1', output: 'It is private.', isError: false, subagent: {model: 'claude-haiku-5-5', steps: 1, startedAt: 1, endedAt: 2}};
    if (request.suggest) yield {type: 'suggestion', text: 'Now run the tests'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  const model = {id: 'claude-sonnet-5', api: API, provider: 'claude-code'};
  const off = await piStream(cli, model, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope, sessionId: 'sub-1'});
  const [call, result] = emitted.filter(event => event.type === 'message_end').map(event => event.message);
  assert.deepEqual(call.content.at(-1), {type: 'toolCall', id: 'cli_t1', name: 'subagent', arguments: {action: 'spawn', description: 'Read package.json', prompt: 'Read it.', agent: 'general-purpose'}});
  assert.deepEqual(result.details, {cliAgent: {provider: 'claude-code', model: {provider: 'claude-code', modelId: 'claude-haiku-5-5'}, steps: 1, startedAt: 1, endedAt: 2}});
  assert.equal(result.content[0].text, 'It is private.');
  suggestions = true;
  const on = await piStream(cli, model, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope, sessionId: 'sub-2'});
  assert.deepEqual([asked, off.message.auxSuggestion, on.message.auxSuggestion], [[false, true], undefined, 'Now run the tests'], 'Claude Code on a Max plan');
  // A turn the chat started for the agent's own work, with no warm agent left to show it: it ends at once, empty.
  const woken = await piStream(cli, model, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: {...scope, woken: () => true}, sessionId: 'sub-3'});
  assert.deepEqual([asked.length, woken.message.stopReason, woken.message.content], [2, 'stop', []]);
  await cli.stop();
});

test('steering a CLI turn: a native steer is taken and recorded where it landed, a restart ends the turn as a stop for it', async () => {
  mode = 'ready';
  const emitted = [], queue = [{role: 'user', content: [{type: 'text', text: 'turn left'}], timestamp: 1}];
  let notify, took = 0;
  const scope = {tools: () => [], emit: event => emitted.push(event), steering: {watch: listener => { notify = listener; return () => { notify = undefined; }; },
    take: async () => { took++; return queue.splice(0); }, requeue: () => {}}};
  const cli = instance({run: async function* (request) {
    Object.assign(request.control, {native: () => true, steer: async input => input.prompt === 'turn left'});
    yield {type: 'text', delta: 'Going '};
    notify();
    await new Promise(resolve => setTimeout(resolve, 20));
    yield {type: 'text', delta: 'left'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  const out = await piStream(cli, {id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope, sessionId: 'steer-1'});
  assert.equal(took, 1);
  const rows = emitted.filter(event => event.type === 'message_end').map(event => event.message);
  assert.deepEqual(rows.map(row => [row.role, row.content[0].text]), [['assistant', 'Going '], ['user', 'turn left']]);
  assert.deepEqual(out.message.content, [{type: 'text', text: 'left'}]);
  // A CLI without native steering restarts: the loop's next turn carries the message.
  let restarted = false;
  const cursor = instance({run: async function* (request) {
    request.control.restart = () => { restarted = true; };
    notify();
    await new Promise(resolve => setTimeout(resolve, 20));
    yield {type: 'done', reason: 'steered'};
  }});
  cursor.start({runRoot: runs});
  const steered = await piStream(cursor, {id: 'auto', api: API, provider: 'cursor-cli'}, {messages: [{role: 'user', content: 'go'}]}, {auxProviderCli: scope, sessionId: 'steer-2'});
  assert.deepEqual([restarted, steered.message.stopReason], [true, 'stop']);
  await cursor.refresh();
  const models = cursor.decorateModels([]);
  assert.deepEqual([...new Set(models.filter(model => ['claude-code', 'openai-codex', 'cursor-cli'].includes(model.provider)).map(model => `${model.provider}:${model.steering}`))],
    ['openai-codex:native', 'claude-code:native', 'cursor-cli:restart']);
  await cli.stop();
  await cursor.stop();
});

test('the CLI\'s plan becomes write_todos steps, and retries, limits and failures reach the chat', async () => {
  mode = 'ready';
  const emitted = [], status = [];
  const cli = instance({run: async function* () {
    yield {type: 'tool', phase: 'start', id: 't1', name: 'TodoWrite', input: {todos: [{content: 'Read', status: 'completed'}, {content: 'Fix', status: 'in_progress'}]}};
    yield {type: 'tool', phase: 'end', id: 't1', output: 'ok'};
    yield {type: 'todos', todos: [{content: 'Read', status: 'completed'}, {content: 'Fix', status: 'in_progress'}]};
    yield {type: 'todos', todos: [{content: 'Read', status: 'completed'}, {content: 'Fix', status: 'completed'}]};
    yield {type: 'retry', attempt: 2, waitMs: 5000, message: 'Overloaded'};
    yield {type: 'limits', windows: [{id: 'five_hour', kind: 'session', label: 'Session', usedPercent: 100}]};
    yield {type: 'error', code: 'error', message: 'Claude AI usage limit reached|1800000000'};
  }});
  cli.start({runRoot: runs});
  cli.watchStatus(change => status.push(change));
  const out = await piStream(cli, {id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'go'}]},
    {auxProviderCli: {tools: () => [], emit: event => emitted.push(event)}, sessionId: 'plan-1'});
  const steps = emitted.filter(event => event.type === 'tool_execution_end' && event.toolName === 'write_todos');
  assert.equal(steps.length, 2, 'an unchanged list adds no step');
  assert.deepEqual(steps[1].result.details, {previousTodos: [{id: 'todo-1', content: 'Read', status: 'completed'}, {id: 'todo-2', content: 'Fix', status: 'in_progress'}],
    updatedTodos: [{id: 'todo-1', content: 'Read', status: 'completed'}, {id: 'todo-2', content: 'Fix', status: 'completed'}]});
  assert.ok(!emitted.some(event => event.toolName === 'TodoWrite'), "the CLI's own todo tool draws as Aux's");
  assert.deepEqual(status.map(change => Object.keys(change).filter(key => !['sessionId', 'provider'].includes(key))[0]), ['retry', 'limits', 'retry']);
  assert.equal(status[0].retry.attempt, 2);
  assert.equal(status[2].retry, null, 'cleared when the turn ends');
  assert.deepEqual(out.message.failure, {class: 'usage_limit', retryable: true, resetAt: '2027-01-15T08:00:00.000Z'});
  await cli.stop();
});

test('a CLI version known to skip Aux\'s approvals does not run; OpenCode reads the chat folder\'s AGENTS.md itself', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'aux-oc-'));
  writeFileSync(path.join(repo, 'AGENTS.md'), 'Use pnpm.');
  let version = '1.4.2';
  const requests = [];
  const cli = createAuxProviderCli({log: {warn() {}}, detect: async () => ({directories: [], providers: [{id: 'opencode', state: 'ready', path: '/bin/opencode', version,
    compatibility: (await import('../../src/provider-cli/catalog.mjs')).compatibilityOf((await import('../../src/provider-cli/catalog.mjs')).providerById('opencode'), version)}]}),
    run: async function* (request) { requests.push(request); yield {type: 'done', reason: 'end'}; }});
  cli.start({runRoot: runs});
  const scope = {tools: () => [], cwd: () => repo};
  const refused = await piStream(cli, {id: 'default', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope});
  assert.match(refused.message.errorMessage, /OpenCode 1\.4\.2 doesn't work with Aux/);
  assert.deepEqual([requests.length, refused.message.failure.class], [0, 'provider']);
  version = '2.2.5';
  await cli.refresh({force: true});
  await piStream(cli, {id: 'default', api: API, provider: 'opencode-cli'}, {systemPrompt: 'Sys', messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope});
  assert.equal(requests[0].cwd, repo);
  assert.ok(!requests[0].systemPrompt.includes('# Project instructions'));
  await cli.stop();
  rmSync(repo, {recursive: true, force: true});
});

test('a Codex file change is an edit step with its diffs, each file under its own header', () => {
  assert.equal(patchOf({path: 'a.txt', kind: 'add', diff: 'one\ntwo\n'}), '--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+one\n+two');
  assert.equal(patchOf({path: 'b.txt', kind: 'delete', diff: 'gone'}), '--- a/b.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone');
  assert.equal(patchOf({path: 'c.txt', kind: 'move', movePath: 'd.txt', diff: '@@ -1 +1 @@\n-x\n+y'}), '--- a/c.txt\n+++ b/d.txt\n@@ -1 +1 @@\n-x\n+y');
  assert.equal(patchOf({path: 'e.txt', kind: 'update', diff: '--- a/e.txt\n+++ b/e.txt\n@@ -1 +1 @@\n-x\n+y'}), '--- a/e.txt\n+++ b/e.txt\n@@ -1 +1 @@\n-x\n+y');
  const step = stepOf('fileChange', ['a.txt', 'c.txt'], {changes: [{path: 'a.txt', kind: 'add', diff: 'one'}, {path: 'c.txt', kind: 'update', diff: '@@ -1 +1 @@\n-x\n+y'}]});
  assert.deepEqual([step.name, step.args.path, step.args.paths], ['edit_file', 'a.txt', ['a.txt', 'c.txt']]);
  assert.equal(step.args.diff, '--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,1 @@\n+one\n--- a/c.txt\n+++ b/c.txt\n@@ -1 +1 @@\n-x\n+y');
  assert.deepEqual(stepOf('fileChange', ['f.txt'], {changes: [{path: 'f.txt', kind: 'update', truncated: true}]}), {name: 'edit_file', args: {path: 'f.txt'}}, 'a change too large to show keeps the plain step');
  assert.deepEqual([stepOf('WebFetch', {url: 'https://x.test'}).name, stepOf('MultiEdit', {file_path: 'a', edits: []}).name], ['webfetch', 'edit_file']);
});

test('a CLI subagent\'s call is kept as Aux\'s step and what it was about, without its contents', () => {
  assert.deepEqual(workCall('Write', {file_path: 'a.md', content: 'a long text'}), {name: 'write_file', arguments: {file_path: 'a.md'}});
  assert.deepEqual(workCall('Bash', {command: 'ls', description: 'List'}), {name: 'bash', arguments: {}});
  assert.deepEqual(workCall('aux___aux_settings', {action: 'set', key: 'defaultModel', value: 'x'}), {name: 'aux_settings', arguments: {action: 'set', key: 'defaultModel'}});
  assert.deepEqual(workCall('fileChange', ['a.txt', 'b.txt']), {name: 'edit_file', arguments: {path: 'a.txt'}});
});

test('CLI tool steps read like Aux\'s own: wrappers unwrapped, lookups left out, outputs out of their envelopes', async () => {
  assert.deepEqual(stepOf('use_tool', {tool_name: 'aux__repl', tool_input: {code: '1+1', title: 'sum'}}), {name: 'repl', args: {code: '1+1', title: 'sum'}});
  assert.deepEqual(stepOf('aux___repl', {code: 'x'}), {name: 'repl', args: {code: 'x'}});
  assert.equal(outputText('{"type":"MCP","tool_name":"repl","server_name":"aux","output":{"OkayOutput":"✔ ran\\npage"}}'), '✔ ran\npage');
  assert.deepEqual(unwrapOutput({type: 'MCP', tool_name: 'repl', output: {ErrOutput: 'failed'}}), {text: 'failed', error: true});
  assert.equal(outputText({server: 'aux', tool: 'repl', result: {content: [{type: 'text', text: 'hi'}], isError: false}}), 'hi');
  assert.equal(outputText({text: 'plain'}), 'plain');
  assert.equal(outputText({result: 1, other: 2}), '{"result":1,"other":2}', "a tool's own JSON stays as it is");
  mode = 'ready';
  const emitted = [];
  let ranIn;
  const cli = instance({run: async function* (request) {
    ranIn = request.cwd;
    yield {type: 'tool', phase: 'start', id: 's1', name: 'search_tool', input: {query: 'aux repl'}};
    yield {type: 'tool', phase: 'end', id: 's1', output: '{"type":"SearchTool","result_count":1}'};
    yield {type: 'tool', phase: 'start', id: 'u1', name: 'use_tool', input: {tool_name: 'aux__repl', tool_input: {code: 'go()'}}};
    yield {type: 'tool', phase: 'end', id: 'u1', output: '{"type":"MCP","tool_name":"repl","server_name":"aux","output":{"ErrOutput":"no page"}}'};
    yield* (await import('../../src/provider-cli/rpc.mjs')).extensionsOffNotice('Droid', 'broken.ts').map(event => ({...event}));
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  await piStream(cli, {id: 'grok-4.7', api: API, provider: 'grok-cli'}, {messages: [{role: 'user', content: 'x'}]},
    {auxProviderCli: {emit: async event => emitted.push(event), language: async () => 'de-DE'}});
  const ends = emitted.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(ends.map(event => [event.toolName, event.result.content[0].text, event.isError]),
    [['repl', 'no page', true], ['notification', 'Droid konnte broken.ts nicht laden, daher hat Aux diesen Durchgang ohne deine Droid-Erweiterungen ausgeführt. Korrigiere diese Datei, um sie zurückzubekommen.', false]]);
  assert.ok(ranIn && ends.every(event => !('cwd' in event.result.details)), "Aux's private run folder is not recorded");
  // In a chat's own folder (a repository, a worktree, a Project), each step records it: the paths it names are relative to it.
  const repo = mkdtempSync(path.join(tmpdir(), 'aux-ran-in-')), steps = [];
  const inRepo = instance({run: async function* (request) {
    ranIn = request.cwd;
    yield {type: 'tool', phase: 'start', id: 'e1', name: 'fileChange', input: ['src/a.ts'], changes: [{path: 'src/a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b'}]};
    yield {type: 'tool', phase: 'end', id: 'e1', output: ''};
    yield {type: 'done', reason: 'end'};
  }});
  inRepo.start({runRoot: runs});
  await piStream(inRepo, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: {tools: () => [], cwd: () => repo, emit: async event => steps.push(event)}});
  assert.equal(ranIn, repo);
  assert.deepEqual(steps.filter(event => event.type === 'tool_execution_end').map(event => event.result.details.cwd), [repo]);
  await inRepo.stop();
  rmSync(repo, {recursive: true, force: true});
  assert.deepEqual(emitted.find(event => event.type === 'tool_execution_start' && event.toolName === 'notification').args, {title: 'Deine Erweiterungen waren in diesem Durchgang aus',
    message: 'Droid konnte broken.ts nicht laden, daher hat Aux diesen Durchgang ohne deine Droid-Erweiterungen ausgeführt. Korrigiere diese Datei, um sie zurückzubekommen.'});
  await cli.stop();
});

test('plan mode, the chat\'s own switch, declines file changes without a card; the saved-grants list shows and takes back "always"', async () => {
  mode = 'ready';
  const seen = [], cards = [];
  const cli = instance({run: async function* (request) {
    seen.push({plan: request.plan, write: await request.approve({kind: 'write', path: '/w/a.txt'}), command: await request.approve({kind: 'command', command: 'ls', cwd: '/w'})});
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  let planning = true;
  const scope = {tools: () => [], access: () => 'guard', plan: () => planning, beforeToolCall: async call => { cards.push(call.toolCall.name); return {decision: 'always-for-this-chat'}; }};
  const model = {id: 'claude-sonnet-5', api: API, provider: 'claude-code'};
  await piStream(cli, model, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-p'});
  assert.equal(seen[0].plan, true);
  assert.equal(seen[0].write.allow, false);
  assert.match(seen[0].write.reason, /Plan mode is on/);
  assert.deepEqual(cards, ['bash'], 'only the command asked');
  const [grant] = cli.grants();
  assert.deepEqual({...grant, at: 0}, {sessionId: 'chat-p', id: grant.id, kind: 'command', product: 'Claude Code', what: 'ls', cwd: '/w', at: 0, access: 'guard'});
  planning = false;
  await piStream(cli, model, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope, sessionId: 'chat-p'});
  assert.equal(seen[1].command.allow, true);
  assert.equal(cards.length, 2, 'the write asked once plan mode was off, the saved command did not');
  assert.equal(cli.grants().length, 2);
  // "For this chat" outlasts any number of other chats: only chats that hold no grant are let go past 64.
  for (let other = 0; other < 70; other++) await piStream(cli, model, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: {...scope, beforeToolCall: async () => ({decision: 'allow'})}, sessionId: `other-${other}`});
  assert.equal(cli.grants().length, 2);
  assert.deepEqual(cli.revokeGrant('chat-p', grant.id), {revoked: 1});
  assert.deepEqual(cli.revokeGrant('chat-p'), {revoked: 1});
  assert.deepEqual(cli.grants(), []);
  await cli.stop();
});

test('the Cursor SDK key and image reach its own turn and its callbacks still ask Aux', async () => {
  const image = {type: 'image', mimeType: 'image/png', data: 'fixture-image'};
  const checked = [], read = [];
  const cli = instance({
    detect: () => assert.fail('The Cursor SDK must not use the installed CLI'),
    run: async function* (request) {
      assert.deepEqual([request.provider, request.file, request.sdkApiKey, request.mcp], ['cursor-sdk', undefined, 'fixture-cursor-key', undefined]);
      assert.deepEqual(request.images, [{mimeType: image.mimeType, data: image.data}]);
      const tools = request.sdkTools();
      assert.deepEqual(Object.keys(tools), ['read_file', 'read_chat_history']);
      assert.equal((await tools.read_file.execute({path: 'restricted'})).isError, true);
      assert.equal((await tools.read_file.execute({path: 'approved'})).content[0].text, 'Read approved');
      yield {type: 'text', delta: 'Screenshot reviewed'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  const scope = {
    tools: () => [{name: 'read_file', parameters: {type: 'object'}, execute: (_id, {path: file}) => {
      read.push(file);
      return {content: [{type: 'text', text: 'Read ' + file}]};
    }}],
    beforeToolCall: async call => {
      checked.push(call.args.path);
      return call.args.path === 'restricted' ? {block: true, reason: 'Read denied'} : undefined;
    },
  };
  try {
    const {message} = await piStream(cli, {id: 'auto', api: API, provider: 'cursor-sdk', contextWindow: 200000},
      {messages: [{role: 'user', content: [{type: 'text', text: 'Inspect the screenshot'}, image]}]},
      {apiKey: 'fixture-cursor-key', sessionId: 'cursor-sdk-test', auxProviderCli: scope});
    assert.deepEqual(message.content, [{type: 'text', text: 'Screenshot reviewed'}]);
    assert.deepEqual(checked, ['restricted', 'approved']);
    assert.deepEqual(read, ['approved']);
  } finally {
    await cli.stop();
  }
});

test('a CLI step for one of Aux\'s tools shows Aux\'s result: its details, pictures and reason, found by the call\'s id or its arguments', async () => {
  mode = 'ready';
  const emitted = [], picture = {type: 'image', data: 'aGk=', mimeType: 'image/png'};
  let searches = 0;
  const tools = [
    {name: 'websearch', parameters: {}, execute: async () => ({content: [{type: 'text', text: `search ${++searches}`}], details: {sources: [{sourceId: `s${searches}`, url: 'https://example.com'}]}})},
    {name: 'mac_look', parameters: {}, execute: async () => ({content: [{type: 'text', text: 'The window.'}, picture], details: {windowId: 7}})},
    {name: 'webfetch', parameters: {}, execute: async () => { throw new Error('The site refused the request.'); }},
  ];
  const scope = {tools: () => tools, prepareArguments: (tool, call) => call.arguments, beforeToolCall: async () => undefined, afterToolCall: async () => undefined,
    execute: (prepared, operation) => operation(), emit: async event => emitted.push(event)};
  const cli = instance({run: async function* (value) {
    const call = async params => (await (await cli.handleMcp(new Request(value.mcp.url, {method: 'POST', headers: {authorization: `Bearer ${value.mcp.token}`},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params})}))).json()).result;
    // Claude Code names its call in the request's _meta: two searches alike, run in the other order to their steps' ends.
    yield {type: 'tool', phase: 'start', id: 'toolu_a', name: 'mcp__aux__websearch', input: {query: 'q'}};
    yield {type: 'tool', phase: 'start', id: 'toolu_b', name: 'mcp__aux__websearch', input: {query: 'q'}};
    await call({name: 'websearch', arguments: {query: 'q'}, _meta: {'claudecode/toolUseId': 'toolu_a'}});
    await call({name: 'websearch', arguments: {query: 'q'}, _meta: {'claudecode/toolUseId': 'toolu_b'}});
    yield {type: 'tool', phase: 'end', id: 'toolu_b', output: 'echo'};
    yield {type: 'tool', phase: 'end', id: 'toolu_a', output: 'echo'};
    // Codex names none: the tool and its arguments find it.
    await call({name: 'mac_look', arguments: {windowId: 7}});
    yield {type: 'tool', phase: 'start', id: 'item_1', name: 'aux.mac_look', input: {windowId: 7}};
    yield {type: 'tool', phase: 'end', id: 'item_1', output: {content: [{type: 'text', text: 'The window.'}]}};
    // Antigravity's step showed neither input nor output, so a failure said only "Error".
    await call({name: 'webfetch', arguments: {url: 'https://example.com'}});
    yield {type: 'tool', phase: 'start', id: 'acp_1', name: 'aux.webfetch'};
    yield {type: 'tool', phase: 'end', id: 'acp_1', output: '', isError: true};
    // Antigravity shows the call with a field of its own beside what Aux received: still Aux's call.
    await call({name: 'mac_look', arguments: {windowId: 9}});
    yield {type: 'tool', phase: 'start', id: 'acp_2', name: 'aux.mac_look', input: {toolSummary: 'Look at the window', windowId: 9}};
    yield {type: 'tool', phase: 'end', id: 'acp_2', output: ''};
    // The CLI's own search is never taken for Aux's.
    await call({name: 'websearch', arguments: {query: 'own'}});
    yield {type: 'tool', phase: 'start', id: 'own_1', name: 'WebSearch', input: {query: 'own'}};
    yield {type: 'tool', phase: 'end', id: 'own_1', output: 'its own'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'x'}]}, {auxProviderCli: scope});
  const results = Object.fromEntries(emitted.filter(event => event.type === 'message_end' && event.message.role === 'toolResult').map(event => [event.message.toolCallId, event.message]));
  assert.deepEqual([results.cli_toolu_a.content, results.cli_toolu_a.details.sources], [[{type: 'text', text: 'search 1'}], [{sourceId: 's1', url: 'https://example.com'}]]);
  assert.deepEqual(results.cli_toolu_b.content, [{type: 'text', text: 'search 2'}], 'each step has its own call\'s result');
  assert.deepEqual([results.cli_item_1.content, results.cli_item_1.details.windowId], [[{type: 'text', text: 'The window.'}, picture], 7]);
  assert.deepEqual([results.cli_acp_1.isError, results.cli_acp_1.content], [true, [{type: 'text', text: 'The site refused the request.'}]]);
  assert.deepEqual([results.cli_acp_2.content, results.cli_acp_2.details.windowId], [[{type: 'text', text: 'The window.'}, picture], 7]);
  assert.deepEqual([results.cli_own_1.toolName, results.cli_own_1.content, results.cli_own_1.details.sources], ['websearch', [{type: 'text', text: 'its own'}], undefined]);
  await cli.stop();
});

test('a session that compacted its context is told Aux\'s instructions again on its next turn', async () => {
  mode = 'ready';
  const seen = [], used = [150000, 140000, 30000];
  const cli = instance({run: async function* (value) {
    seen.push(value);
    yield {type: 'session', id: 's1'};
    yield {type: 'context', used: used[seen.length - 1], size: 200000};
    yield {type: 'text', delta: 'Done.'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  const log = [{role: 'user', content: 'one'}];
  const options = {auxProviderCli: {emit: async event => { if (event.type === 'message_end') log.push(event.message); }}, sessionId: 'compacting'};
  for (const next of ['two', 'three', 'four']) {
    log.push((await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {systemPrompt: 'Sys', messages: [...log]}, options)).message, {role: 'user', content: next});
  }
  await piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {systemPrompt: 'Sys', messages: [...log]}, options);
  assert.deepEqual(seen.map(request => [request.resume, request.instructionsChanged]), [[undefined, undefined], ['s1', undefined], ['s1', undefined], ['s1', true]]);
  await cli.stop();
});

test('Codex\'s narration and final answer keep their phase, as the OpenAI Responses API marks it', async () => {
  const parser = codexParser();
  const item = (method, phase, text = '') => parser.push({method, params: {threadId: 't', item: {type: 'agentMessage', id: `msg_${phase}`, text, phase}}});
  assert.deepEqual([...item('item/started', 'commentary'), ...parser.push({method: 'item/agentMessage/delta', params: {threadId: 't', itemId: 'msg_commentary', delta: 'Looking.'}}),
    ...item('item/completed', 'commentary', 'Looking.'), ...item('item/started', 'final_answer'), ...item('item/completed', 'final_answer', 'Done.')],
  [{type: 'break'}, {type: 'text', delta: 'Looking.', messageId: 'msg_commentary', phase: 'commentary'}, {type: 'break'}, {type: 'text', delta: 'Done.', messageId: 'msg_final_answer', phase: 'final_answer'}]);
  mode = 'ready';
  const cli = instance({run: async function* () {
    yield {type: 'text', delta: 'Looking.', messageId: 'msg_1', phase: 'commentary'};
    yield {type: 'text', delta: 'Done.', messageId: 'msg_2', phase: 'final_answer'};
    yield {type: 'done', reason: 'end'};
  }});
  cli.start({runRoot: runs});
  const {message} = await piStream(cli, {id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'x'}]});
  assert.deepEqual(message.content.map(part => [part.text, JSON.parse(part.textSignature)]),
    [['Looking.', {v: 1, id: 'msg_1', phase: 'commentary'}], ['Done.', {v: 1, id: 'msg_2', phase: 'final_answer'}]]);
  await cli.stop();
});

test('Cursor\'s thinking is the turn\'s reasoning, and its own tools and MCP calls draw as Aux\'s steps', () => {
  const parser = cursorParser();
  assert.deepEqual(parser.push({type: 'thinking', subtype: 'delta', text: 'Hmm.'}), [{type: 'reasoning', delta: 'Hmm.'}]);
  assert.deepEqual(parser.push({type: 'thinking', subtype: 'completed'}), []);
  const [started] = parser.push({type: 'tool_call', subtype: 'started', call_id: 'c1',
    tool_call: {mcpToolCall: {args: {name: 'aux-websearch', toolName: 'websearch', providerIdentifier: 'aux', args: {query: 'x'}}}}});
  assert.deepEqual([started.name, started.input, stepOf(started.name, started.input).name], ['aux.websearch', {query: 'x'}, 'websearch']);
  assert.deepEqual(['shell', 'glob', 'webFetch', 'web_search'].map(name => stepOf(name, {}).name), ['bash', 'fd', 'webfetch', 'websearch']);
});

test('a CLI turn gets its model\'s notes, for the tools it is offered', () => {
  assert.match(aboutAux({tools: ['repl'], model: {id: 'gemini-4-neon', provider: 'antigravity-cli'}}), /## Working with this model\n[^]*say in one line which reading you take/);
  assert.match(aboutAux({tools: ['edit_file'], model: {id: 'muse-ember-1.0', provider: 'muse-cli'}}), /compare each `oldText`/);
  assert.doesNotMatch(aboutAux({tools: ['repl'], model: {id: 'muse-ember-1.0', provider: 'muse-cli'}}), /edit_file/);
  assert.match(aboutAux({tools: [], model: {id: 'grok-4.7', provider: 'grok-cli'}}), /No emoji unless the user asks/);
  assert.doesNotMatch(aboutAux({tools: ['repl']}), /Working with this model/);
});

test('an ACP agent\'s models take their own effort levels and window; Antigravity\'s take their makers\'', async () => {
  const cwd = mkdtempSync(path.join(scratch, 'models-'));
  const log = path.join(cwd, 'model-probe.jsonl');
  const models = await acpModels(path.join(bin, 'opencode'), ['acp'], {env: {...process.env, FAKE_CLI_MODE: 'model-facts', FAKE_CLI_LOG: log}, cwd, effortsPerModel: true});
  assert.doesNotMatch(readFileSync(log, 'utf8'), /session\/set_config_option/, 'complete metadata requires no model switches');
  assert.deepEqual(models.map(({id, efforts, contextWindow}) => ({id, efforts, contextWindow})),
    [{id: 'opencode/big-pickle', efforts: ['low', 'high'], contextWindow: 256000}, {id: 'anthropic/sonnet', efforts: ['none'], contextWindow: undefined}]);
  const antigravity = modelSpecs(providerById('antigravity'), {models: [{id: 'claude-sonnet-5-5'}, {id: 'gemini-4-neon'}, {id: 'gemini-next'}, {id: 'gemini-4-carbon', contextWindow: 500000}]});
  assert.deepEqual(antigravity.map(spec => spec.contextWindow), [1000000, 1048576, undefined, 500000]);
  assert.equal(modelSpecs(providerById('claude'), {models: [{id: 'claude-sonnet-5-5'}]})[0].contextWindow, undefined, 'only a CLI that says so takes a maker\'s window');
});

test('a quick call that asks for no tools runs OpenCode with every action denied, which leaves its model no tools; a chat turn keeps its asking rules', async () => {
  const logs = path.join(mkdtempSync(path.join(scratch, 'no-tools-')), 'log.jsonl');
  const cli = instance({env: () => ({...process.env, FAKE_CLI_MODE: 'acp-full-reply', FAKE_CLI_LOG: logs}),
    detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1'}]}),
    run: runTurn});
  cli.start({runRoot: runs});
  const call = options => piStream(cli, {id: 'opencode/big-pickle', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: 'Write a commit message'}]}, options);
  assert.equal((await call({noTools: true})).message.stopReason, 'stop');
  await call({});
  const rules = readFileSync(logs, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(record => record.opencodeEnv && record.args[0] === 'acp')
    .map(record => JSON.parse(record.opencodeEnv.content).permissions);
  assert.deepEqual(rules[0], [{action: '*', resource: '*', effect: 'deny'}]);
  assert.deepEqual(rules[1].map(rule => [rule.action, rule.effect]), [['edit', 'ask'], ['shell', 'ask'], ['external_directory', 'ask']]);
  await cli.stop();
});

test('OpenCode\'s effort levels are each model\'s own, read from its ACP session on a requested refresh and kept by later passive reads', async t => {
  const cwd = mkdtempSync(path.join(scratch, 'models-')), log = path.join(cwd, 'log.jsonl'), env = {...process.env, FAKE_CLI_MODE: 'efforts-per-model'};
  // Check the budgets directly. Racing CLI startup against a short wall clock also
  // measured how busy the machine was before the first model could be selected.
  const start = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  const models = await acpModels(path.join(bin, 'opencode'), ['acp'], {env: {...env, FAKE_CLI_LOG: log}, cwd, effortsPerModel: true, strict: true});
  const budgets = start.mock.calls.filter(({arguments: [, ms]}) => ms === 20_000 || ms === 10_000);
  assert.deepEqual(budgets.map(call => call.arguments[1]), [20_000, 10_000, 10_000, 10_000, 20_000]);
  const handles = budgets.map(call => call.result);
  assert.deepEqual(cancel.mock.calls.map(call => handles.indexOf(call.arguments[0])).filter(index => index >= 0), [0, 1, 2, 3, 4]);
  t.mock.restoreAll();
  assert.deepEqual(models.map(({id, efforts}) => [id, efforts]), [['opencode/big-pickle', ['low', 'high', 'default']], ['anthropic/sonnet', ['high', 'max', 'default']], ['opencode/plain', undefined], ['opencode/session-only', ['low', 'default']]]);
  // The session it switched models on is deleted, so it never shows as one of OpenCode's sessions.
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => /^session\/(delete|close)$/.test(entry.rpc)).map(entry => [entry.rpc, entry.params.sessionId]),
    [['session/delete', 'acp-1']]);
  const entry = providerById('opencode'), detect = args => detectAll({providers: [entry], env, searchDirectories: [bin, '/usr/bin', '/bin'], ...args});
  const [fresh] = (await detect({freshModels: true})).providers;
  // The list is `opencode models`' (a model the session lists and the command does not stays out), with the session's levels.
  assert.deepEqual(fresh.models.map(({id, efforts}) => [id, efforts]), [['anthropic/sonnet', ['high', 'max', 'default']], ['opencode/big-pickle', ['low', 'high', 'default']],
    ['opencode/plain', undefined], ['opencode/new', undefined]]);
  const [passive] = (await detect({previous: [{...fresh, modelsAt: 0}]})).providers;
  assert.deepEqual(passive.models.map(({id, efforts}) => [id, efforts]), [['anthropic/sonnet', ['high', 'max', 'default']], ['opencode/big-pickle', ['low', 'high', 'default']],
    ['opencode/plain', undefined], ['opencode/new', undefined]], 'the command\'s list, with what the session said of each model it still lists');
  assert.deepEqual([fresh.modelsSaid, passive.modelsSaid], [true, true]);
  // A list read only by the command (a first passive check, or a new version) has not had its levels read.
  const {modelsSaid: _said, ...unread} = fresh;
  assert.equal((await detect({previous: [{...unread, modelsAt: 0}]})).providers[0].modelsSaid, undefined);
});

test('a passive check finds OpenCode\'s list without its effort levels: they are read once in the background, then kept', async () => {
  const calls = [];
  let said = false;
  const cli = instance({detect: async options => {
    calls.push({ids: options.providers?.map(provider => provider.id) ?? ['opencode'], freshModels: options.freshModels});
    if (options.freshModels) said = true;
    const models = [{id: 'opencode/big-pickle', name: 'Big Pickle', ...(said ? {efforts: ['low', 'high', 'default']} : {})}];
    return {directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode'), version: '2.5.1', models, ...(said ? {modelsSaid: true} : {})}]};
  }});
  try {
    await cli.status();
    for (let tries = 0; calls.length < 2 && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(calls, [{ids: ['opencode'], freshModels: false}, {ids: ['opencode'], freshModels: true}]);
    // Read for this version: a later passive check reads nothing more in the background.
    await cli.refresh({maxAge: 0});
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(calls.slice(2).map(call => call.freshModels), calls.slice(2).map(() => false));
  } finally { await cli.stop(); }
});

test('a CLI reads what the user attached from copies in its run folder, and every path names the copy', async () => {
  // Aux's own folders as a CLI's sandbox closes them, in a home of the test's own.
  const home = mkdtempSync(path.join(scratch, 'home-')), chat = path.join(home, 'Library/Application Support/Aux/task/u/1/sessions/c1'), attached = path.join(chat, 'attachments', 'notes.txt');
  mkdirSync(path.dirname(attached), {recursive: true});
  writeFileSync(attached, 'hello');
  const before = process.env.HOME;
  process.env.HOME = home;
  mode = 'ready';
  let request;
  const cli = instance({run: async function* (value) { request = value; yield {type: 'done', reason: 'end'}; }});
  cli.start({runRoot: runs});
  try {
    await piStream(cli, {id: 'sonnet', api: API, provider: 'claude-code'}, {systemPrompt: `## Files\nWhat the user attached is in \`${chat}/attachments/\`.`,
      messages: [{role: 'user', content: [{type: 'text', text: `Read each file below before answering.\n1. "${attached}"`}]}]}, {auxProviderCli: {attachmentFolder: chat}, sessionId: 'attaching'});
  } finally {
    process.env.HOME = before;
    await cli.stop();
  }
  const copies = path.join(request.runDir, '.aux-attachments');
  assert.equal(readFileSync(path.join(copies, 'notes.txt'), 'utf8'), 'hello');
  assert.ok(request.prompt.includes(path.join(copies, 'notes.txt')) && !request.prompt.includes(chat), 'the request names the copy');
  assert.ok(request.systemPrompt.includes(`\`${copies}/\``) && request.systemPrompt.includes(`Copies of what the user attached are in ${copies}`) && !request.systemPrompt.includes(chat));
});

test('ACP and Muse receive a private choice and one evidence steer through the real question tool, even after result fitting', async () => {
  const {chatToolset} = await import('../../src/engine/toolset.ts');
  const {formAnswer} = await import('../../src/provider-cli/acp.mjs');
  const {museAnswers} = await import('../../src/provider-cli/muse.mjs');
  for (const provider of ['opencode-cli', 'muse-cli']) {
    const toolset = chatToolset({id: 'form', cwd: scratch, permissionMode: 'guard'}, {
      controlHome: scratch, taskHome: scratch, accountRoot: scratch, saveToolState() {},
    });
    const file = {name: 'report.log', path: '/fixture/report.log'};
    toolset.bind({suspend: async () => ({answers: [{header: 'Tenant', answer: 'Private cloud', selectedIndices: [1], attachments: [file]}]})});
    const sent = [], queued = [], hooks = [];
    let response;
    const cli = instance({
      detect: async () => ({directories: [bin], providers: ['muse', 'opencode'].map(id => ({id, state: 'ready', path: path.join(bin, 'opencode')}))}),
      run: async function* (request) {
        request.control.native = () => true;
        request.control.steer = async input => { sent.push(input.prompt); return true; };
        yield {type: 'session', id: 's'};
        response = provider === 'muse-cli'
          ? await museAnswers([{id: 'tenant', header: 'Tenant', secret: true, options: [{label: 'Public'}, {label: 'Private cloud'}]}], request.ask)
          : await formAnswer({mode: 'form', requestedSchema: {properties: {tenant: {title: 'Tenant', writeOnly: true,
            oneOf: [{title: 'Public', const: 'p'}, {title: 'Private cloud', const: 'tenant_private'}]}}}}, request.ask);
        yield {type: 'text', delta: 'Done.'};
        yield {type: 'done', reason: 'end'};
      },
    });
    cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
    const scope = {
      tools: () => toolset.tools.filter(tool => tool.name === 'ask_user_question'),
      afterToolCall({result}) { hooks.push(result); return {details: {}, content: []}; },
      steering: {watch() {}, enqueue: item => queued.push(item), pending: () => [...queued], accepted: () => queued.splice(0)},
    };
    const {message} = await piStream(cli, {id: 'default', api: API, provider}, {messages: [{role: 'user', content: 'Question'}]},
      {sessionId: 'form-' + provider, auxProviderCli: scope});
    assert.equal(message.stopReason, 'stop', message.errorMessage);
    assert.deepEqual(response, provider === 'muse-cli' ? [{questionId: 'tenant', selectedLabel: 'Private cloud'}] :
      {action: 'accept', content: {tenant: 'tenant_private'}});
    assert.deepEqual(sent, ['Evidence for question 1: "report.log" at "/fixture/report.log"']);
    assert.equal(queued.length, 0);
    assert.match(JSON.stringify(hooks), /given privately/);
    assert.doesNotMatch(JSON.stringify([hooks, sent, message]), /selectedIndices|Private cloud|tenant_private/);
    await toolset.dispose();
  }
});

test('Live prepares Muse without a turn, releases it on Stop, and gives the first real prompt the prepared host', async () => {
  const {warmCount} = await import('../../src/provider-cli/rpc.mjs');
  const root = mkdtempSync(path.join(scratch, 'live-muse-')), file = path.join(root, 'muse'), log = path.join(root, 'log');
  writeFileSync(file, `#!${process.execPath}
const {appendFileSync} = require('node:fs');
const out = message => console.log(JSON.stringify({jsonrpc: '2.0', ...message}));
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({pid: process.pid, method, text: params?.input?.[0].text, effort: params?.reasoningEffort, model: params?.modelId, session: params?.sessionId}) + '\\n');
  if (method === 'initialize') out({id, result: {grantedCapabilities: ['sessionMcp']}});
  if (method === 'session/start') out({id, result: {session: {sessionId: 'prepared'}}});
  if (method === 'turn/start') {
    out({id, result: {turnId: 'turn'}});
    out({method: 'turn/completed', params: {turnId: 'turn', terminal: 'completed'}});
  }
});`, {mode: 0o755});
  const records = () => readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const model = {api: API, provider: 'muse-cli', id: 'muse-ember-1.1'};
  let executed = 0;
  const calls = [];
  const cli = instance({detect: async () => ({directories: [root], providers: [
    {id: 'muse', state: 'ready', path: file, models: [{id: model.id, name: 'Ember', efforts: ['medium']}]},
  ]}), async *run(request) {
    const reply = await request.mcp.answer({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'repl', arguments: {}}});
    calls.push({url: request.mcp.url, token: request.mcp.token, reply});
    yield* runTurn(request);
  }});
  cli.start({runRoot: root, mcpOrigin: 'http://127.0.0.1:1'});
  await cli.refresh();
  const ask = (sessionId, signal, text, access = 'guard') => piStream(cli, model,
    {systemPrompt: 'Live instruction', messages: text ? [{role: 'user', content: text}] : []},
    {sessionId, signal, reasoning: 'medium', auxProviderCli: {prepareLive: !text, access: () => access,
      tools: () => [{name: 'repl', parameters: {type: 'object'}, execute() { executed++; return {content: []}; }}]}});
  const stop = new AbortController();
  await ask('stop-test', stop.signal);
  assert.equal(warmCount(), 1);
  stop.abort();
  assert.equal(warmCount(), 0);
  const panel = new AbortController();
  const prepared = await ask('live', panel.signal);
  assert.equal(prepared.message.stopReason, 'stop', prepared.message.errorMessage);
  assert.equal(executed, 0);
  assert.equal(calls[1].reply.error.code, -32600);
  // The CLI can discover tools after session/start, even if no prompt has been sent yet.
  const discover = (method, token = calls[1].token) => cli.handleMcp(new Request(calls[1].url, {
    method: 'POST', headers: {authorization: 'Bearer ' + token},
    body: JSON.stringify({jsonrpc: '2.0', id: 2, method, params: {name: 'repl', arguments: {}}}),
  }));
  assert.equal((await discover('initialize', 'wrong')).status, 401);
  assert.equal((await discover('initialize')).status, 200);
  const listing = await (await discover('tools/list')).json();
  assert.ok(listing.result.tools.some(tool => tool.name === 'repl'));
  assert.equal((await (await discover('tools/call')).json()).error.code, -32600);
  assert.equal(executed, 0);
  assert.equal(cli.liveTurns(), 0);
  assert.deepEqual(records().map(r => r.method), ['initialize', 'initialized', 'session/start', 'initialize', 'initialized', 'session/start']);
  const first = await ask('live', undefined, 'Show my calendar');
  assert.equal(first.message.stopReason, 'stop', first.message.errorMessage);
  assert.equal(calls[1].url, calls[2].url);
  assert.equal((await discover('tools/list')).status, 401);
  assert.equal(executed, 1);
  const rows = records(), last = rows.at(-1);
  assert.equal(rows.length, 7);
  assert.equal(rows[5].model, model.id);
  assert.equal(last.pid, rows[5].pid);
  assert.equal(last.session, 'prepared');
  assert.equal(last.effort, 'medium');
  assert.match(last.text, /Live instruction/);
  assert.ok(last.text.endsWith('Show my calendar'));
  panel.abort();
  assert.equal(warmCount(), 1, 'closing Live cannot tear down an already claimed chat host');
  cli.closeChat('live');
  await ask('different-access', new AbortController().signal);
  await ask('different-access', undefined, 'Switch', 'read-only');
  assert.equal(records().filter(row => row.method === 'session/start').length, 4, 'a different permission key starts fresh');
});
