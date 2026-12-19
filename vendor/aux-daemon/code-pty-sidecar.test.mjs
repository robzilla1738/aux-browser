// Verification suite for Deliverable 3:
// - Native `libproc` (`macosUtilities.processTable()` / `listListeners()`) with 0 `lsof` spawns + `lsof` fallback
// - OSC 7 (`file://host/path`) parsing & zsh/bash emission eliminating idle `lsof` CWD polling
// - Native `openpty()`/`resizePty()` consumption inside the detached out-of-process PTY & dev-server sidecar
// - Out-of-process PTY & dev-server survival across simulated Aux daemon restart (`disconnect()` -> new client -> one-time handoff ticket -> `attach()`)
// - End-to-end WebSocket `/code/terminal/:sessionId` streaming (JSON + binary frames, resize, marks/OSC 7, scrollback search, ping/pong, close/exit)
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {hostname, tmpdir} from 'node:os';
import path from 'node:path';
import test, {after} from 'node:test';
import {WebSocket} from 'ws';
import {onRunFinished, setMacUtilities} from './namespaces/code-git.mjs';
import {listeners, processTable} from './namespaces/code-status.mjs';
import {parseOsc7Path, readMarks} from './namespaces/code-shell-marks.mjs';
import {createPtySidecarClient, resolveSidecarRuntime, startPtySidecarServer} from './namespaces/code-pty-sidecar.mjs';
import {createTerminalSessions} from './namespaces/code-terminal.mjs';
import {startTestDaemon} from '../../apps/daemon/test/helpers.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-pty-sidecar-')));
after(() => {
  setMacUtilities(undefined);
  rmSync(scratch, {recursive: true, force: true});
});

const until = async (check, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail(`timed out waiting for: ${label}`);
};

test('native libproc processTable() and listeners() run with 0 lsof spawns and keep exact contract shape', async () => {
  const spawned = [];
  const stop = onRunFinished(cmd => spawned.push(cmd));
  try {
    setMacUtilities({
      processTable() {
        return [
          {pid: 1001, ppid: 1, pgid: 1001, command: 'node', cwd: '/tmp/app-a'},
          {pid: 1002, ppid: 1001, pgid: 1001, command: 'vite', cwd: '/tmp/app-a'},
        ];
      },
      listListeners() {
        return [
          {pid: 1002, command: 'vite', port: 5173, address: '127.0.0.1', family: 'ipv4', ipv4Loopback: true},
          {pid: 1002, command: 'vite', port: 5173, address: '::1', family: 'ipv6', ipv4Loopback: false},
        ];
      },
    });
    const table = await processTable();
    assert.deepEqual(table.get(1001), {ppid: 1, pgid: 1001, command: 'node'});
    assert.deepEqual(table.get(1002), {ppid: 1001, pgid: 1001, command: 'vite'});
    assert.equal(spawned.length, 0, 'native processTable spawned 0 external processes');

    const scan = await listeners();
    assert.equal(spawned.length, 0, 'native listeners spawned 0 external processes');
    assert.ok(scan.byPid.get(1002)?.ports.has(5173));
    assert.ok(scan.byPid.get(1002)?.ipv4Loopback.has(5173));
    assert.equal(scan.cwds.get(1002), '/tmp/app-a');
  } finally {
    setMacUtilities(undefined);
    stop();
  }
});

test('OSC 7 parsing handles localhost/hostname/percent-encoding/split chunks while keeping readMarks().marks strictly command marks', () => {
  const host = hostname();
  assert.equal(parseOsc7Path(`file://${host}/Users/test/my%20project/caf%C3%A9`), '/Users/test/my project/café');
  assert.equal(parseOsc7Path('file://localhost/tmp/work/'), '/tmp/work');
  assert.equal(parseOsc7Path('file://other-remote-host.example/tmp/work'), null, 'foreign host rejected');
  assert.equal(parseOsc7Path('file:///tmp/bad%00path'), null, 'NUL byte rejected');

  // Split OSC 7 across two chunks + interleaved OSC 133 command mark.
  const c1 = readMarks('', '\x1b]133;C;cmdline_url=ls%20-la\x07output\x1b]7;file://local');
  assert.deepEqual(c1.marks, [{type: 'start', line: 'ls -la'}]);
  assert.equal(c1.cwd, null);
  assert.ok(c1.carry.startsWith('\x1b]7;file://local'));

  const c2 = readMarks(c1.carry, 'host/tmp/hello%20world\x07\x1b]133;D;0\x07');
  assert.deepEqual(c2.marks, [{type: 'end', code: 0}]);
  assert.equal(c2.cwd, '/tmp/hello world');
  assert.deepEqual(c2.cwds, ['/tmp/hello world']);
  assert.equal(c2.carry, '');
});

test('real zsh shell emits OSC 7 on cd and skips idle lsof CWD polling', {timeout: 30_000}, async () => {
  const repoDir = path.join(scratch, 'osc7-repo');
  const subDir = path.join(repoDir, 'sub folder');
  execFileSync('mkdir', ['-p', subDir]);
  const homeDir = path.join(scratch, 'osc7-home');
  execFileSync('mkdir', ['-p', homeDir]);

  const lsofCalls = [];
  const {launcher: directProcesses} = await import('./namespaces/code-git.mjs');
  const sessionMgr = createTerminalSessions({
    terminals: new Map(),
    processes: directProcesses,
    run: async (cmd, args) => {
      if (cmd === 'lsof') lsofCalls.push(args);
      return {code: 1, stdout: '', stderr: ''};
    },
    toolEnv: async () => ({PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: homeDir, SHELL: '/bin/zsh', LANG: 'en_US.UTF-8'}),
    which: file => file,
    logger: {warn() {}},
  });

  const term = sessionMgr.startTerminal('osc7-chat', repoDir, {cols: 100, rows: 30});
  try {
    await term.ready;
    await until(() => term.osc7Seen && term.currentCwd === repoDir, 'initial OSC 7 CWD reported by zsh');
    term.child.stdin.write(`cd "${subDir}"\r`);
    await until(() => term.currentCwd === subDir, 'OSC 7 updated CWD after cd into folder with space');

    // Now force refreshFolder after cooldown while idle at prompt -> 0 lsof spawns!
    term.cwdInspectedAt = 0;
    lsofCalls.length = 0;
    await sessionMgr.refreshFolder(term);
    assert.equal(lsofCalls.length, 0, 'idle shell with OSC 7 performed 0 lsof CWD polls');
    assert.equal(term.currentCwd, subDir);
  } finally {
    await sessionMgr.closeTerminal(term);
  }
});

test('in-process PTY sidecar consumes native openpty/resizePty hook when available', async () => {
  const dir = path.join(scratch, 'native-pty-hook');
  const sock = path.join(dir, 'sidecar.sock');
  let openCalls = 0;
  let resizeCalls = 0;
  // Provide a mock macUtilities whose openpty throws ENOTSUP so we verify detection + clean script(1) fallback.
  const server = await startPtySidecarServer({
    socketPath: sock,
    macUtilities: {
      openpty() {
        openCalls++;
        throw Object.assign(new Error('mock fallback'), {code: 'ENOTSUP'});
      },
      resizePty() {
        resizeCalls++;
      },
    },
  });
  const client = createPtySidecarClient({socketPath: sock, token: server.token, autoSpawn: false});
  try {
    const ping = await client.ping();
    assert.equal(ping.nativePty, true, 'sidecar detected native openpty binding');
    const opened = await client.openPty({
      key: 'hook-test',
      cwd: scratch,
      shell: '/bin/sh',
      args: ['-i'],
      cols: 80,
      rows: 24,
      env: {PATH: '/usr/bin:/bin', HOME: scratch, TERM: 'xterm-256color'},
    });
    assert.equal(opened.running, true);
    assert.equal(openCalls, 1, 'openpty was tried before falling back cleanly to script(1)');
    void resizeCalls;
    await client.closePty('hook-test', true);
  } finally {
    client.disconnect();
    await server.shutdown();
  }
});

test('surviving sidecar deduplicates a lost reply and rejects stale writes after shell replacement', async () => {
  const socketPath = path.join(scratch, 'retry.sock');
  const server = await startPtySidecarServer({socketPath});
  const connect = () => createPtySidecarClient({socketPath, token: server.token, autoSpawn: false});
  const first = connect();
  const retry = connect();
  const key = 'replay';
  const options = {
    key, cwd: scratch, shell: '/bin/sh', args: ['-i'], cols: 80, rows: 24,
    env: {PATH: '/usr/bin:/bin', HOME: scratch, TERM: 'xterm-256color'},
  };
  try {
    const {terminal, inputAck} = await first.openPty(options);
    assert.equal(inputAck, true);
    assert.equal((await first.attach({key, terminal})).inputAck, true);
    const packet = {writerId: 'phone', seq: 1, terminal};
    const data = "printf 'I1_%s\\n' OK\r";
    await first.writePty(key, data, packet);
    first.disconnect();
    assert.deepEqual(await retry.writePty(key, data, packet), {ok: true, terminal, ackSeq: 1, duplicate: true});
    await retry.writePty(key, "printf 'DONE_%s\\n' OK\r", {...packet, seq: 2});
    const output = await until(async () => {
      const {data} = await retry.checkpoint(key, {since: 0});
      return data.includes('DONE_OK') && data;
    }, 'retried terminal output');
    assert.equal(output.split('I1_OK').length - 1, 1);
    await retry.closePty(key, true);
    const replacement = await retry.openPty(options);
    assert.notEqual(replacement.terminal, terminal);
    await assert.rejects(retry.attach({key, terminal}), {code: 'TERMINAL_REPLACED'});
    await assert.rejects(retry.resizePty(key, 80, 24, terminal), /replaced/);
    await assert.rejects(retry.closePty(key, true, terminal), /replaced/);
    await assert.rejects(retry.writePty(key, data, packet), /replaced/);
    await assert.rejects(retry.writePty(key, data, undefined, terminal), /replaced/);
    await retry.closePty(key, true);
  } finally {
    first.disconnect();
    retry.disconnect();
    await server.shutdown();
  }
});

test('detached out-of-process PTY & dev-server sidecar survives simulated daemon restart with one-time handoff tickets and screen checkpointing', {timeout: 30_000}, async () => {
  const sidecarDir = path.join(scratch, 'detached-sidecar');
  const workDir = path.join(scratch, 'sidecar-work');
  execFileSync('mkdir', ['-p', workDir]);
  const serverScript = path.join(workDir, 'dev-srv.mjs');
  writeFileSync(serverScript, `
import http from 'node:http';
const srv = http.createServer((_req, res) => { res.end('alive-pid:' + process.pid); });
srv.listen(0, '127.0.0.1', () => {
  console.log('DEV_READY:' + srv.address().port + ':' + process.pid);
});
setInterval(() => {}, 60_000);
`);

  // 1. Daemon #1 starts the detached sidecar, opens a persistent shell + dev server, and runs state in the shell.
  const client1 = createPtySidecarClient({dir: sidecarDir, autoSpawn: true, idleExitMs: 60_000});
  let sidecarPid;
  let serverPort;
  let serverPid;
  let ticket;
  try {
    const pong1 = await client1.ping();
    sidecarPid = pong1.pid;
    assert.ok(sidecarPid && sidecarPid !== process.pid, 'sidecar runs in a separate out-of-process PID');

    const pty1 = await client1.openPty({
      key: 'chat-persist:0',
      cwd: workDir,
      shell: '/bin/zsh',
      args: ['-i'],
      cols: 100,
      rows: 30,
      env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: workDir, TERM: 'xterm-256color', PS1: 'aux$ '},
      historyPath: path.join(workDir, 'screen.log'),
    });
    assert.equal(pty1.running, true);
    await client1.writePty('chat-persist:0', 'export AUX_SURVIVED=restart-proof-777\rprintf "BOOT_MARK=%s\\n" "$AUX_SURVIVED"\r');
    await until(async () => {
      const cp = await client1.checkpoint('chat-persist:0', {since: 0});
      return cp.data.includes('BOOT_MARK=restart-proof-777');
    }, 'initial shell export & output captured in ring buffer');

    // Start a real HTTP dev server managed by the same sidecar.
    const srv = await client1.spawnServer({
      key: 'dev-server-1',
      name: 'test-http',
      file: process.execPath,
      args: [serverScript],
      cwd: workDir,
      env: {PATH: process.env.PATH},
    });
    assert.equal(srv.running, true);
    const readyMatch = await until(async () => {
      const out = await client1.readServer('dev-server-1', 0);
      return /DEV_READY:(\d+):(\d+)/.exec(out?.text ?? '');
    }, 'dev server reported listening port');
    serverPort = Number(readyMatch[1]);
    serverPid = Number(readyMatch[2]);

    // Issue a one-time handoff ticket before Daemon #1 disconnects (simulating Aux daemon restart!).
    const issued = await client1.issueTicket('chat-persist:0', 30_000);
    ticket = issued.ticket;
    assert.ok(ticket && ticket.length === 64);

    // Simulate Aux daemon restart: disconnect client1 WITHOUT calling shutdown()!
    client1.disconnect();
  } catch (err) {
    await client1.shutdown().catch(() => {});
    throw err;
  }

  // 2. Daemon #2 connects fresh to the existing detached sidecar dir (no respawn!).
  const client2 = createPtySidecarClient({dir: sidecarDir, autoSpawn: false});
  const liveOutput = [];
  client2.onEvent(frame => {
    if (frame.event === 'output' && frame.key === 'chat-persist:0') liveOutput.push(frame.data);
  });
  try {
    const pong2 = await client2.ping();
    assert.equal(pong2.pid, sidecarPid, 'Daemon #2 reconnected to the EXACT surviving sidecar process');

    const listed = await client2.list();
    assert.ok(listed.sessions.some(s => s.key === 'chat-persist:0' && s.running), 'PTY survived daemon restart');
    assert.ok(listed.sessions.some(s => s.key === 'dev-server-1' && s.running && s.pid === serverPid), 'dev server survived daemon restart');

    // Verify the dev server is still serving live HTTP requests on the same PID & port!
    const httpReply = await (await fetch(`http://127.0.0.1:${serverPort}/`)).text();
    assert.equal(httpReply, `alive-pid:${serverPid}`);

    // Re-attach using the one-time handoff ticket -> receives ring-buffer checkpoint!
    const attached = await client2.attach({key: 'chat-persist:0', ticket, since: 0, replay: true});
    assert.equal(attached.open, true);
    assert.equal(attached.running, true);
    assert.match(attached.data, /BOOT_MARK=restart-proof-777/, 'ring-buffer screen checkpoint replayed on re-attach');

    // Reusing the same one-time ticket MUST be rejected!
    await assert.rejects(() => client2.attach({key: 'chat-persist:0', ticket}), /Invalid or expired re-attach ticket/);

    // Prove the SAME live shell process survived with its in-memory env var intact!
    await client2.writePty('chat-persist:0', 'printf "AFTER_RESTART=%s\\n" "$AUX_SURVIVED"\r');
    await until(() => liveOutput.join('').includes('AFTER_RESTART=restart-proof-777'), 're-attached shell printed preserved env var');

    await client2.closePty('chat-persist:0', true);
    await client2.stopServer('dev-server-1');
  } finally {
    await client2.shutdown();
  }
});

test('end-to-end WebSocket /code/terminal/:sessionId streams JSON & binary frames, resize, marks/OSC 7, scrollback search, and exit', {timeout: 30_000}, async () => {
  const repoDir = path.join(scratch, 'ws-repo');
  execFileSync('mkdir', ['-p', repoDir]);
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: repoDir});
  writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n');
  execFileSync('git', ['add', '-A'], {cwd: repoDir});
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], {cwd: repoDir});

  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [repoDir]}});
    const token = await server.token();

    // 1. JSON mode WebSocket: ready, JSON input, binary input, output, resize, search (literal + regex), ping/pong.
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/code/terminal/${chat.id}?accountId=0&cols=90&rows=25&writerId=phone`, `aux.daemon.auth.${token}`);
    const frames = [];
    const outputChunks = [];
    ws.on('message', (data, isBinary) => {
      assert.equal(isBinary, false, 'JSON mode emits text frames');
      const parsed = JSON.parse(data.toString('utf8'));
      frames.push(parsed);
      if (parsed.op === 'output') outputChunks.push(parsed.data);
    });

    try {
      const ready = await until(() => frames.find(f => f.op === 'ready'), 'WS ready frame');
      assert.equal(ready.started, true);
      assert.equal(ready.running, true);
      assert.equal(ready.ackSeq, 0);
      const packet = {data: "printf 'ONCE_%s\\n' only\r", writerId: 'phone', seq: 1, terminal: ready.terminal};
      ws.send(JSON.stringify({op: 'input', ...packet}));
      await until(() => frames.some(f => f.op === 'ack' && f.ackSeq === 1 && f.terminal === ready.terminal), 'WS input ack');
      const retry = await caller.code.terminalWrite({accountId: 0, sessionId: chat.id, ...packet});
      assert.equal(retry.duplicate, true);

      // Ping -> pong
      ws.send(JSON.stringify({op: 'ping'}));
      await until(() => frames.some(f => f.op === 'pong'), 'WS pong');

      // JSON input + raw binary stdin frame + resize
      ws.send(JSON.stringify({op: 'resize', cols: 110, rows: 35}));
      ws.send(JSON.stringify({op: 'input', data: "printf 'WS_JSON_%s\\n' ok\r"}));
      await until(() => outputChunks.join('').includes('WS_JSON_ok'), 'JSON input output streamed over WS');

      ws.send(Buffer.from("printf 'WS_BIN_%s\\n' 99\r", 'utf8'), {binary: true});
      await until(() => outputChunks.join('').includes('WS_BIN_99'), 'binary stdin output streamed over WS');

      assert.equal(outputChunks.join('').split('ONCE_only').length, 2, 'retried input ran once');

      // Scrollback search (literal & regex)
      ws.send(JSON.stringify({op: 'search', id: 'q1', query: 'WS_BIN_99'}));
      const res1 = await until(() => frames.find(f => f.op === 'searchResult' && f.id === 'q1'), 'literal searchResult');
      assert.ok(res1.total >= 1 && res1.matches.length >= 1);

      ws.send(JSON.stringify({op: 'search', id: 'q2', query: 'WS_(JSON|BIN)_\\w+', regex: true}));
      const res2 = await until(() => frames.find(f => f.op === 'searchResult' && f.id === 'q2'), 'regex searchResult');
      assert.ok(res2.total >= 2);
    } finally {
      ws.close();
    }

    // 2. Binary stdout mode (`binary=1`) attaching to the SAME running terminal + close -> exit!
    const wsBin = new WebSocket(`ws://127.0.0.1:${server.port}/code/terminal/${chat.id}?accountId=0&binary=1&since=0`, `aux.daemon.auth.${token}`);
    const binFrames = [];
    const textFrames = [];
    wsBin.on('message', (data, isBinary) => {
      if (isBinary) binFrames.push(Buffer.from(data).toString('utf8'));
      else textFrames.push(JSON.parse(data.toString('utf8')));
    });
    try {
      await until(() => textFrames.some(f => f.op === 'ready'), 'binary-mode WS ready');
      await until(() => binFrames.join('').includes('WS_BIN_99'), 'binary-mode stdout delivered raw binary UTF-8 frames');
      wsBin.send(JSON.stringify({op: 'close'}));
      await until(() => textFrames.some(f => f.op === 'exit'), 'close op triggered exit frame');
    } finally {
      wsBin.close();
    }
  } finally {
    await server.close();
  }
});

test('esbuild-bundled daemon with AUX_PTY_SIDECAR=1 spawns minified detached sidecar cleanly and streams terminal over WebSocket', {timeout: 30_000}, async () => {
  const repoDir = path.join(scratch, 'ws-bundled-sidecar');
  execFileSync('mkdir', ['-p', repoDir]);
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: repoDir});
  writeFileSync(path.join(repoDir, 'a.txt'), 'bundled\n');
  execFileSync('git', ['add', '-A'], {cwd: repoDir});
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], {cwd: repoDir});

  const server = await startTestDaemon({env: {AUX_PTY_SIDECAR: '1'}});
  const sidecarDir = path.join(server.home, 'control', 'pty-sidecar');
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [repoDir]}});
    const token = await server.token();

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/code/terminal/${chat.id}?accountId=0&cols=80&rows=24`, `aux.daemon.auth.${token}`);
    const chunks = [];
    const frames = [];
    ws.on('message', data => {
      const frame = JSON.parse(data.toString('utf8'));
      frames.push(frame);
      if (frame.op === 'output') chunks.push(frame.data);
    });
    try {
      const ready = await until(() => frames.find(f => f.op === 'ready'), 'bundled sidecar WS ready');
      assert.equal(ready.running, true);
      ws.send(JSON.stringify({op: 'input', data: "printf 'BUNDLED_SIDECAR_%s\\n' ok\r"}));
      await until(() => chunks.join('').includes('BUNDLED_SIDECAR_ok'), 'minified sidecar shell echoed output');
      ws.send(JSON.stringify({op: 'close'}));
      await until(() => frames.some(f => f.op === 'exit'), 'bundled sidecar terminal exited cleanly');
    } finally {
      ws.close();
    }
  } finally {
    // Shut down the detached sidecar started by this test home so no orphan process outlives the test.
    const cleanupClient = createPtySidecarClient({dir: sidecarDir, autoSpawn: false});
    await cleanupClient.shutdown().catch(() => {});
    await server.close();
  }
});

test('resolveSidecarRuntime locates packaged Aux.app bundled Node + addon, fails fast on dead child, and createTerminalSessions falls back cleanly on sidecar error', {timeout: 30_000}, async () => {
  const {mkdirSync} = await import('node:fs');
  const fakeApp = path.join(scratch, 'Aux.app', 'Contents', 'Resources', 'aux');
  const daemonExec = path.join(fakeApp, 'apps', 'daemon', 'Aux Daemon.app', 'Contents', 'MacOS', 'aux-daemon');
  const bundledNode = path.join(fakeApp, 'agent-runtime', 'node', 'bin', 'node');
  const bundledAddon = path.join(fakeApp, 'apps', 'daemon', 'Aux Daemon.app', 'Contents', 'Resources', 'native', 'aux-macos-utilities.node');
  mkdirSync(path.dirname(daemonExec), {recursive: true});
  mkdirSync(path.dirname(bundledNode), {recursive: true});
  mkdirSync(path.dirname(bundledAddon), {recursive: true});
  writeFileSync(daemonExec, '');
  writeFileSync(bundledNode, '');
  writeFileSync(bundledAddon, '');

  const resolved = resolveSidecarRuntime(daemonExec);
  assert.equal(resolved.packaged, true);
  assert.equal(resolved.nodePath, bundledNode);
  assert.equal(resolved.nativeAddonPath, bundledAddon);

  // Missing bundled Node returns nodePath: null instead of invoking aux-daemon (which exits 64).
  rmSync(bundledNode);
  const missingNode = resolveSidecarRuntime(daemonExec);
  assert.equal(missingNode.packaged, true);
  assert.equal(missingNode.nodePath, null);

  // Fast-fail when spawned sidecar exits immediately (must abort well under 5s wait loop!).
  const failDir = path.join(scratch, 'fast-fail-sidecar');
  const t0 = Date.now();
  const badClient = createPtySidecarClient({
    dir: failDir,
    nodePath: '/usr/bin/false',
    autoSpawn: true,
  });
  await assert.rejects(() => badClient.ping(), /exited before ready|failed to start|ENOENT/);
  assert.ok(Date.now() - t0 < 1500, `expected fast-fail <1500ms, took ${Date.now() - t0}ms`);

  // createTerminalSessions falls back cleanly to local terminal if sidecar.openPty or sidecar.attach fails.
  const {launcher: directProcesses} = await import('./namespaces/code-git.mjs');
  for (const mode of ['open-throws', 'attach-throws']) {
    const warnings = [];
    const failingSidecar = {
      onEvent() { return () => {}; },
      async openPty() {
        if (mode === 'open-throws') throw Object.assign(new Error('spawn EPERM'), {code: 'EPERM'});
        return {started: true, pid: 1, ttyName: null};
      },
      async attach() { throw new Error('sidecar disconnected mid-attach'); },
      async closePty() { return {closed: true}; },
      async detach() { return {detached: true}; },
    };
    const mgr = createTerminalSessions({
      terminals: new Map(),
      processes: directProcesses,
      run: async () => ({code: 1, stdout: '', stderr: ''}),
      toolEnv: async () => ({PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: scratch, SHELL: '/bin/sh', LANG: 'en_US.UTF-8'}),
      which: file => file,
      logger: {warn(msg) { warnings.push(msg); }},
      sidecar: failingSidecar,
    });
    const term = mgr.startTerminal(`fallback-${mode}`, scratch, {cols: 80, rows: 24});
    try {
      await term.ready;
      assert.equal(term.phase, 'running', `fallback (${mode}) started local terminal cleanly`);
      assert.equal(term.sidecarKey, null);
      assert.ok(warnings.length >= 1);
      mgr.writeTerminal(term, `printf 'FALLBACK_%s\\n' ${mode}\r`);
      await until(() => term.buffer.text.includes(`FALLBACK_${mode}`), `fallback (${mode}) executed command`);
    } finally {
      await mgr.closeTerminal(term);
    }
  }
});

test('a sidecar started through Aux\'s launcher, which drops AUX_* from a child\'s environment, starts; one that fails says why', {timeout: 30_000}, async () => {
  const {spawn} = await import('node:child_process');
  const {readdirSync} = await import('node:fs');
  const {childEnvironment} = await import('../../apps/daemon/src/launcher.ts');
  // As the product's launcher starts it: the environment through the launcher's own filter, its output piped to the daemon.
  const viaLauncher = (file, args, {cwd, env}) => spawn(file, args, {cwd, env: childEnvironment(env), detached: true, stdio: ['ignore', 'pipe', 'pipe']});
  const dir = path.join(scratch, 'launcher-sidecar');
  const client = createPtySidecarClient({dir, nodePath: process.execPath, launchProcess: viaLauncher, idleExitMs: 60_000});
  try {
    assert.equal((await client.ping()).protocolVersion, 1);
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('config-')), [], 'the sidecar removed its config file');
  } finally {
    await client.shutdown().catch(() => {});
  }

  const broken = path.join(scratch, 'broken-node');
  writeFileSync(broken, '#!/bin/sh\necho "dyld: Library not loaded: libnode.dylib" >&2\nexit 1\n', {mode: 0o755});
  const failing = createPtySidecarClient({dir: path.join(scratch, 'failing-sidecar'), nodePath: broken, launchProcess: viaLauncher});
  await assert.rejects(failing.ping(), /exited before ready \(code=1, signal=null\): dyld: Library not loaded: libnode\.dylib/);
  assert.deepEqual(readdirSync(path.join(scratch, 'failing-sidecar')).filter(name => name.startsWith('config-')), [], 'a failed start leaves no config behind');
});

test('real macOS 15 openpty() + resizePty() passes 5/5 runs in sidecar AND in-process terminal (controlling /dev/tty O_RDWR + live resize)', {timeout: 30_000}, async () => {
  // Use macOS Python pty.openpty() with pass_fds to exercise REAL kernel masterFd/slaveFd/ttyName in Node.
  const pyDriver = `
import os, pty, subprocess, sys, tempfile
mode = sys.argv[1]
runs = int(sys.argv[2])
node_code = sys.argv[3]
for i in range(runs):
    # The parent owns the fixture until the Node probe exits and both PTY descriptors close.
    with tempfile.TemporaryDirectory(prefix="aux-real-pty-") as directory:
        master, slave = pty.openpty()
        try:
            env = {**os.environ, "TEST_MASTER_FD": str(master), "TEST_SLAVE_FD": str(slave),
                   "TEST_TTY_NAME": os.ttyname(slave), "TEST_PTY_DIR": directory, "TEST_MODE": mode}
            res = subprocess.run([sys.argv[4], "--input-type=module", "-e", node_code], pass_fds=(master, slave), env=env, capture_output=True, text=True, timeout=15)
        finally:
            os.close(master)
            os.close(slave)
    if res.returncode != 0:
        sys.stderr.write(f"mode={mode} run={i} rc={res.returncode} stdout={res.stdout} stderr={res.stderr}\\n")
        sys.exit(1)
`;
  // Opening the PTY only means the child spawned. Wait for its actual interactive prompt before
  // resizing and writing, so a terminal driver's input echo cannot race a login shell's startup.
  const probe = `
import {writeFileSync} from 'node:fs';
import path from 'node:path';
const dir = process.env.TEST_PTY_DIR;
const prompt = 'AUX_PTY_READY> ';
function shellInit(dir) {
  const file = path.join(dir, 'init.sh');
  writeFileSync(file, "unset HISTFILE; PS1='" + prompt + "'");
  return file;
}
async function expectOutput(read, expected) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const output = await read();
    if (output.includes(expected)) return;
    if (Date.now() >= deadline) throw new Error('Expected ' + expected + ' in PTY output: ' + output);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
`;
  const sidecarChildCode = `
${probe}
import {execFileSync} from 'node:child_process';
import {startPtySidecarServer, createPtySidecarClient} from './vendor/aux-daemon/namespaces/code-pty-sidecar.mjs';
const sock = path.join(dir, 's.sock');
const masterFd = Number(process.env.TEST_MASTER_FD);
const slaveFd = Number(process.env.TEST_SLAVE_FD);
const ttyName = process.env.TEST_TTY_NAME;
const server = await startPtySidecarServer({
  socketPath: sock,
  macUtilities: {
    openpty(cols, rows) {
      execFileSync('/bin/stty', ['-f', ttyName, 'rows', String(rows), 'cols', String(cols)]);
      return {masterFd, slaveFd, ttyName};
    },
    resizePty(_fd, cols, rows) {
      execFileSync('/bin/stty', ['-f', ttyName, 'rows', String(rows), 'cols', String(cols)]);
    },
  },
});
const client = createPtySidecarClient({socketPath: sock, token: server.token, autoSpawn: false});
try {
  await client.openPty({key: 'p', cwd: dir, shell: '/bin/sh', args: ['-i'], cols: 80, rows: 24, env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, TERM: 'xterm-256color', ENV: shellInit(dir)}});
  const read = async () => (await client.checkpoint('p', {since: 0})).data;
  await expectOutput(read, prompt);
  if (!(await client.resizePty('p', 120, 40)).resized) throw new Error('Sidecar resize failed');
  await client.writePty('p', 'printf "SC_PTY:%s:%s:%s\\n" "$(tty)" "$(stty size)" "$(test -r /dev/tty && test -w /dev/tty && echo RW)"\\r');
  await expectOutput(read, 'SC_PTY:' + ttyName + ':40 120:RW');
  await client.closePty('p', true);
} finally {
  client.disconnect();
  await server.shutdown();
}
`;
  const directChildCode = `
${probe}
import {execFileSync} from 'node:child_process';
import {launcher, setMacUtilities} from './vendor/aux-daemon/namespaces/code-git.mjs';
import {createTerminalSessions} from './vendor/aux-daemon/namespaces/code-terminal.mjs';
const masterFd = Number(process.env.TEST_MASTER_FD);
const slaveFd = Number(process.env.TEST_SLAVE_FD);
const ttyName = process.env.TEST_TTY_NAME;
setMacUtilities({
  openpty(cols, rows) {
    execFileSync('/bin/stty', ['-f', ttyName, 'rows', String(rows), 'cols', String(cols)]);
    return {masterFd, slaveFd, ttyName};
  },
  resizePty(_fd, cols, rows) {
    execFileSync('/bin/stty', ['-f', ttyName, 'rows', String(rows), 'cols', String(cols)]);
  },
});
const mgr = createTerminalSessions({
  terminals: new Map(),
  processes: launcher,
  run: async () => ({code: 1, stdout: '', stderr: ''}),
  toolEnv: async () => ({PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, SHELL: '/bin/sh', LANG: 'en_US.UTF-8', ENV: shellInit(dir)}),
  which: f => f,
  logger: {warn() {}},
});
const term = mgr.startTerminal('direct', dir, {cols: 80, rows: 24});
try {
  await term.ready;
  const read = () => term.buffer.text;
  await expectOutput(read, prompt);
  if (!await mgr.resizeTerminal(term, {cols: 110, rows: 32})) throw new Error('Direct resize failed');
  await mgr.writeTerminal(term, 'printf "DIR_PTY:%s:%s:%s\\n" "$(tty)" "$(stty size)" "$(test -r /dev/tty && test -w /dev/tty && echo RW)"\\r');
  await expectOutput(read, 'DIR_PTY:' + ttyName + ':32 110:RW');
} finally {
  await mgr.closeTerminal(term);
  setMacUtilities(undefined);
}
`;
  execFileSync('/usr/bin/python3', ['-c', pyDriver, 'sidecar', '5', sidecarChildCode, process.execPath], {stdio: 'pipe'});
  execFileSync('/usr/bin/python3', ['-c', pyDriver, 'direct', '5', directChildCode, process.execPath], {stdio: 'pipe'});
});

test('WebSocket /code/terminal/:sessionId preserves strict FIFO ordering for messages sent before ready', {timeout: 30_000}, async () => {
  const repoDir = path.join(scratch, 'ws-fifo-repo');
  execFileSync('mkdir', ['-p', repoDir]);
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: repoDir});
  writeFileSync(path.join(repoDir, 'a.txt'), 'fifo\n');
  execFileSync('git', ['add', '-A'], {cwd: repoDir});
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], {cwd: repoDir});

  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [repoDir]}});
    const token = await server.token();

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/code/terminal/${chat.id}?accountId=0&cols=80&rows=24`, `aux.daemon.auth.${token}`);
    const out = [];
    ws.on('open', () => {
      // Queue 4 input chunks BEFORE the server's `ready` handshake completes; they must arrive in strict FIFO order.
      ws.send(JSON.stringify({op: 'input', data: 'printf "FIFO_'}));
      ws.send(JSON.stringify({op: 'input', data: 'ONE_'}));
      ws.send(JSON.stringify({op: 'input', data: 'TWO_'}));
      ws.send(JSON.stringify({op: 'input', data: 'THREE\\n"\r'}));
    });
    ws.on('message', data => {
      const frame = JSON.parse(data.toString('utf8'));
      if (frame.op === 'output') out.push(frame.data);
    });
    try {
      await until(() => out.join('').includes('FIFO_ONE_TWO_THREE'), 'pre-ready messages executed in exact FIFO order');
      ws.send(JSON.stringify({op: 'close'}));
    } finally {
      ws.close();
    }
  } finally {
    await server.close();
  }
});

test('a sequenced PTY write retries only the remaining UTF-8 bytes after a short write', async () => {
  const {createPtyInput, writePtyBytes} = await import('./namespaces/code-pty-sidecar.mjs');
  const written = [];
  let attempts = 0;
  const write = (_fd, bytes, offset, length, _pos, done) => {
    if (++attempts === 2) return done(new Error('temporary'));
    written.push(bytes.subarray(offset, offset + Math.min(2, length)));
    done(null, Math.min(2, length));
  };
  const queue = createPtyInput((data, state) => writePtyBytes(write, 1, () => false, data, state));
  const send = () => queue.send('a🚀b', {writerId: 'phone', seq: 1});
  await assert.rejects(send(), /temporary/);
  assert.equal(queue.ack('phone'), 0);
  await assert.rejects(queue.send('x', {writerId: 'phone', seq: 1}), /does not match/);
  assert.equal((await send()).ackSeq, 1);
  assert.equal((await send()).duplicate, true);
  assert.equal(Buffer.concat(written).toString(), 'a🚀b');
});
