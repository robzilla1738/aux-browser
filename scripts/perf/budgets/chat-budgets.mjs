// The chat's speed, measured against budgets.json: Aux's pages built from this checkout and loaded as the Agent extension
// into a headless Chrome for Testing (apps/agent-extension/build/headless-chrome.mjs), or a scripts/mac/build.py output's
// pages and daemon (--build), opened against a throwaway daemon (daemon-perf.mjs's `launch`) on a home seeded with one chat of 200 turns, each a command whose output is a long build log
// and an answer in Markdown. Replies come from a stand-in model on this machine that streams at a fixed rate.
//
// Measured:
// - opening the long chat (the median over --runs loads): the time to the frame that paints its last turn's answer, the
//   long tasks until it settles, and the bytes the page receives from the daemon (HTTP answers and socket frames);
// - typing in the composer on that chat: keydown to the next painted frame, p50 and p95 over KEYSTROKES keys;
// - a streamed turn: Enter to the frame that paints the model's first token (the stand-in sends it at once, so this is
//   Aux's own share), for the daemon's first turn on the chat and the median of STREAMED_TURNS after it, and the bytes the
//   page receives for a turn.
//
// The chat is the stand-in's own, so a measured turn continues it on the model it was had with: a turn on another model
// first moves the chat's old tool results out of its context (the cold-cache prune), a cost of its own not measured here.
//
//   node scripts/perf/budgets/chat-budgets.mjs --build <output> [--runs 3] [--json out.json] [--keep]
//   node scripts/perf/budgets/chat-budgets.mjs --reference <output> [--pages <extension folder>] [--dist <daemon build>] ...
//
// --build measures a scripts/mac/build.py output: the pages assembled in its Aux.app and its daemon build. --reference
// measures this checkout: its pages, built fresh, and apps/daemon's build (or --pages and --dist). The daemon admits only
// Aux's extension, so fresh pages take Aux's extension key from the reference inputs of the named build output.
//
// Isolation, as pages-perf.mjs: the page's requests to the daemon's address (either kind of build's) are answered inside the
// browser from the throwaway daemon (DevTools Fetch); its sockets to that address are pointed at the throwaway daemon's port
// by the page script, and the browser's proxy tunnels to that port alone, refusing everything else. Nothing reaches a daemon
// running on this Mac or leaves the machine; the daemon's home and the browser's are temp folders.
import {spawn} from 'node:child_process';
import {createPrivateKey} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {findChrome, launchChrome} from '../../../apps/agent-extension/build/headless-chrome.mjs';
import {repoRoot} from '../../lib/repo-root.mjs';
import {DIST, launch} from '../daemon-perf.mjs';
import {buildOutput, extensionId} from '../inputs.mjs';
import {DAEMONS, answer, daemonPatterns, pageScript} from '../pages-perf.mjs';
import {compare, table} from './budget.mjs';

export const BUDGETS = path.join(import.meta.dirname, 'budgets.json');
/** What `measure` answers, each budgeted in budgets.json. */
export const MEASURES = ['openChat.paintMs', 'openChat.longTasks', 'openChat.longTaskMs', 'openChat.kb', 'typing.p50Ms', 'typing.p95Ms', 'turn.firstTokenColdMs', 'turn.firstTokenMs', 'turn.kb'];
const APP = path.join(repoRoot, 'apps/agent-extension');
const TURNS = 200, KEYSTROKES = 40, WARM_KEYS = 5, STREAMED_TURNS = 3, LIMIT_MS = 30_000;
const MODEL = {provider: 'perf-stand-in', id: 'perf-model'};
/** A measured turn's prompt, and the stand-in's first and last words for it: the reply has started, and has ended, once they are painted. */
const promptOf = index => `Measure turn ${index}: which beds need seeds?`;
const firstWord = index => `Pomegranate${index}`, lastWord = index => `Fin${index}.`;

/** Aux's extension key, from the reference inputs of a scripts/mac/build.py output. */
export const auxExtensionKey = output => JSON.parse(readFileSync(path.join(output, 'reference/extension/identity.json'), 'utf8')).key;

/** Aux's pages, built from this checkout into `folder` as an unpacked extension with Aux's extension `key`. */
export async function buildPages(folder, key) {
  const build = spawn('pnpm', ['exec', 'vite', 'build', '--outDir', folder, '--emptyOutDir', '--logLevel', 'error'], {cwd: APP, stdio: ['ignore', 'ignore', 'inherit']});
  const [code] = await once(build, 'exit');
  if (code !== 0) throw new Error(`the pages' build failed (exit ${code})`);
  writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({manifest_version: 3, name: 'Aux', version: '1', key, permissions: ['storage', 'unlimitedStorage', 'tabs', 'sidePanel']}));
}

const buildLog = turn => Array.from({length: 160}, (_, line) => `[12:${String(line % 60).padStart(2, '0')}:07] build ${turn} ✓ compiled src/chat/module-${line}.ts in ${(line * 7) % 41 + 3} ms`).join('\n');
const answerOf = turn => `Build ${turn} is green. The log shows three things worth a look:

- \`vite\` warned about a chunk over 500 kB in **aux-app**.
- Two tests retried once: \`store.test.ts\` and \`windowing.test.ts\`.
- The cache hit rate fell to ${60 + (turn % 30)}%.

\`\`\`sh
pnpm test --filter store
\`\`\`

Nothing blocks the release; I would split the chunk next. Checked build ${turn} end to end.`;
/** The mark of the long chat's last answer, painted once the chat is open. */
const LAST_MARK = `Checked build ${TURNS - 1} end to end.`;

/** One chat of TURNS turns, each a command (`bash`) whose output is a long build log, then an answer with a list and code. */
export async function longToolChat({home, engine, chats, state, database, transcripts}) {
  // Written as the stand-in's own replies, so a measured turn continues the chat on the model it was had with.
  const model = {id: MODEL.id, name: 'Perf model', api: 'openai-completions', provider: MODEL.provider, baseUrl: '', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
    contextWindow: 100_000_000, maxTokens: 4096};
  let turn = 0, call = 0;
  const streamFn = (_model, context) => {
    const stream = engine.createAssistantMessageEventStream(), answered = context.messages.at(-1)?.role === 'toolResult';
    const content = answered ? [{type: 'text', text: answerOf(turn)}] : [{type: 'text', text: 'Let me read the build log.'}, {type: 'toolCall', id: `call_${++call}`, name: 'bash', arguments: {command: 'cat build.log'}}];
    const message = {role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, stopReason: answered ? 'stop' : 'toolUse', timestamp: Date.now(),
      usage: {input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}};
    queueMicrotask(() => {
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: message.stopReason, message});
      stream.end();
    });
    return stream;
  };
  const bash = {name: 'bash', label: 'Run command', description: '', parameters: {type: 'object', properties: {command: {type: 'string'}}, required: ['command']},
    // Its result as Aux's shell tool records one (tools/shell.ts): the output, with the run's facts in `details`.
    execute: async () => ({content: [{type: 'text', text: buildLog(turn)}], details: {runtime: 840, exitCode: 0, cwd: project}})};
  const id = 'perfchat0000000', createdAt = new Date(Date.UTC(2026, 0, 1));
  // The chat's model is the stand-in, which `measure` adds to the account once the daemon runs. It works in a project
  // folder of its own, as a person's does: not the daemon's home, which the chat's folder checks (git, the project's
  // instructions) would read as a project of thousands of files.
  const project = path.join(home, '..', `project-${path.basename(home)}`);
  mkdirSync(project);
  database.insert(state.SessionTable).values({id, cwd: project, title: 'Release builds', createdAt, model: {provider: MODEL.provider, modelId: MODEL.id, thinkingLevel: 'off', fastMode: false}}).run();
  const store = chats.createStateChatStore({database, sessionId: id, append: message => transcripts.append({id, createdAt}, message)});
  const session = new engine.ChatSession({model, systemPrompt: () => 'You are Aux.', tools: [bash], streamFn, store, sleep: async () => {}});
  for (; turn < TURNS; turn++) await session.prompt({role: 'user', content: [{type: 'text', text: `Is build ${turn} good to ship?`}], timestamp: Date.now()});
  return {longChat: id};
}

/** A model on this machine, as an OpenAI-compatible provider: a reply to a measured turn streams its first word at once, then a word every `everyMs`, then its last word. */
export function standInModel({words = 40, everyMs = 25} = {}) {
  const chunk = (response, delta, finish = null) => response.write(`data: ${JSON.stringify({id: 'perf', object: 'chat.completion.chunk', created: 0, model: MODEL.id, choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`);
  const server = http.createServer((request, response) => {
    if (request.method === 'GET') return void response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({object: 'list', data: [{id: MODEL.id, object: 'model'}]}));
    const body = [];
    request.on('data', part => body.push(part)).on('end', () => {
      // The request holds the whole chat: the turn being answered is the last one asked.
      const index = [...Buffer.concat(body).toString().matchAll(/Measure turn (\d+):/g)].at(-1)?.[1] ?? '';
      response.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
      chunk(response, {role: 'assistant', content: `${firstWord(index)} `});
      let sent = 0;
      const timer = setInterval(() => {
        if (++sent <= words) return void chunk(response, {content: sent % 9 ? 'seeds ' : 'and **beds**.\n\n'});
        clearInterval(timer);
        chunk(response, {content: lastWord(index)}, 'stop');
        response.end('data: [DONE]\n\n');
      }, everyMs);
      response.once('close', () => clearInterval(timer));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// server.close() returns the server immediately. CONNECT transfers its sockets to us,
// so closeAllConnections() alone cannot drain those or their daemon-side counterparts.
async function closeServer(server, tunnels = []) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  const drained = Array.from(tunnels, socket => new Promise(resolve => {
    socket.once('close', resolve);
    socket.destroy();
  }));
  await Promise.all([closed, ...drained]);
}

/** The browser's proxy: a tunnel to the throwaway daemon's port (the page's sockets), and nothing else. */
function daemonOnlyProxy(daemonPort) {
  const tunnels = new Set();
  const track = socket => {
    tunnels.add(socket);
    socket.once('close', () => tunnels.delete(socket));
  };
  const server = http.createServer((_request, response) => void response.writeHead(403).end('refused by the budget harness'));
  server.on('connect', (request, socket, head) => {
    track(socket);
    if (request.url !== `127.0.0.1:${daemonPort}`) {
      // Chrome can drop a refused connection before reading the 403.
      socket.once('error', error => {
        if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
        socket.destroy();
      });
      return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
    const upstream = net.connect(daemonPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    track(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    close: () => closeServer(server, tunnels),
  })));
}

/** What the measures read in the page: sockets to the daemon's address sent to the throwaway one, keydown to next paint, and when a turn first paints a text. */
const measuring = daemonPort => `(() => {
  const Socket = WebSocket;
  globalThis.WebSocket = class extends Socket {
    constructor(url, protocols) {
      const address = new URL(url);
      if (${JSON.stringify(DAEMONS)}.includes(address.host)) address.host = '127.0.0.1:${daemonPort}';
      super(address, protocols);
    }
  };
  const afterPaint = run => requestAnimationFrame(() => { const channel = new MessageChannel(); channel.port1.onmessage = run; channel.port2.postMessage(0); });
  const budget = globalThis.__budget = {keys: [], painted: {}};
  addEventListener('keydown', event => {
    const at = event.timeStamp;
    afterPaint(() => budget.keys.push(performance.now() - at));
  }, true);
  const turns = document.getElementsByClassName('chat-turn');
  budget.watch = (name, text, from = 0) => {
    const check = () => turns.length && turns[turns.length - 1].textContent.includes(text) ? afterPaint(() => { budget.painted[name] = performance.now() - from; }) : requestAnimationFrame(check);
    requestAnimationFrame(check);
  };
  budget.watch('transcript', ${JSON.stringify(LAST_MARK)});
})();`;

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A page in `browser` with the stand-ins, the measures and the daemon's answers, counting the bytes it receives from the daemon. */
async function openTab(browser, origin, daemonPort, jwk) {
  const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
  for (const domain of ['Page', 'Runtime', 'Network']) await browser.send(`${domain}.enable`, {}, sessionId);
  await browser.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 860, deviceScaleFactor: 1, mobile: false}, sessionId);
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {source: pageScript(jwk)}, sessionId);
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {source: measuring(daemonPort)}, sessionId);
  await browser.send('Fetch.enable', {patterns: daemonPatterns()}, sessionId);
  const tab = {sessionId, bytes: 0, thrown: []};
  browser.on(({method, params, sessionId: from}) => {
    if (from !== sessionId) return;
    if (method === 'Fetch.requestPaused') void answer(browser, sessionId, params, daemonPort).then(bytes => void (tab.bytes += bytes ?? 0));
    if (method === 'Network.webSocketFrameReceived') tab.bytes += Buffer.byteLength(params.response.payloadData);
    if (method === 'Network.responseReceived' && params.response.status >= 400) tab.thrown.push(`${params.response.status} ${params.response.url.slice(0, 200)}`);
    if (method === 'Runtime.exceptionThrown' && params.exceptionDetails.url?.startsWith(origin)) tab.thrown.push(params.exceptionDetails.exception?.description?.split('\n')[0] ?? params.exceptionDetails.text);
  });
  tab.evaluate = async expression => {
    const {result, exceptionDetails} = await browser.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true}, sessionId);
    if (exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  /** Waits until `expression` holds in the page, failing after LIMIT_MS with `what`, what the page shows and anything it threw. */
  tab.until = async (expression, what) => {
    for (const started = performance.now(); !(await tab.evaluate(expression)); await wait(50)) {
      if (performance.now() - started < LIMIT_MS) continue;
      const shown = await tab.evaluate(`(document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(-600)`);
      throw new Error(`${what} did not happen in ${LIMIT_MS / 1000} s. The page ends: ${JSON.stringify(shown)}${tab.thrown.length ? `; it threw: ${tab.thrown.join('; ')}` : ''}`);
    }
  };
  tab.key = (type, key, extra = {}) => browser.send('Input.dispatchKeyEvent', {type, key, ...extra}, sessionId);
  return tab;
}

/** Opens the long chat: when its last answer paints, its long tasks until it settles, the bytes received. */
async function openChat(browser, tab, origin, longChat) {
  await browser.send('Page.navigate', {url: 'about:blank'}, tab.sessionId);
  await wait(200);
  tab.bytes = 0;
  await browser.send('Page.navigate', {url: `${origin}/aux-app.html#/u/0/tasks/${longChat}`}, tab.sessionId);
  await tab.until('globalThis.__budget?.painted.transcript !== undefined', 'the long chat\'s last answer painting');
  // Settled: a second without a new long task.
  let count = -1;
  for (let quiet = 0; quiet < 1000; quiet += 250) {
    const now = await tab.evaluate('__perf.long.length');
    if (now !== count) [count, quiet] = [now, 0];
    await wait(250);
  }
  const {painted, long} = await tab.evaluate('({painted: __budget.painted.transcript, long: __perf.long})');
  return {paintMs: painted, longTasks: long.length, longTaskMs: long.reduce((sum, [, duration]) => sum + duration, 0), bytes: tab.bytes};
}

/** Typing KEYSTROKES letters into the composer: keydown to the next painted frame, the first WARM_KEYS left out. */
async function typing(tab) {
  await tab.evaluate(`document.querySelector('.composer-field').focus()`);
  await wait(1000);
  await tab.evaluate('__budget.keys = []');
  for (let index = 0; index < KEYSTROKES + WARM_KEYS; index++) {
    const letter = 'abcdefghijklmnopqrstuvwxyz'[index % 26];
    await tab.key('keyDown', letter, {text: letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0)});
    await tab.key('keyUp', letter, {code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0)});
    await wait(60);
  }
  await tab.until(`__budget.keys.length >= ${KEYSTROKES + WARM_KEYS}`, 'every keystroke painting');
  const keys = (await tab.evaluate('__budget.keys')).slice(WARM_KEYS);
  return {p50: quantile(keys, 0.5), p95: quantile(keys, 0.95)};
}

/** One streamed turn: Enter to the frame that paints the first token, and the bytes received for the turn. */
async function streamedTurn(tab, index) {
  await tab.key('rawKeyDown', 'a', {modifiers: 4, code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll']});
  await tab.key('keyUp', 'a', {modifiers: 4, code: 'KeyA', windowsVirtualKeyCode: 65});
  await tab.key('rawKeyDown', 'Backspace', {code: 'Backspace', windowsVirtualKeyCode: 8});
  await tab.key('keyUp', 'Backspace', {code: 'Backspace', windowsVirtualKeyCode: 8});
  await tab.evaluate(`document.execCommand('insertText', false, ${JSON.stringify(promptOf(index))})`);
  await wait(300);
  tab.bytes = 0;
  await tab.evaluate(`addEventListener('keydown', event => event.key === 'Enter' && __budget.watch('first${index}', ${JSON.stringify(firstWord(index))}, event.timeStamp), {capture: true, once: true})`);
  await tab.key('keyDown', 'Enter', {text: '\r', code: 'Enter', windowsVirtualKeyCode: 13});
  await tab.key('keyUp', 'Enter', {code: 'Enter', windowsVirtualKeyCode: 13});
  await tab.until(`__budget.painted.first${index} !== undefined`, `turn ${index}'s first token painting`);
  await tab.until(`(t => t.length && t[t.length - 1].textContent.includes(${JSON.stringify(lastWord(index))}))(document.getElementsByClassName('chat-turn'))`, `turn ${index}'s reply ending`);
  // The turn's bytes: until a moment passes with none.
  for (let bytes = -1; bytes !== tab.bytes; await wait(750)) bytes = tab.bytes;
  return {firstTokenMs: await tab.evaluate(`__budget.painted.first${index}`), bytes: tab.bytes};
}

/** Every measure: the median over `runs` opens of the long chat; the daemon's first turn on it, then the median of STREAMED_TURNS more. */
export async function measure({runs = 3, build, reference, pages, dist, keep = false} = {}) {
  if (!build === !reference) throw new Error('Name a build output to measure (--build) or the one whose extension key this checkout\'s pages take (--reference)');
  const chromeBinary = findChrome();
  if (!chromeBinary) throw new Error('no Chrome for Testing (set AUX_TEST_CHROME, or npx playwright install chromium)');
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'aux-chat-budgets-'));
  const cleanup = [], started = performance.now();
  const progress = step => console.error(`chat budgets: ${step} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
  try {
    const output = build && await buildOutput(build);
    const built = output?.extension ?? pages;
    const extension = built ?? path.join(scratch, 'extension');
    const key = built ? undefined : auxExtensionKey(reference);
    const model = await standInModel();
    cleanup.push(() => closeServer(model));
    // The build is the processor's work and the seed mostly the disk's: they run together.
    const launched = launch(dist ?? output?.dist ?? DIST, scratch, {seed: longToolChat});
    cleanup.push(async () => (await launched.catch(() => undefined))?.stop());
    const [daemon] = await Promise.all([launched, built ? undefined : buildPages(extension, key)]);
    progress(built ? 'seeded, daemon ready' : 'pages built, seeded, daemon ready');
    const E = `chrome-extension://${extensionId(extension)}`;
    await daemon.mutate('models.setCustomProvidersConfig', {accountId: 0, providers: {[MODEL.provider]: {name: 'Perf stand-in', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      api: 'openai-completions', models: [{id: MODEL.id, name: 'Perf model', reasoning: false, input: ['text'], contextWindow: 100_000_000, maxTokens: 4096}]}}});
    const proxy = await daemonOnlyProxy(daemon.port);
    cleanup.push(() => proxy.close());
    const browser = await launchChrome(chromeBinary, [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--proxy-server=http://127.0.0.1:${proxy.port}`,
      '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--window-size=1280,860',
      '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults'], 'aux-chat-budgets-browser-');
    cleanup.push(() => browser.close());
    for (const permission of ['localNetworkAccess', 'localNetwork', 'loopbackNetwork']) await browser.send('Browser.grantPermissions', {permissions: [permission], origin: E}).catch(() => {});
    // An extension document kept open holds the extension's process, as the extension's worker does in Aux.
    await browser.send('Target.createTarget', {url: `${E}/manifest.json`});
    const tab = await openTab(browser, E, daemon.port, createPrivateKey(readFileSync(daemon.keyFile, 'utf8')).export({format: 'jwk'}));
    const opens = [];
    for (let run = 0; run < runs; run++) opens.push(await openChat(browser, tab, E, daemon.longChat));
    progress(`opened the long chat ${runs} times`);
    const keys = await typing(tab);
    progress('typed');
    const turns = [];
    for (let index = 0; index <= STREAMED_TURNS; index++) turns.push(await streamedTurn(tab, index));
    progress(`streamed ${STREAMED_TURNS + 1} turns`);
    const [cold, ...warm] = turns;
    return {
      'openChat.paintMs': median(opens.map(open => open.paintMs)),
      'openChat.longTasks': median(opens.map(open => open.longTasks)),
      'openChat.longTaskMs': median(opens.map(open => open.longTaskMs)),
      'openChat.kb': median(opens.map(open => open.bytes)) / 1024,
      'typing.p50Ms': keys.p50,
      'typing.p95Ms': keys.p95,
      'turn.firstTokenColdMs': cold.firstTokenMs,
      'turn.firstTokenMs': median(warm.map(turn => turn.firstTokenMs)),
      'turn.kb': median(warm.map(turn => turn.bytes)) / 1024,
    };
  } finally {
    for (const step of cleanup.reverse()) await step();
    if (!keep) rmSync(scratch, {recursive: true, force: true});
    progress('done');
  }
}

/** The budgets as budgets.json holds them. */
export const readBudgets = () => JSON.parse(readFileSync(BUDGETS, 'utf8')).measures;

if (import.meta.main) {
  const {values: args} = parseArgs({options: {runs: {type: 'string', default: '3'}, json: {type: 'string'}, build: {type: 'string'}, reference: {type: 'string'},
    pages: {type: 'string'}, dist: {type: 'string'}, keep: {type: 'boolean'}}});
  const resolved = value => value && path.resolve(value);
  const measured = await measure({runs: Number(args.runs), build: resolved(args.build), reference: resolved(args.reference), pages: resolved(args.pages), dist: resolved(args.dist), keep: args.keep});
  if (args.json) writeFileSync(args.json, JSON.stringify(measured, null, 2));
  const rows = compare(readBudgets(), measured);
  console.log(table(rows));
  process.exitCode = rows.some(row => row.over) ? 1 : 0;
}
