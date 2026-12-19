/** MCP stdio uses the same supervised child boundary as locally connected agents. */
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {resolveCommand, searchPath, userLoginPath} from './detect.mjs';
import {launch} from './process.mjs';

export {userLoginPath};
/** The supervised launcher, for the daemon's own commands: the native policy refuses a direct spawn. */
export {capture, launch, terminate} from './process.mjs';

/** Resolves Aux's bundled Node runtime binary. Inside packaged `Aux Daemon.app`, `process.execPath` is the
 * native embedded daemon binary while the standalone Node runtime lives at `<aux>/agent-runtime/node/bin/node`.
 * Outside the app bundle (dev/CI/tests), `process.execPath` is already Node. */
export function bundledNode(execPath = process.execPath, {searchDirs} = {}) {
  const parts = execPath.split(path.sep), app = parts.lastIndexOf('Aux Daemon.app');
  if (app >= 2) {
    const bundled = path.join(parts.slice(0, app - 2).join(path.sep) || path.sep, 'agent-runtime', 'node', 'bin', 'node');
    if (existsSync(bundled)) return bundled;
    const found = resolveCommand(['node'], searchDirs ?? searchPath());
    if (found) return found;
  }
  return execPath;
}

/** Persistent HTTP keep-alive stdio-to-Streamable-HTTP MCP bridge run on Aux's bundled Node runtime.
 * Eliminates per-call `/bin/sh` + `/usr/bin/curl` subprocess forks, reuses keep-alive loopback TCP sockets,
 * runs parallel `tools/call` requests concurrently without head-of-line blocking, and relays server-sent
 * `notifications/tools/list_changed` events when advertised by `initialize`. Token travels only in env. */
export const STDIO_MCP_BRIDGE = `import http from 'node:http';
import https from 'node:https';
import {createInterface} from 'node:readline';

const urlText = process.env.AUX_MCP_URL;
const token = process.env.AUX_MCP_TOKEN ?? '';
if (!urlText) process.exit(1);

const endpoint = new URL(urlText);
const transport = endpoint.protocol === 'https:' ? https : http;
const agent = new transport.Agent({keepAlive: true, keepAliveMsecs: 30000, maxSockets: 8});
const inFlight = new Set();
let sessionId;
let sseRequest = null;
let sseOpening = null;
let listChangedEnabled = false;
let closing = false;

const writeLine = text => {
  if (!text) return;
  process.stdout.write(text.endsWith('\\n') ? text : text + '\\n');
};

function parseSse(body) {
  const out = [];
  for (const raw of body.split(/\\r?\\n/)) {
    if (!raw.startsWith('data:')) continue;
    const data = raw.slice(5).trim();
    if (data) out.push(data);
  }
  return out;
}

function openNotifications() {
  if (closing || !listChangedEnabled) return Promise.resolve();
  if (sseRequest) return sseOpening ?? Promise.resolve();
  let ready;
  const opening = new Promise(resolve => { ready = resolve; });
  const finishReady = () => { if (ready) { const fn = ready; ready = null; fn(); } };
  const headers = {authorization: 'Bearer ' + token, accept: 'text/event-stream', connection: 'keep-alive',
    ...(sessionId ? {'mcp-session-id': sessionId} : {})};
  let gotResponse = false;
  const req = transport.request(endpoint, {method: 'GET', agent, headers}, res => {
    gotResponse = true;
    const clear = () => {
      if (sseRequest === req) { sseRequest = null; sseOpening = null; }
      finishReady();
    };
    if (res.statusCode !== 200 || !String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
      res.once('end', clear);
      res.once('close', clear);
      res.once('error', clear);
      res.resume();
      clear();
      return;
    }
    finishReady();
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) writeLine(data);
        }
      }
    });
    res.once('end', clear);
    res.once('close', clear);
    res.once('error', clear);
  });
  req.once('error', () => {
    if (sseRequest === req) { sseRequest = null; sseOpening = null; }
    finishReady();
  });
  req.once('close', () => {
    if (!gotResponse && sseRequest === req) { sseRequest = null; sseOpening = null; }
    finishReady();
  });
  req.end();
  sseRequest = req;
  sseOpening = opening;
  return opening;
}

function post(line) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    const payload = Buffer.from(line, 'utf8');
    const headers = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      connection: 'keep-alive',
      'content-length': payload.byteLength,
      ...(sessionId ? {'mcp-session-id': sessionId} : {}),
    };
    const req = transport.request(endpoint, {method: 'POST', agent, headers}, res => {
      const sid = res.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) sessionId = sid;
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', fail);
      res.on('close', () => {
        if (!res.complete) fail(new Error('HTTP response closed prematurely'));
      });
      res.on('end', () => {
        if (!res.complete) return fail(new Error('HTTP response ended prematurely'));
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 202 || !body.trim()) {
          if (listChangedEnabled && !sseRequest && !closing) openNotifications();
          return done([]);
        }
        const contentType = String(res.headers['content-type'] ?? '');
        if (contentType.includes('text/event-stream')) {
          if (listChangedEnabled && !sseRequest && !closing) openNotifications();
          return done(parseSse(body));
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const parsed = JSON.parse(body);
            if (parsed?.result?.capabilities?.tools?.listChanged === true) listChangedEnabled = true;
            if (listChangedEnabled && !sseRequest && !closing) openNotifications();
            return done([JSON.stringify(parsed)]);
          } catch {
            if (listChangedEnabled && !sseRequest && !closing) openNotifications();
            return done([body.trim()]);
          }
        }
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && parsed.error) return done([JSON.stringify(parsed)]);
        } catch {}
        fail(new Error('HTTP ' + res.statusCode + ': ' + body.slice(0, 200)));
      });
    });
    req.on('error', fail);
    req.end(payload);
  });
}

async function handle(line, parsed) {
  try {
    if (listChangedEnabled && !sseRequest && !closing) await openNotifications();
    for (const out of await post(line)) writeLine(out);
  } catch (error) {
    if (parsed && parsed.id !== undefined) {
      writeLine(JSON.stringify({jsonrpc: '2.0', id: parsed.id, error: {code: -32000, message: error instanceof Error ? error.message : String(error)}}));
    }
  }
}

process.stdout.on('error', () => {});
const rl = createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const raw of rl) {
  const line = raw.trim();
  if (!line) continue;
  let parsed = null;
  try { parsed = JSON.parse(line); } catch {}
  if (parsed?.method === 'tools/call') {
    const task = handle(line, parsed).finally(() => inFlight.delete(task));
    inFlight.add(task);
  } else {
    await handle(line, parsed);
  }
}
closing = true;
await Promise.allSettled(inFlight);
sseRequest?.destroy();
agent.destroy();
`;

/** Writes a uniquely named persistent Node stdio MCP bridge script into `directory` and returns `{file, server}` for ACP `mcpServers`. */
export function writeStdioMcpBridge(directory, mcp, {name = 'aux', execPath = process.execPath} = {}) {
  const file = path.join(directory, `aux-mcp-bridge-${randomBytes(6).toString('hex')}.mjs`);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  writeFileSync(file, STDIO_MCP_BRIDGE, {mode: 0o700});
  return {file, server: {name, command: bundledNode(execPath), args: [file],
    env: [{name: 'AUX_MCP_URL', value: mcp.url}, {name: 'AUX_MCP_TOKEN', value: mcp.token}]}};
}

export function launchMcp(command, args, {cwd, env}) {
  const file = command.includes('/')
    ? path.resolve(cwd ?? process.cwd(), command)
    : resolveCommand([command], searchPath((env.PATH ?? '').split(path.delimiter)));
  if (!file) throw Error(`MCP command not found: ${command}`);
  return launch(file, args, {cwd, env, stdin: 'pipe'});
}
