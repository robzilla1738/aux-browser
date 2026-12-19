/** What the JSON-RPC drivers share (Codex's app-server, ACP agents, Muse Code): the child's output read into
 * the turn, the peer that pairs requests with answers, how a failed start ends, and a one-off question to a
 * CLI outside any turn. */
import {randomUUID} from 'node:crypto';
import {rmSync} from 'node:fs';
import {launch, lines, terminate, settled} from './process.mjs';
import {exitFailure, signedOut} from './turn.mjs';

export const MCP_SERVER_NAME = 'aux';
/** Whether a CLI's own approval is for one of Aux's MCP tools (`mcp__aux__repl`, `aux.repl`, `aux/repl`, fx's
 * `mcp_aux_repl`). Such a call is gated again when it reaches Aux's MCP endpoint (aux-daemon.mjs callTool), which
 * applies the chat's access like the Agent's own call, so the CLI's request is answered once without a second card.
 * The CLI names the tool itself, and a tool of its own (or of a server named `aux_…`) could wear such a name and
 * never reach Aux, so only a tool the turn offers counts (`offered`, its names). */
const AUX_FORMS = new RegExp(`^(?:mcp__${MCP_SERVER_NAME}__|mcp_${MCP_SERVER_NAME}_|${MCP_SERVER_NAME}_{2,3}|${MCP_SERVER_NAME}[./:])(\\w.*)$`);
/** One of Aux's own tools as a CLI names it (`mcp__aux__repl`, Antigravity's `mcp_aux_webfetch`, `aux___repl`, `aux.repl`):
 * the tool's own name, read the same way wherever Aux's tools are told apart. */
export const auxToolOf = name => typeof name === 'string' ? AUX_FORMS.exec(name)?.[1] : undefined;
export const isAuxTool = (name, offered = []) => offered.includes(auxToolOf(name));

/** Reads the child's output into the turn until the child has ended (exit plus the end of its
 * output, process.mjs `settled`), then sweeps its process group and reports how it ended. */
export async function watch(child, parser, onRecord, ctx, resuming, earlierStderr = '') {
  const {attempt} = ctx, stderr = earlierStderr ? [earlierStderr] : [];
  let malformed = 0, valid = 0;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr.push(chunk); while (stderr.length > 1 && stderr.join('').length > 8192) stderr.shift(); });
  const reader = (async () => {
    for await (const line of lines(child.stdout, {onOversize: () => malformed++})) {
      ctx.dispatch({type: 'output', attempt});
      let record;
      try { record = JSON.parse(line); } catch { malformed++; continue; }
      if (!record || typeof record !== 'object' || Array.isArray(record)) { malformed++; continue; }
      valid++;
      ctx.feed(attempt, onRecord(record), resuming);
    }
  })().catch(() => {});
  const result = await settled(child);
  await reader;
  ended(ctx, parser, result, stderr.join(''), {valid, malformed}, resuming);
  // What the CLI left running in its group is the chat's to know of before it goes (drivers.mjs `look`).
  await ctx.look?.();
  await terminate(child);
  ctx.dispatch({type: 'exit', attempt});
}
/** How the child's end reaches the turn: how it died (turn.mjs exitFailure), else output Aux couldn't read, else what
 * its parser makes of the end. */
function ended(ctx, parser, {exitCode, signal, error}, stderr, {valid, malformed}, resuming) {
  const died = exitFailure({exitCode, signal, error, stderr}, ctx.product);
  if (died) return ctx.feed(ctx.attempt, [died], resuming);
  if (!valid && malformed) ctx.feed(ctx.attempt, [{type: 'error', code: 'malformed', message: `The provider's output could not be read (${malformed} line(s)).`}]);
  ctx.feed(ctx.attempt, parser.finish({exitCode, product: ctx.product, stderr: stderr + (malformed ? `\n${malformed} unreadable line(s) from the provider.` : '')}), resuming);
}

/** A CLI process that can outlive one turn (warm agent processes, OC-08). Its output, requests and
 * notifications go to whichever turn holds it (`route`); between turns to its peer (JSON-RPC drivers) or
 * `host.between` (line drivers), with no turn to show anything to. `exit` resolves once the child has ended
 * and its output is read. */
export function processHost(child, initialStderr = '') {
  const host = {child, route: null, stderr: initialStderr ? [initialStderr] : [], warm: false, files: [], startedAt: Date.now(), meta: null, mcpStatus: 'none'};
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { host.stderr.push(chunk); while (host.stderr.length > 1 && host.stderr.join('').length > 8192) host.stderr.shift(); });
  const between = line => {
    try {
      const record = JSON.parse(line);
      if (!record || typeof record !== 'object' || Array.isArray(record)) return;
      if (host.peer) host.peer.receive(record);
      else host.between?.(record);
    } catch {}
  };
  const reader = (async () => {
    for await (const line of lines(child.stdout, {onOversize: () => host.route?.oversize()})) host.route ? host.route.line(line) : between(line);
  })().catch(() => {});
  host.exit = settled(child).then(async result => { await reader; return result; });
  return host;
}

function cleanHostFiles(host) {
  if (!host?.files?.length) return;
  for (const file of host.files.splice(0)) rmSync(file, {force: true});
}

/** One turn on a host: its output is read into the turn until the turn ends or the child does. Resolves
 * `{ended: true}` when the turn ended with the child still running (the caller parks or ends it), else after
 * the child's end was reported to the turn, as watch() does. */
export async function watchTurn(host, parser, onRecord, ctx, resuming) {
  const {attempt} = ctx;
  let malformed = 0, valid = 0;
  host.route = {
    oversize: () => { malformed++; },
    line(line) {
      ctx.dispatch({type: 'output', attempt});
      let record;
      try { record = JSON.parse(line); } catch { malformed++; return; }
      if (!record || typeof record !== 'object' || Array.isArray(record)) { malformed++; return; }
      valid++;
      ctx.feed(attempt, onRecord(record), resuming);
    },
  };
  const outcome = await Promise.race([host.exit.then(result => ({result})), ctx.whenEnded.then(() => ({ended: true}))]);
  host.route = null;
  if (outcome.ended && host.child.exitCode === null && host.child.signalCode === null) return {ended: true};
  ended(ctx, parser, outcome.result ?? await host.exit, host.stderr.join(''), {valid, malformed}, resuming);
  await ctx.look?.();
  await terminate(host.child);
  cleanHostFiles(host);
  ctx.dispatch({type: 'exit', attempt});
  return {ended: false};
}

/** Warm agent processes (OC-08): after a turn the CLI itself ended (it finished, a Stop interrupted it, or a steer
 * restarted it), a chat's Codex app-server, ACP agent, Muse host, Claude Code or Pi process stays up for WARM_MS,
 * so the chat's next turn starts at once on the same session. It goes when it idles that long (work of its own while
 * parked restarts the wait), after a failed or stalled turn (never parked),
 * when the chat closes, when the chat's process is started or parked under another key, and at Quit. `key` names the
 * chat, the CLI and everything the process was started with; `session` is the CLI session it holds, and a turn
 * that resumes another one doesn't take it. */
export const WARM_MS = 5 * 60000;
const warm = new Map();
const activeHosts = new Set();
/** A parked process goes: the chat looks at what its turns left running first (drivers.mjs `look`), so a server one of
 * them started stays the chat's once the process above it has gone. */
const endHost = entry => Promise.resolve(entry.look?.()).catch(() => {}).then(() => terminate(entry.host.child)).finally(() => cleanHostFiles(entry.host));
function dropEntry(key, entry, natural = false) {
  if (warm.get(key) !== entry) return;
  warm.delete(key);
  entry.detach?.();
  activeHosts.delete(entry.host);
  clearTimeout(entry.timer);
  entry.host.warm = false;
  if (!natural) entry.host.dropped = true;
  endHost(entry);
  try { entry.onClose?.(); } catch {}
}
/** A chat keeps one warm process: the ones it parked under another key (another model, effort, folder or CLI) go. */
function dropOthers(chat, key) {
  if (chat !== undefined) for (const [other, entry] of [...warm]) if (other !== key && entry.chat === chat) dropEntry(other, entry);
}
export function park(key, host, {session, ms = WARM_MS, onClose, chat, look, until} = {}) {
  const previous = warm.get(key);
  if (previous) dropEntry(key, previous);
  dropOthers(chat, key);
  activeHosts.delete(host);
  const entry = {host, session, onClose, chat, look};
  // An idle limit, not a wall clock: work the parked agent does by itself (acp.mjs listenIdle) starts it again (`touch`).
  const arm = () => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => dropEntry(key, entry), ms);
    entry.timer.unref?.();
  };
  arm();
  host.touch = () => { if (warm.get(key) === entry) arm(); };
  host.warm = true;
  host.parkedAt = Date.now();
  warm.set(key, entry);
  if (until) {
    const stop = () => dropEntry(key, entry);
    entry.detach = () => until.removeEventListener('abort', stop);
    if (until.aborted) stop();
    else until.addEventListener('abort', stop, {once: true});
  }
  host.exit.then(() => dropEntry(key, entry, true));
}
/** The chat's parked host for `key` holding `session`, taken out of the pool; anything else there goes. */
export function claim(key, session) {
  const entry = warm.get(key);
  if (!entry) return undefined;
  warm.delete(key);
  entry.detach?.();
  clearTimeout(entry.timer);
  entry.host.warm = false;
  if (entry.session !== session || entry.host.child.exitCode !== null || entry.host.child.signalCode !== null || (entry.host.child.stdin && !entry.host.child.stdin.writable)) {
    entry.host.dropped = true;
    endHost(entry);
    try { entry.onClose?.(); } catch {}
    return undefined;
  }
  return entry.host;
}
/** Ends the parked hosts of one chat (`chat`), or all of them. */
export function dropWarm(chat) {
  for (const [key, entry] of [...warm]) if (chat === undefined || entry.chat === chat) dropEntry(key, entry);
}
export const warmCount = () => warm.size;
export const isWarm = key => warm.has(key);

/** Live snapshot of all warm (idle) and active (busy) CLI host processes for `models.providerCliPoolStatus`. */
export function listWarmPool() {
  const now = Date.now(), seen = new Set(), out = [];
  const pushHost = (host, state, chatFallback) => {
    const pid = host?.child?.pid;
    if (!pid || seen.has(pid) || host.child.exitCode !== null || host.child.signalCode !== null) return;
    seen.add(pid);
    const meta = host.meta ?? {};
    const startedAt = host.startedAt ?? now;
    out.push({
      pid,
      provider: meta.provider ?? meta.cliId ?? 'unknown',
      cliId: meta.cliId ?? 'unknown',
      driver: meta.driver ?? 'unknown',
      kind: 'warm',
      sessionId: meta.sessionId ?? chatFallback ?? null,
      cwd: meta.cwd ?? null,
      model: meta.model ?? null,
      effort: meta.effort ?? null,
      state,
      startedAt,
      uptimeMs: Math.max(0, now - startedAt),
      mcpStatus: host.mcpStatus ?? 'none',
    });
  };
  for (const host of activeHosts) pushHost(host, 'busy', null);
  for (const entry of warm.values()) pushHost(entry.host, 'idle', entry.chat ?? null);
  return out;
}

/** Recycle matching warm processes (or a specific active host when its exact `pid` is targeted). */
export function recycleWarmPool({provider, pid, all = false} = {}) {
  const recycled = [];
  for (const [key, entry] of [...warm]) {
    const meta = entry.host.meta ?? {};
    const hostPid = entry.host.child?.pid;
    const matches = all
      || (pid !== undefined && hostPid === pid)
      || (provider !== undefined && (meta.provider === provider || meta.cliId === provider));
    if (!matches) continue;
    if (hostPid) recycled.push(hostPid);
    dropEntry(key, entry);
  }
  if (pid !== undefined && !recycled.includes(pid)) {
    for (const host of [...activeHosts]) {
      if (host.child?.pid === pid) {
        activeHosts.delete(host);
        host.dropped = true;
        recycled.push(pid);
        void terminate(host.child).finally(() => cleanHostFiles(host));
      }
    }
  }
  return recycled;
}

/** Takes the chat's warm host if it matches `request.warm.key` and `request.resume`; drops any other warm host
 * belonging to the chat when starting fresh. */
export function takeWarmHost(request) {
  const reused = request.warm ? claim(request.warm.key, request.resume) : undefined;
  // A turn that starts its chat's process anew (another model, effort or folder) has no use for the old one.
  if (!reused && request.warm) dropOthers(request.warm.chat, request.warm.key);
  return reused;
}
/** The process for a line-oriented warm driver (Claude Code, Pi): reuses the chat's warm host or spawns via `start()`. */
export function streamHostFor(request, start) {
  const reused = takeWarmHost(request);
  const host = reused ?? processHost(start());
  host.meta = {
    provider: request.daemonProvider ?? request.provider ?? 'unknown',
    cliId: request.provider ?? 'unknown',
    driver: request.driver ?? 'unknown',
    sessionId: request.sessionId ?? request.warm?.chat ?? null,
    cwd: request.cwd ?? null,
    model: request.model ?? null,
    effort: request.effort ?? null,
  };
  if (request.mcp?.url && host.mcpStatus === 'none') host.mcpStatus = 'connected';
  activeHosts.add(host);
  host.exit.then(() => activeHosts.delete(host));
  return {host, fresh: !reused};
}

/** The process for one turn: the chat's warm one when it holds the session this turn continues (`request.warm`,
 * `request.resume`), else a new one from `start()`. Its peer answers through `host.handlers`, which each turn
 * sets. Between turns a parked process goes to `host.idle` where its driver listens for work it does by itself
 * (acp.mjs), else nobody: its requests are refused and its notifications dropped. */
export function hostFor(request, start, jsonrpc) {
  const {host, fresh} = streamHostFor(request, start);
  host.peer ??= rpcPeer(host.child, {jsonrpc,
    onRequest: message => host.handlers ? host.handlers.request(message) : host.idle?.(message) ?? unsupported(),
    onNotification: message => host.handlers ? host.handlers.notification(message) : (host.idle?.(message), [])});
  return {host, fresh};
}
/** After a turn that ended with its process still up: the chat keeps it warm when the CLI is between turns and the chat
 * asked for that, else it ends now (looked at first). Between turns: the CLI finished the turn or a steer restarted it;
 * after a Stop, only when nothing of the stopped turn is still running (`busy`, the driver's open tools and
 * subagents), and then for the usual time, never a background work's (`ms`): a Stop doesn't leave work running in a
 * chat the person stopped. A process being torn down (its Stop's grace ran out) is never kept. `session` is the CLI
 * session it holds; a turn that ran tools of its own is looked at as it parks, while what it started still hangs below
 * the CLI. */
export async function settleHost(host, request, ctx, session, {ms, busy = false} = {}) {
  host.handlers = null;
  activeHosts.delete(host);
  const cause = ctx.cause(), between = cause === 'done' || cause === 'steered' || (cause === 'cancelled' && !busy);
  const writable = !host.child.stdin || host.child.stdin.writable;
  if (request.warm && (session || request.prepareLive && cause === 'done') && between && writable && !ctx.current?.terminating && host.child.exitCode === null && host.child.signalCode === null) {
    Object.assign(host, {session, stopped: cause === 'cancelled'});
    if (ctx.current?.ranTools) await ctx.lookNow?.();
    // A prepared host has no conversation yet. Only an initial request (no resume ID) can claim it.
    const match = request.prepareLive || request.prepareMuse ? {session: undefined, until: request.signal} : {session};
    park(request.warm.key, host, {...match, chat: request.warm.chat, onClose: request.warm.onClose, look: ctx.lookNow, ...(ms && cause !== 'cancelled' ? {ms} : {})});
  } else {
    await ctx.look?.();
    await terminate(host.child);
    cleanHostFiles(host);
  }
}

/** Newline-delimited JSON-RPC with a child. Codex's app-server omits the `jsonrpc` field; ACP
 * requires it. `receive` settles responses, answers the child's requests through `onRequest`
 * and returns the events for a notification. Once the child closes or fails to start, every
 * pending and later request rejects. */
export function rpcPeer(child, {jsonrpc, onRequest, onNotification}) {
  const pending = new Map();
  let nextId = 1, lost;
  const write = message => { if (child.stdin.writable) child.stdin.write(JSON.stringify(jsonrpc ? {jsonrpc: '2.0', ...message} : message) + '\n'); };
  const end = () => {
    lost = Error('The provider ended before it answered.');
    for (const waiter of pending.values()) waiter.reject(lost);
    pending.clear();
  };
  child.once('close', end);
  child.once('error', end);
  child.stdin.on('error', () => {});
  return {
    request: (method, params) => lost ? Promise.reject(lost)
      : new Promise((resolve, reject) => { const id = nextId++; pending.set(id, {resolve, reject}); write({id, method, params}); }),
    notify: (method, params) => write({method, params}),
    receive(message) {
      if (message.id !== undefined && !message.method) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter?.reject(Object.assign(Error(message.error.message ?? 'Request failed'), {rpc: message.error}));
        else waiter?.resolve(message.result);
        return [];
      }
      if (message.id !== undefined) {
        Promise.resolve().then(() => onRequest(message))
          .then(result => write({id: message.id, result}), error => write({id: message.id, error: {code: error.rpcCode ?? -32603, message: error.message}}));
        return [];
      }
      return onNotification(message);
    },
  };
}
export const unsupported = () => { throw Object.assign(Error('Not supported by Aux'), {rpcCode: -32601}); };
export const deny = async () => ({allow: false});

/** Ask Aux about each request in turn; one refusal refuses the whole action. */
export async function allowedAll(approve, requests) {
  for (const request of requests) if (!(await approve(request)).allow) return false;
  return true;
}

const signedOutMessage = (entry, error) => signedOut(error.message, error.rpc?.code)
  ? `${entry.product} is not signed in (${error.message}). Run ${entry.login} in Terminal.` : error.message;
/** A failed start request. A CLI that exited reports its own end, with its stderr, through watch(). */
export const startFailed = (entry, ctx, child, resuming) => error => {
  if (child.exitCode !== null || child.signalCode !== null || !ctx.live()) return;
  ctx.feed(ctx.attempt, [{type: 'error', code: error.resume ? 'resume' : entry.id, rpcCode: error.rpc?.code, message: error.resume ? error.message : signedOutMessage(entry, error)}], resuming);
  terminate(child);
};
export const resumeFailed = error => Object.assign(error, {resume: true});

/** The declined-action notice in the person's UI language (the languages the handoff card has, browse.mjs). */
/** The notice that the chat's model was not the one that ran: the agent doesn't offer it, and, where the agent says,
 * the model its session was on instead. */
const MODEL_WORDS = Object.freeze({
  en: ['Aux used another model', (p, n) => `${p} doesn't offer ${n.wanted}.`, (p, n) => n.ran && `This turn ran on ${n.ran}.`],
  es: ['Aux usó otro modelo', (p, n) => `${p} no ofrece ${n.wanted}.`, (p, n) => n.ran && `Este turno se ejecutó con ${n.ran}.`],
  fr: ['Aux a utilisé un autre modèle', (p, n) => `${p} ne propose pas ${n.wanted}.`, (p, n) => n.ran && `Ce tour s’est exécuté avec ${n.ran}.`],
  de: ['Aux hat ein anderes Modell verwendet', (p, n) => `${p} bietet ${n.wanted} nicht an.`, (p, n) => n.ran && `Dieser Durchgang lief mit ${n.ran}.`],
  'pt-BR': ['O Aux usou outro modelo', (p, n) => `${p} não oferece ${n.wanted}.`, (p, n) => n.ran && `Esta rodada foi executada com ${n.ran}.`],
  it: ['Aux ha usato un altro modello', (p, n) => `${p} non offre ${n.wanted}.`, (p, n) => n.ran && `Questo turno è stato eseguito con ${n.ran}.`],
  ja: ['Aux は別のモデルを使用しました', (p, n) => `${p} は ${n.wanted} を提供していません。`, (p, n) => n.ran && `このターンは ${n.ran} で実行されました。`],
  ko: ['Aux가 다른 모델을 사용했습니다', (p, n) => `${p}에서 ${n.wanted} 모델을 제공하지 않습니다.`, (p, n) => n.ran && `이번 턴은 ${n.ran} 모델로 실행되었습니다.`],
  'zh-CN': ['Aux 使用了其他模型', (p, n) => `${p} 不提供 ${n.wanted}。`, (p, n) => n.ran && `本轮使用 ${n.ran} 运行。`],
  'zh-TW': ['Aux 使用了其他模型', (p, n) => `${p} 不提供 ${n.wanted}。`, (p, n) => n.ran && `本輪使用 ${n.ran} 執行。`],
  ru: ['Aux использовал другую модель', (p, n) => `${p} не предлагает модель ${n.wanted}.`, (p, n) => n.ran && `Этот запрос выполнен на модели ${n.ran}.`],
  tr: ['Aux başka bir model kullandı', (p, n) => `${p}, ${n.wanted} modelini sunmuyor.`, (p, n) => n.ran && `Bu tur ${n.ran} ile çalıştırıldı.`],
  pl: ['Aux użył innego modelu', (p, n) => `${p} nie oferuje modelu ${n.wanted}.`, (p, n) => n.ran && `To zapytanie zostało wykonane przy użyciu modelu ${n.ran}.`],
  nl: ['Aux heeft een ander model gebruikt', (p, n) => `${p} biedt ${n.wanted} niet aan.`, (p, n) => n.ran && `Deze beurt is uitgevoerd met ${n.ran}.`],
  vi: ['Aux đã dùng một mô hình khác', (p, n) => `${p} không cung cấp ${n.wanted}.`, (p, n) => n.ran && `Lượt này đã chạy trên ${n.ran}.`],
  id: ['Aux menggunakan model lain', (p, n) => `${p} tidak menyediakan ${n.wanted}.`, (p, n) => n.ran && `Giliran ini dijalankan dengan ${n.ran}.`],
  uk: ['Aux використав іншу модель', (p, n) => `${p} не пропонує модель ${n.wanted}.`, (p, n) => n.ran && `Цей запит виконано на моделі ${n.ran}.`],
  sv: ['Aux använde en annan modell', (p, n) => `${p} erbjuder inte ${n.wanted}.`, (p, n) => n.ran && `Den här rundan kördes med ${n.ran}.`],
  da: ['Aux brugte en anden model', (p, n) => `${p} tilbyder ikke ${n.wanted}.`, (p, n) => n.ran && `Denne runde kørte med ${n.ran}.`],
  nb: ['Aux brukte en annen modell', (p, n) => `${p} tilbyr ikke ${n.wanted}.`, (p, n) => n.ran && `Denne runden kjørte med ${n.ran}.`],
  fi: ['Aux käytti toista mallia', (p, n) => `${p} ei tarjoa mallia ${n.wanted}.`, (p, n) => n.ran && `Tämä vuoro ajettiin mallilla ${n.ran}.`],
  th: ['Aux ใช้โมเดลอื่นแทน', (p, n) => `${p} ไม่มีโมเดล ${n.wanted} ให้ใช้งาน`, (p, n) => n.ran && `รอบนี้ทำงานด้วย ${n.ran}`],
  cs: ['Aux použil jiný model', (p, n) => `${p} nenabízí model ${n.wanted}.`, (p, n) => n.ran && `Tento krok běžel na modelu ${n.ran}.`],
  ar: ['استخدم Aux نموذجًا آخر', (p, n) => `لا يوفّر ${p} النموذج ${n.wanted}.`, (p, n) => n.ran && `تم تشغيل هذه الجولة باستخدام ${n.ran}.`],
  he: ['Aux השתמש במודל אחר', (p, n) => `${p} אינו מציע את ${n.wanted}.`, (p, n) => n.ran && `הסבב הזה רץ עם ${n.ran}.`],
});
/** The notice that the CLI moved the turn to another model itself (Codex's model/rerouted). */
const REROUTED_WORDS = Object.freeze({
  en: ['Another model answered', (p, n) => `${p} moved this turn from ${n.wanted} to ${n.ran}.`],
  es: ['Respondió otro modelo', (p, n) => `${p} pasó este turno de ${n.wanted} a ${n.ran}.`],
  fr: ['Un autre modèle a répondu', (p, n) => `${p} a fait passer ce tour de ${n.wanted} à ${n.ran}.`],
  de: ['Ein anderes Modell hat geantwortet', (p, n) => `${p} hat diesen Durchgang von ${n.wanted} zu ${n.ran} verlegt.`],
  'pt-BR': ['Outro modelo respondeu', (p, n) => `${p} passou esta rodada de ${n.wanted} para ${n.ran}.`],
  it: ['Ha risposto un altro modello', (p, n) => `${p} ha spostato questo turno da ${n.wanted} a ${n.ran}.`],
  ja: ['別のモデルが応答しました', (p, n) => `${p} はこのターンを ${n.wanted} から ${n.ran} に切り替えました。`],
  ko: ['다른 모델이 응답했습니다', (p, n) => `${p}에서 이번 턴을 ${n.wanted}에서 ${n.ran}(으)로 옮겼습니다.`],
  'zh-CN': ['由其他模型回答', (p, n) => `${p} 将本轮从 ${n.wanted} 切换到了 ${n.ran}。`],
  'zh-TW': ['由其他模型回答', (p, n) => `${p} 將本輪從 ${n.wanted} 切換到了 ${n.ran}。`],
  ru: ['Ответила другая модель', (p, n) => `${p} перенаправил этот запрос с ${n.wanted} на ${n.ran}.`],
  tr: ['Başka bir model yanıt verdi', (p, n) => `${p}, bu turu ${n.wanted} modelinden ${n.ran} modeline aktardı.`],
  pl: ['Odpowiedział inny model', (p, n) => `${p} przekierował to zapytanie z modelu ${n.wanted} na ${n.ran}.`],
  nl: ['Een ander model heeft geantwoord', (p, n) => `${p} heeft deze beurt verplaatst van ${n.wanted} naar ${n.ran}.`],
  vi: ['Một mô hình khác đã trả lời', (p, n) => `${p} đã chuyển lượt này từ ${n.wanted} sang ${n.ran}.`],
  id: ['Model lain menjawab', (p, n) => `${p} memindahkan giliran ini dari ${n.wanted} ke ${n.ran}.`],
  uk: ['Відповіла інша модель', (p, n) => `${p} перенаправив цей запит із ${n.wanted} на ${n.ran}.`],
  sv: ['En annan modell svarade', (p, n) => `${p} flyttade den här rundan från ${n.wanted} till ${n.ran}.`],
  da: ['En anden model svarede', (p, n) => `${p} flyttede denne runde fra ${n.wanted} til ${n.ran}.`],
  nb: ['En annen modell svarte', (p, n) => `${p} flyttet denne runden fra ${n.wanted} til ${n.ran}.`],
  fi: ['Toinen malli vastasi', (p, n) => `${p} siirsi tämän vuoron mallilta ${n.wanted} mallille ${n.ran}.`],
  th: ['โมเดลอื่นตอบกลับแทน', (p, n) => `${p} เปลี่ยนการทำงานรอบนี้จาก ${n.wanted} ไปเป็น ${n.ran}`],
  cs: ['Odpověděl jiný model', (p, n) => `${p} přesunul tento krok z modelu ${n.wanted} na ${n.ran}.`],
  ar: ['أجاب نموذج آخر', (p, n) => `نقل ${p} هذه الجولة من ${n.wanted} إلى ${n.ran}.`],
  he: ['מודל אחר השיב', (p, n) => `${p} העביר את הסבב הזה מ-${n.wanted} אל ${n.ran}.`],
});
/** The notice that a turn moved to the person's next Claude Code login (claude-logins.mjs): `from` reached its plan's
 * usage limit (`reason: 'limit'`) or isn't signed in (`'signed-out'`). */
const LOGIN_WORDS = Object.freeze({
  en: ['Aux moved this chat to another login', (p, n) => n.reason === 'limit' ? `${p} reached the plan’s usage limit on ${n.from}, so this chat goes on with ${n.to}.` : `${p} isn’t signed in on ${n.from}, so this chat goes on with ${n.to}.`],
  es: ['Aux pasó este chat a otro inicio de sesión', (p, n) => n.reason === 'limit' ? `${n.from} alcanzó el límite de uso de su plan en ${p}, así que este chat continúa con ${n.to}.` : `${p} no tiene la sesión de ${n.from} iniciada, así que este chat continúa con ${n.to}.`],
  fr: ['Aux a passé cette discussion sur une autre connexion', (p, n) => n.reason === 'limit' ? `${n.from} a atteint la limite d’utilisation de son forfait dans ${p} : cette discussion continue avec ${n.to}.` : `${p} n’est pas connecté en tant que ${n.from} : cette discussion continue avec ${n.to}.`],
  de: ['Aux hat diesen Chat auf eine andere Anmeldung verlegt', (p, n) => n.reason === 'limit' ? `${n.from} hat in ${p} das Nutzungslimit seines Plans erreicht, daher geht dieser Chat mit ${n.to} weiter.` : `${p} ist nicht als ${n.from} angemeldet, daher geht dieser Chat mit ${n.to} weiter.`],
  'pt-BR': ['O Aux passou este chat para outro login', (p, n) => n.reason === 'limit' ? `${n.from} atingiu o limite de uso do plano no ${p}, então este chat continua com ${n.to}.` : `O ${p} não está conectado como ${n.from}, então este chat continua com ${n.to}.`],
  it: ['Aux ha spostato questa chat su un altro accesso', (p, n) => n.reason === 'limit' ? `${n.from} ha raggiunto il limite di utilizzo del piano in ${p}, quindi questa chat continua con ${n.to}.` : `${p} non ha effettuato l’accesso come ${n.from}, quindi questa chat continua con ${n.to}.`],
  ja: ['Aux はこのチャットを別のログインに切り替えました', (p, n) => n.reason === 'limit' ? `${p} で ${n.from} のプランの使用上限に達したため、このチャットは ${n.to} で続けます。` : `${p} は ${n.from} でサインインしていないため、このチャットは ${n.to} で続けます。`],
  ko: ['Aux가 이 채팅을 다른 로그인으로 옮겼습니다', (p, n) => n.reason === 'limit' ? `${p}에서 ${n.from} 플랜의 사용 한도에 도달해 이 채팅은 ${n.to}(으)로 계속됩니다.` : `${p}에 ${n.from}(으)로 로그인되어 있지 않아 이 채팅은 ${n.to}(으)로 계속됩니다.`],
  'zh-CN': ['Aux 已将此对话切换到另一个登录', (p, n) => n.reason === 'limit' ? `${n.from} 在 ${p} 中已达到套餐的用量上限，此对话将改用 ${n.to} 继续。` : `${p} 未以 ${n.from} 登录，此对话将改用 ${n.to} 继续。`],
  'zh-TW': ['Aux 已將此對話切換到另一個登入', (p, n) => n.reason === 'limit' ? `${n.from} 在 ${p} 中已達到方案的用量上限，此對話將改用 ${n.to} 繼續。` : `${p} 未以 ${n.from} 登入，此對話將改用 ${n.to} 繼續。`],
  ru: ['Aux переключил этот чат на другой аккаунт', (p, n) => n.reason === 'limit' ? `Аккаунт ${n.from} достиг лимита использования тарифа в ${p}, поэтому этот чат продолжится с ${n.to}.` : `В ${p} не выполнен вход в ${n.from}, поэтому этот чат продолжится с ${n.to}.`],
  tr: ['Aux bu sohbeti başka bir oturuma taşıdı', (p, n) => n.reason === 'limit' ? `${p}, ${n.from} hesabında planın kullanım sınırına ulaştı; bu nedenle bu sohbet ${n.to} ile devam ediyor.` : `${p}, ${n.from} hesabında oturum açmamış; bu nedenle bu sohbet ${n.to} ile devam ediyor.`],
  pl: ['Aux przeniósł ten czat na inne konto', (p, n) => n.reason === 'limit' ? `Konto ${n.from} osiągnęło limit użycia planu w ${p}, więc ten czat będzie kontynuowany z ${n.to}.` : `${p} nie jest zalogowany na koncie ${n.from}, więc ten czat będzie kontynuowany z ${n.to}.`],
  nl: ['Aux heeft deze chat naar een andere aanmelding verplaatst', (p, n) => n.reason === 'limit' ? `${p} heeft de gebruikslimiet van het abonnement voor ${n.from} bereikt, dus deze chat gaat verder met ${n.to}.` : `${p} is niet aangemeld met ${n.from}, dus deze chat gaat verder met ${n.to}.`],
  vi: ['Aux đã chuyển cuộc trò chuyện này sang tài khoản đăng nhập khác', (p, n) => n.reason === 'limit' ? `${p} đã đạt giới hạn sử dụng của gói trên ${n.from}, vì vậy cuộc trò chuyện này sẽ tiếp tục với ${n.to}.` : `${p} chưa đăng nhập bằng ${n.from}, vì vậy cuộc trò chuyện này sẽ tiếp tục với ${n.to}.`],
  id: ['Aux memindahkan obrolan ini ke login lain', (p, n) => n.reason === 'limit' ? `${p} telah mencapai batas penggunaan paket pada ${n.from}, sehingga obrolan ini dilanjutkan dengan ${n.to}.` : `${p} tidak sedang login pada ${n.from}, sehingga obrolan ini dilanjutkan dengan ${n.to}.`],
  uk: ['Aux перевів цей чат на інший обліковий запис', (p, n) => n.reason === 'limit' ? `Обліковий запис ${n.from} досяг ліміту використання тарифу в ${p}, тому цей чат продовжується з ${n.to}.` : `У ${p} не виконано вхід в обліковий запис ${n.from}, тому цей чат продовжується з ${n.to}.`],
  sv: ['Aux flyttade den här chatten till en annan inloggning', (p, n) => n.reason === 'limit' ? `${p} nådde planens användningsgräns för ${n.from}, så den här chatten fortsätter med ${n.to}.` : `${p} är inte inloggad på ${n.from}, så den här chatten fortsätter med ${n.to}.`],
  da: ['Aux flyttede denne chat til et andet login', (p, n) => n.reason === 'limit' ? `${p} nåede abonnementets forbrugsgrænse på ${n.from}, så denne chat fortsætter med ${n.to}.` : `${p} er ikke logget ind på ${n.from}, så denne chat fortsætter med ${n.to}.`],
  nb: ['Aux flyttet denne chatten til en annen pålogging', (p, n) => n.reason === 'limit' ? `${p} nådde abonnementets bruksgrense for ${n.from}, så denne chatten fortsetter med ${n.to}.` : `${p} er ikke logget på ${n.from}, så denne chatten fortsetter med ${n.to}.`],
  fi: ['Aux siirsi tämän keskustelun toiseen kirjautumiseen', (p, n) => n.reason === 'limit' ? `${p} saavutti tilauksen käyttörajan tilillä ${n.from}, joten tämä keskustelu jatkuu tilillä ${n.to}.` : `${p} ei ole kirjautuneena tilillä ${n.from}, joten tämä keskustelu jatkuu tilillä ${n.to}.`],
  th: ['Aux สลับแชตนี้ไปใช้บัญชีลงชื่อเข้าใช้อื่น', (p, n) => n.reason === 'limit' ? `${p} ใช้ถึงขีดจำกัดของแผนในบัญชี ${n.from} แล้ว แชตนี้จึงทำงานต่อด้วย ${n.to}` : `${p} ไม่ได้ลงชื่อเข้าใช้ด้วย ${n.from} แชตนี้จึงทำงานต่อด้วย ${n.to}`],
  cs: ['Aux přesunul tento chat na jiné přihlášení', (p, n) => n.reason === 'limit' ? `${p} dosáhl limitu využití tarifu na účtu ${n.from}, takže tento chat pokračuje s účtem ${n.to}.` : `${p} není přihlášen k účtu ${n.from}, takže tento chat pokračuje s účtem ${n.to}.`],
  ar: ['نقل Aux هذه المحادثة إلى تسجيل دخول آخر', (p, n) => n.reason === 'limit' ? `بلغ ${p} حد استخدام الخطة على ${n.from}، لذا تستمر هذه المحادثة باستخدام ${n.to}.` : `لم يسجّل ${p} الدخول على ${n.from}، لذا تستمر هذه المحادثة باستخدام ${n.to}.`],
  he: ['Aux העביר את הצ׳אט הזה להתחברות אחרת', (p, n) => n.reason === 'limit' ? `${p} הגיע למגבלת השימוש של התוכנית ב-${n.from}, לכן הצ׳אט הזה ממשיך עם ${n.to}.` : `${p} אינו מחובר ב-${n.from}, לכן הצ׳אט הזה ממשיך עם ${n.to}.`],
});
/** The notice that the message's images did not reach the CLI: it takes none (its model, or the agent's own prompt
 * capabilities), so only the text went. */
const IMAGES_WORDS = Object.freeze({
  en: ['Aux left out an image', p => `${p} doesn’t take images, so Aux sent your message without them.`],
  es: ['Aux omitió una imagen', p => `${p} no admite imágenes, así que Aux envió tu mensaje sin ellas.`],
  fr: ['Aux a laissé une image de côté', p => `${p} n’accepte pas les images : Aux a envoyé votre message sans elles.`],
  de: ['Aux hat ein Bild weggelassen', p => `${p} nimmt keine Bilder an, daher hat Aux deine Nachricht ohne sie gesendet.`],
  'pt-BR': ['O Aux deixou uma imagem de fora', p => `O ${p} não aceita imagens, então o Aux enviou sua mensagem sem elas.`],
  it: ['Aux ha tralasciato un’immagine', p => `${p} non accetta immagini, quindi Aux ha inviato il messaggio senza.`],
  ja: ['Aux は画像を省きました', p => `${p} は画像を受け付けないため、Aux は画像なしでメッセージを送りました。`],
  ko: ['Aux가 이미지를 뺐습니다', p => `${p}에서 이미지를 받지 않아 Aux가 이미지 없이 메시지를 보냈습니다.`],
  'zh-CN': ['Aux 略去了图片', p => `${p} 不接受图片，因此 Aux 发送的消息不含图片。`],
  'zh-TW': ['Aux 略去了圖片', p => `${p} 不接受圖片，因此 Aux 傳送的訊息不含圖片。`],
  ru: ['Aux не отправил изображение', p => `${p} не принимает изображения, поэтому Aux отправил ваше сообщение без них.`],
  tr: ['Aux bir görseli dışarıda bıraktı', p => `${p} görsel kabul etmiyor; bu nedenle Aux mesajınızı görseller olmadan gönderdi.`],
  pl: ['Aux pominął obraz', p => `${p} nie obsługuje obrazów, więc Aux wysłał Twoją wiadomość bez nich.`],
  nl: ['Aux heeft een afbeelding weggelaten', p => `${p} ondersteunt geen afbeeldingen, dus Aux heeft je bericht zonder afbeeldingen verzonden.`],
  vi: ['Aux đã bỏ qua một hình ảnh', p => `${p} không hỗ trợ hình ảnh, vì vậy Aux đã gửi tin nhắn của bạn mà không kèm hình ảnh.`],
  id: ['Aux tidak menyertakan gambar', p => `${p} tidak mendukung gambar, sehingga Aux mengirim pesan Anda tanpa gambar tersebut.`],
  uk: ['Aux пропустив зображення', p => `${p} не приймає зображення, тому Aux надіслав ваше повідомлення без них.`],
  sv: ['Aux utelämnade en bild', p => `${p} stöder inte bilder, så Aux skickade ditt meddelande utan dem.`],
  da: ['Aux udelod et billede', p => `${p} understøtter ikke billeder, så Aux sendte din besked uden dem.`],
  nb: ['Aux utelot et bilde', p => `${p} godtar ikke bilder, så Aux sendte meldingen din uten dem.`],
  fi: ['Aux jätti kuvan pois', p => `${p} ei tue kuvia, joten Aux lähetti viestisi ilman niitä.`],
  th: ['Aux ไม่ได้ส่งรูปภาพแนบไปด้วย', p => `${p} ไม่รองรับรูปภาพ Aux จึงส่งข้อความของคุณโดยไม่แนบรูปภาพ`],
  cs: ['Aux vynechal obrázek', p => `${p} nepřijímá obrázky, takže Aux odeslal vaši zprávu bez nich.`],
  ar: ['استبعد Aux صورة', p => `لا يقبل ${p} الصور، لذا أرسل Aux رسالتك بدونها.`],
  he: ['Aux השמיט תמונה', p => `${p} אינו מקבל תמונות, לכן Aux שלח את ההודעה שלך בלעדיהן.`],
});
/** The notice that what the CLI made in Aux's private folder moved into the chat's folder (workspace.mjs adoptRunFolderWork):
 * `renamed`, the names that came in renamed beside one already there; `environments`, Python environments to make again. */
const list = names => names.join(', ');
const renames = items => items.map(({from, to}) => `${from} → ${to}`).join(', ');
const WORK_MOVED_WORDS = Object.freeze({
  en: ['Aux moved this chat’s files', p => `What ${p} made earlier was in a private folder of Aux’s, so Aux moved it into this chat’s folder.`,
    (p, n) => n.renamed?.length ? `Names already there were kept, so these came in renamed: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Make the Python environment ${list(n.environments)} again: its scripts still point to the old place.` : ''],
  es: ['Aux movió los archivos de este chat', p => `Lo que ${p} hizo antes estaba en una carpeta privada de Aux, así que Aux lo movió a la carpeta de este chat.`,
    (p, n) => n.renamed?.length ? `Se conservaron los nombres que ya había, así que estos llegaron con otro nombre: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Vuelve a crear el entorno de Python ${list(n.environments)}: sus scripts aún apuntan al lugar anterior.` : ''],
  fr: ['Aux a déplacé les fichiers de cette discussion', p => `Ce que ${p} a créé plus tôt se trouvait dans un dossier privé d’Aux : Aux l’a déplacé dans le dossier de cette discussion.`,
    (p, n) => n.renamed?.length ? `Les noms déjà présents ont été gardés, ces éléments arrivent donc renommés : ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Recréez l’environnement Python ${list(n.environments)} : ses scripts pointent encore vers l’ancien emplacement.` : ''],
  de: ['Aux hat die Dateien dieses Chats verschoben', p => `Was ${p} vorher erstellt hat, lag in einem privaten Ordner von Aux, daher hat Aux es in den Ordner dieses Chats verschoben.`,
    (p, n) => n.renamed?.length ? `Vorhandene Namen blieben erhalten, daher kamen diese umbenannt dazu: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Erstelle die Python-Umgebung ${list(n.environments)} neu: Ihre Skripte verweisen noch auf den alten Ort.` : ''],
  'pt-BR': ['O Aux moveu os arquivos deste chat', p => `O que o ${p} fez antes estava em uma pasta privada do Aux, então o Aux moveu tudo para a pasta deste chat.`,
    (p, n) => n.renamed?.length ? `Os nomes que já existiam foram mantidos, então estes chegaram com outro nome: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Crie de novo o ambiente Python ${list(n.environments)}: os scripts dele ainda apontam para o lugar antigo.` : ''],
  it: ['Aux ha spostato i file di questa chat', p => `Ciò che ${p} ha creato prima era in una cartella privata di Aux, quindi Aux l’ha spostato nella cartella di questa chat.`,
    (p, n) => n.renamed?.length ? `I nomi già presenti sono stati mantenuti, quindi questi sono arrivati rinominati: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Ricrea l’ambiente Python ${list(n.environments)}: i suoi script puntano ancora alla posizione precedente.` : ''],
  ja: ['Aux はこのチャットのファイルを移動しました', p => `${p} が以前作ったものは Aux の非公開フォルダにあったため、Aux はこのチャットのフォルダに移動しました。`,
    (p, n) => n.renamed?.length ? `既にある名前はそのままにしたため、次のものは名前を変えて移動しました: ${renames(n.renamed)}。` : '',
    (p, n) => n.environments?.length ? `Python 環境 ${list(n.environments)} を作り直してください。スクリプトが以前の場所を指したままです。` : ''],
  ko: ['Aux가 이 채팅의 파일을 옮겼습니다', p => `${p}이(가) 앞서 만든 것이 Aux의 비공개 폴더에 있어서 Aux가 이 채팅의 폴더로 옮겼습니다.`,
    (p, n) => n.renamed?.length ? `이미 있는 이름은 그대로 두어 다음 항목은 이름을 바꿔 옮겼습니다: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Python 환경 ${list(n.environments)}을(를) 다시 만드세요. 스크립트가 아직 이전 위치를 가리킵니다.` : ''],
  'zh-CN': ['Aux 移动了此对话的文件', p => `${p} 之前创建的内容位于 Aux 的私有文件夹中，因此 Aux 已将其移到此对话的文件夹。`,
    (p, n) => n.renamed?.length ? `已有的名称保持不变，因此以下内容改名后移入：${renames(n.renamed)}。` : '',
    (p, n) => n.environments?.length ? `请重新创建 Python 环境 ${list(n.environments)}：其脚本仍指向原来的位置。` : ''],
  'zh-TW': ['Aux 移動了此對話的檔案', p => `${p} 之前建立的內容位於 Aux 的私人資料夾中，因此 Aux 已將其移到此對話的資料夾。`,
    (p, n) => n.renamed?.length ? `已有的名稱保持不變，因此以下內容改名後移入：${renames(n.renamed)}。` : '',
    (p, n) => n.environments?.length ? `請重新建立 Python 環境 ${list(n.environments)}：其指令碼仍指向原來的位置。` : ''],
  ru: ['Aux переместил файлы этого чата', p => `То, что ${p} создал ранее, находилось в приватной папке Aux, поэтому Aux переместил эти файлы в папку этого чата.`,
    (p, n) => n.renamed?.length ? `Существующие имена сохранены, поэтому следующие элементы переименованы при переносе: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Создайте окружение Python ${list(n.environments)} заново: его скрипты всё ещё указывают на прежнее расположение.` : ''],
  tr: ['Aux bu sohbetin dosyalarını taşıdı', p => `${p} tarafından daha önce oluşturulan içerikler Aux'un özel bir klasöründeydi; bu nedenle Aux bunları bu sohbetin klasörüne taşıdı.`,
    (p, n) => n.renamed?.length ? `Mevcut adlar korundu; bu nedenle şunlar yeniden adlandırılarak taşındı: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `${list(n.environments)} Python ortamını yeniden oluşturun; betikleri hâlâ eski konumu gösteriyor.` : ''],
  pl: ['Aux przeniósł pliki tego czatu', p => `Pliki utworzone wcześniej przez ${p} znajdowały się w prywatnym folderze Aux, więc Aux przeniósł je do folderu tego czatu.`,
    (p, n) => n.renamed?.length ? `Istniejące nazwy zostały zachowane, więc te elementy przeniesiono pod nowymi nazwami: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Utwórz ponownie środowisko Python ${list(n.environments)}: jego skrypty nadal wskazują poprzednią lokalizację.` : ''],
  nl: ['Aux heeft de bestanden van deze chat verplaatst', p => `Wat ${p} eerder heeft gemaakt, stond in een privémap van Aux, dus Aux heeft het verplaatst naar de map van deze chat.`,
    (p, n) => n.renamed?.length ? `Bestaande namen zijn behouden, dus deze zijn hernoemd binnengekomen: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Maak de Python-omgeving ${list(n.environments)} opnieuw aan: de scripts ervan verwijzen nog naar de oude locatie.` : ''],
  vi: ['Aux đã di chuyển các tệp của cuộc trò chuyện này', p => `Những gì ${p} tạo trước đó nằm trong một thư mục riêng của Aux, vì vậy Aux đã di chuyển chúng vào thư mục của cuộc trò chuyện này.`,
    (p, n) => n.renamed?.length ? `Các tên đã có sẵn được giữ nguyên, vì vậy những tệp sau đã được đổi tên khi chuyển vào: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Hãy tạo lại môi trường Python ${list(n.environments)}: các tập lệnh của môi trường này vẫn trỏ đến vị trí cũ.` : ''],
  id: ['Aux memindahkan file obrolan ini', p => `Hasil yang dibuat ${p} sebelumnya berada di folder privat Aux, sehingga Aux memindahkannya ke folder obrolan ini.`,
    (p, n) => n.renamed?.length ? `Nama yang sudah ada tetap dipertahankan, sehingga item berikut masuk dengan nama baru: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Buat ulang lingkungan Python ${list(n.environments)}: skripnya masih mengarah ke lokasi lama.` : ''],
  uk: ['Aux перемістив файли цього чату', p => `Те, що ${p} створив раніше, зберігалося в приватній папці Aux, тому Aux перемістив це до папки цього чату.`,
    (p, n) => n.renamed?.length ? `Наявні назви збережено, тому ці елементи перенесено з новими назвами: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Створіть середовище Python ${list(n.environments)} заново: його скрипти досі вказують на старе розташування.` : ''],
  sv: ['Aux flyttade den här chattens filer', p => `Det som ${p} skapade tidigare låg i en privat mapp som tillhör Aux, så Aux flyttade det till den här chattens mapp.`,
    (p, n) => n.renamed?.length ? `Namn som redan fanns behölls, så dessa fick nya namn: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Skapa Python-miljön ${list(n.environments)} på nytt: dess skript pekar fortfarande på den gamla platsen.` : ''],
  da: ['Aux flyttede denne chats filer', p => `Det, som ${p} oprettede tidligere, lå i en af Aux' private mapper, så Aux flyttede det til denne chats mappe.`,
    (p, n) => n.renamed?.length ? `Navne, der allerede fandtes der, blev beholdt, så disse blev omdøbt: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Opret Python-miljøet ${list(n.environments)} igen: Dets scripts peger stadig på den gamle placering.` : ''],
  nb: ['Aux flyttet filene til denne chatten', p => `Det ${p} laget tidligere, lå i en av Aux' private mapper, så Aux flyttet det til mappen for denne chatten.`,
    (p, n) => n.renamed?.length ? `Navn som allerede fantes der, ble beholdt, så disse fikk nye navn: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Opprett Python-miljøet ${list(n.environments)} på nytt: skriptene peker fortsatt til det gamle stedet.` : ''],
  fi: ['Aux siirsi tämän keskustelun tiedostot', p => `Se, minkä ${p} loi aiemmin, oli Auxin yksityisessä kansiossa, joten Aux siirsi sen tämän keskustelun kansioon.`,
    (p, n) => n.renamed?.length ? `Siellä jo olleet nimet säilytettiin, joten nämä nimettiin uudelleen: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Luo Python-ympäristö ${list(n.environments)} uudelleen: sen skriptit osoittavat yhä vanhaan sijaintiin.` : ''],
  th: ['Aux ย้ายไฟล์ของแชตนี้แล้ว', p => `สิ่งที่ ${p} สร้างไว้ก่อนหน้าอยู่ในโฟลเดอร์ส่วนตัวของ Aux ระบบจึงย้ายมาไว้ในโฟลเดอร์ของแชตนี้แล้ว`,
    (p, n) => n.renamed?.length ? `ระบบคงชื่อไฟล์ที่มีอยู่เดิมไว้ จึงเปลี่ยนชื่อรายการที่ย้ายเข้ามาดังนี้: ${renames(n.renamed)}` : '',
    (p, n) => n.environments?.length ? `โปรดสร้างสภาพแวดล้อม Python ${list(n.environments)} ใหม่ เนื่องจากสคริปต์ภายในยังชี้ไปยังตำแหน่งเดิม` : ''],
  cs: ['Aux přesunul soubory tohoto chatu', p => `To, co ${p} vytvořil dříve, bylo v soukromé složce Auxu, takže to Aux přesunul do složky tohoto chatu.`,
    (p, n) => n.renamed?.length ? `Stávající názvy zůstaly zachovány, takže tyto položky přišly přejmenované: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `Vytvořte prostředí Pythonu ${list(n.environments)} znovu: jeho skripty stále odkazují na původní umístění.` : ''],
  ar: ['نقل Aux ملفات هذه المحادثة', p => `كان ما أنشأه ${p} سابقًا في مجلد خاص بـ Aux، لذا نقله Aux إلى مجلد هذه المحادثة.`,
    (p, n) => n.renamed?.length ? `تم الاحتفاظ بالأسماء الموجودة مسبقًا، لذا أُضيفت هذه العناصر بأسماء جديدة: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `أنشئ بيئة Python ${list(n.environments)} مجددًا؛ إذ لا تزال نصوصها البرمجية تشير إلى الموقع القديم.` : ''],
  he: ['Aux העביר את הקבצים של הצ׳אט הזה', p => `מה ש-${p} יצר קודם לכן היה בתיקייה פרטית של Aux, לכן Aux העביר אותו אל התיקייה של הצ׳אט הזה.`,
    (p, n) => n.renamed?.length ? `השמות שכבר היו שם נשמרו, לכן הקבצים האלה עברו בשם חדש: ${renames(n.renamed)}.` : '',
    (p, n) => n.environments?.length ? `יש ליצור מחדש את סביבת ה-Python ${list(n.environments)}: הסקריפטים שלה עדיין מצביעים למיקום הישן.` : ''],
});
/** The notice that Pi refused one of the person's extensions, so the turn ran with their extensions off (pi.mjs). */
const EXTENSIONS_WORDS = Object.freeze({
  en: ['Your extensions were off for this turn', (p, n) => `${p} couldn’t load ${n.extension}, so Aux ran this turn without your ${p} extensions. Fix that file to have them back.`],
  es: ['Tus extensiones estuvieron desactivadas en este turno', (p, n) => `${p} no pudo cargar ${n.extension}, así que Aux ejecutó este turno sin tus extensiones de ${p}. Corrige ese archivo para recuperarlas.`],
  fr: ['Vos extensions étaient désactivées pour ce tour', (p, n) => `${p} n’a pas pu charger ${n.extension} : Aux a exécuté ce tour sans vos extensions ${p}. Corrigez ce fichier pour les retrouver.`],
  de: ['Deine Erweiterungen waren in diesem Durchgang aus', (p, n) => `${p} konnte ${n.extension} nicht laden, daher hat Aux diesen Durchgang ohne deine ${p}-Erweiterungen ausgeführt. Korrigiere diese Datei, um sie zurückzubekommen.`],
  'pt-BR': ['Suas extensões ficaram desligadas neste turno', (p, n) => `O ${p} não conseguiu carregar ${n.extension}, então o Aux executou este turno sem suas extensões do ${p}. Corrija esse arquivo para tê-las de volta.`],
  it: ['Le tue estensioni erano disattivate per questo turno', (p, n) => `${p} non ha potuto caricare ${n.extension}, quindi Aux ha eseguito questo turno senza le tue estensioni di ${p}. Correggi quel file per riaverle.`],
  ja: ['このターンでは拡張機能がオフでした', (p, n) => `${p} が ${n.extension} を読み込めなかったため、Aux は ${p} の拡張機能なしでこのターンを実行しました。そのファイルを直すと元に戻ります。`],
  ko: ['이번 턴에서는 확장 프로그램이 꺼져 있었습니다', (p, n) => `${p}에서 ${n.extension}을(를) 불러오지 못해 Aux가 ${p} 확장 프로그램 없이 이번 턴을 실행했습니다. 그 파일을 고치면 다시 켜집니다.`],
  'zh-CN': ['本轮未使用你的扩展', (p, n) => `${p} 无法加载 ${n.extension}，因此 Aux 在本轮未使用你的 ${p} 扩展。修好该文件即可恢复。`],
  'zh-TW': ['本輪未使用你的擴充功能', (p, n) => `${p} 無法載入 ${n.extension}，因此 Aux 在本輪未使用你的 ${p} 擴充功能。修好該檔案即可恢復。`],
  ru: ['Ваши расширения были отключены для этого запроса', (p, n) => `${p} не удалось загрузить ${n.extension}, поэтому Aux выполнил этот запрос без ваших расширений ${p}. Исправьте этот файл, чтобы вернуть их.`],
  tr: ['Bu turda uzantılarınız kapalıydı', (p, n) => `${p}, ${n.extension} dosyasını yükleyemedi; bu nedenle Aux bu turu ${p} uzantılarınız olmadan çalıştırdı. Geri getirmek için o dosyayı düzeltin.`],
  pl: ['Twoje rozszerzenia były wyłączone dla tego zapytania', (p, n) => `${p} nie mógł wczytać pliku ${n.extension}, więc Aux wykonał to zapytanie bez Twoich rozszerzeń ${p}. Napraw ten plik, aby je przywrócić.`],
  nl: ['Je extensies stonden uit voor deze beurt', (p, n) => `${p} kon ${n.extension} niet laden, dus Aux heeft deze beurt uitgevoerd zonder je extensies van ${p}. Herstel dat bestand om ze weer te gebruiken.`],
  vi: ['Tiện ích của bạn đã bị tắt trong lượt này', (p, n) => `${p} không thể tải ${n.extension}, vì vậy Aux đã chạy lượt này mà không có các tiện ích ${p} của bạn. Hãy sửa tệp đó để sử dụng lại chúng.`],
  id: ['Ekstensi Anda dinonaktifkan untuk giliran ini', (p, n) => `${p} tidak dapat memuat ${n.extension}, sehingga Aux menjalankan giliran ini tanpa ekstensi ${p} Anda. Perbaiki file tersebut untuk mengembalikannya.`],
  uk: ['Ваші розширення були вимкнені для цього запиту', (p, n) => `${p} не вдалося завантажити ${n.extension}, тому Aux виконав цей запит без ваших розширень ${p}. Виправте цей файл, щоб повернути їх.`],
  sv: ['Dina tillägg var avstängda under den här rundan', (p, n) => `${p} kunde inte läsa in ${n.extension}, så Aux körde den här rundan utan dina ${p}-tillägg. Åtgärda den filen för att få tillbaka dem.`],
  da: ['Dine udvidelser var slået fra i denne runde', (p, n) => `${p} kunne ikke indlæse ${n.extension}, så Aux kørte denne runde uden dine ${p}-udvidelser. Ret den fil for at få dem tilbage.`],
  nb: ['Utvidelsene dine var slått av i denne runden', (p, n) => `${p} kunne ikke laste inn ${n.extension}, så Aux kjørte denne runden uten ${p}-utvidelsene dine. Rett den filen for å få dem tilbake.`],
  fi: ['Laajennuksesi olivat pois käytöstä tällä vuorolla', (p, n) => `${p} ei voinut ladata kohdetta ${n.extension}, joten Aux ajoi tämän vuoron ilman ${p}-laajennuksiasi. Korjaa tuo tiedosto saadaksesi ne takaisin.`],
  th: ['ส่วนขยายของคุณถูกปิดไว้สำหรับรอบนี้', (p, n) => `${p} ไม่สามารถโหลด ${n.extension} ได้ Aux จึงทำงานรอบนี้โดยไม่ใช้ส่วนขยาย ${p} ของคุณ แก้ไขไฟล์ดังกล่าวเพื่อให้กลับมาใช้งานได้`],
  cs: ['Vaše rozšíření byla pro tento krok vypnutá', (p, n) => `${p} nedokázal načíst soubor ${n.extension}, takže Aux spustil tento krok bez vašich rozšíření ${p}. Opravte tento soubor, aby byla zase dostupná.`],
  ar: ['كانت إضافاتك متوقفة خلال هذه الجولة', (p, n) => `تعذّر على ${p} تحميل ${n.extension}، لذا شغّل Aux هذه الجولة بدون إضافات ${p} الخاصة بك. أصلِح ذلك الملف لاستعادتها.`],
  he: ['התוספים שלך היו כבויים בסבב הזה', (p, n) => `${p} לא הצליח לטעון את ${n.extension}, לכן Aux הריץ את הסבב הזה בלי תוספי ${p} שלך. יש לתקן את הקובץ הזה כדי להחזיר אותם.`],
});
const NOTICE_WORDS = Object.freeze({'extensions-off': EXTENSIONS_WORDS, 'model-not-offered': MODEL_WORDS, 'model-rerouted': REROUTED_WORDS, 'login-moved': LOGIN_WORDS,
  'images-left-out': IMAGES_WORDS, 'work-moved': WORK_MOVED_WORDS});
const LOCALE_ALIASES = Object.freeze({iw: 'he', in: 'id', no: 'nb', nn: 'nb'});
/** A UI language tag's entry: exact language+region first (normalizing legacy `iw`→`he`, `in`→`id`, `no`/`nn`→`nb`),
 *  then Traditional/Simplified Chinese, Portuguese (`pt-BR`), base language, then English, as handoff.ts `labelsFor`. */
export function wordsFor(table, tag) {
  const [rawLanguage = '', ...rest] = String(tag ?? '').replaceAll('_', '-').toLowerCase().split('-');
  const language = LOCALE_ALIASES[rawLanguage] ?? rawLanguage;
  const normalized = [language, ...rest].filter(Boolean).join('-');
  const exact = Object.keys(table).find(key => key.toLowerCase() === normalized);
  const key = exact ?? (language === 'zh' ? (rest.some(part => ['hant', 'tw', 'hk', 'mo'].includes(part)) ? 'zh-TW' : 'zh-CN') : language === 'pt' ? 'pt-BR' : language);
  return table[key] ?? table.en;
}
/** A notice's words: {title, message}. A sentence the notice lacks the facts for is left out. */
export function noticeWords(notice, tag) {
  const [title, ...sentences] = wordsFor(NOTICE_WORDS[notice.kind] ?? MODEL_WORDS, tag);
  return {title, message: sentences.map(say => say(notice.product, notice)).filter(Boolean).join(' ')};
}
/** A notice as a row in the chat (its notification step). In English here; the daemon puts it in the person's
 * language (aux-daemon.mjs toolEvents, `notice`). */
function noticeEvents(notice) {
  const id = `notice-${randomUUID()}`, input = noticeWords(notice);
  return [{type: 'tool', phase: 'start', id, name: 'notification', input, notice}, {type: 'tool', phase: 'end', id, output: input.message, notice}];
}
/** The turn runs in the CLI's own full-autonomy mode: the chat is in Full access and not planning. Outside it, the
 * CLI's own actions ask Aux, whose gate decides under the chat's access. */
export const autonomous = request => request?.access === 'full-access' && !request.plan;
/** A Full access chat's CLI process starts with no launcher sandbox profile (process.mjs `UNCONFINED`), so its own sandbox,
 * and anything it builds that sandboxes itself, can start. The chat's access is in a warm host's key (aux-daemon.mjs), so a
 * host started under the other access is never reused. */
export const unconfined = request => request?.access === 'full-access';
/** Pi refused the person's extension `extension`, so the turn ran with their extensions off. */
export const extensionsOffNotice = (product, extension) => noticeEvents({kind: 'extensions-off', product, extension});
/** The chat's model is one the agent doesn't offer, so the agent ran its own (`ran`, where it names one): said in
 * the chat, where the turn would otherwise read as the chosen model's. */
export const modelNotice = (product, wanted, ran) => noticeEvents({kind: 'model-not-offered', product, wanted, ...(ran ? {ran} : {})});
/** The CLI ran the turn on another model than the chat's, by its own choice: said where the reply would read as the chosen one's. */
export const reroutedNotice = (product, wanted, ran) => noticeEvents({kind: 'model-rerouted', product, wanted, ran});
/** The turn moved to the next Claude Code login (`from` and `to` as the person knows them), said where the reply would
 * otherwise read as the login the chat was on. */
export const loginNotice = (product, from, to, reason) => noticeEvents({kind: 'login-moved', product, from, to, reason});
/** The message's images were left out, which the CLI's reply would otherwise not show. */
export const imagesNotice = product => noticeEvents({kind: 'images-left-out', product});
/** What the CLI made in Aux's private folder moved into the chat's (workspace.mjs adoptRunFolderWork), said once in the chat. */
export const workMovedNotice = (product, {renamed, environments}) => noticeEvents({kind: 'work-moved', product, renamed, environments});

/** Starts a CLI, asks it something outside any turn (`work(peer, {allow})`) and ends it. `fallback` when it fails to
 * answer or takes longer than `timeoutMs`; `allow(ms)` gives the work that long from now instead, for a step whose
 * length grows with what the CLI answered. */
export async function probe(file, args, {env, cwd, timeoutMs, jsonrpc = false, onNotification = () => [], strict = false}, fallback, work) {
  const child = launch(file, args, {cwd, env, stdin: 'pipe'});
  const peer = rpcPeer(child, {jsonrpc, onRequest: unsupported, onNotification});
  child.stderr.resume();
  const reader = (async () => { for await (const line of lines(child.stdout)) { try { peer.receive(JSON.parse(line)); } catch {} } })().catch(() => {});
  let timer;
  const allow = ms => { clearTimeout(timer); timer = setTimeout(() => terminate(child, 500), ms); };
  allow(timeoutMs);
  try {
    return await work(peer, {allow});
  } catch (error) {
    if (strict) throw error;
    return fallback;
  } finally {
    clearTimeout(timer);
    await terminate(child, 500);
    await reader;
  }
}
