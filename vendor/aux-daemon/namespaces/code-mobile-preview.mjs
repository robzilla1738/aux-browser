import {createHash} from 'node:crypto';
import {launcher, toolEnv, which} from './code-git.mjs';
import {sharedRefresh} from './code-status.mjs';

const tailscaleBinaries = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
];
const entries = value => value && typeof value === 'object' ? Object.entries(value) : [];

function loopbackURL(input) {
  if (typeof input !== 'string') return null;
  try {
    const url = new URL(input);
    return ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      !url.username && !url.password ? url : null;
  } catch { return null; }
}

const effectivePort = url => Number(url.port || (url.protocol === 'https:' ? 443 : 80));

/** The device's own existing Tailscale Serve HTTPS origins. The whole origin must belong to this mapping,
 * with no other path handlers and no Funnel access in any foreground or background config. */
export function privateServeRoutes(status, serve) {
  const name = typeof status?.Self?.DNSName === 'string' ? status.Self.DNSName.toLowerCase().replace(/\.$/, '') : '';
  if (status?.BackendState !== 'Running' || !/^[a-z\d](?:[a-z\d-]*[a-z\d])?\.[a-z\d](?:[a-z\d-]*[a-z\d])?\.ts\.net$/.test(name) || !serve) return [];

  const configs = [serve, ...entries(serve.Foreground).map(([, config]) => config)].filter(Boolean);
  const publicOrigins = new Set(configs.flatMap(config => entries(config.AllowFunnel)
    .filter(([, allowed]) => allowed !== false).map(([hostPort]) => hostPort.toLowerCase())));
  const routes = new Map(), used = new Set();
  for (const config of configs) {
    for (const [hostPort, web] of entries(config.Web)) {
      const [host, portText] = hostPort.toLowerCase().split(':');
      const port = Number(portText);
      if (host !== name || !Number.isInteger(port) || port < 1 || port > 65535 || hostPort.toLowerCase() !== `${name}:${port}`) continue;
      if (used.has(port)) { routes.delete(port); continue; }
      used.add(port);
      const mounts = entries(web?.Handlers);
      const backend = loopbackURL(web?.Handlers?.['/']?.Proxy);
      if (publicOrigins.has(hostPort.toLowerCase()) || config.TCP?.[port]?.HTTPS !== true ||
        mounts.length !== 1 || !backend || !['127.0.0.1', 'localhost'].includes(backend.hostname) ||
        backend.pathname !== '/' || backend.search || backend.hash) continue;
      const mobileURL = new URL(`https://${name}:${port}`);
      routes.set(port, {id: `serve:${port}`, mobileURL: mobileURL.href, backend});
    }
  }
  return [...routes.values()];
}

export function mobilePreviews(routes, servers, ready) {
  const readyURL = loopbackURL(ready?.url);
  return routes.flatMap(({id, mobileURL, backend}) => {
    const port = effectivePort(backend), server = servers.find(server => server.port === port);
    if (!server) return [];
    const local = new URL(backend);
    local.hostname = 'localhost';
    const marked = readyURL && readyURL.protocol === local.protocol && effectivePort(readyURL) === port;
    return [{id, title: server.command || `Port ${port}`, localURL: local.href, mobileURL,
      ...marked ? {readyAt: ready.at, readyURL: readyURL.href} : {}}];
  });
}

/** A listener's preview id: its pid, port and socket (lsof's kernel id for it, code-status.mjs `listeners`), so a server
 * that listens again, or a reused pid on the same port, never answers an earlier link. */
export function pairedPreviewId(server) {
  if (typeof server.socket !== 'string' || !server.socket) return undefined;
  return createHash('sha256').update(`${server.pid}:${server.socket}:${server.port}`).digest('hex').slice(0, 32);
}

export function pairedPreviews(sessionId, servers, ready) {
  const readyURL = loopbackURL(ready?.url);
  return servers.flatMap(server => {
    const id = pairedPreviewId(server);
    if (!id) return [];
    const marked = readyURL?.protocol === 'http:' && effectivePort(readyURL) === server.port;
    return [{id, title: server.command || `Port ${server.port}`, localURL: `http://localhost:${server.port}/`,
      openPath: `/sessions/${encodeURIComponent(sessionId)}/previews/${id}`,
      ...marked ? {readyAt: ready.at, readyURL: readyURL.href} : {}}];
  });
}

/** Passive read shared across chat polls. Run the installed client outside the project with a bounded output.
 * This never grants Tailscale access or changes Serve configuration. */
const serveStatus = sharedRefresh(async () => {
  const client = tailscaleBinaries.map(file => which(file)).find(Boolean);
  if (!client) return [];
  const {HOME} = await toolEnv();
  const options = {cwd: '/', env: {HOME, PATH: '/usr/bin:/bin', TAILSCALE_BE_CLI: '1'}, timeoutMs: 3000, maxBytes: 2 * 1024 * 1024};
  const processes = launcher();
  try {
    const [status, serve] = await Promise.all([
      processes.capture(client, ['status', '--json', '--peers=false'], options),
      processes.capture(client, ['serve', 'status', '--json'], options),
    ]);
    return status.exitCode === 0 && serve.exitCode === 0 ? privateServeRoutes(JSON.parse(status.stdout), JSON.parse(serve.stdout)) : [];
  } catch { return []; }
}, 2000);

export async function availableMobilePreviews(servers, ready) {
  return servers.length ? mobilePreviews(await serveStatus.get('machine'), servers, ready) : [];
}
