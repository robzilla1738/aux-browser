// Automatic loopback (`ssh -L`) and dynamic SOCKS5 (`ssh -D`) port forwarding for remote dev servers
// so remote Linux/GPU or Mac Studio previews open natively in an Aux browser tab with one click.
import {randomUUID} from 'node:crypto';
import net from 'node:net';
import type {CodeChild} from '../code/processes.ts';
import type {SshHostProfile} from './config.ts';
import {buildSshBaseArgs, sshDestination, type SshTransport} from './transport.ts';

export interface PortForwardRecord {
  id: string;
  hostId: string;
  mode: 'local' | 'socks5';
  localHost: '127.0.0.1';
  localPort: number;
  remoteHost?: string;
  remotePort?: number;
  previewUrl: string;
  command?: string;
  via: 'mux' | 'process';
  createdAt: string;
}

export interface RemoteListeningServer {
  port: number;
  host: string;
  command?: string;
  pid?: number;
  forwarded: boolean;
  forwardId?: string;
  localPort?: number;
  previewUrl?: string;
}

interface TrackedForward {
  record: PortForwardRecord;
  profile: SshHostProfile;
  socketPath: string;
  forwardSpec: string;
  child?: CodeChild;
}

const VALID_REMOTE_HOST = /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1)$/;
const IGNORED_REMOTE_PORTS = new Set([22, 53, 111, 631]);

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForLoopbackListen(port: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>(resolve => {
      const socket = net.connect({host: '127.0.0.1', port});
      const finish = (value: boolean) => { socket.destroy(); resolve(value); };
      socket.setTimeout(300, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
    if (ok) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/** Parses Linux `ss -tlnpH`, macOS `lsof -nP -iTCP -sTCP:LISTEN`, or `/proc/net/tcp` listener output. */
export function parseRemoteListeners(stdout: string): {port: number; host: string; command?: string; pid?: number}[] {
  const byPort = new Map<number, {port: number; host: string; command?: string; pid?: number}>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Linux `ss -tlnpH`: LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=18))
    if (line.startsWith('LISTEN')) {
      const parts = line.split(/\s+/);
      const local = parts[3] ?? '';
      const portMatch = /:(\d+)$/.exec(local);
      if (!portMatch) continue;
      const port = Number(portMatch[1]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || IGNORED_REMOTE_PORTS.has(port)) continue;
      const host = local.slice(0, local.lastIndexOf(':')) || '127.0.0.1';
      const proc = /\("([^"]+)",pid=(\d+)/.exec(line);
      byPort.set(port, {
        port,
        host: host === '*' || host === '0.0.0.0' || host === '[::]' ? '127.0.0.1' : host,
        ...(proc ? {command: proc[1], pid: Number(proc[2])} : {}),
      });
      continue;
    }
    // macOS/Linux `lsof -nP -iTCP -sTCP:LISTEN`: node 4210 user 23u IPv4 ... TCP 127.0.0.1:5173 (LISTEN)
    if (line.includes('(LISTEN)')) {
      const parts = line.split(/\s+/);
      const command = parts[0];
      const pid = Number(parts[1]);
      const listenMatch = /([^\s]+):(\d+)\s+\(LISTEN\)/.exec(line);
      if (!listenMatch) continue;
      const port = Number(listenMatch[2]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || IGNORED_REMOTE_PORTS.has(port)) continue;
      const host = listenMatch[1] === '*' || listenMatch[1] === '0.0.0.0' || listenMatch[1] === '[::]' ? '127.0.0.1' : listenMatch[1]!;
      byPort.set(port, {
        port,
        host,
        ...(command ? {command} : {}),
        ...(Number.isInteger(pid) ? {pid} : {}),
      });
      continue;
    }
    // Fallback `PORT=3000` lines from `/proc/net/tcp` awk helper.
    const fallback = /^PORT=(\d+)$/.exec(line);
    if (fallback) {
      const port = Number(fallback[1]);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535 && !IGNORED_REMOTE_PORTS.has(port) && !byPort.has(port)) {
        byPort.set(port, {port, host: '127.0.0.1'});
      }
    }
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export function createPortForwardManager(transport: SshTransport, options: {
  allocatePort?: () => Promise<number>;
  waitForPort?: (port: number) => Promise<boolean>;
} = {}) {
  const allocatePort = options.allocatePort ?? allocateLoopbackPort;
  const waitForPort = options.waitForPort ?? waitForLoopbackListen;
  const forwards = new Map<string, TrackedForward>();

  async function startLocalForward(profile: SshHostProfile, params: {
    remotePort: number;
    remoteHost?: string;
    localPort?: number;
    command?: string;
  }): Promise<PortForwardRecord> {
    const remotePort = params.remotePort;
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error('Remote port must be between 1 and 65535.');
    }
    const remoteHost = params.remoteHost?.trim() || '127.0.0.1';
    if (!VALID_REMOTE_HOST.test(remoteHost)) {
      throw new Error('Remote port-forward target must be a loopback address.');
    }
    for (const existing of forwards.values()) {
      if (existing.record.hostId === profile.id && existing.record.mode === 'local'
        && existing.record.remotePort === remotePort && existing.record.remoteHost === remoteHost) {
        return existing.record;
      }
    }
    const localPort = params.localPort ?? await allocatePort();
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      throw new Error('Local port must be between 1 and 65535.');
    }
    const socketPath = transport.socketFor(profile);
    const forwardSpec = `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`;
    const env = await transport.getEnv();

    // Prefer multiplexing the forward over the active ControlMaster (`ssh -O forward -L ...`).
    const masterStatus = await transport.checkMaster(profile);
    let via: 'mux' | 'process' = 'mux';
    let child: CodeChild | undefined;
    if (masterStatus.connected) {
      const mux = await transport.runner.capture(
        transport.sshBinary,
        ['-O', 'forward', '-S', socketPath, '-L', forwardSpec, '--', sshDestination(profile)],
        {cwd: '/', env, timeoutMs: 8_000},
      );
      if (mux.exitCode !== 0) {
        via = 'process';
      }
    } else {
      via = 'process';
    }

    if (via === 'process') {
      const args = [
        '-N',
        ...buildSshBaseArgs(profile, socketPath, {extraOptions: ['ExitOnForwardFailure=yes']}),
        '-L', forwardSpec,
        '--',
        sshDestination(profile),
      ];
      child = transport.runner.launch(transport.sshBinary, args, {cwd: '/', env, stdin: 'ignore'});
      const ready = await waitForPort(localPort);
      if (!ready) {
        await transport.runner.terminate(child);
        throw new Error(`Could not forward remote port ${remotePort} from ${profile.name}.`);
      }
    }

    const record: PortForwardRecord = {
      id: randomUUID(),
      hostId: profile.id,
      mode: 'local',
      localHost: '127.0.0.1',
      localPort,
      remoteHost,
      remotePort,
      previewUrl: `http://127.0.0.1:${localPort}/`,
      ...(params.command ? {command: params.command} : {}),
      via,
      createdAt: new Date().toISOString(),
    };
    const tracked: TrackedForward = {record, profile, socketPath, forwardSpec, ...(child ? {child} : {})};
    forwards.set(record.id, tracked);
    child?.once('exit', () => {
      if (forwards.get(record.id) === tracked) forwards.delete(record.id);
    });
    return record;
  }

  async function startSocksForward(profile: SshHostProfile, params: {localPort?: number} = {}): Promise<PortForwardRecord> {
    for (const existing of forwards.values()) {
      if (existing.record.hostId === profile.id && existing.record.mode === 'socks5') {
        return existing.record;
      }
    }
    const localPort = params.localPort ?? await allocatePort();
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      throw new Error('Local SOCKS5 port must be between 1 and 65535.');
    }
    const socketPath = transport.socketFor(profile);
    const forwardSpec = `127.0.0.1:${localPort}`;
    const env = await transport.getEnv();

    const masterStatus = await transport.checkMaster(profile);
    let via: 'mux' | 'process' = 'mux';
    let child: CodeChild | undefined;
    if (masterStatus.connected) {
      const mux = await transport.runner.capture(
        transport.sshBinary,
        ['-O', 'forward', '-S', socketPath, '-D', forwardSpec, '--', sshDestination(profile)],
        {cwd: '/', env, timeoutMs: 8_000},
      );
      if (mux.exitCode !== 0) via = 'process';
    } else {
      via = 'process';
    }

    if (via === 'process') {
      const args = [
        '-N',
        ...buildSshBaseArgs(profile, socketPath, {extraOptions: ['ExitOnForwardFailure=yes']}),
        '-D', forwardSpec,
        '--',
        sshDestination(profile),
      ];
      child = transport.runner.launch(transport.sshBinary, args, {cwd: '/', env, stdin: 'ignore'});
      const ready = await waitForPort(localPort);
      if (!ready) {
        await transport.runner.terminate(child);
        throw new Error(`Could not start SOCKS5 forward for ${profile.name}.`);
      }
    }

    const record: PortForwardRecord = {
      id: randomUUID(),
      hostId: profile.id,
      mode: 'socks5',
      localHost: '127.0.0.1',
      localPort,
      previewUrl: `socks5://127.0.0.1:${localPort}`,
      via,
      createdAt: new Date().toISOString(),
    };
    const tracked: TrackedForward = {record, profile, socketPath, forwardSpec, ...(child ? {child} : {})};
    forwards.set(record.id, tracked);
    child?.once('exit', () => {
      if (forwards.get(record.id) === tracked) forwards.delete(record.id);
    });
    return record;
  }

  async function stopForward(forwardId: string): Promise<{stopped: boolean}> {
    const tracked = forwards.get(forwardId);
    if (!tracked) return {stopped: false};
    forwards.delete(forwardId);
    if (tracked.child) {
      await transport.runner.terminate(tracked.child);
      return {stopped: true};
    }
    const flag = tracked.record.mode === 'socks5' ? '-D' : '-L';
    await transport.runner.capture(
      transport.sshBinary,
      ['-O', 'cancel', '-S', tracked.socketPath, flag, tracked.forwardSpec, '--', sshDestination(tracked.profile)],
      {cwd: '/', env: await transport.getEnv(), timeoutMs: 5_000},
    ).catch(() => undefined);
    return {stopped: true};
  }

  /** The host's way back to a port of this Mac (`ssh -R`), for a CLI on the host to reach Aux's tools: a port on the host's
   * loopback the host picks, added to the host's running ControlMaster and kept while that master lives. */
  const reverse = new Map<string, {master: string; port: number}>();
  async function remoteForward(profile: SshHostProfile, localPort: number): Promise<number> {
    const socketPath = transport.socketFor(profile), env = await transport.getEnv(), key = `${socketPath}\0${localPort}`;
    const control = (operation: string, ...rest: string[]) => transport.runner.capture(transport.sshBinary,
      ['-O', operation, '-S', socketPath, ...rest, '--', sshDestination(profile)], {cwd: '/', env, timeoutMs: 8_000});
    const check = await control('check'), master = /pid=(\d+)/.exec(check.stderr)?.[1];
    if (check.exitCode !== 0 || !master) throw new Error(`Not connected to ${profile.name}.`);
    const known = reverse.get(key);
    if (known?.master === master) return known.port;
    const added = await control('forward', '-R', `0:127.0.0.1:${localPort}`), port = Number(added.stdout.trim());
    if (added.exitCode !== 0 || !Number.isInteger(port) || port < 1) throw new Error(`Couldn’t open a way back to Aux on ${profile.name}: ${added.stderr.trim() || 'ssh refused the forward'}`);
    reverse.set(key, {master, port});
    return port;
  }

  async function stopHostForwards(hostId: string): Promise<void> {
    const ids = [...forwards.values()].filter(entry => entry.record.hostId === hostId).map(entry => entry.record.id);
    await Promise.all(ids.map(stopForward));
  }

  async function closeAll(): Promise<void> {
    await Promise.all([...forwards.keys()].map(stopForward));
  }

  async function discoverRemoteServers(profile: SshHostProfile): Promise<RemoteListeningServer[]> {
    const script = [
      'if command -v ss >/dev/null 2>&1; then ss -tlnpH 2>/dev/null || ss -tlnH 2>/dev/null',
      'elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null',
      'elif [ -r /proc/net/tcp ]; then awk \'NR>1 && $4=="0A" {split($2,a,":"); printf "PORT=%d\\n", strtonum("0x" a[2])}\' /proc/net/tcp 2>/dev/null',
      'fi',
    ].join('; ');
    const result = await transport.exec(profile, script, {timeoutMs: 10_000});
    if (result.exitCode !== 0) return [];
    const active = [...forwards.values()].filter(entry => entry.record.hostId === profile.id && entry.record.mode === 'local');
    return parseRemoteListeners(result.stdout).map(server => {
      const match = active.find(entry => entry.record.remotePort === server.port);
      return {
        ...server,
        forwarded: !!match,
        ...(match ? {forwardId: match.record.id, localPort: match.record.localPort, previewUrl: match.record.previewUrl} : {}),
      };
    });
  }

  return {
    startLocalForward,
    startSocksForward,
    remoteForward,
    stopForward,
    stopHostForwards,
    closeAll,
    discoverRemoteServers,
    list: (hostId?: string): PortForwardRecord[] =>
      [...forwards.values()].map(entry => entry.record).filter(record => !hostId || record.hostId === hostId),
  };
}

export type PortForwardManager = ReturnType<typeof createPortForwardManager>;
