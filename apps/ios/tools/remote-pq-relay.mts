// Local Worker test process started by remote-pq-mac-harness.mjs.
// The first argument is an explicitly supplied service package directory.
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const [service, port, controlPort, hostId] = process.argv.slice(2);
const src = path.resolve(service, 'src');
const cloud = createRequire(path.resolve(service, 'package.json'));
const { build } = cloud('esbuild') as typeof import('esbuild');
const { convertV4MiniflareOptions, Miniflare, Response: WorkerdResponse } = cloud('miniflare') as typeof import('miniflare');
const SECRET = 'synthetic-relay-secret-not-a-credential-0123';
process.env.AUX_REMOTE_RELAY_SECRET = SECRET;
const { internalKey, signHostToken } = await import(path.join(src, 'remote-tokens.ts'));

const script = (await build({
  stdin: { resolveDir: src, loader: 'ts', contents: `import {routeRelay} from './relay-object';
export {RemoteHostRelay} from './relay-object';
export default {fetch(request, env) { return routeRelay(request, env) ?? new Response(null, {status: 404}); }};` },
  bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'import'],
  external: ['cloudflare:workers', 'node:*'],
})).outputFiles[0]!.text;

const api = async (request: Request) => {
  if (request.headers.get('x-aux-relay-key') !== internalKey()) return Response.json({}, { status: 404 });
  const input = await request.json() as { hostId: string; sessions: string[] }, route = new URL(request.url).pathname;
  if (route.endsWith('/presence')) return Response.json({ current: true });
  if (route.endsWith('/sessions')) return Response.json({ current: input.sessions });
  if (request.headers.get('authorization') !== 'Bearer good-token') return Response.json({ error: 'Sign in to continue.', code: 'ACCESS_TOKEN_INVALID' }, { status: 401 });
  return input.hostId === hostId ? Response.json({ userId: 'u1', hostId, sessionId: 'session-1' }) : Response.json({ error: 'Host not found.', code: 'HOST_FORBIDDEN' }, { status: 404 });
};
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'aux-cloud', modules: true, script, compatibilityDate: '2026-11-04', compatibilityFlags: ['nodejs_compat'],
  host: '127.0.0.1', port: Number(port),
  durableObjects: { AUX_REMOTE_HOSTS: 'RemoteHostRelay' },
  bindings: { AUX_REMOTE_RELAY_SECRET: SECRET, AUX_API_ORIGIN: 'https://api.invalid' },
  serviceBindings: {
    WORKER_SELF_REFERENCE: async (request: Request) => {
      const answer = await api(new Request(request.url, { method: request.method, headers: request.headers as HeadersInit, body: await request.text() }));
      return new WorkerdResponse(await answer.text(), { status: answer.status, headers: Object.fromEntries(answer.headers) });
    },
  },
} as never));
const url = await mf.ready;
http.createServer(async (_request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ hostId, ...await signHostToken(hostId, 'u1', 1) }));
}).listen(Number(controlPort), '127.0.0.1');
process.stdout.write(JSON.stringify({ ev: 'ready', relay: url.origin }) + '\n');
const stop = async () => { await mf.dispose(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
