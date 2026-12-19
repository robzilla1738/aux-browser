// Desktop SSH Environments tests: ControlMaster sun_path safety, ~/.ssh/config parser,
// strict input sanitization, mocked SSH transport, loopback/SOCKS5 port-forwarding + server
// discovery, and end-to-end daemon tRPC procedures (`code.ssh*`).
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {existsSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const ssh = await import(new URL('../src/ssh/index.ts', import.meta.url).href);

const scratchDirs = [];
function makeScratch(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, {recursive: true, force: true});
});

/** The `/bin/sh` script a remote command line carries (config.ts `hostLine`), as the host's sh runs it. */
const scriptOf = arg => arg.match(/^exec \/bin\/sh -c 'eval "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"'$/)?.[1];
const asRun = args => args.map(arg => (encoded => encoded ? Buffer.from(encoded, 'base64').toString('utf8') : arg)(scriptOf(arg)));

function mockRunner(handler) {
  const calls = [];
  const launched = [];
  return {
    calls,
    launched,
    async capture(command, args, options) {
      calls.push({command, args: [...args], options});
      const res = await handler(command, asRun(args), options);
      return {
        exitCode: res?.exitCode ?? 0,
        stdout: res?.stdout ?? '',
        stderr: res?.stderr ?? '',
        timedOut: false,
      };
    },
    launch(command, args, options) {
      const child = new EventEmitter();
      child.pid = 9999;
      child.exitCode = null;
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        child.exitCode = 0;
        child.emit('exit', 0, null);
        return true;
      };
      launched.push({command, args: [...args], options, child});
      return child;
    },
    async terminate(child) {
      child.kill('SIGTERM');
    },
  };
}

test('controlSocketPath stays strictly <= 80 bytes (and + 17 <= 100 macOS sun_path limit) even with deep paths', () => {
  const deepRoot = makeScratch('aux-ssh-deep-');
  const veryLongDir = path.join(
    deepRoot,
    'segment-one-very-long-directory-name-for-mac-users',
    'segment-two-even-longer-nested-workspace-folder-name',
    'segment-three-exceeding-unix-sun-path-limits-easily',
  );
  mkdirSync(veryLongDir, {recursive: true});

  const sock1 = ssh.controlSocketPath('user@super-long-gpu-hostname.internal.example.com:2222', veryLongDir);
  assert.ok(Buffer.byteLength(sock1, 'utf8') <= ssh.MAX_SSH_CONTROL_PATH_BYTES, `expected <= 80 bytes, got ${sock1.length}: ${sock1}`);
  assert.ok(Buffer.byteLength(sock1, 'utf8') + ssh.OPENSSH_TMP_SUFFIX_BYTES <= ssh.MAX_UNIX_SUN_PATH_BYTES);
  // Deterministic for the same host key
  assert.equal(sock1, ssh.controlSocketPath('user@super-long-gpu-hostname.internal.example.com:2222', veryLongDir));
  // Distinct for different host keys
  assert.notEqual(sock1, ssh.controlSocketPath('other@host:22', veryLongDir));

  // Rejects symlinked preferredDir by falling back to safe short directory
  const linkDir = path.join(deepRoot, 'symlink-sock-dir');
  symlinkSync(deepRoot, linkDir);
  const sockFromLink = ssh.controlSocketPath('gpu-box', linkDir);
  assert.ok(!sockFromLink.startsWith(linkDir), 'must never place control socket inside a symlinked directory');
  assert.ok(Buffer.byteLength(sockFromLink, 'utf8') <= ssh.MAX_SSH_CONTROL_PATH_BYTES);
  const parentStat = lstatSync(path.dirname(sockFromLink));
  assert.equal(parentStat.isSymbolicLink(), false);

  // cleanupSocketFile removes an existing file and ignores missing files
  const tempFile = path.join(deepRoot, 'fake-socket.sock');
  writeFileSync(tempFile, '');
  assert.equal(existsSync(tempFile), true);
  ssh.cleanupSocketFile(tempFile);
  assert.equal(existsSync(tempFile), false);
  ssh.cleanupSocketFile(tempFile);
});

test('parseSshConfig parses aliases cleanly while ignoring wildcards, negations, and option injection', () => {
  const sample = `
# Global defaults ignored
Host *
  ServerAliveInterval 60

Host gpu-box gpu-backup !gpu-excluded *.internal
  HostName 100.64.10.22
  User alex
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  ProxyJump bastion.corp

Host -oProxyCommand=evil
  HostName 1.2.3.4

Host mac-studio
  HostName mac-studio.local
  User sample-user
`;
  const parsed = ssh.parseSshConfig(sample);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    alias: 'gpu-box',
    source: 'ssh-config',
    hostName: '100.64.10.22',
    user: 'alex',
    port: 2222,
    identityFile: '~/.ssh/id_ed25519',
    proxyJump: 'bastion.corp',
  });
  assert.equal(parsed[1].alias, 'gpu-backup');
  assert.equal(parsed[2].alias, 'mac-studio');
  assert.equal(parsed[2].hostName, 'mac-studio.local');
});

test('SSH input validators reject option injection, control chars, and traversal while shellQuote neutralizes metacharacters', () => {
  assert.throws(() => ssh.validateSshHost('-oProxyCommand=id'), /unsupported|leading/i);
  assert.throws(() => ssh.validateSshHost('host;rm -rf /'), /unsupported|valid/i);
  assert.throws(() => ssh.validateSshUser('-baduser'), /unsupported|valid/i);
  assert.throws(() => ssh.validateSshPort(70000), /between 1 and 65535/i);
  assert.throws(() => ssh.validateProxyJump('-Jevil'), /unsupported|valid/i);
  assert.throws(() => ssh.validateIdentityFile('-i/etc/passwd'), /invalid|leading/i);
  assert.throws(() => ssh.validateRemotePath('relative/path'), /start with|absolute/i);
  assert.throws(() => ssh.validateRemotePath('/home/dev/../../etc'), /parent|"\.\."/i);
  assert.throws(() => ssh.validateRelativeRepoPath('../secret'), /stay inside|parent/i);
  assert.throws(() => ssh.validateRelativeRepoPath('/etc/passwd'), /relative/i);

  assert.equal(ssh.validateSshHost('gpu-01.tail123.ts.net'), 'gpu-01.tail123.ts.net');
  assert.equal(ssh.validateRemotePath('~/work/repo'), '~/work/repo');
  assert.equal(ssh.shellQuote("a'b$(rm -rf /)"), `'a'\\''b$(rm -rf /)'`);
});

test('SshTransport uses ControlMaster/ControlPersist with safe ControlPath and parses probe, projects, git status, files, and terminal', async () => {
  const sockDir = makeScratch('aux-ssh-sock-');
  const runner = mockRunner((_cmd, args) => {
    const joined = args.join(' ');
    if (args.includes('-O') && args.includes('check')) return {exitCode: 0, stdout: '', stderr: 'Master running (pid=4242)'};
    if (args.includes('-O') && args.includes('exit')) return {exitCode: 0, stdout: '', stderr: 'Exit request sent.'};
    if (joined.includes('printf "OS=%s')) {
      return {
        exitCode: 0,
        stdout: 'OS=Linux\nARCH=x86_64\nHOST=gpu-box\nHOME=/home/dev\nSHELL=/bin/zsh\nGIT=git version 2.45.1\n',
      };
    }
    if (joined.includes('emit_repo()')) {
      return {
        exitCode: 0,
        stdout: 'GIT\t/home/dev/code/aux\tmain\tgit@github.com:octocat/Aux.git\nGIT\t/home/dev/code/ml\tdev\t\n',
      };
    }
    if (joined.includes('--porcelain=v2')) {
      return {
        exitCode: 0,
        stdout: [
          '# branch.oid 1234567890abcdef',
          '# branch.head feature/ssh',
          '# branch.upstream origin/feature/ssh',
          '# branch.ab +2 -1',
          '1 M. N... 100644 100644 100644 aaa bbb src/app.ts',
          '1 .M N... 100644 100644 100644 aaa bbb README.md',
          '? notes.txt',
        ].join('\n'),
      };
    }
    if (joined.includes('ls-files')) {
      return {exitCode: 0, stdout: 'src/app.ts\nREADME.md\n'};
    }
    if (joined.includes('wc -c')) {
      return {exitCode: 0, stdout: '23\n'};
    }
    if (joined.includes("'cat' '--'")) {
      return {exitCode: 0, stdout: 'console.log("remote");\n'};
    }
    return {exitCode: 0, stdout: ''};
  });

  const transport = ssh.createSshTransport({runner, socketDir: sockDir, sshBinary: '/usr/bin/ssh'});
  const profile = ssh.normalizeSshHostInput({
    name: 'GPU Box',
    host: '100.64.10.22',
    user: 'dev',
    port: 2222,
    controlPersistSeconds: 300,
    defaultRemotePath: '~/code',
  });

  const probe = await transport.testConnection(profile);
  assert.equal(probe.ok, true);
  assert.equal(probe.os, 'Linux');
  assert.equal(probe.arch, 'x86_64');
  assert.equal(probe.hostname, 'gpu-box');
  assert.equal(probe.gitVersion, 'git version 2.45.1');
  assert.ok(Buffer.byteLength(probe.socketPath, 'utf8') <= ssh.MAX_SSH_CONTROL_PATH_BYTES);

  // Verify ControlMaster, ControlPersist, ControlPath, BatchMode, and `--` separator on first exec
  const firstArgs = runner.calls[0].args;
  assert.ok(firstArgs.includes('ControlMaster=auto'));
  assert.ok(firstArgs.includes('ControlPersist=300s'));
  assert.ok(firstArgs.includes('BatchMode=yes'));
  assert.ok(firstArgs.includes('--'));
  assert.ok(firstArgs.includes('dev@100.64.10.22'));

  const detected = await transport.detectProjects(profile, '~/code');
  assert.equal(detected.length, 2);
  assert.deepEqual(detected[0], {
    path: '/home/dev/code/aux',
    name: 'aux',
    isGit: true,
    branch: 'main',
    remoteUrl: 'git@github.com:octocat/Aux.git',
  });

  const git = await transport.gitStatus(profile, '/home/dev/code/aux');
  assert.equal(git.branch, 'feature/ssh');
  assert.equal(git.upstream, 'origin/feature/ssh');
  assert.equal(git.ahead, 2);
  assert.equal(git.behind, 1);
  assert.equal(git.dirty, 3);
  assert.deepEqual(git.files.map(f => f.path), ['src/app.ts', 'README.md', 'notes.txt']);

  const files = await transport.listFiles(profile, '/home/dev/code/aux');
  assert.deepEqual(files, {files: ['src/app.ts', 'README.md'], truncated: false});

  const file = await transport.readFile(profile, '/home/dev/code/aux', 'src/app.ts');
  assert.equal(file.text, 'console.log("remote");\n');
  assert.equal(file.missing, undefined);

  const term = transport.interactiveTerminalCommand(profile, '~/code/aux');
  assert.equal(term.file, '/usr/bin/ssh');
  assert.ok(term.args.includes('-tt'));
  assert.ok(term.args.includes('--'));

  await transport.disconnect(profile.id, profile);
  assert.ok(runner.calls.some(call => call.args.includes('-O') && call.args.includes('exit')));
  await transport.closeAll();
});

test('PortForwardManager supports loopback (-L) + SOCKS5 (-D) mux forwarding, fallback process, server discovery, and clean teardown', async () => {
  const sockDir = makeScratch('aux-ssh-pf-');
  let masterConnected = true;
  const runner = mockRunner((_cmd, args) => {
    if (args.includes('-O') && args.includes('check')) return {exitCode: masterConnected ? 0 : 255, stdout: ''};
    if (args.includes('-O') && args.includes('forward')) return {exitCode: 0, stdout: ''};
    if (args.includes('-O') && args.includes('cancel')) return {exitCode: 0, stdout: ''};
    if (args.join(' ').includes('ss -tlnpH')) {
      return {
        exitCode: 0,
        stdout: [
          'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("vite",pid=811,fd=21))',
          'LISTEN 0 128 *:3000 *:* users:(("node",pid=822,fd=19))',
          'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))',
        ].join('\n'),
      };
    }
    return {exitCode: 0, stdout: ''};
  });

  const transport = ssh.createSshTransport({runner, socketDir: sockDir, sshBinary: '/usr/bin/ssh'});
  let nextPort = 43100;
  const forwards = ssh.createPortForwardManager(transport, {
    allocatePort: async () => nextPort++,
    waitForPort: async () => true,
  });
  const profile = ssh.normalizeSshHostInput({name: 'GPU Box', host: 'gpu-box'});

  // Real loopback port allocation sanity check
  const realPort = await ssh.allocateLoopbackPort();
  assert.ok(realPort >= 1024 && realPort <= 65535);

  // Start local forward via ControlMaster mux
  const f1 = await forwards.startLocalForward(profile, {remotePort: 5173, command: 'vite'});
  assert.equal(f1.via, 'mux');
  assert.equal(f1.localPort, 43100);
  assert.equal(f1.previewUrl, 'http://127.0.0.1:43100/');

  // Idempotent duplicate returns same forward without invoking ssh again
  const callCountBefore = runner.calls.length;
  const f1Again = await forwards.startLocalForward(profile, {remotePort: 5173});
  assert.equal(f1Again.id, f1.id);
  assert.equal(runner.calls.length, callCountBefore);

  // Discover remote servers skips sshd (:22) and marks :5173 as forwarded with native Aux previewUrl
  const servers = await forwards.discoverRemoteServers(profile);
  assert.equal(servers.length, 2);
  const vite = servers.find(s => s.port === 5173);
  assert.equal(vite.forwarded, true);
  assert.equal(vite.previewUrl, 'http://127.0.0.1:43100/');
  const next = servers.find(s => s.port === 3000);
  assert.equal(next.forwarded, false);

  // Start SOCKS5 dynamic forward (-D) via fallback process when ControlMaster isn't connected
  masterConnected = false;
  const socks = await forwards.startSocksForward(profile);
  assert.equal(socks.mode, 'socks5');
  assert.equal(socks.via, 'process');
  assert.equal(socks.previewUrl, 'socks5://127.0.0.1:43101');
  assert.equal(runner.launched.length, 1);
  assert.ok(runner.launched[0].args.includes('-D'));
  assert.ok(runner.launched[0].args.includes('ExitOnForwardFailure=yes'));

  // Parse macOS lsof and /proc/net/tcp formats too
  const lsofParsed = ssh.parseRemoteListeners('node 1234 alex 23u IPv4 0x1 0t0 TCP 127.0.0.1:4000 (LISTEN)\nPORT=8080\n');
  assert.deepEqual(lsofParsed.map(x => x.port), [4000, 8080]);

  // Teardown cancels mux forward & terminates process forward
  await forwards.closeAll();
  assert.equal(forwards.list().length, 0);
  assert.equal(runner.launched[0].child.killed, true);
  assert.ok(runner.calls.some(call => call.args.includes('-O') && call.args.includes('cancel')));
});

test('Finding 4: hung local (-L) and SOCKS5 (-D) SSH forwards terminate child process and reject when port never becomes ready', async () => {
  const sockDir = makeScratch('aux-ssh-hung-pf-');
  const runner = mockRunner((_cmd, args) => {
    if (args.includes('-O') && args.includes('check')) return {exitCode: 255, stdout: ''};
    return {exitCode: 0, stdout: ''};
  });
  const transport = ssh.createSshTransport({runner, socketDir: sockDir, sshBinary: '/usr/bin/ssh'});
  let nextPort = 44100;
  const forwards = ssh.createPortForwardManager(transport, {
    allocatePort: async () => nextPort++,
    waitForPort: async () => false, // simulates a hung ssh process whose exitCode stays null
  });
  const profile = ssh.normalizeSshHostInput({name: 'Hung Box', host: 'hung.local'});

  await assert.rejects(
    forwards.startLocalForward(profile, {remotePort: 5173}),
    /Could not forward remote port 5173/i,
  );
  assert.equal(runner.launched.length, 1);
  assert.equal(runner.launched[0].child.killed, true, 'hung -L ssh process must be terminated');
  assert.equal(forwards.list().length, 0);

  await assert.rejects(
    forwards.startSocksForward(profile),
    /Could not start SOCKS5 forward/i,
  );
  assert.equal(runner.launched.length, 2);
  assert.equal(runner.launched[1].child.killed, true, 'hung -D ssh process must be terminated');
  assert.equal(forwards.list().length, 0);
});

test('Daemon tRPC code.ssh* procedures save, list, bind SSH projects, and clean up on host delete', async () => {
  const server = await startTestDaemon();
  try {
    const {daemon} = server.running;
    const {callProcedure} = await server.bundle.loadSync();

    const saved = await callProcedure(daemon, 0, 'code.sshSaveHost', {
      name: 'Mac Studio',
      host: 'mac-studio.local',
      user: 'alex',
      port: 22,
      defaultRemotePath: '~/Documents/Vibe',
    });
    assert.ok(saved.host.id);
    assert.equal(saved.host.name, 'Mac Studio');

    const listed = await callProcedure(daemon, 0, 'code.sshHosts', {});
    assert.equal(listed.hosts.length, 1);
    assert.equal(listed.hosts[0].host, 'mac-studio.local');

    // An SSH Project's folder is the host's real one: a host that can't be reached makes no
    // Project, and says why in ssh's words; nothing is made on this Mac in its place.
    const unreachable = await callProcedure(daemon, 0, 'code.sshSaveHost', {name: 'Nowhere', host: 'aux-ssh-test.invalid'});
    await assert.rejects(callProcedure(daemon, 0, 'code.sshCreateProject', {
      id: 'remote-aux',
      name: 'Remote Aux',
      hostId: unreachable.host.id,
      remotePath: '~/Projects/Example',
    }), /aux-ssh-test\.invalid/);
    assert.deepEqual(Object.keys((await callProcedure(daemon, 0, 'code.sshHosts', {})).bindings), []);
    await callProcedure(daemon, 0, 'code.sshDeleteHost', {hostId: unreachable.host.id});

    const deleted = await callProcedure(daemon, 0, 'code.sshDeleteHost', {hostId: saved.host.id});
    assert.equal(deleted.deleted, true);
    const afterDelete = await callProcedure(daemon, 0, 'code.sshHosts', {});
    assert.equal(afterDelete.hosts.length, 0);
  } finally {
    await server.close();
  }
});
