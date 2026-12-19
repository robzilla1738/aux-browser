/** Persistent OpenCode v2 HTTP/SSE server driver (`opencode serve --hostname 127.0.0.1 --port 0`).
 * Shares one managed OpenCode server process across projects & sessions, streaming live text, reasoning,
 * tool/shell progress deltas, retries, usage, permissions, and form questions over `/api/event` SSE.
 * Automatically caches fallback to `opencode acp` when the binary does not support `serve` or `/api/info`. */
import {createHash, randomBytes} from 'node:crypto';
import {statSync} from 'node:fs';
import {launch, terminate} from './process.mjs';
import {MCP_SERVER_NAME, autonomous, isAuxTool, unconfined} from './rpc.mjs';

const START_TIMEOUT_MS = 6000;
const IDLE_TTL_MS = 15 * 60_000;
const LISTEN_RE = /http:\/\/127\.0\.0\.1:(\d+)/;

/** Active persistent servers keyed by `(file, trustKey, envHash)`. */
const servers = new Map();
/** Binaries (by `file:mtimeMs`) known not to serve OpenCode v2 HTTP API -> instant ACP fallback. */
const unsupportedBins = new Map();

const envKeyOf = (file, env, trusted) => {
  const relevant = [
    file,
    trusted ? 'trusted' : 'untrusted',
    env.XDG_CONFIG_HOME ?? '',
    env.XDG_DATA_HOME ?? '',
    env.OPENCODE_CONFIG_CONTENT ?? '',
    env.OPENCODE_DISABLE_PROJECT_CONFIG ?? '',
  ];
  return createHash('sha256').update(JSON.stringify(relevant)).digest('hex').slice(0, 16);
};

const binStamp = file => {
  try { return `${file}:${statSync(file).mtimeMs}`; } catch { return file; }
};

/* See THIRD_PARTY.md for applicable source credits. */
export function parseOpenCodeModelRef(modelId, effort) {
  if (!modelId || typeof modelId !== 'string') return undefined;
  const slash = modelId.indexOf('/');
  if (slash <= 0 || slash >= modelId.length - 1) return undefined;
  const ref = {providerID: modelId.slice(0, slash), id: modelId.slice(slash + 1)};
  if (effort && effort !== 'default' && effort !== 'off') ref.variant = effort;
  return ref;
}

/** Build OpenCode v2 `Permission.Ruleset` matching Aux's access mode. */
export function openCodePermissions(request) {
  if (request.noTools) return [{action: '*', resource: '*', effect: 'deny'}];
  if (autonomous(request)) return undefined;
  return [
    {action: 'edit', resource: '*', effect: 'ask'},
    {action: 'shell', resource: '*', effect: 'ask'},
    {action: 'external_directory', resource: '*', effect: 'ask'},
  ];
}

/** Normalize one OpenCode v2 SSE event payload into Aux stream events (or control actions). */
export function mapOpenCodeEvent(raw) {
  if (!raw || typeof raw !== 'object') return {sessionId: undefined, events: []};
  const type = typeof raw.type === 'string' ? raw.type : '';
  const props = raw.data && typeof raw.data === 'object'
    ? raw.data
    : raw.properties && typeof raw.properties === 'object'
      ? raw.properties
      : raw;
  const sessionId = props.sessionID ?? props.sessionId ?? props.info?.sessionID ?? props.info?.id ?? raw.sessionID ?? raw.sessionId;
  const messageId = typeof props.messageID === 'string' ? props.messageID
    : typeof props.messageId === 'string' ? props.messageId : undefined;

  switch (type) {
    case 'session.text.delta': {
      const delta = props.delta ?? props.text ?? '';
      return {sessionId, messageId, events: delta ? [{type: 'text', delta: String(delta)}] : []};
    }
    case 'session.reasoning.delta': {
      const delta = props.delta ?? props.text ?? '';
      return {sessionId, messageId, events: delta ? [{type: 'reasoning', delta: String(delta)}] : []};
    }
    case 'session.tool.called': {
      const id = String(props.callID ?? props.toolCallId ?? props.id ?? '');
      const name = String(props.tool ?? props.name ?? 'tool');
      const input = props.input && typeof props.input === 'object' ? props.input : {};
      return {sessionId, events: id ? [{type: 'tool', phase: 'start', id, name, input}] : []};
    }
    case 'session.tool.progress': {
      const id = String(props.callID ?? props.toolCallId ?? props.id ?? '');
      const name = String(props.tool ?? props.name ?? 'tool');
      const delta = typeof props.delta === 'string' ? props.delta
        : typeof props.outputDelta === 'string' ? props.outputDelta
          : typeof props.chunk === 'string' ? props.chunk : undefined;
      const output = typeof props.output === 'string' ? props.output : undefined;
      if (!id || (delta === undefined && output === undefined)) return {sessionId, events: []};
      return {sessionId, events: [{type: 'tool', phase: 'progress', id, name, ...(delta !== undefined ? {outputDelta: delta} : {output})}]};
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const id = String(props.callID ?? props.toolCallId ?? props.id ?? '');
      const name = String(props.tool ?? props.name ?? 'tool');
      const isError = type === 'session.tool.failed' || props.isError === true;
      const output = typeof props.output === 'string' ? props.output
        : typeof props.error === 'string' ? props.error
          : props.result !== undefined ? (typeof props.result === 'string' ? props.result : JSON.stringify(props.result)) : '';
      return {sessionId, events: id ? [{type: 'tool', phase: 'end', id, name, output, isError}] : []};
    }
    case 'session.shell.started': {
      const id = String(props.id ?? props.shellID ?? props.callID ?? '');
      const command = typeof props.command === 'string' ? props.command : '';
      return {sessionId, events: id ? [{type: 'tool', phase: 'start', id, name: 'shell', input: command ? {command} : {}}] : []};
    }
    case 'session.shell.ended': {
      const id = String(props.id ?? props.shellID ?? props.callID ?? '');
      const output = typeof props.output === 'string' ? props.output : '';
      const isError = typeof props.exitCode === 'number' && props.exitCode !== 0;
      return {sessionId, events: id ? [{type: 'tool', phase: 'end', id, name: 'shell', output, isError}] : []};
    }
    case 'session.renamed': {
      const title = typeof props.title === 'string' ? props.title.trim() : '';
      return {sessionId, events: title ? [{type: 'title', title}] : []};
    }
    case 'session.retry.scheduled': {
      const attempt = Number(props.attempt ?? 1);
      const retryAt = typeof props.retryAt === 'string' ? props.retryAt
        : Number.isFinite(props.next) ? new Date(props.next).toISOString() : new Date(Date.now() + 2000).toISOString();
      const message = typeof props.message === 'string' ? props.message : 'Retrying…';
      return {sessionId, events: [{type: 'retry', attempt, retryAt, message}]};
    }
    case 'session.usage.updated':
    case 'session.usage.recorded': {
      const usage = props.usage && typeof props.usage === 'object' ? props.usage : props;
      const input = Number(usage.input ?? usage.inputTokens ?? usage.input_tokens ?? 0);
      const output = Number(usage.output ?? usage.outputTokens ?? usage.output_tokens ?? 0);
      const cacheRead = Number(usage.cacheRead ?? usage.cache?.read ?? 0);
      const cacheWrite = Number(usage.cacheWrite ?? usage.cache?.write ?? 0);
      const used = Number(usage.contextUsed ?? props.contextUsed ?? (input + cacheRead));
      const size = Number(usage.contextSize ?? props.contextSize ?? 0);
      const events = [];
      if (input || output || cacheRead || cacheWrite) events.push({type: 'usage', input, output, cacheRead, cacheWrite});
      if (used > 0 && size > 0) events.push({type: 'context', used, size});
      return {sessionId, events};
    }
    case 'session.execution.succeeded':
    case 'session.idle':
      return {sessionId, events: [{type: 'done', reason: 'end'}]};
    case 'session.execution.interrupted':
      return {sessionId, events: [{type: 'done', reason: 'cancelled'}]};
    case 'session.execution.failed':
    case 'session.error': {
      const msg = typeof props.error === 'string' ? props.error
        : typeof props.error?.message === 'string' ? props.error.message
          : typeof props.message === 'string' ? props.message : 'OpenCode execution failed.';
      return {sessionId, events: [{type: 'error', code: 'opencode', message: msg}]};
    }
    case 'permission.asked':
    case 'session.permission.create':
      return {sessionId, events: [], permission: props};
    case 'form.created':
    case 'session.form.create':
      return {sessionId, events: [], form: props};
    default:
      return {sessionId, events: []};
  }
}

/** Convert an OpenCode v2 `permission.asked` payload into an Aux approval request. */
function toApprovalRequest(perm, cwd) {
  const action = String(perm.action ?? perm.permission ?? perm.tool ?? 'tool');
  const resource = typeof perm.resource === 'string' ? perm.resource : typeof perm.pattern === 'string' ? perm.pattern : '';
  if (action === 'shell' || action === 'bash') {
    return {kind: 'command', command: resource || String(perm.command ?? ''), ...(cwd ? {cwd} : {}), ...(perm.title ? {reason: perm.title} : {})};
  }
  if (action === 'edit' || action === 'write') {
    return {kind: 'write', path: resource || '.', ...(perm.title ? {reason: perm.title} : {})};
  }
  if (action === 'external_directory' || action === 'read') {
    return {kind: 'read', path: resource || '.', ...(perm.title ? {reason: perm.title} : {})};
  }
  return {kind: 'tool', name: action, input: perm.metadata ?? (resource ? {resource} : {})};
}

/** Start and verify a persistent `opencode serve` instance, returning a live server handle or `null` on unsupported/failure. */
async function startServer({file, env, cwd, key, unconfinedLaunch, fetchFn = globalThis.fetch, signal}) {
  const stamp = binStamp(file);
  if (unsupportedBins.has(stamp) || signal?.aborted) return null;
  const password = randomBytes(24).toString('base64url');
  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const serverEnv = {...env, OPENCODE_SERVER_PASSWORD: password};
  let child;
  try {
    child = launch(file, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd, env: serverEnv, stdin: 'ignore', unconfined: unconfinedLaunch,
    });
  } catch {
    return null;
  }

  let aborted = false;
  const baseUrl = await new Promise(resolve => {
    let text = '', settled = false;
    const done = url => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onExit);
      signal?.removeEventListener('abort', onAbort);
      resolve(url);
    };
    const onData = chunk => {
      text += String(chunk);
      const match = LISTEN_RE.exec(text);
      if (match) done(match[0]);
      if (text.length > 16384) text = text.slice(-8192);
    };
    const onExit = () => done(null);
    const onAbort = () => { aborted = true; done(null); };
    const timer = setTimeout(() => done(null), START_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onExit);
    signal?.addEventListener('abort', onAbort, {once: true});
  });

  if (!baseUrl) {
    if (!aborted) unsupportedBins.set(stamp, true);
    await terminate(child).catch(() => {});
    return null;
  }

  // Verify `/api/info` answers JSON so we know this is OpenCode v2's HTTP API.
  let info;
  try {
    const res = await fetchFn(`${baseUrl}/api/info`, {
      headers: {Authorization: authHeader, Accept: 'application/json'},
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw Error(`HTTP ${res.status}`);
    info = await res.json();
  } catch {
    unsupportedBins.set(stamp, true);
    await terminate(child).catch(() => {});
    return null;
  }

  const listeners = new Map();
  const sseAbort = new AbortController();
  const handle = {
    key,
    file,
    child,
    pid: child.pid ?? 0,
    baseUrl,
    authHeader,
    info,
    cwd,
    startedAt: Date.now(),
    activeTurns: new Set(),
    lastSessionId: null,
    lastModel: null,
    lastEffort: null,
    mcpStatus: 'none',
    idleTimer: null,
    closed: false,
    fetch: fetchFn,
    async api(method, route, body, signal) {
      const res = await fetchFn(`${baseUrl}${route}`, {
        method,
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
          ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
        },
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
        ...(signal ? {signal} : {}),
      });
      const raw = await res.text();
      if (!res.ok) {
        let message = raw.trim() || `OpenCode server returned HTTP ${res.status}`;
        try { const parsed = JSON.parse(raw); if (parsed?.message) message = parsed.message; } catch {}
        throw Object.assign(Error(message), {status: res.status});
      }
      return raw.trim() ? JSON.parse(raw) : {};
    },
    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, set = new Set());
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(sessionId);
      };
    },
    touchIdle() {
      clearTimeout(handle.idleTimer);
      if (handle.activeTurns.size || handle.closed) return;
      handle.idleTimer = setTimeout(() => { void handle.close(); }, IDLE_TTL_MS);
      handle.idleTimer.unref?.();
    },
    async close() {
      if (handle.closed) return;
      handle.closed = true;
      clearTimeout(handle.idleTimer);
      if (servers.get(key) === handle) servers.delete(key);
      sseAbort.abort();
      await terminate(child).catch(() => {});
    },
  };

  child.once('exit', () => {
    handle.closed = true;
    clearTimeout(handle.idleTimer);
    if (servers.get(key) === handle) servers.delete(key);
    sseAbort.abort();
    for (const set of listeners.values()) {
      for (const fn of set) fn({type: 'server.closed'});
    }
  });

  // Start background SSE reader loop for `/api/event`.
  const dispatchSse = rawLine => {
    let parsed;
    try { parsed = JSON.parse(rawLine); } catch { return; }
    const mapped = mapOpenCodeEvent(parsed);
    if (mapped.sessionId && listeners.has(mapped.sessionId)) {
      for (const fn of listeners.get(mapped.sessionId)) fn(mapped);
    }
  };
  void (async () => {
    while (!handle.closed) {
      try {
        const res = await fetchFn(`${baseUrl}/api/event`, {
          headers: {Authorization: authHeader, Accept: 'text/event-stream'},
          signal: sseAbort.signal,
        });
        if (!res.ok || !res.body) throw Error(`SSE ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          buf += decoder.decode(value, {stream: true});
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim();
              if (payload) dispatchSse(payload);
            }
          }
        }
      } catch {
        if (handle.closed) break;
        await new Promise(r => setTimeout(r, 250));
      }
    }
  })();

  servers.set(key, handle);
  handle.touchIdle();
  return handle;
}

const pendingStarts = new Map();

/** Acquire a running OpenCode persistent server (or `null` if unavailable so caller falls back to `opencode acp`). */
export async function acquireOpenCodeServer({file, env, cwd, trusted, unconfinedLaunch, fetchFn, signal}) {
  if (!file || process.env.AUX_OPENCODE_SERVER === '0') return null;
  const key = envKeyOf(file, env, trusted);
  const existing = servers.get(key);
  if (existing && !existing.closed && existing.child.exitCode === null) {
    clearTimeout(existing.idleTimer);
    return existing;
  }
  let starting = pendingStarts.get(key);
  if (!starting) {
    starting = startServer({file, env, cwd, key, unconfinedLaunch, fetchFn, signal}).finally(() => pendingStarts.delete(key));
    pendingStarts.set(key, starting);
  }
  return starting;
}

/** Find the first non-idle message after `at` (matching `acp-native.mjs` `opencodeBoundary`) for exact rewind/fork cut points. */
async function openCodeServerBoundary(server, sessionId, at) {
  let next, cursor;
  for (;;) {
    const query = cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc&limit=100';
    const page = await server.api('GET', `/api/session/${encodeURIComponent(sessionId)}/message?${query}`);
    for (const message of page?.data ?? []) {
      if (message.id === at) return next;
      if (message.type !== 'idle') next = message.id;
    }
    cursor = page?.cursor?.next;
    if (!cursor) return undefined;
  }
}

/** Run one turn against a persistent OpenCode v2 HTTP/SSE server. Returns `true` if handled, `false` to fall back to ACP. */
export async function runOpenCodeServer(entry, request, ctx, env, {server: injectedServer, fetchFn} = {}) {
  const needsAcp = !injectedServer && request.opencodeMode !== 'server' && (
    Boolean(request.controls)
    || Boolean(request.threadOptions?.length)
    || (Array.isArray(request.folders) && request.folders.some(f => f && f !== request.cwd))
  );
  if (request.remote || request.noTools || request.opencodeMode === 'acp' || needsAcp) return false;
  const server = injectedServer ?? await acquireOpenCodeServer({
    file: request.file,
    env,
    cwd: request.cwd,
    trusted: request.projectTrusted !== false,
    unconfinedLaunch: unconfined(request),
    fetchFn,
    signal: request.signal,
  });
  if (!server || ctx.ended()) return false;

  const turnTag = Symbol('opencode-turn');
  server.activeTurns.add(turnTag);
  clearTimeout(server.idleTimer);
  let unsubscribe = () => {};
  let sessionId = request.resume;
  let prompted = false;
  let lastMessageId;

  try {
    // Register Aux's turn MCP server when available.
    if (request.mcp?.url) {
      await server.api('PUT', `/api/experimental/mcp/${encodeURIComponent(MCP_SERVER_NAME)}`, {
        config: {
          type: 'remote',
          url: request.mcp.url,
          ...(request.mcp.token ? {headers: {Authorization: `Bearer ${request.mcp.token}`}} : {}),
        },
      }).then(() => { server.mcpStatus = 'connected'; }, () => {});
    }

    // Create, fork, or resume the OpenCode session.
    const modelRef = parseOpenCodeModelRef(request.model, request.effort);
    if (sessionId && request.fork) {
      const before = request.rewind?.at ? await openCodeServerBoundary(server, sessionId, request.rewind.at).catch(() => undefined) : undefined;
      const forked = await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/fork`, {
        ...(before ? {before} : {}),
      });
      sessionId = forked?.data?.id ?? forked?.id ?? sessionId;
    } else if (sessionId && request.rewind?.at) {
      const boundary = await openCodeServerBoundary(server, sessionId, request.rewind.at).catch(() => undefined);
      if (boundary) {
        await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/stage`, {messageID: boundary, files: false}).catch(() => {});
        await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/commit`, {}).catch(() => {});
      }
    }
    if (!sessionId) {
      const perms = openCodePermissions(request);
      const created = await server.api('POST', '/api/session', {
        location: {directory: request.cwd},
        ...(modelRef ? {model: modelRef} : {}),
        ...(request.plan ? {agent: 'plan'} : {}),
        ...(perms ? {permissions: perms} : {}),
      });
      sessionId = created?.data?.id ?? created?.id;
      if (!sessionId) throw Error('OpenCode server did not return a session ID.');
    } else if (modelRef) {
      await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {model: modelRef}).catch(() => {});
    }

    if (request.systemPrompt && (!request.resume || request.instructionsChanged)) {
      await server.api('PUT', `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/aux`, {
        value: request.systemPrompt,
      }).catch(() => {});
    }

    server.lastSessionId = sessionId;
    server.lastModel = request.model ?? null;
    server.lastEffort = request.effort ?? null;
    server.cwd = request.cwd;

    let doneResolve;
    const donePromise = new Promise(resolve => { doneResolve = resolve; });
    const finish = () => doneResolve?.();

    const onPermission = async perm => {
      const reqId = perm.id ?? perm.requestID ?? perm.requestId;
      if (!reqId) return;
      const toolName = perm.tool ?? perm.action ?? '';
      let decision = 'once';
      if (!isAuxTool(toolName, request.auxTools?.() ?? []) && !autonomous(request)) {
        const answer = await (request.approve ? request.approve(toApprovalRequest(perm, request.cwd)) : Promise.resolve({allow: false}));
        decision = answer?.allow ? (answer.always ? 'always' : 'once') : 'reject';
      }
      await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(reqId)}/reply`, {
        decision,
      }).catch(() => {});
    };

    const onForm = async form => {
      const formId = form.id ?? form.formID;
      if (!formId || !request.ask) return;
      const fields = Array.isArray(form.fields) ? form.fields : Object.entries(form.fields ?? {}).map(([k, v]) => ({key: k, ...v}));
      const questions = fields.map(f => ({
        header: String(f.label ?? f.title ?? f.key ?? 'Question').slice(0, 30),
        question: String(f.description ?? f.label ?? f.key ?? 'Answer'),
        options: Array.isArray(f.options) ? f.options.map(o => ({label: String(o.label ?? o.value ?? o)})) : [],
      }));
      const reply = await request.ask(questions).catch(() => undefined);
      const answer = {};
      if (Array.isArray(reply?.answers)) {
        fields.forEach((f, i) => { answer[f.key ?? f.name ?? String(i)] = reply.answers[i]?.answer ?? ''; });
      }
      await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`, {
        answer,
      }).catch(() => {});
    };

    unsubscribe = server.subscribe(sessionId, msg => {
      if (msg.type === 'server.closed') {
        ctx.feed(ctx.attempt, [{type: 'error', code: 'opencode', message: 'OpenCode server exited unexpectedly.'}], false);
        finish();
        return;
      }
      if (msg.permission) { void onPermission(msg.permission); return; }
      if (msg.form) { void onForm(msg.form); return; }
      if (msg.messageId) lastMessageId = msg.messageId;
      if (msg.events?.length) {
        ctx.dispatch({type: 'output', attempt: ctx.attempt});
        const events = [];
        for (const ev of msg.events) {
          if (ev.type === 'done' && lastMessageId) {
            events.push({type: 'native', id: lastMessageId});
            lastMessageId = undefined;
          }
          events.push(ev);
        }
        ctx.feed(ctx.attempt, events, false);
        if (msg.events.some(ev => ev.type === 'done' || ev.type === 'error')) finish();
      }
    });

    Object.assign(ctx.current, {
      child: server.child,
      interrupt: () => { void server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}).catch(() => {}); },
      steer: ({prompt}) => {
        void server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {text: prompt, delivery: 'steer'}).catch(() => {});
        return true;
      },
    });

    ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
    ctx.dispatch({type: 'ready', attempt: ctx.attempt});
    ctx.feed(ctx.attempt, [{type: 'session', id: sessionId}, {type: 'prompted'}]);
    prompted = true;

    const files = (request.images ?? []).map(img => ({
      uri: `data:${img.mimeType || 'image/png'};base64,${img.data}`,
    }));
    await server.api('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      text: request.prompt,
      ...(files.length ? {files} : {}),
    });

    await Promise.race([donePromise, ctx.whenEnded]);
    return true;
  } catch (error) {
    // If prompt wasn't sent yet and server failed on startup/session create, allow clean ACP fallback.
    if (!prompted && !injectedServer) {
      await server.close();
      return false;
    }
    ctx.feed(ctx.attempt, [{type: 'error', code: 'opencode', message: error instanceof Error ? error.message : String(error)}], !!request.resume);
    return true;
  } finally {
    unsubscribe();
    server.activeTurns.delete(turnTag);
    server.touchIdle();
  }
}

/** Snapshot of running persistent OpenCode servers for `models.providerCliPoolStatus`. */
export function listOpenCodeServers() {
  const now = Date.now();
  return [...servers.values()].filter(s => !s.closed && s.child.exitCode === null).map(s => ({
    pid: s.pid,
    provider: 'opencode-cli',
    cliId: 'opencode',
    driver: 'opencode-server',
    kind: 'opencode-server',
    sessionId: s.lastSessionId,
    cwd: s.cwd ?? null,
    model: s.lastModel,
    effort: s.lastEffort,
    state: s.activeTurns.size > 0 ? 'busy' : 'idle',
    startedAt: s.startedAt,
    uptimeMs: Math.max(0, now - s.startedAt),
    mcpStatus: s.mcpStatus,
  }));
}

/** Recycle matching OpenCode persistent servers (by pid or all/provider). */
export async function recycleOpenCodeServers({provider, pid, all = false} = {}) {
  const recycled = [];
  for (const s of [...servers.values()]) {
    if (s.closed) continue;
    const matches = all
      || (pid !== undefined && s.pid === pid)
      || (provider !== undefined && (provider === 'opencode' || provider === 'opencode-cli'));
    if (!matches) continue;
    if (s.activeTurns.size > 0 && pid !== s.pid) continue;
    recycled.push(s.pid);
    await s.close();
  }
  return recycled;
}

export async function stopAllOpenCodeServers() {
  await Promise.all([...servers.values()].map(s => s.close()));
  servers.clear();
  unsupportedBins.clear();
}
