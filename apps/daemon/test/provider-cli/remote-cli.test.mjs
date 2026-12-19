// SSH Projects: a CLI chat in an SSH Project runs its CLI on the host. The host here is this
// Mac's `/bin/sh` (ssh/remote-workspace.ts localShell), with a home and login PATH of the test's own, so no sshd is needed.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {childEnvironment, runTurn, terminateAll} from '../../src/provider-cli/index.mjs';
import {admitChildren} from '../../src/provider-cli/process.mjs';
import {HOST_SH_MCP_BRIDGE, forgetHostRuns, hostCodexImage, hostCommand, hostEnvironment, hostPreamble, keepHostRunsIn, missingOnHost} from '../../src/provider-cli/drivers.mjs';
import {retainCodexImage} from '../../src/provider-cli/codex-images.mjs';
import {STDIO_MCP_BRIDGE} from '../../src/provider-cli/mcp-process.mjs';
import {dropWarm, warmCount} from '../../src/provider-cli/rpc.mjs';
import {providerById} from '../../src/provider-cli/catalog.mjs';

const {createRemoteWorkspace, localShell, QUIET_MS} = await import(new URL('../../src/ssh/remote-workspace.ts', import.meta.url).href);
const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));

// The "host": a home whose login profile puts the test's CLIs (and only those) on its PATH, a folder with an awkward name,
// and a folder where its `node` is when a test gives it one.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-remote-cli-')));
const home = path.join(scratch, 'home'), bin = path.join(home, 'bin'), nodeBin = path.join(home, 'node-bin'), folder = path.join(home, `it's a "project" ✓`);
for (const dir of [bin, nodeBin, folder]) mkdirSync(dir, {recursive: true});
for (const name of ['claude', 'gemini', 'grok', 'pi']) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${name} "$@"\n`);
  chmodSync(path.join(bin, name), 0o755);
}
// Only the test's CLIs and the system's tools: no CLI installed on this Mac is ever reached.
writeFileSync(path.join(home, '.profile'), `PATH="${bin}:${nodeBin}:/usr/bin:/bin"; export PATH\n`);
const hostNode = path.join(nodeBin, 'node');
const saved = {HOME: process.env.HOME, SHELL: process.env.SHELL};
Object.assign(process.env, {HOME: home, SHELL: '/bin/sh'});
test.after(() => {
  Object.assign(process.env, saved);
  // The chats' run folders the tests kept on the "host" (this Mac's /tmp).
  try { for (const {dir} of JSON.parse(readFileSync(path.join(scratch, '.aux-host-runs.json'), 'utf8')).runs) rmSync(dir, {recursive: true, force: true}); } catch {}
  rmSync(scratch, {recursive: true, force: true});
});
test.afterEach(async () => { dropWarm(); admitChildren(true); await terminateAll(500); });

const waitFor = async (check, what) => {
  for (let tries = 0; !(await check()); tries++) {
    assert.ok(tries < 200, what);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

/** A remote command line as the host's sh runs it: the script it carries (config.ts `hostLine`). */
const scriptOf = line => Buffer.from(/^exec \/bin\/sh -c 'eval "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"'$/.exec(line)?.[1] ?? '', 'base64').toString('utf8') || line;

/** The host's workspace, its every command line kept (`lines`). From call `breakAt` on, ssh "loses" the connection; while
 * the file `drop` exists, a running ssh client loses it once (a dropped connection under a kept CLI). */
function host({breakAt = Infinity, hostId} = {}) {
  const lines = [], shell = localShell(), argv = shell.argv, drop = path.join(scratch, `drop-${Math.random().toString(36).slice(2)}`);
  shell.argv = (line, options) => {
    lines.push(scriptOf(line));
    if (lines.length >= breakAt) return {file: '/bin/sh', args: ['-c', 'echo "Timeout, server not responding." >&2; exit 255']};
    const {file, args} = argv(line, options);
    const watch = 'exec 3<&0; "$0" "$@" <&3 & p=$!; while kill -0 $p 2>/dev/null; do '
      + `[ -f ${JSON.stringify(drop)} ] && { rm -f ${JSON.stringify(drop)}; echo "Connection to gpu-box closed by remote host." >&2; exit 255; }; sleep 0.05; done; wait $p`;
    // sshd starts the line in the host login's own home, whatever this Mac's is.
    return {file: '/usr/bin/env', args: [`HOME=${home}`, '/bin/sh', '-c', watch, file, ...args]};
  };
  const workspace = createRemoteWorkspace({shell, folder, label: 'gpu-box', ...hostId ? {hostId} : {}});
  return {lines, drop, remote: {workspace, folder, hostPort: async port => (assert.equal(port, 21520), 40001)}};
}
/** The turn's run folder on the host: the one its first command there makes (drivers.mjs hostRunGuard). */
const runFolderOf = lines => lines.map(line => /d=\W*(\/tmp\/aux-cli-[A-Za-z0-9]+)\W*; if \[ -L/.exec(line)?.[1]).find(Boolean);

let counter = 0;
async function turn(provider, remote, mode = 'ready', extra = {}) {
  const log = extra.log ?? path.join(home, `turn-${++counter}.log`);
  const env = childEnvironment({...process.env, FAKE_CLI_MODE: mode, FAKE_CLI_LOG: log, ...extra.env}, ['/usr/bin', '/bin']);
  const runDir = extra.runDir ?? mkdtempSync(path.join(scratch, 'run-'));
  const events = [];
  for await (const event of runTurn({provider, prompt: 'open example.com', cwd: folder, runDir, env, remote, idleTimeoutMs: 30000,
    mcp: {url: 'http://127.0.0.1:21520/mcp/v1/profile-1', token: 'turn-token-123'}, ...extra.options})) events.push(event);
  const records = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return {events, records, log, runDir};
}

test('Claude Code runs on the host, in the Project\'s folder, reaching Aux through the forwarded port', async () => {
  const {lines, remote} = host();
  const {events, records} = await turn('claude', remote);
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events.at(-1)));
  assert.equal(events.filter(event => event.type === 'text').map(event => event.delta).join(''), 'Hello world');
  const started = records.find(record => record.args);
  assert.equal(started.cwd, folder);
  assert.equal(started.hasToken, true, 'the token reached the CLI');
  const {config} = records.find(record => record.config);
  assert.equal(JSON.parse(config).mcpServers.aux.url, 'http://127.0.0.1:40001/mcp/v1/profile-1');
  assert.equal(records.find(record => record.prompt).prompt, 'open example.com', 'the protocol on stdin is untouched');
  assert.ok(!lines.some(line => line.includes('turn-token-123')), 'the token is on no command line');
  assert.ok(!lines.some(line => line.includes('open example.com')));
  // The turn's files are gone from both machines once it ends.
  const runDir = runFolderOf(lines);
  assert.ok(runDir);
  await waitFor(() => !existsSync(runDir), `${runDir} outlived its turn`);
});

test('a CLI installed on the host after Aux connected is found: the login PATH is learned again before it is called missing', async () => {
  const late = path.join(home, 'late-bin'), profile = path.join(home, '.profile'), before = readFileSync(profile, 'utf8');
  mkdirSync(late, {recursive: true});
  renameSync(path.join(bin, 'claude'), path.join(late, 'claude'));
  try {
    const {remote} = host();
    await remote.workspace.ready();
    assert.ok(!remote.workspace.facts.path.includes(late));
    // Installed since: their profile now puts it on the PATH.
    writeFileSync(profile, `${before}PATH="${late}:$PATH"; export PATH\n`);
    const {events} = await turn('claude', remote);
    assert.equal(events.at(-1).type, 'done', JSON.stringify(events.at(-1)));
    assert.ok(remote.workspace.facts.path.startsWith(`${late}:`), 'the PATH learned again is kept');
  } finally {
    writeFileSync(profile, before);
    renameSync(path.join(late, 'claude'), path.join(bin, 'claude'));
  }
});

test('the person\'s own key, sent to the host by their choice, reaches the CLI there on its input: no command line, no file', async () => {
  const {lines, remote} = host();
  const key = 'vck-host-key-0123456789';
  const {events, records, runDir} = await turn('claude', {...remote, env: {ANTHROPIC_BASE_URL: 'https://ai-gateway.vercel.sh', ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: ''}});
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events.at(-1)));
  assert.deepEqual(records.find(record => record.hostKey).hostKey, {token: key, apiKey: '', baseUrl: 'https://ai-gateway.vercel.sh'});
  assert.ok(!lines.some(line => line.includes(key)), 'the key is on no command line');
  // Nothing of the turn's on this Mac or the host holds it: the CLI's run folder there is gone, and its files here don't name it.
  const hostRun = runFolderOf(lines);
  await waitFor(() => !existsSync(hostRun), `${hostRun} outlived its turn`);
  const holding = (() => { try { return execFileSync('/usr/bin/grep', ['-rl', key, runDir, home], {encoding: 'utf8'}); } catch (error) { if (error.status === 1) return ''; throw error; } })();
  const here = holding.split('\n').filter(file => file && !file.endsWith('.log'));
  assert.deepEqual(here, [], 'no file but the test CLI\'s own log holds it');
  // Without the choice, a host chat's CLI gets no key from Aux.
  const plain = await turn('claude', host().remote);
  assert.equal(plain.records.find(record => record.hostKey), undefined);
});

test('a CLI that isn\'t on the host fails the turn in one line with how to install it, and nothing runs here', async () => {
  const {remote} = host();
  const {events, records} = await turn('cursor', remote);
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.at(-1).message, 'Cursor CLI isn’t installed on gpu-box. Install it there: brew install --cask cursor-cli');
  assert.deepEqual(records, []);
  // Off a Mac: the vendor's own installer, else the page that says how.
  assert.equal(missingOnHost(providerById('cursor'), 'box', 'Linux'), 'Cursor CLI isn’t installed on box. Install it there: curl https://cursor.com/install -fsS | bash');
  assert.equal(missingOnHost(providerById('claude'), 'box', 'Linux'), 'Claude Code isn’t installed on box. Install it there: curl -fsSL https://claude.ai/install.sh | bash');
  assert.equal(missingOnHost(providerById('grok'), 'box', 'Linux'), 'Grok Build isn’t installed on box. Install it there: curl -fsSL https://x.ai/cli/unified/install.sh | bash');
  assert.equal(missingOnHost(providerById('muse'), 'box', 'Linux'), 'Muse Code isn’t installed on box. Install it there: https://muse.meta.com');
});

test('a connection lost mid-turn ends the turn with ssh\'s own words, never a hang', async () => {
  // Connecting, finding the CLI and making the run folder work; the CLI's own start is where the connection goes.
  const {lines, remote} = host({breakAt: 4});
  const {events} = await turn('claude', remote);
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).message, /Timeout, server not responding\./);
  assert.match(lines[3], /read -r l/, 'it was the CLI\'s start that lost it');
});

test('the host gets Aux\'s variables, not this Mac\'s, and the preamble keeps every byte', async () => {
  const sent = hostEnvironment({PATH: '/x', HOME: '/Users/me', AUX_MCP_TOKEN: 't\'ok', CODEX_HOME: '/Users/me/.codex',
    CLAUDE_CONFIG_DIR: '/Users/me/Library/Application Support/Aux/claude-logins/a', GROK_HOME: '/tmp/aux-cli-1/.grok-home', ELSEWHERE: '/opt/x'},
  {runDir: '/tmp/aux-cli-1', home: '/Users/me', hostHome: '/home/me'});
  assert.deepEqual(sent, {AUX_MCP_TOKEN: 't\'ok', CODEX_HOME: '/home/me/.codex', GROK_HOME: '/tmp/aux-cli-1/.grok-home'});
  const runDir = path.join(scratch, 'pre'), file = path.join(runDir, 'sub dir', "o'k.bin"), bytes = Buffer.from([0, 39, 10, 255, 36]);
  const script = `${hostPreamble({env: {A: "x'y\nz"}, files: [[file, bytes]], runDir})}\nprintf %s "$A" > ${JSON.stringify(path.join(runDir, 'a'))}`;
  const {execFileSync} = await import('node:child_process');
  execFileSync('/bin/sh', ['-c', `umask 077\n${script}`]);
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(readFileSync(path.join(runDir, 'a'), 'utf8'), "x'y\nz");
  assert.equal(lstatSync(runDir).mode & 0o777, 0o700, 'the run folder is private');
  // A run folder that is a link (someone else's on a shared /tmp) is never used.
  const planted = path.join(scratch, 'planted');
  symlinkSync(scratch, planted);
  assert.throws(() => execFileSync('/bin/sh', ['-c', hostPreamble({runDir: planted})], {stdio: 'pipe'}), /isn’t Aux’s/);
  const command = hostCommand(['cli', 'a b', "c'd"], {cwd: folder, runDir, path: '/bin', end: '__end__', pidFile: path.join(runDir, 'p'), input: false});
  assert.ok(!command.includes("x'y"), 'variables travel on stdin only');
});

test('a kept CLI on the host takes the next turn there, with the chat\'s attachments, and a dropped connection ends it', async () => {
  const {lines, drop, remote} = host();
  const runDir = mkdtempSync(path.join(scratch, 'run-')), attachments = path.join(runDir, '.aux-attachments'), log = path.join(home, 'warm.log');
  mkdirSync(attachments);
  const first = Buffer.from([0, 1, 2, 255, 10, 39]), second = Buffer.from('second\n');
  writeFileSync(path.join(attachments, 'scan.bin'), first);
  const warm = {key: 'remote-warm', chat: 'chat-remote'};
  const options = (prompt, resume) => ({options: {prompt, keep: true, warm, ...resume ? {resume} : {}}, runDir, log});
  const writes = () => lines.filter(line => line.includes('.aux-write')).length;

  const one = await turn('claude', remote, 'ready', options(`read ${attachments}/scan.bin`));
  assert.equal(one.events.at(-1).type, 'done', JSON.stringify(one.events.at(-1)));
  assert.equal(warmCount(), 1, 'the CLI is kept for the chat\'s next turn');
  const there = runFolderOf(lines);
  assert.equal(one.records.find(record => record.prompt).prompt, `read ${there}/.aux-attachments/scan.bin`, 'the prompt names the host\'s copy');
  assert.deepEqual(readFileSync(path.join(there, '.aux-attachments', 'scan.bin')), first, 'with the exact bytes');
  assert.equal(writes(), 1);

  writeFileSync(path.join(attachments, 'notes.txt'), second);
  const two = await turn('claude', remote, 'ready', options(`and ${attachments}/notes.txt`, 'session-1'));
  assert.equal(two.events.at(-1).type, 'done', JSON.stringify(two.events.at(-1)));
  assert.equal(two.records.filter(record => record.args).length, 1, 'no second CLI started on the host');
  assert.equal(two.records.findLast(record => record.prompt).prompt, `and ${there}/.aux-attachments/notes.txt`);
  assert.equal(two.records.findLast(record => record.prompt).reused, true);
  assert.deepEqual(readFileSync(path.join(there, '.aux-attachments', 'notes.txt')), second);
  assert.equal(writes(), 2, 'an attachment already there is not sent again');

  // The connection drops under the kept CLI: it goes, and the next turn starts it afresh at once, in the chat's run
  // folder there, which stays as long as the chat does.
  writeFileSync(drop, '');
  await waitFor(() => warmCount() === 0, 'the kept CLI ended with its connection');
  const started = Date.now();
  const three = await turn('claude', remote, 'ready', options('again', 'session-1'));
  assert.equal(three.events.at(-1).type, 'done', JSON.stringify(three.events.at(-1)));
  assert.ok(Date.now() - started < 15_000, 'the next turn reconnects without hanging');
  assert.equal(three.records.filter(record => record.args).length, 2, 'a new CLI started on the host');
  assert.equal(runFolderOf(lines.slice(lines.findLastIndex(line => line.includes('.aux-write')) + 1)) ?? there, there, 'in the same run folder');
  assert.equal(three.records.findLast(record => record.prompt).prompt, 'again');
  assert.ok(existsSync(path.join(there, '.aux-attachments', 'notes.txt')));
});

test('an ACP agent on the host reaches Aux over HTTP through the forwarded port, or through a bridge on the host', async () => {
  // An agent that takes HTTP MCP: the forwarded port, as is.
  const http = await turn('gemini', host().remote, 'ready');
  assert.equal(http.events.at(-1).type, 'done', JSON.stringify(http.events.at(-1)));
  assert.deepEqual(http.records.find(record => record.rpc === 'session/new').params.mcpServers,
    [{type: 'http', name: 'aux', url: 'http://127.0.0.1:40001/mcp/v1/profile-1', headers: [{name: 'Authorization', value: 'Bearer turn-token-123'}]}]);

  // One that starts MCP servers only as programs: the host's node runs the Node bridge, kept in the run folder there.
  const env = [{name: 'AUX_MCP_URL', value: 'http://127.0.0.1:40001/mcp/v1/profile-1'}, {name: 'AUX_MCP_TOKEN', value: 'turn-token-123'}];
  const bridged = async (bridge, command) => {
    const {lines, remote} = host();
    const done = await turn('gemini', remote, 'no-http', {options: {keep: true, warm: {key: `bridge-${command}`, chat: `chat-${command}`}}});
    assert.equal(done.events.at(-1).type, 'done', JSON.stringify(done.events.at(-1)));
    const there = runFolderOf(lines), [server] = done.records.find(record => record.rpc === 'session/new').params.mcpServers;
    assert.deepEqual(server, {name: 'aux', command, args: [path.join(there, bridge)], env});
    return readFileSync(path.join(there, bridge), 'utf8');
  };
  symlinkSync(process.execPath, hostNode);
  try {
    assert.equal(await bridged('aux-mcp-bridge.mjs', hostNode), STDIO_MCP_BRIDGE);
  } finally {
    rmSync(hostNode, {force: true});
  }
  // A host with no node: the shell bridge on its curl.
  assert.equal(await bridged('aux-mcp-bridge.sh', '/bin/sh'), HOST_SH_MCP_BRIDGE);
});

test('the host\'s shell bridge answers each call, side by side, follows the session and its notifications, and says when Aux can\'t be reached', async () => {
  let push, stream, sessionSeen = [], auth = new Set();
  const children = new Set();
  const slow = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    // An unrelated localhost probe of / must never replace the MCP stream.
    if (request.url !== '/mcp/v1/t') {
      response.writeHead(404);
      return response.end();
    }
    auth.add(request.headers.authorization);
    if (request.method === 'GET') {
      assert.equal(request.headers.accept, 'text/event-stream');
      assert.equal(request.headers['mcp-session-id'], 'sess-9');
      response.writeHead(200, {'content-type': 'text/event-stream'});
      stream = response;
      response.write(': open\n\n');
      push = () => response.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\r\n\r\n');
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    sessionSeen.push(request.headers['mcp-session-id'] ?? null);
    if (message.method === 'initialize') {
      response.writeHead(200, {'content-type': 'application/json', 'mcp-session-id': 'sess-9'});
      return response.end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {capabilities: {tools: {listChanged: true}}}}, null, 2));
    }
    if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end(); }
    if (message.params?.name === 'slow') await slow.promise;
    if (message.params?.name === 'streamed') {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      return response.end(`event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text: 'streamed'}]}})}\n\n`);
    }
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text: message.params?.name ?? 'ok'}]}}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const script = path.join(scratch, 'bridge.sh');
  writeFileSync(script, HOST_SH_MCP_BRIDGE);
  const start = port => {
    const child = spawn('/bin/sh', [script], {env: {PATH: '/usr/bin:/bin', AUX_MCP_URL: `http://127.0.0.1:${port}/mcp/v1/t`, AUX_MCP_TOKEN: 'tok-1'}, stdio: ['pipe', 'pipe', 'inherit']});
    children.add(child);
    child.once('exit', () => children.delete(child));
    const answers = [];
    createInterface({input: child.stdout}).on('line', line => answers.push(JSON.parse(line)));
    return {child, answers, send: message => child.stdin.write(`${JSON.stringify(message)}\n`)};
  };
  try {
    const {child, answers, send} = start(server.address().port);
    send({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}});
    send({jsonrpc: '2.0', method: 'notifications/initialized'});
    await waitFor(() => answers.length === 1, 'initialize answered');
    assert.deepEqual(answers[0].result.capabilities.tools, {listChanged: true}, 'a multi-line answer comes back as one line');
    send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'slow'}});
    send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'fast'}});
    send({jsonrpc: '2.0', id: 'four', method: 'tools/call', params: {name: 'streamed'}});
    await waitFor(() => answers.length === 3, 'both parallel calls finish while the first is pending');
    slow.resolve();
    await waitFor(() => answers.length === 4, 'every call answered');
    assert.equal(answers.at(-1).id, 2, 'the slow call held up no other');
    assert.deepEqual(answers.find(answer => answer.id === 'four').result.content, [{type: 'text', text: 'streamed'}]);
    assert.deepEqual(sessionSeen, [null, 'sess-9', 'sess-9', 'sess-9', 'sess-9'], 'every call after initialize names its session');
    await waitFor(() => push, 'it listens for the tools changing');
    const probe = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(probe.status, 404);
    await probe.text();
    push();
    await waitFor(() => answers.length === 5, 'the notification came through');
    assert.equal(answers[4].method, 'notifications/tools/list_changed');
    // A remote MCP endpoint can close a stream between tool calls. A client
    // making only tools/call requests still needs subsequent tool changes.
    const closed = once(stream, 'close');
    stream.end();
    push = undefined;
    await closed;
    send({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {name: 'next'}});
    await waitFor(() => answers.some(answer => answer.id === 6), 'the next call was answered');
    await waitFor(() => push, 'it reopens the notifications stream on the next tool call');
    push();
    await waitFor(() => answers.filter(answer => answer.method === 'notifications/tools/list_changed').length === 2, 'the next notification came through');
    assert.deepEqual([...auth], ['Bearer tok-1']);
    child.stdin.end();
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, 'it ends when the agent closes it');

    // Aux unreachable (the forward gone): an error for the call, never silence.
    const lost = start(1);
    lost.send({jsonrpc: '2.0', id: 7, method: 'tools/list', params: {}});
    await waitFor(() => lost.answers.length === 1, 'the call was answered');
    assert.equal(lost.answers[0].id, 7);
    assert.match(lost.answers[0].error.message, /curl|connect/i);
    lost.child.stdin.end();
    await once(lost.child, 'exit');
  } finally {
    slow.resolve();
    for (const child of children) child.stdin.end();
    server.closeAllConnections();
    server.close();
  }
});

test('Grok on the host uses the host\'s own Grok home, with Aux\'s server added there', async () => {
  // The host's ~/.grok (the test's home), and a different one on "this Mac" that must not reach the host.
  const own = path.join(home, '.grok'), mac = path.join(scratch, 'mac-home');
  mkdirSync(path.join(own, 'skills'), {recursive: true});
  writeFileSync(path.join(own, 'config.toml'), '[mcp_servers.aux]\ncommand = "theirs"\n\n[mcp_servers.mine]\ncommand = "mine"\n');
  mkdirSync(path.join(mac, '.grok'), {recursive: true});
  writeFileSync(path.join(mac, '.grok', 'config.toml'), '[mcp_servers.mac-only]\ncommand = "mac"\n');
  try {
    const {lines, remote} = host();
    const done = await turn('grok', remote, 'ready', {env: {HOME: mac}, options: {keep: true, warm: {key: 'grok-remote', chat: 'chat-grok'}}});
    assert.equal(done.events.at(-1).type, 'done', JSON.stringify(done.events.at(-1)));
    const {config} = done.records.find(record => record.config);
    assert.match(config, /^\[mcp_servers\.aux-own\]\ncommand = "theirs"/, 'theirs named like Aux\'s is renamed for the turn');
    assert.match(config, /\[mcp_servers\.mine\]\ncommand = "mine"/);
    assert.match(config, /\[mcp_servers\.aux\]\nurl = "http:\/\/127\.0\.0\.1:40001\/mcp\/v1\/profile-1"/);
    assert.match(config, /Authorization = "Bearer turn-token-123"/);
    assert.ok(!config.includes('mac-only'), 'this Mac\'s Grok config stays here');
    const grokHome = path.join(runFolderOf(lines), '.grok-home');
    assert.equal(readlinkSync(path.join(grokHome, 'skills')), path.join(own, 'skills'), 'the host\'s own entries are linked in');
  } finally {
    rmSync(own, {recursive: true, force: true});
  }
});

test('Pi on the host resumes its own session after its warm window, even when the host lost the folder; a deleted chat\'s goes', async () => {
  const {lines, remote} = host();
  const runDir = mkdtempSync(path.join(scratch, 'run-')), log = path.join(home, 'pi.log');
  const options = resume => ({options: {keep: true, warm: {key: 'pi-remote', chat: 'chat-pi'}, approve: async () => ({allow: true}), ...resume ? {resume} : {}}, runDir, log});
  const one = await turn('pi', remote, 'ready', options());
  assert.equal(one.events.at(-1).type, 'done', JSON.stringify(one.events.at(-1)));
  const args = one.records.find(record => record.args).args, session = args[args.indexOf('--session-id') + 1];
  const there = runFolderOf(lines), file = path.join('.pi-sessions', `${session}.jsonl`);
  const before = readFileSync(path.join(there, file), 'utf8');
  assert.match(before, /open example\.com/);
  assert.equal(readFileSync(path.join(runDir, file), 'utf8'), before, 'this Mac keeps a copy of the session');

  // The warm window ends (its process goes), then the host loses its /tmp (a restart): the next turn resumes all the same.
  dropWarm();
  await waitFor(() => warmCount() === 0, 'the kept Pi ended');
  await terminateAll(500);
  rmSync(there, {recursive: true, force: true});
  const two = await turn('pi', remote, 'ready', options(session));
  assert.equal(two.events.at(-1).type, 'done', JSON.stringify(two.events.at(-1)));
  const resumed = two.records.filter(record => record.args).at(-1).args;
  assert.equal(resumed[resumed.indexOf('--session-id') + 1], session, 'Pi resumes its own session');
  assert.ok(!two.events.some(event => event.code === 'resume'));
  const after = readFileSync(path.join(there, file), 'utf8');
  assert.ok(after.startsWith(before), 'the session file is the same, with the new turn after it');
  assert.equal(after.split('\n').filter(Boolean).length, 2);
  assert.equal(readFileSync(path.join(runDir, file), 'utf8'), after);

  // What an earlier turn left there is cleared before the next starts with nothing of the chat running; the session stays.
  dropWarm();
  await terminateAll(500);
  writeFileSync(path.join(there, 'aux-pi-extension-old.ts'), 'stale');
  const three = await turn('pi', remote, 'ready', options(session));
  assert.equal(three.events.at(-1).type, 'done', JSON.stringify(three.events.at(-1)));
  assert.ok(!existsSync(path.join(there, 'aux-pi-extension-old.ts')));
  assert.ok(readFileSync(path.join(there, file), 'utf8').startsWith(after));

  // The chat is deleted: its run folder goes from both machines, and from the ledger.
  dropWarm();
  await terminateAll(500);
  await forgetHostRuns([runDir]);
  assert.ok(!existsSync(there));
  assert.ok(!readFileSync(path.join(scratch, '.aux-host-runs.json'), 'utf8').includes(there));
});

test('when a host connects, the run folders it holds of deleted chats go, and a live chat\'s stays', async () => {
  const root = mkdtempSync(path.join(scratch, 'ledger-')), dir = () => mkdtempSync('/tmp/aux-cli-');
  const live = path.join(root, 'live'), [deleted, removed, kept, other] = [dir(), dir(), dir(), dir()];
  mkdirSync(live);
  writeFileSync(path.join(root, '.aux-host-runs.json'), JSON.stringify({runs: [
    {hostId: 'sweep-box', dir: deleted, from: path.join(root, 'deleted'), kept: {}},
    {hostId: 'sweep-box', dir: removed, from: live, kept: {}, gone: true},
    {hostId: 'sweep-box', dir: kept, from: live, kept: {}},
    {hostId: 'another-box', dir: other, from: path.join(root, 'elsewhere'), kept: {}}]}));
  try {
    keepHostRunsIn(root);
    await host({hostId: 'sweep-box'}).remote.workspace.ready();
    const ledger = () => JSON.parse(readFileSync(path.join(root, '.aux-host-runs.json'), 'utf8')).runs.map(run => run.dir);
    await waitFor(() => ledger().length === 2, 'the dead run folders went from the ledger');
    assert.deepEqual(ledger(), [kept, other]);
    assert.ok(!existsSync(deleted) && !existsSync(removed), 'and from the host');
    assert.ok(existsSync(kept) && existsSync(other), 'a live chat\'s and another host\'s stay');
  } finally {
    for (const at of [deleted, removed, kept, other]) rmSync(at, {recursive: true, force: true});
  }
});

test('Codex\'s generated image on the host is read there by the rules it is read by here, and saved on this Mac', async () => {
  const {remote: {workspace}} = host();
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(64, 7)]);
  const codex = path.join(home, '.codex', 'generated_images', 'thread-1'), own = path.join(folder, 'generated_images');
  for (const at of [codex, own]) mkdirSync(at, {recursive: true});
  writeFileSync(path.join(codex, 'ig_one.png'), png);
  writeFileSync(path.join(own, 'ig_two.png'), png);
  writeFileSync(path.join(scratch, 'ig_secret.png'), png);
  symlinkSync(path.join(scratch, 'ig_secret.png'), path.join(codex, 'ig_link.png'));
  const read = (file, extra = {}) => hostCodexImage(workspace, {file, thread: 'thread-1', cwd: folder, env: {HOME: '/Users/mac'}, max: 1 << 20, ...extra});
  try {
    assert.deepEqual(await read(path.join(codex, 'ig_one.png')), png, 'from the thread\'s folder in the host\'s Codex home');
    assert.deepEqual(await read(path.join(own, 'ig_two.png')), png, 'from the chat folder\'s generated_images');
    assert.equal(await read(path.join(codex, 'ig_link.png')), undefined, 'never through a link');
    assert.equal(await read(path.join(scratch, 'ig_secret.png')), undefined, 'never from another folder');
    assert.equal(await read(path.join(codex, 'ig_one.png'), {thread: 'thread-2'}), undefined, 'never another thread\'s');
    assert.equal(await read(path.join(codex, 'ig_one.png'), {max: 10}), undefined, 'never past the limit');
    // A CODEX_HOME in the person's home is the same folder in theirs on the host.
    const alt = path.join(home, '.codex-alt', 'generated_images', 'thread-1');
    mkdirSync(alt, {recursive: true});
    writeFileSync(path.join(alt, 'ig_alt.png'), png);
    assert.deepEqual(await read(path.join(alt, 'ig_alt.png'), {env: {HOME: '/Users/mac', CODEX_HOME: '/Users/mac/.codex-alt'}}), png);
    // retainCodexImage takes it from the host and saves it here, as it does a local one.
    const saved = [];
    const image = await retainCodexImage({path: path.join(codex, 'ig_one.png'), thread: 'thread-1'}, {id: 'item-1', save: async (name, data) => (saved.push([name, data]), `artifacts/${name}`),
      fromHost: file => hostCodexImage(workspace, {...file, cwd: folder, env: {HOME: '/Users/mac'}})});
    assert.equal(image.mimeType, 'image/png');
    assert.deepEqual(saved[0][1], png);
  } finally {
    rmSync(path.join(home, '.codex'), {recursive: true, force: true});
    rmSync(path.join(home, '.codex-alt'), {recursive: true, force: true});
    rmSync(own, {recursive: true, force: true});
  }
});

test('a connection unheard for a while is checked before use: a dead one is ended and connected anew, a live one kept', async () => {
  const shell = localShell(), argv = shell.argv;
  let dead = false, resets = 0, connects = 0;
  shell.argv = (line, options) => {
    if (dead) return {file: '/bin/sh', args: ['-c', 'echo "Timeout, server not responding." >&2; exit 255']};
    if (scriptOf(line).includes('uname -s')) connects++;
    const {file, args} = argv(line, options);
    return {file: '/usr/bin/env', args: [`HOME=${home}`, file, ...args]};
  };
  shell.reset = async () => { resets++; dead = false; };
  const workspace = createRemoteWorkspace({shell, folder, label: 'gpu-box'});
  const now = Date.now, at = {offset: 0};
  Date.now = () => now() + at.offset;
  try {
    await workspace.ready();
    const first = connects;
    assert.ok(first >= 1);
    await workspace.ready();
    assert.equal(connects, first, 'a connection just heard from is used as is');
    at.offset += QUIET_MS + 1000;
    await workspace.ready();
    assert.deepEqual([resets, connects], [0, first], 'a quiet one that answers is kept');
    at.offset += QUIET_MS + 1000;
    dead = true;
    const started = now();
    await workspace.ready();
    assert.ok(now() - started < 10_000);
    assert.equal(resets, 1, 'a quiet one that doesn\'t answer is ended');
    assert.ok(connects > first, 'and the next use connects anew');
  } finally {
    Date.now = now;
  }
  const {buildSshBaseArgs} = await import(new URL('../../src/ssh/transport.ts', import.meta.url).href);
  const base = buildSshBaseArgs({id: 'h', host: 'gpu-box', user: 'me', port: 22}, '/tmp/s').join(' ');
  assert.match(base, /ServerAliveInterval=2\b/);
  assert.match(base, /ServerAliveCountMax=2\b/);
});
