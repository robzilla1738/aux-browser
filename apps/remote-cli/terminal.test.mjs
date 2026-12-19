// The terminal client against a fake daemon: what it sends for each key, what it draws, and how it
// reaches the daemon.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {createTheme, PLAIN_THEME, stripAnsi, textWidth, wrapSpans} from './terminal/ansi.mjs';
import {runApp} from './terminal/app.mjs';
import {createComposer} from './terminal/composer.mjs';
import {fakeDaemon, fakeInput, settle, virtualTerminal} from './terminal/fixtures.mjs';
import {createKeyReader} from './terminal/keys.mjs';
import {codeCommand, parseCode, parseContinue} from './terminal/launch.mjs';
import {localTransport} from './terminal/local.mjs';
import {renderMarkdown} from './terminal/markdown.mjs';
import {runPlain} from './terminal/plain.mjs';
import {entriesOf, renderEntry} from './terminal/transcript.mjs';
import {parse} from './aux.mjs';

const cwd = '/Users/me/app', at = Date.parse('2026-12-09T12:00:00Z');
const user = (text, timestamp = at) => ({role: 'user', content: [{type: 'text', text}], timestamp});
const reply = (content, timestamp = at + 1) => ({role: 'assistant', content, timestamp, stopReason: 'stop'});
const result = (toolCallId, text = 'ok', extra = {}) => ({role: 'toolResult', toolCallId, content: [{type: 'text', text}], timestamp: at + 2, ...extra});
const chat = {id: 'c1', title: 'Fix the redirect', cwd, model: {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high'}, permissionMode: 'guard'};

const open = new Set();
// Every client a test opened leaves when it ends, as a person would: Ctrl-C until it is gone.
test.afterEach(async () => {
  for (const {input, done} of open) {
    for (let tries = 0; tries < 3 && !(await Promise.race([done.then(() => true), settle(20).then(() => false)])); tries++) input.type('\x03');
  }
  open.clear();
});

/** The client on a fake daemon in a virtual terminal. */
async function client({session = {}, rows = [], answers, settings, columns = 80} = {}) {
  const daemon = fakeDaemon({session: {...chat, ...session}, rows, answers, settings,
    models: [{provider: 'claude-code', id: 'opus', name: 'Claude Opus', availableThinkingLevels: ['low', 'high']}, {provider: 'claude-code', id: 'sonnet', name: 'Claude Sonnet'}]});
  const output = virtualTerminal({columns, rows: 30}), input = fakeInput();
  const done = runApp({transport: daemon.transport, chatId: chat.id, input, output, theme: createTheme({depth: 'truecolor', background: '#1c1c1e'})});
  open.add({input, done});
  await settle(60);
  const type = async text => { input.type(text); await settle(60); };
  return {daemon, output, input, done, type, calls: name => daemon.calls.filter(([path]) => path === name).map(([, value]) => value)};
}

test('keys: arrows, ⇧Tab, Alt-Enter, a bracketed paste and a sequence cut between reads', () => {
  const keys = createKeyReader();
  assert.deepEqual(keys.feed('\x1b[A\x1b[Z\x1b\r').map(({name, shift, meta}) => [name, shift, meta]), [['up', false, false], ['tab', true, false], ['enter', false, true]]);
  assert.deepEqual(keys.feed('\x1b[200~two\r\nlines\x1b[201~').map(({name, text}) => [name, text]), [['paste', 'two\nlines']]);
  assert.deepEqual(keys.feed('\x1b['), []);
  assert.deepEqual(keys.feed('B').map(({name}) => name), ['down']);
  assert.deepEqual(keys.feed('\x03').map(({name, ctrl}) => [name, ctrl]), [['c', true]]);
});

test('composer: history at the edges, the @ and / under the cursor, and wrapping', () => {
  const composer = createComposer(['first', 'second']);
  composer.key({name: 'up'});
  assert.equal(composer.text, 'second');
  composer.key({name: 'up'});
  composer.key({name: 'down'});
  composer.key({name: 'down'});
  assert.equal(composer.text, '');
  composer.insert('look at @src/ma');
  assert.deepEqual(composer.token(), {kind: 'file', query: 'src/ma', start: 8, end: 15});
  composer.set('/com');
  assert.equal(composer.token().kind, 'command');
  composer.set('x'.repeat(30));
  assert.deepEqual(composer.layout(14, 2).rows.length, 3);
});

test('transcript: steps fold to a line, an edit shows its diff, a failure its reason, a sub-agent its steps', () => {
  const theme = PLAIN_THEME;
  const messages = [user('go'), reply([
    {type: 'toolCall', id: 'e', name: 'edit_file', arguments: {path: `${cwd}/a.ts`, edits: [{oldText: 'one\ntwo', newText: 'one\n2'}]}},
    {type: 'toolCall', id: 'b', name: 'bash', arguments: {title: 'Run tests', command: 'pnpm test'}},
    {type: 'toolCall', id: 's', name: 'subagent', arguments: {action: 'spawn', description: 'Check the routes'}},
  ]), result('e'), result('b', 'Tests failed: 2', {isError: true}), result('s', 'All routes fine', {details: {cliAgent: {work: [{name: 'read_file', arguments: {path: `${cwd}/r.ts`}}]}}})];
  const entries = entriesOf(messages);
  const lines = renderEntry(entries[1], {width: 60, theme, cwd}).map(stripAnsi);
  assert.ok(lines.includes('  ▸ Edited a.ts +1 −1'), lines.join('\n'));
  assert.ok(lines.some(line => /− two\s*$/.test(line)) && lines.some(line => /\+ 2\s*$/.test(line)), 'the diff');
  assert.ok(lines.includes('  ✕ Ran Run tests') && lines.includes('    Tests failed: 2'), 'the failure and why');
  assert.ok(lines.includes('    ├ Read r.ts') && lines.includes('    └ All routes fine'), 'the sub-agent tree');
  assert.ok(renderEntry(entries[1], {width: 60, theme, cwd, expanded: true}).length > lines.length - 2, 'open, everything');
});

test('markdown wraps at the width with a hanging indent, and never past it', () => {
  const theme = createTheme({depth: '256', ground: 'light'});
  const lines = renderMarkdown('- a long item that has to wrap onto a second line here\n\n```js\nconst a = 1;\n```', 30, theme, {indent: '  '});
  assert.ok(lines.every(line => textWidth(line) <= 30), lines.map(stripAnsi).join('\n'));
  assert.equal(stripAnsi(lines[1]).slice(0, 4), '    ');
  assert.deepEqual(wrapSpans([['abc def', 'bold']], 5, PLAIN_THEME), ['abc', 'def']);
  // A bold line stands as a heading; with no wash to carry, code and diffs end where their text does.
  assert.deepEqual(renderMarkdown('Fixed.\n**What changed**\n- one', 40, PLAIN_THEME), ['Fixed.', '', 'What changed', '', '• one']);
  assert.ok(renderMarkdown('```diff\n+ a\n\n```', 40, PLAIN_THEME).every(line => line === line.trimEnd()));
});

test('Enter sends a prompt; while Aux works, Enter queues by default and Tab steers', async () => {
  const {daemon, output, type, done, input} = await client({rows: [user('first'), reply([{type: 'text', text: 'Hello there.'}])]});
  assert.match(output.text(), /Hello there\./);
  await type('fix it\r');
  assert.deepEqual(daemon.commands.map(command => [command.type, command.message.content]), [['prompt', 'fix it']]);
  assert.match(output.text(), /› fix it/);
  await type('also this\r');
  await type('and now\t');
  assert.deepEqual(daemon.commands.slice(1).map(command => command.type), ['queue', 'steer']);
  input.type('\x03\x03');
  await done;
});

test('the Follow-up setting makes Enter steer', async () => {
  const {daemon, type} = await client({session: {status: 'running'}, settings: {followUpBehavior: 'steer'}});
  await type('now\r');
  assert.equal(daemon.commands[0].type, 'steer');
});

test('an approval is answered with one key, and Esc declines', async () => {
  const waiting = {id: 's1', kind: 'approval', toolCallId: 't1', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'rm -rf build'}}, canGrant: true}};
  const {output, type, calls, daemon} = await client({session: {status: 'suspended', suspension: waiting}});
  const screen = output.text();
  assert.match(screen, /Allow Aux to do this action\?/);
  assert.match(screen, /rm -rf build/);
  assert.match(screen, /3 Allow, and do not ask again for this action/);
  assert.match(screen, /Run command/);
  await type('3');
  assert.deepEqual(calls('sessions.resolveSuspension'), [{sessionId: 'c1', toolCallId: 't1', suspensionId: 's1', response: {verdict: 'allow', always: true}}]);
  daemon.update({status: 'suspended', suspension: {...waiting, id: 's2'}});
  await settle(60);
  await type('\x1b');
  await settle(60);
  assert.deepEqual(calls('sessions.resolveSuspension')[1].response, {verdict: 'deny', always: false});
});

test('a question takes a number, or a written answer', async () => {
  const question = {id: 'q', kind: 'ask-user-question', toolCallId: 't', request: {questions: [{header: 'Framework', question: 'Which one?', options: [{label: 'Vitest'}, {label: 'Jest'}]}]}};
  const {type, calls, daemon} = await client({session: {status: 'suspended', suspension: question}});
  await type('2');
  assert.deepEqual(calls('sessions.resolveSuspension')[0].response, {answers: [{header: 'Framework', answer: 'Jest'}]});
  daemon.update({status: 'suspended', suspension: {...question, id: 'q2'}});
  await settle(60);
  await type('Mocha\r');
  assert.deepEqual(calls('sessions.resolveSuspension')[1].response, {answers: [{header: 'Framework', answer: 'Mocha'}]});
});

test('Ctrl-C stops the turn and a second Ctrl-C leaves; the chat stays in Aux', async () => {
  const {type, calls, done, output} = await client({session: {status: 'running'}});
  await type('\x03');
  assert.equal(calls('sessions.interrupt').length, 1);
  await type('\x03');
  assert.equal(await done, 'c1');
  assert.match(output.text(), /The chat stays in Aux: aux:\/\/chat\/c1/);
});

test('⇧Tab turns plan mode on; Ctrl-T picks a model and its thinking', async () => {
  const {type, calls, output} = await client();
  await type('\x1b[Z');
  assert.deepEqual(calls('models.providerCliSetPlan'), [{sessionId: 'c1', on: true}]);
  assert.match(output.text(), /Auto · Plan/);
  await type('\x14');
  assert.match(output.text(), /Model {2}type to filter/);
  await type('\x1b[D');
  await type('\r');
  assert.deepEqual(calls('sessions.update').at(-1).model, {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'low', fastMode: false});
});

test('/commit commits every change through the code card’s procedure; @ completes a file', async () => {
  const {type, calls, output} = await client({answers: {
    'code.commitPreview': {files: [{path: 'a.ts', status: 'M'}], revision: 'f'.repeat(64)},
    'code.gitAction': {commit: 'abcdef1234567'},
    'code.searchFiles': {files: [{path: 'src/main.ts'}]},
  }});
  await type('/commit Fix the loop\r');
  await settle(60);
  const action = calls('code.gitAction')[0];
  assert.deepEqual({...action, commandId: typeof action.commandId}, {sessionId: 'c1', action: 'commit', scope: {all: true}, revision: 'f'.repeat(64), message: 'Fix the loop', commandId: 'string'});
  assert.match(output.text(), /Committed abcdef1 \(1 file\)\./);
  await type('see @ma');
  await settle(100);
  assert.match(output.text(), /@src\/main\.ts/);
  await type('\t');
  await type(' now\r');
  assert.equal(calls('code.searchFiles')[0].query, 'ma');
});

test('a resize prints the chat again at the new width', async () => {
  const {output} = await client({rows: [user('a'), reply([{type: 'text', text: 'word '.repeat(40).trim()}])], columns: 100});
  output.resize(50, 30);
  await settle(120);
  const lines = output.text().split('\n');
  assert.ok(lines.every(line => textWidth(line) <= 50), lines.join('\n'));
  assert.equal(lines.filter(line => /Fix the redirect/.test(line)).length, 1, 'printed once');
});

test('plain mode: each piped line is a message, finished replies print whole, and it ends when Aux is done', async () => {
  const daemon = fakeDaemon({session: chat, rows: [user('old'), reply([{type: 'text', text: 'Old reply.'}])]});
  const input = new PassThrough(), written = [];
  const done = runPlain({transport: daemon.transport, chatId: 'c1', input, output: {write: text => written.push(text)}, interactive: false});
  await settle(60);
  input.end('run the tests\n');
  await settle(60);
  assert.equal(daemon.commands[0].message.content, 'run the tests');
  daemon.emit({type: 'message_end', message: reply([{type: 'text', text: 'All **12** pass.'}], at + 9)});
  daemon.emit({type: 'agent_end'});
  assert.equal(await done, 'c1');
  const text = written.join('');
  assert.match(text, /Old reply\./);
  assert.match(text, /All 12 pass\./);
  assert.ok(!/\x1b/.test(text), 'no escapes');
  assert.match(text, /^Aux: /, 'the chat’s line before its transcript');
});

test('the local route: the handed-over session on every call, renewed once when the daemon refuses it', async () => {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push([request.url, request.headers.authorization, body]);
    const ok = request.headers.authorization === 'AuxDaemonSessionToken second';
    response.writeHead(ok ? 200 : 401, {'content-type': 'application/json'});
    response.end(JSON.stringify(ok ? {result: {data: {title: 'yes'}}} : {error: {message: 'Unauthorized'}}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, handed = [];
  const line = token => JSON.stringify({token, port, accountId: 3, expiresInSeconds: 3600, profileId: 'work-group'});
  const channel = {first: async () => line('first'), renew: async () => (handed.push('renew'), line('second')), close() {}};
  const transport = await localTransport(channel);
  assert.deepEqual(await transport.query('sessions.get', {sessionId: 'c1'}), {title: 'yes'});
  assert.deepEqual(handed, ['renew']);
  assert.deepEqual(seen.map(([, auth]) => auth), ['AuxDaemonSessionToken first', 'AuxDaemonSessionToken second']);
  assert.match(decodeURIComponent(seen[0][0]), /^\/trpc\/sessions\.get\?input=\{"accountId":3,"sessionId":"c1"\}$/);
  // The chat opens in the data group the native `aux` chose, unless the call names its own.
  await transport.mutate('cli.code', {folder: '/tmp'});
  await transport.mutate('cli.open', {chatId: 'c1', profileId: 'main-group'});
  assert.deepEqual(seen.slice(2).map(([, , body]) => JSON.parse(body)), [{accountId: 3, profileId: 'work-group', folder: '/tmp'}, {accountId: 3, profileId: 'main-group', chatId: 'c1'}]);
  transport.close();
  server.close();
});

test('a terminal Aux started holds no session: Aux makes its calls, and its chat shows in Aux', async () => {
  const asked = [];
  const channel = {first: async () => '{"ok":true,"calls":true}', close() {},
    call: async (path, input) => (asked.push([path, input]), JSON.stringify({ok: true, result: {chatId: 'c9', title: 'Fix the build', link: 'aux://chat/c9'}}))};
  const transport = await localTransport(channel), out = [];
  assert.equal(transport.where, 'aux');
  assert.throws(() => transport.socket('/agents/chat/c9', {}), {code: 'IN_AUX'});
  assert.equal(await codeCommand(transport, {words: ['fix the build'], here: true, cwd: '/w'}, {out: line => out.push(line)}), 0);
  assert.deepEqual(asked, [['cli.code', {folder: '/w', prompt: 'fix the build', here: true}]]);
  assert.match(out.join('\n'), /^Opened in Aux: Fix the build {2}aux:\/\/chat\/c9\nThis terminal is one Aux started/);
});

test('the native hand-over: main.mjs reads its session on descriptor 3 and asks for a new one there when it is refused', async () => {
  const calls = [];
  const server = http.createServer((request, response) => {
    // Parallel port discovery can probe this listener. Only this RPC belongs to the hand-over.
    if (request.method !== 'GET' || request.url.split('?')[0] !== '/trpc/cli.sessions') {
      response.writeHead(404).end();
      return;
    }
    calls.push(request.headers.authorization);
    const ok = request.headers.authorization === 'AuxDaemonSessionToken renewed';
    response.writeHead(ok ? 200 : 401, {'content-type': 'application/json'});
    response.end(JSON.stringify(ok ? {result: {data: {sessions: [{tool: 'codex', title: 'Fix the build'}]}}} : {error: {message: 'Unauthorized'}}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const line = token => `${JSON.stringify({token, port: server.address().port, accountId: 1, expiresInSeconds: 3600})}\n`;
  const child = spawn(process.execPath, [new URL('./terminal/main.mjs', import.meta.url).pathname, 'sessions', 'codex', '--all'], {stdio: ['ignore', 'pipe', 'pipe', 'pipe']});
  const channel = child.stdio[3], asked = [];
  channel.write(line('stale'));
  channel.on('data', chunk => { asked.push(String(chunk).trim()); channel.write(line('renewed')); });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  server.close();
  assert.equal(code, 0);
  assert.deepEqual(asked, ['{"renew":true}']);
  assert.deepEqual(calls, ['AuxDaemonSessionToken stale', 'AuxDaemonSessionToken renewed']);
  assert.deepEqual(JSON.parse(out), {sessions: [{tool: 'codex', title: 'Fix the build'}]});
});

test('aux code, aux continue: the words read as the folder, the tool and the session', () => {
  assert.deepEqual(parseCode(['~/x', 'fix', 'it'], '/w'), {folder: `${process.env.HOME}/x`, prompt: 'fix it'});
  assert.deepEqual(parseCode(['fix the tests'], '/w'), {folder: '/w', prompt: 'fix the tests'});
  assert.deepEqual(parseCode(['.'], '/w'), {folder: '/w', prompt: undefined});
  assert.deepEqual(parseContinue(['claude-code', 'redirect', 'loop']), {tool: 'claude', target: 'redirect loop'});
  assert.deepEqual(parseContinue(['01J9ZK']), {tool: undefined, target: '01J9ZK'});
  assert.deepEqual(parse(['continue', 'codex', '--pick', '--here', '--folder', '/a']), {command: 'continue', words: ['codex'], options: {pick: true, here: true, folder: '/a'}});
});
