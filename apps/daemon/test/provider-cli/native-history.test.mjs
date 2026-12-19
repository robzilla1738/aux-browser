// Rewind, edit and fork inside a coding CLI's own session (native-history.mjs), against a fake turn runner.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {detectAll} from '../../src/provider-cli/index.mjs';
import {nativeRewind, recordFailure, recordTurn, savedTurns} from '../../src/provider-cli/native-history.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-native-history-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
const bin = path.join(scratch, 'bin'), runs = path.join(scratch, 'runs');
for (const directory of [bin, runs]) mkdirSync(directory);
for (const name of ['codex', 'claude', 'opencode', 'gemini']) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${name} "$@"\n`);
  chmodSync(path.join(bin, name), 0o755);
}
class TestStream {
  events = [];
  #resolve;
  #result = new Promise(resolve => { this.#resolve = resolve; });
  push(event) { this.events.push(event); if (event.type === 'done') this.#resolve(event.message); if (event.type === 'error') this.#resolve(event.error); }
  end() {}
  result() { return this.#result; }
}

let clock = 1000;
const user = text => ({role: 'user', content: text, timestamp: ++clock});
const reply = provider => ({role: 'assistant', content: [{type: 'text', text: 'ok'}], timestamp: ++clock, ...provider ? {provider} : {}});

test('the newest turn whose history stands, and what each CLI needs to go back to it', () => {
  const [u1, a1, u2, a2, u3] = [user('1'), reply(), user('2'), reply(), user('3')];
  let turns = recordTurn([], {messages: [u1], sent: 2, native: 'm1'});
  turns = recordTurn(turns, {messages: [u1, a1, u2], sent: 4, native: 'm2'});
  assert.deepEqual(nativeRewind(turns, [u1, a1, u2, a2, u3], 'resume-at'), {turns, sent: 4}, 'nothing cut: the session continues');
  const edited = [u1, a1, user('2, edited')];
  assert.deepEqual(nativeRewind(turns, edited, 'resume-at'), {turns: turns.slice(0, 1), sent: 2, at: 'm1', before: 'm2'});
  assert.deepEqual(nativeRewind(turns, edited, 'revert'), {turns: turns.slice(0, 1), sent: 2, at: 'm1', before: 'm2'});
  assert.equal(nativeRewind(turns, edited, undefined), null, 'a CLI that cannot go back starts afresh');
  assert.equal(nativeRewind(turns, [user('other')], 'resume-at'), null, 'nothing stands');
  assert.equal(nativeRewind([{...turns[0], native: undefined}, turns[1]], edited, 'resume-at'), null, 'no mark to resume at');
  // The rows a turn made must still be its own: a reply of its that another provider's replaced is not resumed past.
  const codex = [user('1'), reply('openai-codex'), user('2')], kept = recordTurn([], {messages: codex.slice(0, 1), sent: 2, native: 'm1'});
  assert.deepEqual(nativeRewind(kept, codex, 'revert', 'openai-codex'), {turns: kept, sent: 2});
  assert.equal(nativeRewind(kept, [codex[0], reply('claude-code'), codex[2]], 'revert', 'openai-codex'), null, 'its reply is gone: nothing stands');
});

test('a kept session remembers every turn, however long the chat', () => {
  const messages = [user('0')];
  let turns = [];
  for (let index = 0; index < 250; index++) {
    turns = recordTurn(turns, {messages, sent: messages.length + 1, native: `m${index}`});
    messages.push(reply(), user(String(index + 1)));
  }
  assert.equal(turns.length, 250);
  assert.deepEqual(savedTurns(JSON.parse(JSON.stringify(turns))), turns, 'all of them are read back');
  // Rewound to the second message: the CLI goes back to the first turn, 249 turns on.
  assert.deepEqual(nativeRewind(turns, [messages[0], messages[1], user('1, edited')], 'resume-at'), {turns: turns.slice(0, 1), sent: 2, at: 'm0', before: 'm1'});
  assert.equal(recordFailure(turns, 'resume-at').length, 251);
});

test('a rewound, edited or forked CLI chat moves the CLI\'s own session; an ACP agent starts afresh with the handoff', async () => {
  const requests = [];
  let sessionCount = 0;
  const cli = createAuxProviderCli({log: {warn() {}},
    detect: args => detectAll({...args, searchDirectories: [bin, '/usr/bin', '/bin'], statusTimeoutMs: 15000, versionTimeoutMs: 15000}),
    env: () => ({...process.env, FAKE_CLI_MODE: 'ready'}),
    run: async function* (request) {
      requests.push(request);
      yield {type: 'session', id: request.resume && !request.fork ? request.resume : `s${++sessionCount}`};
      yield {type: 'native', id: `mark-${requests.length}`};
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    }});
  cli.start({runRoot: runs});
  const turn = (provider, sessionId, messages, forkedFrom) => cli.stream({id: 'default', api: API, provider}, {messages}, {sessionId,
    auxProviderCli: {tools: () => [], emit() {}, ...(forkedFrom ? {forkedFrom: () => forkedFrom} : {})}}, () => new TestStream()).result();
  const last = () => requests.at(-1);

  for (const [provider, by] of [['claude-code', 'at'], ['openai-codex', 'before']]) {
    requests.length = 0;
    const [u1, a1, u2, a2] = [user('first'), reply(provider), user('second'), reply(provider)];
    await turn(provider, `${provider}-chat`, [u1]);
    await turn(provider, `${provider}-chat`, [u1, a1, u2]);
    assert.deepEqual([requests[0].resume, last().resume, last().prompt, last().fork, last().rewind], [undefined, `s${sessionCount}`, 'second', undefined, undefined]);
    const session = last().resume;
    // Rewound to the second message and sent again: the CLI goes back to the first turn.
    await turn(provider, `${provider}-chat`, [u1, a1, user('second, again')]);
    assert.deepEqual([last().resume, last().prompt, last().rewind?.[by]], [session, 'second, again', by === 'at' ? 'mark-1' : 'mark-2']);
    // A fork of the chat from its first reply forks the CLI session there, in a session of its own.
    const forked = user('forked');
    await turn(provider, `${provider}-fork`, [u1, a1, forked], `${provider}-chat`);
    assert.deepEqual([last().resume, last().fork, last().prompt, last().rewind?.[by]], [session, true, 'forked', by === 'at' ? 'mark-1' : 'mark-3']);
    await turn(provider, `${provider}-fork`, [u1, a1, forked, a2, user('next')], `${provider}-chat`);
    assert.deepEqual([last().fork, last().prompt], [undefined, 'next'], 'the fork goes on in its own session');
    assert.notEqual(last().resume, session);
  }

  requests.length = 0;
  const [u1, a1] = [user('first'), reply('gemini-cli')];
  await turn('gemini-cli', 'acp-chat', [u1]);
  await turn('gemini-cli', 'acp-chat', [u1, a1, user('second')]);
  assert.equal(last().resume, `s${sessionCount}`);
  await turn('gemini-cli', 'acp-chat', [user('first, edited')]);
  assert.deepEqual([last().resume, last().rewind], [undefined, undefined], 'an ACP agent with no way back starts afresh');
  await turn('gemini-cli', 'acp-fork', [u1, a1, user('forked')], 'acp-chat');
  assert.equal(last().resume, undefined, 'and forks with the handoff');
  assert.match(last().prompt, /^Conversation so far:[^]*Reply to the latest message:\n\nforked$/);
  await cli.stop();
});

test('OpenCode, Droid and Pi go back to the kept turn\'s mark, Grok Build before the dropped turn\'s; a fork knows its source', async () => {
  const requests = [];
  let sessionCount = 0;
  const cli = createAuxProviderCli({log: {warn() {}},
    detect: async () => ({directories: [bin], providers: ['opencode', 'grok', 'droid', 'pi'].map(id => ({id, state: 'ready', path: path.join(bin, id)}))}),
    run: async function* (request) {
      requests.push(request);
      yield {type: 'session', id: request.resume && !request.fork ? request.resume : `n${++sessionCount}`};
      yield {type: 'native', id: `mark-${requests.length}`};
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    }});
  cli.start({runRoot: runs});
  await cli.refresh();
  const turn = (provider, sessionId, messages, forkedFrom) => cli.stream({id: 'default', api: API, provider}, {messages}, {sessionId,
    auxProviderCli: {tools: () => [], emit() {}, ...(forkedFrom ? {forkedFrom: () => forkedFrom} : {})}}, () => new TestStream()).result();
  const last = () => requests.at(-1);
  for (const [provider, by] of [['opencode-cli', 'at'], ['droid-cli', 'at'], ['pi-cli', 'at'], ['grok-cli', 'before']]) {
    requests.length = 0;
    const [u1, a1, u2] = [user('first'), reply(provider), user('second')];
    await turn(provider, `${provider}-native`, [u1]);
    await turn(provider, `${provider}-native`, [u1, a1, u2]);
    const session = last().resume;
    await turn(provider, `${provider}-native`, [u1, a1, user('second, again')]);
    assert.deepEqual([last().resume, last().fork, last().rewind?.[by]], [session, undefined, by === 'at' ? 'mark-1' : 'mark-2'], provider);
    await turn(provider, `${provider}-native-fork`, [u1, a1, user('forked')], `${provider}-native`);
    assert.deepEqual([last().resume, last().fork, last().rewind?.[by], path.basename(path.dirname(last().forkFrom.runDir))],
      [session, true, by === 'at' ? 'mark-1' : 'mark-3', path.basename(runs)], provider);
    assert.notEqual(last().forkFrom.runDir, last().runDir, 'the source is the other chat\'s run folder');
  }
  await cli.stop();
});

test('a turn that did not end well keeps the session it continued, and the next one goes back to the last good turn', () => {
  const [u1, a1, u2, partial, u3] = [user('1'), reply('claude-code'), user('2'), {...reply('claude-code'), stopReason: 'aborted'}, user('3')];
  const good = recordTurn([], {messages: [u1], sent: 2, native: 'm1'});
  const chat = [u1, a1, u2, partial, u3];
  // Claude Code resumes at the last good turn's mark; the failed turn's own mark is not where it goes.
  const claude = recordFailure(good, 'resume-at', {native: 'partial-mark'});
  assert.deepEqual(claude, [...good, {failed: true}]);
  assert.deepEqual(nativeRewind(claude, chat, 'resume-at', 'claude-code'), {turns: good, sent: 2, at: 'm1'});
  // Codex reverts before the failed turn, or before the turn it was itself going back past when it started none.
  assert.deepEqual(nativeRewind(recordFailure(good, 'revert', {native: 'turn-2'}), chat, 'revert', 'claude-code'), {turns: good, sent: 2, at: 'm1', before: 'turn-2'});
  assert.deepEqual(recordFailure(good, 'revert', {before: 'turn-9'}).at(-1), {failed: true, native: 'turn-9'});
  assert.equal(recordFailure(good, 'revert', {}), good, 'a Codex turn that started nothing leaves nothing to cut');
  assert.equal(recordFailure([], 'resume-at', {}).length, 0, 'nothing to go back to');
  // The mark is saved and read back as data, and only as the last record.
  assert.deepEqual(savedTurns(JSON.parse(JSON.stringify(claude))), claude);
  assert.equal(savedTurns([{failed: true}, ...good]), undefined);
});

/** The real drivers against the fake Codex and Claude Code: a turn, a turn stopped mid-way, then the next. The transcript
 * holds what the engine would: each turn's step rows, then its reply (the stopped one's as far as it got). */
test('Stop, then send: Claude Code resumes at its last good turn and Codex reverts the stopped turn on its warm process', async () => {
  const log = path.join(scratch, 'stop-then-send.log');
  const cli = createAuxProviderCli({log: {warn() {}},
    detect: args => detectAll({...args, searchDirectories: [bin, '/usr/bin', '/bin'], statusTimeoutMs: 15000, versionTimeoutMs: 15000}),
    env: () => ({...process.env, FAKE_CLI_MODE: 'ready', FAKE_CLI_LOG: log})});
  cli.start({runRoot: runs});
  await cli.refresh();
  const entries = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    for (const provider of ['openai-codex', 'claude-code']) {
      writeFileSync(log, '');
      const transcript = [];
      const turn = async (text, signal) => {
        transcript.push(user(text));
        const rows = [], stream = cli.stream({id: 'default', api: API, provider}, {messages: [...transcript]}, {sessionId: `${provider}-stopped`, signal,
          auxProviderCli: {tools: () => [], emit: event => { if (event.type === 'message_end') rows.push(event.message); }}}, () => new TestStream());
        return {stream, done: stream.result().then(message => (transcript.push(...rows, {...message, timestamp: ++clock}), message))};
      };
      assert.equal((await (await turn('first')).done).stopReason, 'stop', provider);
      const controller = new AbortController(), held = await turn('read notes.txt [hold]', controller.signal);
      while (!held.stream.events.some(event => event.type === 'text_delta')) await new Promise(resolve => setTimeout(resolve, 20));
      controller.abort();
      assert.equal((await held.done).stopReason, 'aborted', provider);
      await (await turn('then this')).done;
      const delta = /^Since your last reply in this chat:\n\n\[\d+\] User: read notes\.txt \[hold\]\n\n\[\d+\] Assistant: Looking\n\nReply to the latest message:\n\nthen this$/;
      if (provider === 'openai-codex') {
        const rpcs = entries().filter(entry => entry.rpc);
        // The model list read at detection starts an app-server of its own; a turn's asks for the experimental API.
        assert.equal(rpcs.filter(entry => entry.rpc === 'initialize' && entry.params.capabilities?.experimentalApi).length, 1, 'one app-server: the Stop kept it warm');
        assert.deepEqual(rpcs.filter(entry => entry.rpc === 'thread/revert').map(entry => entry.params), [{threadId: 'thr_1', beforeTurnId: 'turn_2'}], 'the stopped turn is cut from the thread');
        assert.match(rpcs.filter(entry => entry.rpc === 'turn/start').at(-1).params.input[0].text, delta, 'and the thread is told what it missed');
      } else {
        const launches = entries().filter(entry => entry.args), args = launches.at(-1).args, [first] = entries().filter(entry => entry.reply);
        assert.deepEqual([launches.length, args[args.indexOf('--resume') + 1], args[args.indexOf('--resume-session-at') + 1]], [2, 'session-1', first.reply],
          'Turn 2 reused the warm process; after Stop, Turn 3 resumed at the first turn\'s reply, not the stopped turn\'s');
        assert.match(entries().filter(entry => entry.prompt).at(-1).prompt, delta);
      }
    }
  } finally {
    await cli.stop();
  }
});

test('deleting a chat removes every CLI\'s session of it and its run folder; at start, sessions of chats that are gone go', async () => {
  const sessionsFile = path.join(scratch, 'state', 'forget-sessions.json');
  const make = () => createAuxProviderCli({log: {warn() {}},
    detect: async () => ({directories: [bin], providers: ['codex', 'claude', 'opencode'].map(id => ({id, state: 'ready', path: path.join(bin, id)}))}),
    run: async function* (request) { yield {type: 'session', id: `s-${path.basename(request.runDir)}`}; yield {type: 'text', delta: 'ok'}; yield {type: 'done', reason: 'end'}; }});
  const first = make();
  first.start({runRoot: runs, sessionsFile});
  await first.refresh();
  const run = (provider, chat) => first.stream({id: 'default', api: API, provider}, {messages: [user('hi')]}, {sessionId: chat, auxProviderCli: {tools: () => [], emit() {}}},
    () => new TestStream()).result();
  for (const [provider, chat] of [['openai-codex', 'kept'], ['claude-code', 'deleted'], ['opencode-cli', 'deleted'], ['openai-codex', 'gone-while-closed']]) await run(provider, chat);
  const saved = () => { try { return Object.keys(JSON.parse(readFileSync(sessionsFile, 'utf8'))); } catch { return []; } };
  // The turns' saves land off their path.
  while (saved().length < 4) await new Promise(resolve => setTimeout(resolve, 10));
  const folders = () => readdirSync(runs).filter(name => /^[0-9a-f]{32}$/.test(name));
  assert.equal(saved().length, 4);
  const before = folders();
  await first.forgetChats(['deleted']);
  assert.equal(saved().length, 2, 'both CLIs\' sessions of the deleted chat');
  assert.equal(folders().length, before.length - 2, 'and their run folders');
  await first.stop();
  const second = make();
  second.start({runRoot: runs, sessionsFile});
  await second.keepChats(['kept', 'another-chat']);
  assert.equal(saved().length, 1, 'only the chat that still exists keeps its session');
  await second.stop();
  assert.equal(statSync(sessionsFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(sessionsFile)).filter(name => name.endsWith('.tmp')), [], 'every write was renamed into place');
});

test('a chat\'s run folder stays while the chat does, its session cleared or not; at start the folders of chats that are gone go', async () => {
  const root = mkdtempSync(path.join(scratch, 'runs-kept-')), sessionsFile = path.join(scratch, 'state', 'kept-sessions.json');
  // A private CLI's first turn builds in its folder, then hits a usage limit: its session is cleared.
  const make = () => createAuxProviderCli({log: {warn() {}},
    detect: async () => ({directories: [bin], providers: [{id: 'opencode', state: 'ready', path: path.join(bin, 'opencode')}]}),
    run: async function* (request) { writeFileSync(path.join(request.cwd, 'index.html'), '<h1>site</h1>'); yield {type: 'prompted'}; yield {type: 'error', code: 'error', message: 'Usage limit reached'}; }});
  const first = make();
  first.start({runRoot: root, sessionsFile});
  await first.refresh();
  await first.stream({id: 'default', api: API, provider: 'opencode-cli'}, {messages: [user('Make a site')]}, {sessionId: 'site', auxProviderCli: {tools: () => [], emit() {}}}, () => new TestStream()).result();
  const [folder] = readdirSync(root).map(name => path.join(root, name)), left = path.join(root, 'f'.repeat(32));
  mkdirSync(left);
  await first.stop();
  const built = () => readdirSync(folder).includes('index.html');
  const second = make();
  second.start({runRoot: root, sessionsFile});
  await second.keepChats(['site']);
  assert.deepEqual([built(), readdirSync(root).includes(path.basename(left))], [true, false], 'the chat\'s work stays; a folder no chat names goes');
  await second.stop();
  const third = make();
  third.start({runRoot: root, sessionsFile});
  await third.keepChats([]);
  assert.deepEqual(readdirSync(root), [], 'and the chat\'s goes with it');
  await third.stop();
});

test('a CLI that cannot go back counts a stopped request it was given as seen; Codex that reverted and then started nothing cuts no further', async () => {
  const requests = [];
  let script = [];
  const cli = createAuxProviderCli({log: {warn() {}},
    detect: async () => ({directories: [bin], providers: ['codex', 'gemini'].map(id => ({id, state: 'ready', path: path.join(bin, id)}))}),
    run: async function* (request) {
      requests.push(request);
      for (const event of (script.shift() ?? []).flatMap(entry => typeof entry === 'function' ? entry(request) : [entry])) yield event;
    }});
  cli.start({runRoot: runs});
  await cli.refresh();
  const turn = (provider, sessionId, messages) => cli.stream({id: 'default', api: API, provider}, {messages}, {sessionId, auxProviderCli: {tools: () => [], emit() {}}},
    () => new TestStream()).result();
  const good = request => [{type: 'session', id: request.resume ?? 's1'}, {type: 'native', id: `mark-${requests.length}`}, {type: 'text', delta: 'ok'}, {type: 'done', reason: 'end'}];
  const stopped = given => [...given ? [{type: 'prompted'}] : [], {type: 'text', delta: 'partial'}, {type: 'error', code: 'exit', message: 'The provider ended unexpectedly.'}];

  // Gemini CLI: the stopped request reached its session, so the next turn sends only the new message. (Its unfinished
  // reply is not replayed: the chat's next request leaves it out.)
  const [u1, a1, u2, u3] = [user('first'), reply('gemini-cli'), user('stopped one'), user('next')];
  script = [[good], stopped(true), [good]];
  await turn('gemini-cli', 'acp-stopped', [u1]);
  await turn('gemini-cli', 'acp-stopped', [u1, a1, u2]);
  await turn('gemini-cli', 'acp-stopped', [u1, a1, u2, u3]);
  assert.deepEqual([requests.at(-1).resume, requests.at(-1).prompt], ['s1', 'next']);
  // One stopped before its request went out is told it.
  script = [[good], stopped(false), [good]];
  await turn('gemini-cli', 'acp-unsent', [u1]);
  await turn('gemini-cli', 'acp-unsent', [u1, a1, u2]);
  await turn('gemini-cli', 'acp-unsent', [u1, a1, u2, u3]);
  assert.match(requests.at(-1).prompt, /^Since your last reply in this chat:\n\n\[3\] User: stopped one\n\nReply to the latest message:\n\nnext$/);

  // Codex reverted the thread for an edit, then failed before it started a turn: the thread is already where the chat is.
  const [c1, b1, c2] = [user('one'), reply('openai-codex'), user('two')];
  script = [[good], [good], [{type: 'reverted'}, {type: 'error', code: 'exit', message: 'The provider ended unexpectedly.'}], [good]];
  await turn('openai-codex', 'codex-reverted', [c1]);
  await turn('openai-codex', 'codex-reverted', [c1, b1, c2]);
  const second = `mark-${requests.length}`, edited = [c1, b1, user('two, edited')];
  await turn('openai-codex', 'codex-reverted', edited);
  assert.equal(requests.at(-1).rewind?.before, second, 'the edit reverts the thread');
  await turn('openai-codex', 'codex-reverted', [...edited, user('again')]);
  assert.deepEqual([requests.at(-1).resume, requests.at(-1).rewind], ['s1', undefined], 'no second revert past a turn the thread no longer has');
  await cli.stop();
});
