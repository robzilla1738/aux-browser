// Targeted tests for shell/PTY/bg_start live streaming, lexer process substitution,
// runYielded CWD tracking, bg_start toolsets schema, and macOS controlling terminal (/dev/tty).
import assert from 'node:assert/strict';
import {mkdirSync, openSync, readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {after, test} from 'node:test';
import {tempHome} from './helpers.mjs';

const {createBashTool, hasProcessSubstitution, launchCommand} = await import(new URL('../src/tools/shell.ts', import.meta.url).href);
const {backgroundTools, bashInteract, createBackgroundProcesses, createExecSessions} = await import(new URL('../src/tools/processes.ts', import.meta.url).href);
const {createNativePtyModule, PTY_ATTACH_SCRIPT, startTerminal} = await import(new URL('../src/tools/pty.ts', import.meta.url).href);

const {home, remove} = tempHome('aux-shell-');
after(remove);
const cwd = path.join(home, 'work');
const sub = path.join(cwd, 'sub');
const taskDir = path.join(home, 'task/u/0/sessions/chat-1');
mkdirSync(sub, {recursive: true});
mkdirSync(taskDir, {recursive: true});

test('hasProcessSubstitution uses real shell lexing instead of naive regex', () => {
  assert.equal(hasProcessSubstitution('diff <(ls) <(ls /tmp)'), true);
  assert.equal(hasProcessSubstitution('tee >(wc -l)'), true);
  assert.equal(hasProcessSubstitution('echo $(diff <(a) <(b))'), true);
  assert.equal(hasProcessSubstitution('echo "<(not proc sub)"'), false);
  assert.equal(hasProcessSubstitution("echo '<(not proc sub)'"), false);
  assert.equal(hasProcessSubstitution('echo \\<(escaped)'), false);
  assert.equal(hasProcessSubstitution('echo hi # <(comment)'), false);
  assert.equal(hasProcessSubstitution('cd sub && pwd'), false);
});

test('bash streams live stdout and stderr chunks via onUpdate without leaking CWD trailer', async () => {
  const shell = {cwd};
  const bash = createBashTool({shell, logs: {taskDir}});
  const deltas = [];
  const result = await bash.execute(
    'call-stream-1',
    {title: 'stream', command: 'printf "alpha\\n"; printf "beta\\n" >&2; cd sub; printf "gamma\\n"'},
    undefined,
    partial => {
      const delta = partial?.details?.outputDelta;
      if (typeof delta === 'string') deltas.push(delta);
    },
  );
  const combined = deltas.join('');
  assert.ok(deltas.length >= 1, 'received live output deltas');
  assert.match(combined, /alpha/);
  assert.match(combined, /beta/);
  assert.match(combined, /gamma/);
  assert.equal(combined.includes('__AUX_FINAL_CWD__'), false, 'CWD trailer must not leak into live stream');
  assert.equal(realpathSync(shell.cwd), realpathSync(sub));
  assert.match(result.content[0].text, /current cwd changed to/);
});

test('bash runYielded preserves cd CWD tracking and streams live deltas across bash_interact', async () => {
  const shell = {cwd};
  const sessions = createExecSessions({logs: {taskDir}});
  try {
    const bash = createBashTool({shell, execSessions: sessions, logs: {taskDir}});
    const interact = bashInteract(sessions);

    // Immediate exit within yield_ms updates shell.cwd and streams live chunks.
    const yieldDeltas = [];
    const quick = await bash.execute(
      'call-yield-1',
      {title: 'cd yielded', command: 'echo before; cd sub; echo after', yield_ms: 5000},
      undefined,
      partial => {
        if (typeof partial?.details?.outputDelta === 'string') yieldDeltas.push(partial.details.outputDelta);
      },
    );
    assert.equal(realpathSync(shell.cwd), realpathSync(sub));
    assert.match(quick.content[0].text, /current cwd changed to/);
    assert.equal(yieldDeltas.join('').includes('__AUX_FINAL_CWD__'), false);
    assert.match(yieldDeltas.join(''), /before/);

    // Deferred exit in bash_interact updates shell.cwd and streams deltas live.
    const interactDeltas = [];
    const started = await bash.execute(
      'call-yield-2',
      {title: 'deferred cd', command: 'echo start; sleep 0.35; cd ..; echo done', yield_ms: 250},
    );
    const id = started.details.execSessionId;
    assert.equal(started.details.status, 'running');
    const finished = await interact(
      'call-interact-1',
      {exec_session_id: id, wait_ms: 5000},
      undefined,
      partial => {
        if (typeof partial?.details?.outputDelta === 'string') interactDeltas.push(partial.details.outputDelta);
      },
    );
    assert.equal(finished.details.status, 'exited');
    assert.equal(realpathSync(shell.cwd), realpathSync(cwd));
    assert.match(finished.content[0].text, /current cwd changed to/);
    assert.match(interactDeltas.join(''), /done/);
    assert.equal(interactDeltas.join('').includes('__AUX_FINAL_CWD__'), false);
  } finally {
    await sessions.terminateAll();
  }
});

test('bg_start accepts onUpdate and toolsets.json exposes watch_patterns and heartbeat_seconds', async () => {
  const toolsets = JSON.parse(readFileSync(new URL('../src/engine/toolsets.json', import.meta.url), 'utf8'));
  const bgStart = toolsets.variants.find(v => v.name === 'bg_start');
  assert.ok(bgStart?.parameters?.properties?.watch_patterns, 'bg_start schema exposes watch_patterns');
  assert.ok(bgStart?.parameters?.properties?.watch_cooldown_ms, 'bg_start schema exposes watch_cooldown_ms');
  assert.ok(bgStart?.parameters?.properties?.heartbeat_seconds, 'bg_start schema exposes heartbeat_seconds');

  const registry = createBackgroundProcesses({taskDir, deliver: async () => {}});
  try {
    const bg = backgroundTools(registry, {
      start: (command, dir) => (onStdout, onStderr) => launchCommand({}, command, dir, onStdout, onStderr),
      folder: () => cwd,
    });
    const deltas = [];
    const res = await bg.bg_start(
      'call-bg-1',
      {title: 'quick bg', command: 'echo bg-live', watch_patterns: ['bg-live'], heartbeat_seconds: 5},
      undefined,
      partial => {
        if (typeof partial?.details?.outputDelta === 'string') deltas.push(partial.details.outputDelta);
      },
    );
    assert.equal(res.isError, undefined);
    assert.ok(res.details.id);
    // `bg_start` returns immediately once spawned; `onUpdate` is wired safely without throwing.
    assert.ok(Array.isArray(deltas));
  } finally {
    await registry.stopAll();
  }
});

test('createNativePtyModule establishes a controlling terminal (/dev/tty) on macOS', {skip: process.platform !== 'darwin'}, async () => {
  // Open a real kernel PTY pair via Python pty.openpty() and test PTY_ATTACH_SCRIPT under setpgid (no setsid).
  const probe = spawnSync('python3', ['-c', `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
tty_name = os.ttyname(slave)
proc = subprocess.Popen(
  ['/bin/sh', '-c', sys.argv[1], 'aux-pty', tty_name, '/bin/sh', '-c', 'echo DEV_TTY_WRITE > /dev/tty && echo TTY_OK'],
  preexec_fn=lambda: os.setpgid(0, 0),
  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)
chunks = []
deadline = time.time() + 5
while time.time() < deadline:
  r, _, _ = select.select([master], [], [], 0.1)
  if r:
    try:
      data = os.read(master, 4096)
      if data: chunks.append(data)
    except OSError:
      break
  if proc.poll() is not None:
    break
os.close(slave)
while True:
  r, _, _ = select.select([master], [], [], 0.05)
  if not r: break
  try:
    data = os.read(master, 4096)
    if not data: break
    chunks.append(data)
  except OSError:
    break
os.close(master)
out, err = proc.communicate(timeout=2)
sys.stdout.buffer.write(b''.join(chunks))
sys.stderr.buffer.write(err)
sys.exit(proc.returncode)
`, PTY_ATTACH_SCRIPT], {encoding: 'utf8', timeout: 10_000});
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /DEV_TTY_WRITE/, `expected /dev/tty write to land on PTY master, got: ${JSON.stringify(probe.stdout)}`);
  assert.match(probe.stdout, /TTY_OK/, `expected TTY_OK, got: ${JSON.stringify(probe.stdout)}`);

  // Also verify createNativePtyModule invokes /bin/sh with PTY_ATTACH_SCRIPT on darwin.
  const launched = [];
  const fakeNative = {
    openpty: () => ({masterFd: openSync('/dev/null', 'r'), slaveFd: openSync('/dev/null', 'w'), ttyName: '/dev/ttys999'}),
  };
  const fakeLaunch = (file, args) => {
    launched.push({file, args});
    throw new Error('stop-before-open');
  };
  const pty = createNativePtyModule(fakeNative, fakeLaunch);
  assert.throws(() => pty.spawn('/bin/bash', ['-c', 'true'], {name: 'xterm', cols: 80, rows: 24, cwd, env: {}}), /stop-before-open/);
  assert.equal(launched[0].file, '/bin/sh');
  assert.deepEqual(launched[0].args.slice(3), ['/dev/ttys999', '/bin/bash', '-c', 'true']);
  assert.match(launched[0].args[1], /536900705|0x20007461|setsid/);
  void startTerminal;
});
