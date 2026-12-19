// Speed and memory of Aux's daemon: a daemon build from this checkout or from a scripts/mac/build.py output, and
// optionally a second one to compare against, each on throwaway homes in a temp folder, never under Aux's state roots.
// Each runs as its own process outside the browser's native host (daemon-host.mjs), with an installation key made for
// the run and no model calls.
//
// Measured: cold start to ready; RSS after ready and after 50 procedure calls; p50/p95 of the procedures the pages poll
// (sessions.list, sessions.turns.list, settings.get, sync.overview, chats.search); opening a chat of 200 turns
// (sessions.get, sessions.turns.list, sessions.messages: the first open, a median over the cold starts, and p50); CPU while
// idle for 60 s. Calls start --settle seconds after ready, once what each daemon starts in the background is done; with
// --settle 0 they meet it.
//
//   node scripts/perf/daemon-perf.mjs [--build <output> | --dist <daemon build>] [--baseline <output> | --baseline-dist <daemon build>]
//     [--runs 5] [--calls 200] [--idle 60] [--settle 5] [--json out.json] [--keep]
//
// Without --build or --dist it measures apps/daemon's build (node apps/daemon/build.mjs). Every launch gets its own home,
// seeded the same way by Aux's own data layer and engine with a scripted model.
import {execFile, execFileSync, spawn} from 'node:child_process';
import {generateKeyPairSync, sign} from 'node:crypto';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {repoRoot} from '../lib/repo-root.mjs';
import {CHECKOUT_DIST, buildOutput, daemonEntry} from './inputs.mjs';

const {values: args} = parseArgs({args: import.meta.main ? process.argv.slice(2) : [], options: {runs: {type: 'string', default: '5'}, calls: {type: 'string', default: '200'},
  idle: {type: 'string', default: '60'}, json: {type: 'string'}, keep: {type: 'boolean'}, settle: {type: 'string', default: '5'}, build: {type: 'string'}, dist: {type: 'string'},
  baseline: {type: 'string'}, 'baseline-dist': {type: 'string'}}});
const RUNS = Number(args.runs), CALLS = Number(args.calls), IDLE_S = Number(args.idle), SETTLE_S = Number(args.settle);
/** The daemon build measured unless one is named. */
export const DIST = CHECKOUT_DIST;
/** Runs a daemon build outside the native host, with the run's installation key. */
const HOST = path.join(import.meta.dirname, 'daemon-host.mjs');
const PREFIX = Buffer.from('Aux Daemon Auth v1\0', 'utf8');

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); }).on('error', reject);
});
function call(port, method, target, {headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({host: '127.0.0.1', port, method, path: target, agent: false,
      headers: {...payload === undefined ? {} : {'content-type': 'application/json', 'content-length': Buffer.byteLength(payload)}, ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk)).on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({status: response.statusCode, body: json ?? text});
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}
const psField = (pid, field) => execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], {encoding: 'utf8'}).trim();
const rssMb = pid => Math.round(Number(psField(pid, 'rss')) / 1024);
/** The process's CPU time in seconds (`ps -o time`: [[d-]hh:]mm:ss.cc). */
const cpuSeconds = pid => {
  const [rest, days] = psField(pid, 'time').split('-').reverse();
  const parts = rest.split(':').map(Number);
  const seconds = parts.reduceRight((sum, value, index) => sum + value * 60 ** (parts.length - 1 - index), 0);
  return seconds + (days ? Number(days) * 86_400 : 0);
};
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const median = values => quantile(values, 0.5);

/** One home whose chats are written by Aux's own data layer and engine on a scripted model: by `write` (by default 30
 * chats, one of them 200 turns long), which names the long one. */
async function seedHome(home, write = gardenChats, dist = DIST) {
  // The two roots as the native side makes them, private.
  for (const root of ['control', 'task']) mkdirSync(path.join(home, root), {recursive: true, mode: 0o700});
  const bundle = await import(daemonEntry(dist));
  const {publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const config = bundle.readConfig({AUX_HOME: home, AUX_PORT: '0'}, () => undefined);
  const logger = bundle.createLogger({fileLevel: 'error', console: false, write: () => {}});
  const running = await bundle.startDaemon(config, {logger, stageLog: () => {}, keys: bundle.staticKeys([publicKey.export({type: 'spki', format: 'pem'})]), nativeStandIn: true, tabReconciliation: false,
    contextAwarenessPasses: false});
  await running.lifecycle;
  const api = await running.api(), bindings = await api.bindings(), {daemon} = running;
  const engine = await bundle.loadEngine(), {chats, state} = await bundle.loadOrm();
  const Transcripts = (await import(path.join(repoRoot, 'vendor/aux-daemon/stores/transcripts.mjs'))).create(bindings), transcripts = new Transcripts(0);
  const database = daemon.data.stateDb(0);
  const {longChat} = await write({home, engine, chats, state, database, transcripts});
  await daemon.shutdown('seeded');
  return {longChat};
}

/** 30 chats of the garden notes, the first 200 turns long. */
async function gardenChats({home, engine, chats, state, database, transcripts}) {
  const model = {id: 'perf-model', name: 'Perf', api: 'perf', provider: 'perf', baseUrl: '', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
    contextWindow: 10_000_000, maxTokens: 4096};
  // A scripted model: each reply is a few sentences, so transcripts have the size real ones do.
  const streamFn = () => {
    const stream = engine.createAssistantMessageEventStream(), text = 'The beds are 1.2 m wide and 3 m long; we used treated timber and a gravel base. '.repeat(4);
    const message = {role: 'assistant', content: [{type: 'text', text}], api: model.api, provider: model.provider, model: model.id,
      usage: {input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()};
    queueMicrotask(() => {
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
    });
    return stream;
  };
  const ids = [];
  for (let index = 0; index < 30; index++) {
    const id = `perfchat${String(index).padStart(7, '0')}`, createdAt = new Date(Date.UTC(2026, 0, 1, 0, index));
    database.insert(state.SessionTable).values({id, cwd: home, title: `Garden notes ${index}`, createdAt}).run();
    const store = chats.createStateChatStore({database, sessionId: id, append: message => transcripts.append({id, createdAt}, message)});
    const session = new engine.ChatSession({model, systemPrompt: () => 'You are Aux.', tools: [], streamFn, store, sleep: async () => {}});
    for (let turn = 0; turn < (index === 0 ? 200 : 3); turn++) await session.prompt({role: 'user', content: [{type: 'text', text: `Question ${turn} about the garden beds?`}], timestamp: Date.now()});
    ids.push(id);
  }
  return {longChat: ids[0]};
}

/** The throwaway daemon ends with this run on every way out. stop() is the caller's `finally`, which a process.exit, a
 * signal or a kill skips, and a daemon left behind would run on under launchd. So SIGINT at this process's exit, and a
 * detached watchdog that sends SIGINT once this process is gone (any way, SIGKILL included), then SIGKILL 15 s later if
 * the daemon is still there. Only the daemon's own pid is ever signalled. */
function endWithRun(child) {
  const quit = () => {
    try {
      child.kill('SIGINT');
    } catch {
      // Already gone.
    }
  };
  process.on('exit', quit);
  child.once('exit', () => process.off('exit', quit));
  const watch = `while kill -0 ${process.pid} 2>/dev/null && kill -0 ${child.pid} 2>/dev/null; do sleep 1; done; `
    // The run is still here: the daemon ended on its own, and its pid is nobody's to signal.
    + `kill -0 ${process.pid} 2>/dev/null && exit 0; kill -INT ${child.pid} 2>/dev/null || exit 0; `
    + `i=0; while kill -0 ${child.pid} 2>/dev/null && [ $i -lt 15 ]; do sleep 1; i=$((i+1)); done; kill -KILL ${child.pid} 2>/dev/null`;
  spawn('/bin/sh', ['-c', watch], {detached: true, stdio: 'ignore'}).unref();
}

/** A daemon process of the build `dist` on a freshly seeded home: ready time, a session token's calls, its pid and the
 * installation key's private half (`keyFile`, PEM); `stop()` quits it with SIGINT. `seed` writes the home's chats
 * (gardenChats unless given); `env` is added to the daemon's environment. */
export async function launch(dist, scratch, {seed, env: extra} = {}) {
  const home = mkdtempSync(path.join(scratch, 'home-')), keyFile = path.join(scratch, `key-${path.basename(home)}.pem`);
  // macOS's git (an xcrun shim) takes some ten seconds the first time it runs under a home it has not seen, which a
  // person's daemon never meets: it runs once here, while the home is seeded, so the daemon's first git is as quick as theirs.
  const shimmed = new Promise(resolve => execFile('git', ['--version'], {env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: scratch}}, () => resolve()));
  const [{longChat}] = await Promise.all([seedHome(home, seed, dist), shimmed]);
  // The installation key the browser would hold: the harness answers the daemon's challenge with it, as the browser does.
  const {privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  writeFileSync(keyFile, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
  const port = await freePort();
  const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: scratch, TZ: 'UTC', LANG: 'en_US.UTF-8', AUX_PORT: String(port), AUX_HOST: '127.0.0.1',
    AUX_HOME: home, AUX_PERF_KEY_FILE: keyFile, AUX_STARTUP_LOG_DIR: path.join(home, 'Logs'), ...extra};
  const started = performance.now();
  const child = spawn(process.execPath, ['--disable-sigusr1', HOST, dist], {env, stdio: ['ignore', 'pipe', 'pipe']});
  endWithRun(child);
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the daemon of ${dist} exited before ready: ${output.replace(/^\[Aux shutdown stage\].*\n/gm, '').slice(0, 3000)}`);
    const answer = await call(port, 'GET', '/health').catch(() => undefined);
    if (answer?.body?.ready) break;
    if (performance.now() - started > 60_000) throw new Error(`not ready in 60 s: ${output.slice(-1500)}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const readyMs = Math.round(performance.now() - started);
  const {body: challenge} = await call(port, 'GET', '/auth/daemon/challenge?clientKind=agent-manager-extension');
  const signed = sign('sha256', Buffer.concat([PREFIX, Buffer.from(challenge.challenge, 'base64')]), {key: privateKey, dsaEncoding: 'der'}).toString('base64');
  const {body: session} = await call(port, 'POST', '/auth/daemon/session', {body: {challengeId: challenge.challengeId, signedChallenge: signed}});
  if (!session?.access_token) throw new Error(`no session token: ${JSON.stringify(session).slice(0, 300)}`);
  const headers = {authorization: `AuxDaemonSessionToken ${session.access_token}`};
  const query = async (procedure, input) => {
    const answer = await call(port, 'GET', `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`, {headers});
    if (answer.status !== 200) throw new Error(`${procedure}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
    return answer.body;
  };
  const mutate = async (procedure, input) => {
    const answer = await call(port, 'POST', `/trpc/${procedure}`, {headers, body: input});
    if (answer.status !== 200) throw new Error(`${procedure}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
    return answer.body;
  };
  return {pid: child.pid, readyMs, longChat, query, mutate, port, keyFile,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGINT');
      const late = setTimeout(() => child.kill('SIGKILL'), 15_000);
      await exited;
      clearTimeout(late);
    }};
}

const HOT = longChat => [
  ['sessions.list', {accountId: 0}],
  ['sessions.turns.list', {accountId: 0, sessionId: longChat}],
  ['settings.get', {accountId: 0, key: 'defaultModel'}],
  ['sync.overview', {accountId: 0}],
  ['chats.search', {accountId: 0, q: 'garden beds'}],
];
const timed = async work => {
  const at = performance.now();
  await work();
  return performance.now() - at;
};

// Opening the long chat: its record, its turns and its messages, as the page asks for them.
const open = daemon => Promise.all(['sessions.get', 'sessions.turns.list', 'sessions.messages'].map(procedure => daemon.query(procedure, {accountId: 0, sessionId: daemon.longChat})));

/** Cold start, RSS at ready and the chat's first open: the median of RUNS fresh starts, each on its own home. The last
 * daemon stays up for the steady measures. */
async function coldStarts(name, dist, scratch) {
  const starts = [], ready = [], firsts = [];
  let daemon;
  for (let run = 0; run < RUNS; run++) {
    if (daemon) await daemon.stop();
    daemon = await launch(dist, scratch);
    starts.push(daemon.readyMs);
    ready.push(rssMb(daemon.pid));
    // --settle: seconds to wait after ready, so what each daemon starts in the background is done before the calls.
    if (SETTLE_S) await new Promise(resolve => setTimeout(resolve, SETTLE_S * 1000));
    firsts.push(await timed(() => open(daemon)));
  }
  return {daemon, result: {name, coldStartMs: median(starts), rssReadyMb: median(ready), openChatFirstMs: Number(median(firsts).toFixed(1))}};
}

/** The steady measures, on every daemon at once: each call made to one daemon and then the next, so whatever else the Mac
 * is doing lands on all of them alike; idle CPU over the same seconds. */
async function steady(runs) {
  const each = async work => { for (const run of runs) await work(run); };
  for (let index = 0; index < 50; index++) await each(({daemon}) => daemon.query(...HOT(daemon.longChat)[index % 5]));
  await each(({daemon, result}) => { result.rssAfter50Mb = rssMb(daemon.pid); });
  for (let slot = 0; slot < 5; slot++) {
    const times = runs.map(() => []);
    for (let index = 0; index < CALLS; index++) {
      for (const [at, {daemon}] of runs.entries()) times[at].push(await timed(() => daemon.query(...HOT(daemon.longChat)[slot])));
    }
    for (const [at, {result, daemon}] of runs.entries()) {
      const [procedure] = HOT(daemon.longChat)[slot];
      result[`${procedure} p50`] = Number(quantile(times[at], 0.5).toFixed(2));
      result[`${procedure} p95`] = Number(quantile(times[at], 0.95).toFixed(2));
    }
  }
  const opens = runs.map(() => []);
  for (let index = 0; index < 20; index++) for (const [at, {daemon}] of runs.entries()) opens[at].push(await timed(() => open(daemon)));
  for (const [at, {result}] of runs.entries()) result.openChatP50Ms = Number(median(opens[at]).toFixed(2));
  // Idle: CPU over IDLE_S seconds with nothing asked.
  const before = runs.map(({daemon}) => cpuSeconds(daemon.pid));
  await new Promise(resolve => setTimeout(resolve, IDLE_S * 1000));
  for (const [at, {daemon, result}] of runs.entries()) {
    result.idleCpuPercent = Number(((cpuSeconds(daemon.pid) - before[at]) / IDLE_S * 100).toFixed(2));
    result.rssIdleMb = rssMb(daemon.pid);
  }
}

if (import.meta.main) await main();

/** The daemon builds named on the command line: the one measured, and the baseline when one is named. */
async function subjects() {
  const dist = async (output, folder) => output ? (await buildOutput(output)).dist : folder && path.resolve(folder);
  const measured = {name: 'aux', dist: await dist(args.build, args.dist) ?? DIST};
  const baseline = await dist(args.baseline, args['baseline-dist']);
  return baseline ? [{name: 'baseline', dist: baseline}, measured] : [measured];
}

async function main() {
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'aux-daemon-perf-'));
  try {
    const runs = [];
    try {
      for (const {name, dist} of await subjects()) runs.push(await coldStarts(name, dist, scratch));
      await steady(runs);
    } finally {
      for (const {daemon} of runs) await daemon.stop();
    }
    const results = runs.map(run => run.result);
    const rows = Object.keys(results[0]).filter(key => key !== 'name');
    const table = ['| measure | ' + results.map(result => result.name).join(' | ') + (results.length === 2 ? ' | change |' : ' |'),
      '|---|' + results.map(() => '---|').join('') + (results.length === 2 ? '---|' : '')];
    for (const key of rows) {
      const cells = results.map(result => String(result[key]));
      const change = results.length === 2 && results[0][key] ? `${((results[1][key] - results[0][key]) / results[0][key] * 100).toFixed(0)}%` : '';
      table.push(`| ${key} | ${cells.join(' | ')}${results.length === 2 ? ` | ${change}` : ''} |`);
    }
    console.log(table.join('\n'));
    if (args.json) writeFileSync(args.json, JSON.stringify(results, null, 2));
  } finally {
    if (args.keep) console.log(`kept ${scratch}`);
    else rmSync(scratch, {recursive: true, force: true});
  }
}
