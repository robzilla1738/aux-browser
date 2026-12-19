// Active Tailscale Serve integration: local `tailscale` CLI & CapMap detection,
// 1-click private tailnet HTTPS provisioning (`tailscale serve --bg --https=<port>`),
// scoped teardown (`tailscale serve --https=<port> off`), and a loopback-only WebSocket bridge
// that feeds exclusively into Aux's sealed PQ paired-device peer admission. The CLI runs through the daemon's launcher:
// inside Aux the daemon may not start it itself.
import {accessSync, constants, statSync} from 'node:fs';
import http from 'node:http';
import {homedir} from 'node:os';
import path from 'node:path';
import {WebSocketServer} from 'ws';
import {supervisedProcesses, type CodeProcesses} from '../code/processes.ts';
import {programLauncher, programPath} from '../launch.ts';

export const DEFAULT_TAILSCALE_HTTPS_PORT = 8443;
export const DEFAULT_SEALED_WS_PORT = 21531;
export const SEALED_WS_PATH = '/remote/sealed';

export const TAILSCALE_BINARIES: readonly string[] = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
];

export interface TailscaleServeRoute {
  port: number;
  url: string;
  target: string;
}

export interface TailscaleCapMap {
  https: boolean;
  serve: boolean;
  funnel: boolean;
  rawKeys: string[];
}

export interface TailscaleStatus {
  installed: boolean;
  binaryPath?: string;
  backendState: string | null;
  running: boolean;
  dnsName?: string;
  tailscaleIPs: string[];
  magicDnsSuffix?: string;
  capMap: TailscaleCapMap;
  serve: {
    active: boolean;
    url?: string;
    httpsPort?: number;
    localPort?: number;
    routes: TailscaleServeRoute[];
  };
  error?: string;
}

export interface TailscaleCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type TailscaleExec = (binary: string, args: string[], options: {timeoutMs: number}) => Promise<TailscaleCommandResult>;

const TS_DNS_NAME = /^[a-z\d](?:[a-z\d-]*[a-z\d])?\.[a-z\d](?:[a-z\d-]*[a-z\d])?\.ts\.net$/;
const TS_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The installed CLI: `extraPaths`, Tailscale's own installs, then `searchPath` (the login shell's, as Terminal finds it). */
export function findTailscaleBinary(extraPaths: readonly string[] = [], searchPath = process.env.PATH ?? ''): string | undefined {
  const pathDirs = searchPath.split(':').filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'tailscale'));
  for (const candidate of [...extraPaths, ...TAILSCALE_BINARIES, ...pathDirs]) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function loopbackUrlOf(input: unknown): URL | null {
  if (typeof input !== 'string') return null;
  try {
    const parsed = new URL(input);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !TS_LOOPBACK_HOSTS.has(parsed.hostname)) return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function capMapHas(capMap: Record<string, unknown>, candidates: readonly string[]): boolean {
  for (const [key, value] of Object.entries(capMap)) {
    const lower = key.toLowerCase();
    if (!candidates.some(candidate => lower === candidate || lower.endsWith(`/${candidate}`))) continue;
    if (value === true) return true;
    if (Array.isArray(value) && value.length > 0) return true;
    if (value && typeof value === 'object' && Object.keys(value).length > 0) return true;
  }
  return false;
}

/** Pure parser for `tailscale status --json --peers=false` and `tailscale serve status --json`. */
export function parseTailscaleState(
  statusRaw: unknown,
  serveRaw: unknown,
  options: {binaryPath?: string; expectedHttpsPort?: number; expectedLocalPort?: number} = {},
): TailscaleStatus {
  const status = statusRaw && typeof statusRaw === 'object' ? statusRaw as Record<string, unknown> : {};
  const self = status.Self && typeof status.Self === 'object' ? status.Self as Record<string, unknown> : {};
  const currentTailnet = status.CurrentTailnet && typeof status.CurrentTailnet === 'object'
    ? status.CurrentTailnet as Record<string, unknown>
    : {};

  const backendState = typeof status.BackendState === 'string' ? status.BackendState : null;
  const running = backendState === 'Running';
  const rawDns = typeof self.DNSName === 'string' ? self.DNSName.toLowerCase().replace(/\.$/, '') : '';
  const dnsName = TS_DNS_NAME.test(rawDns) ? rawDns : undefined;
  const tailscaleIPs = Array.isArray(self.TailscaleIPs)
    ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string' && ip.length > 0)
    : [];
  const magicDnsSuffix = typeof currentTailnet.MagicDNSSuffix === 'string' && currentTailnet.MagicDNSSuffix
    ? currentTailnet.MagicDNSSuffix.toLowerCase().replace(/\.$/, '')
    : undefined;

  const rawCapMap = self.CapMap && typeof self.CapMap === 'object' && !Array.isArray(self.CapMap)
    ? self.CapMap as Record<string, unknown>
    : {};
  const rawKeys = Object.keys(rawCapMap).sort();
  const certDomains = Array.isArray(status.CertDomains)
    ? status.CertDomains.filter((domain): domain is string => typeof domain === 'string').map(d => d.toLowerCase().replace(/\.$/, ''))
    : [];
  const httpsCap = Boolean(
    (dnsName && certDomains.includes(dnsName))
    || capMapHas(rawCapMap, ['https', 'https-certs', 'serve'])
    || (running && dnsName && certDomains.length > 0),
  );
  const funnelCap = capMapHas(rawCapMap, ['funnel', 'node-attr-funnel']);

  // Parse active private tailnet Serve HTTPS routes (never Funnel/public routes).
  const routes: TailscaleServeRoute[] = [];
  if (running && dnsName && serveRaw && typeof serveRaw === 'object') {
    const serveObj = serveRaw as Record<string, unknown>;
    const foreground = serveObj.Foreground && typeof serveObj.Foreground === 'object'
      ? Object.values(serveObj.Foreground as Record<string, unknown>)
      : [];
    const configs = [serveObj, ...foreground].filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
    const publicOrigins = new Set<string>();
    for (const config of configs) {
      if (config.AllowFunnel && typeof config.AllowFunnel === 'object') {
        for (const [hostPort, allowed] of Object.entries(config.AllowFunnel as Record<string, unknown>)) {
          if (allowed !== false) publicOrigins.add(hostPort.toLowerCase());
        }
      }
    }
    const byPort = new Map<number, TailscaleServeRoute>();
    const seen = new Set<number>();
    for (const config of configs) {
      const web = config.Web && typeof config.Web === 'object' ? config.Web as Record<string, unknown> : {};
      const tcp = config.TCP && typeof config.TCP === 'object' ? config.TCP as Record<string, {HTTPS?: boolean}> : {};
      for (const [hostPort, entry] of Object.entries(web)) {
        const lower = hostPort.toLowerCase();
        const colon = lower.lastIndexOf(':');
        if (colon <= 0) continue;
        const host = lower.slice(0, colon);
        const port = Number(lower.slice(colon + 1));
        if (host !== dnsName || !Number.isInteger(port) || port < 1 || port > 65535 || lower !== `${dnsName}:${port}`) continue;
        if (seen.has(port)) { byPort.delete(port); continue; }
        seen.add(port);
        if (publicOrigins.has(lower) || tcp[String(port)]?.HTTPS !== true) continue;
        const handlers = entry && typeof entry === 'object' && (entry as {Handlers?: unknown}).Handlers;
        const handlerEntries = handlers && typeof handlers === 'object' ? Object.entries(handlers as Record<string, {Proxy?: unknown}>) : [];
        const rootProxy = handlerEntries.length === 1 ? loopbackUrlOf((handlers as Record<string, {Proxy?: unknown}>)['/']?.Proxy) : null;
        if (!rootProxy) continue;
        byPort.set(port, {
          port,
          url: port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`,
          target: rootProxy.href.replace(/\/$/, ''),
        });
      }
    }
    routes.push(...[...byPort.values()].sort((a, b) => a.port - b.port));
  }

  const expectedHttpsPort = options.expectedHttpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT;
  const matchedRoute = routes.find(route => {
    if (options.expectedLocalPort !== undefined) {
      const parsed = loopbackUrlOf(route.target);
      const targetPort = parsed ? Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) : 0;
      if (targetPort === options.expectedLocalPort) return true;
    }
    return route.port === expectedHttpsPort;
  });

  const serveCap = Boolean(running && dnsName && (httpsCap || routes.length > 0));
  return {
    installed: true,
    ...(options.binaryPath ? {binaryPath: options.binaryPath} : {}),
    backendState,
    running,
    ...(dnsName ? {dnsName} : {}),
    tailscaleIPs,
    ...(magicDnsSuffix ? {magicDnsSuffix} : {}),
    capMap: {https: httpsCap, serve: serveCap, funnel: funnelCap, rawKeys},
    serve: {
      active: !!matchedRoute,
      ...(matchedRoute ? {url: matchedRoute.url, httpsPort: matchedRoute.port} : {}),
      ...(options.expectedLocalPort ? {localPort: options.expectedLocalPort} : {}),
      routes,
    },
  };
}

/** Loopback-only HTTP+WebSocket listener that accepts ONLY `/remote/sealed` and hands every frame
 * straight into Aux's sealed PQ peer admission (zero unsealed endpoints, zero auth weakening). */
export async function startSealedTailscaleBridge(
  openPeer: (send: (text: string) => void, close: (reason?: string) => void) => {receive(text: string): void; close(): void},
  preferredPort = DEFAULT_SEALED_WS_PORT,
): Promise<{port: number; close(): Promise<void>}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
    res.end('Not found');
  });
  const wss = new WebSocketServer({noServer: true, maxPayload: 8 * 1024 * 1024});

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== SEALED_WS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      let peer: {receive(text: string): void; close(): void};
      try {
        peer = openPeer(
          text => { if (ws.readyState === ws.OPEN) ws.send(text); },
          reason => { if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000, reason ?? ''); },
        );
      } catch {
        ws.close(1008, 'sealed peer unavailable');
        return;
      }
      ws.on('message', data => {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.concat(data as Buffer[]).toString('utf8');
        peer.receive(text);
      });
      ws.on('close', () => peer.close());
      ws.on('error', () => peer.close());
    });
  });

  const listenOn = (port: number) => new Promise<number>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

  let boundPort: number;
  try {
    boundPort = await listenOn(preferredPort);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && preferredPort !== 0) {
      boundPort = await listenOn(0);
    } else {
      throw error;
    }
  }

  return {
    port: boundPort,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** The CLI through `runner`, else the daemon's launcher (launch.ts `programLauncher`).
 * Runs `unconfined: true` so the macOS Tailscale CLI can reach its App Group container and local IPC socket. */
function defaultTailscaleExec(runner?: CodeProcesses): TailscaleExec {
  return async (binary, args, {timeoutMs}) => {
    const env: Record<string, string> = {
      HOME: process.env.HOME || homedir(),
      PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
      TAILSCALE_BE_CLI: '1',
      ...(process.env.USER ? {USER: process.env.USER} : {}),
      ...(process.env.LOGNAME ? {LOGNAME: process.env.LOGNAME} : {}),
      ...(process.env.TMPDIR ? {TMPDIR: process.env.TMPDIR} : {}),
    };
    const res = await (runner ?? supervisedProcesses(await programLauncher())).capture(binary, args, {
      cwd: '/',
      env,
      timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      unconfined: true,
    });
    return {exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr || res.error?.message || ''};
  };
}

export interface TailscaleServeManagerOptions {
  runner?: CodeProcesses;
  exec?: TailscaleExec;
  findBinary?: () => string | undefined | Promise<string | undefined>;
  openSealedPeer?: (send: (text: string) => void, close: (reason?: string) => void) => {receive(text: string): void; close(): void};
  preferredLocalPort?: number;
  logger?: {info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void};
}

export function createTailscaleServeManager(options: TailscaleServeManagerOptions = {}) {
  const exec = options.exec ?? defaultTailscaleExec(options.runner);
  const locate = options.findBinary ?? (async () => findTailscaleBinary([], await programPath()));
  let activeBridge: {port: number; httpsPort: number; close(): Promise<void>} | undefined;
  let lastActiveUrl: string | undefined;

  async function status(httpsPort = activeBridge?.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT): Promise<TailscaleStatus> {
    const binary = await locate();
    if (!binary) {
      lastActiveUrl = undefined;
      return {
        installed: false,
        backendState: null,
        running: false,
        tailscaleIPs: [],
        capMap: {https: false, serve: false, funnel: false, rawKeys: []},
        serve: {active: false, routes: []},
      };
    }
    try {
      const [statusRes, serveRes] = await Promise.all([
        exec(binary, ['status', '--json', '--peers=false'], {timeoutMs: 4_000}),
        exec(binary, ['serve', 'status', '--json'], {timeoutMs: 4_000}),
      ]);
      if (statusRes.exitCode !== 0) {
        lastActiveUrl = undefined;
        return {
          installed: true,
          binaryPath: binary,
          backendState: null,
          running: false,
          tailscaleIPs: [],
          capMap: {https: false, serve: false, funnel: false, rawKeys: []},
          serve: {active: false, routes: []},
          error: statusRes.stderr.trim() || 'Tailscale did not respond.',
        };
      }
      const parsedStatus = JSON.parse(statusRes.stdout || '{}');
      const parsedServe = serveRes.exitCode === 0 && serveRes.stdout.trim() ? JSON.parse(serveRes.stdout) : {};
      const state = parseTailscaleState(parsedStatus, parsedServe, {
        binaryPath: binary,
        expectedHttpsPort: httpsPort,
        ...(activeBridge ? {expectedLocalPort: activeBridge.port} : {}),
      });
      lastActiveUrl = state.serve.active ? state.serve.url : undefined;
      return state;
    } catch (error) {
      lastActiveUrl = undefined;
      return {
        installed: true,
        binaryPath: binary,
        backendState: null,
        running: false,
        tailscaleIPs: [],
        capMap: {https: false, serve: false, funnel: false, rawKeys: []},
        serve: {active: false, routes: []},
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function enable(httpsPort = DEFAULT_TAILSCALE_HTTPS_PORT): Promise<TailscaleStatus> {
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
      throw new Error('Tailscale HTTPS port must be between 1 and 65535.');
    }
    const current = await status(httpsPort);
    if (!current.installed || !current.binaryPath) {
      throw new Error('Install Tailscale on this Mac to enable Tailscale Serve.');
    }
    if (!current.running) {
      throw new Error(`Tailscale is not running (${current.backendState ?? 'stopped'}). Connect Tailscale first.`);
    }
    if (!current.dnsName) {
      throw new Error('Enable MagicDNS in your Tailscale admin console to provision HTTPS.');
    }
    if (!current.capMap.https) {
      throw new Error('Enable HTTPS certificates in your Tailscale admin console before turning on Tailscale Serve.');
    }

    let localPort = activeBridge?.port ?? options.preferredLocalPort ?? DEFAULT_SEALED_WS_PORT;
    let startedHere = false;
    if (!activeBridge && options.openSealedPeer) {
      const bridge = await startSealedTailscaleBridge(options.openSealedPeer, localPort);
      activeBridge = {...bridge, httpsPort};
      localPort = bridge.port;
      startedHere = true;
    } else if (activeBridge) {
      activeBridge.httpsPort = httpsPort;
    }

    const target = `http://127.0.0.1:${localPort}`;
    // Strictly private tailnet HTTPS (`--bg --https=<port>`); NEVER passes `--funnel`.
    const provisioned = await exec(
      current.binaryPath,
      ['serve', '--bg', `--https=${httpsPort}`, target],
      {timeoutMs: 12_000},
    );
    if (provisioned.exitCode !== 0) {
      if (startedHere && activeBridge) {
        await activeBridge.close().catch(() => undefined);
        activeBridge = undefined;
      }
      throw new Error(provisioned.stderr.trim() || `tailscale serve failed (exit ${provisioned.exitCode}).`);
    }
    return status(httpsPort);
  }

  async function disable(httpsPort = activeBridge?.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT): Promise<TailscaleStatus> {
    const binary = await locate();
    if (binary) {
      // Scoped teardown of only Aux's HTTPS port — never resets unrelated user Serve entries.
      const res = await exec(binary, ['serve', `--https=${httpsPort}`, 'off'], {timeoutMs: 8_000});
      if (res.exitCode !== 0) {
        options.logger?.warn?.('[RemoteControl] tailscale serve teardown returned non-zero', {httpsPort, stderr: res.stderr.trim()});
      }
    }
    if (activeBridge) {
      const closing = activeBridge;
      activeBridge = undefined;
      await closing.close().catch(() => undefined);
    }
    return status(httpsPort);
  }

  async function stop(): Promise<void> {
    lastActiveUrl = undefined;
    if (activeBridge) {
      const closing = activeBridge;
      activeBridge = undefined;
      await closing.close().catch(() => undefined);
    }
  }

  async function reconcile(httpsPort = activeBridge?.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT): Promise<TailscaleStatus> {
    const current = await status(httpsPort);
    if (current.serve.active && !activeBridge && options.openSealedPeer) {
      const matched = current.serve.routes.find(route => route.port === (current.serve.httpsPort ?? httpsPort));
      const parsedTarget = matched ? loopbackUrlOf(matched.target) : null;
      const targetPort = parsedTarget ? Number(parsedTarget.port || 0) : 0;
      const expectedLocal = options.preferredLocalPort ?? DEFAULT_SEALED_WS_PORT;
      if (targetPort === expectedLocal) {
        try {
          const bridge = await startSealedTailscaleBridge(options.openSealedPeer, targetPort);
          activeBridge = {...bridge, httpsPort: matched!.port};
        } catch (error) {
          options.logger?.warn?.('[RemoteControl] could not rebind Tailscale sealed bridge', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return current;
  }

  return {
    status,
    reconcile,
    enable,
    disable,
    stop,
    activeBridgePort: () => activeBridge?.port,
    activeUrl: () => lastActiveUrl,
  };
}

export type TailscaleServeManager = ReturnType<typeof createTailscaleServeManager>;
