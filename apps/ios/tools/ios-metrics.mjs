// Times Aux for iPhone against a disposable real Mac daemon: cold launch to content, chat open, notification tap to
// chat and send to first token, each repeated, with medians checked against tools/ios-metrics-budgets.json.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);
const bundleID = process.env.AUX_IOS_BUNDLE_ID ?? 'com.withaux.dev.ios';
const loopback = '127.0.0.1';
const fillerCount = 97;
const modelURL = 'http://fixture.invalid/v1/chat/completions';
const fixtureModel = { provider: 'fixture', modelId: 'fixture-model' };
const modelsJSON = { providers: { fixture: { baseUrl: 'http://fixture.invalid/v1', api: 'openai-completions', apiKey: 'fixture-key',
  models: [{ id: 'fixture-model', name: 'Fixture model', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 4096 }] } } };
// Everything the app keeps of the Mac's chats, relative to its data container: removed before an empty-cache launch.
// The phone's Mac cache: MacCache.sqlite (and its -wal and -shm) now, MacChatPreviews.json before it; both live here.
const macCaches = ['Library/Caches/Aux'];
const tenths = value => Math.round(value * 10) / 10;
const text = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('');

/** The model the fixture chats use: each request's reply names the token its prompt carries (`Send <token>`). The
 * first chunk leaves at once; the rest follows `trailMs` later, so the phone shows a first token while it streams. */
function scriptedModel() {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url) !== modelURL) return realFetch(url, options);
    const request = { at: performance.now() };
    requests.push(request);
    const prompt = text(JSON.parse(options.body).messages.findLast(message => message.role === 'user')?.content);
    const [, kind = 'Reply', token = 'none', size = '0'] = prompt.match(/^(\w+) (\S+)(?: (\d+))?/) ?? [];
    const first = `${kind} answer ${token}.`;
    const rest = ' More detail follows.'.repeat(Number(size));
    const trailMs = kind === 'Send' ? 1500 : 0;
    request.token = token;
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1,
      model: fixtureModel.modelId, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(chunk({ role: 'assistant', content: first })));
        request.firstChunkAt = performance.now();
        if (trailMs) await pause(trailMs);
        if (rest) controller.enqueue(encoder.encode(chunk({ content: rest })));
        controller.enqueue(encoder.encode(chunk({}, 'stop') + 'data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { requests, restore: () => { globalThis.fetch = realFetch; } };
}

/** A disposable Mac: the real daemon in a temporary home behind a loopback sealed direct server, with a stand-in
 * account API. Calls and streams go to the daemon exactly as the Mac's Remote Control serves them; `hold()` keeps every
 * call's reply back until `release()`, standing in for a Mac that hasn't answered yet. `rttMs` adds a network round trip
 * to every call and account request, as the relay or a phone's network does; loopback alone answers in a few ms. */
export async function startFixture(macCheckout, { rttMs = 0 } = {}) {
  const load = path => import(pathToFileURL(resolve(macCheckout, 'apps/daemon', path)));
  const [{ startTestDaemon }, { startDirectServer }, { newIdentity }] = await Promise.all([
    load('test/helpers.mjs'), load('src/remote/direct-server.ts'), load('src/remote/sealed-session.ts'),
  ]);
  const model = scriptedModel();
  const daemon = await startTestDaemon();
  const hostID = randomUUID();
  const tag = hostID.slice(0, 8);
  const token = randomBytes(32).toString('base64url');
  const host = newIdentity(randomUUID());
  const name = 'Metrics Mac';
  const accountId = 0;
  const invitation = { accountId, secret: randomBytes(32), expiresAt: Date.now() + 120_000, used: false, failures: 0 };
  const calls = [];
  let approved, pairingReport, direct, api, gate;
  try {
    const running = daemon.running.daemon;
    const apiHandle = await daemon.running.api();
    const caller = apiHandle.core.createCallerFactory(apiHandle.router)({ honoCtx: undefined, clientKind: 'chromium' });
    const [{ callProcedure, openLocal }, bindings] = await Promise.all([daemon.bundle.loadSync(), apiHandle.bindings()]);
    await writeFile(join(daemon.home, 'control/u/0/models.json'), JSON.stringify(modelsJSON));
    await caller.settings.set({ accountId, key: 'defaultModel', value: { ...fixtureModel, thinkingLevel: 'off', fastMode: false } });

    const db = running.data.stateSqlite(accountId);
    const session = db.prepare(`INSERT INTO sessions (id, title, cwd, trigger, status, created_at, read_at, updated_at)
      VALUES (?, ?, ?, '{"type":"user"}', 'idle', ?, ?, ?)`);
    const turn = db.prepare(`INSERT INTO session_turns (session_id, user_message, final_assistant_message, trailing_messages,
      token_usage, started_at, last_message_timestamp, jsonl_read_offset, jsonl_read_size, turn_id)
      VALUES (?, ?, ?, ?, '{}', ?, ?, 0, 1, ?)`);
    const prompt = JSON.stringify([{ type: 'text', text: 'user prompt '.repeat(6000) }]);
    const reply = JSON.stringify([{ content: [{ type: 'text', text: 'The answer ' + 'more detail '.repeat(900) }] }]);
    const trailing = JSON.stringify([{ role: 'toolResult', content: [{ type: 'text', text: 'tool receipt '.repeat(4000) }] }]);
    const now = Math.floor(Date.now() / 1000) - 600;
    db.exec('BEGIN');
    for (let index = 0; index < fillerCount; index++) {
      const id = `filler-${index}`, at = now - index;
      session.run(id, `Fixture chat ${index}`, daemon.home, at, at, at);
      turn.run(id, prompt, reply, trailing, at, at, `turn-${index}`);
    }
    db.exec('COMMIT');

    // Real chats on the fixture model, their transcripts the daemon's own rows. A chat's marker is its last prompt: it
    // shows only in the transcript (the list previews the reply), at the end the chat opens on.
    const chat = async (title, seeds, marker) => {
      await caller.sessions.createAndPrompt({ accountId, title, model: { ...fixtureModel, thinkingLevel: 'off', fastMode: false },
        message: { role: 'user', content: [{ type: 'text', text: 'Seed first 200' }], timestamp: Date.now() } });
      const id = (await caller.sessions.list({ accountId })).find(row => row.title === title).id;
      await running.lifecycle.waitForIdle(accountId, id);
      for (const prompt of [...Array.from({ length: seeds }, (_, index) => `Seed ${index} 200`), marker]) {
        await caller.sessions.queue({ accountId, sessionId: id, prompt });
        await running.lifecycle.waitForIdle(accountId, id);
      }
      return { id, title, marker };
    };
    const chats = {
      notify: await chat(`Alert chat ${tag}`, 2, `Notify q${tag}`),
      send: await chat(`Send chat ${tag}`, 1, `Ready q${tag}`),
      open: await chat(`Open chat ${tag}`, 4, `Open q${tag}`),
    };

    const timed = async (path, work) => {
      const call = { path, at: performance.now(), held: !!gate };
      calls.push(call);
      if (gate) await gate.promise;
      call.startedAt = performance.now();
      try { return await work(); } finally {
        if (rttMs) await pause(rttMs);
        call.replyAt = performance.now();
      }
    };
    direct = await startDirectServer({
      host,
      approved: async (owner, device) => owner === accountId && device === approved?.id ? approved : undefined,
      invitation: () => invitation,
      approvePairing: async (owner, device, phoneName, publicKey) => {
        assert.equal(owner, accountId);
        approved = { id: device, accountId, generation: 1, publicKey };
        return approved;
      },
      call: (owner, path, input) => timed(path, () => callProcedure(running, owner, path, input)),
      openLocal: (owner, path) => openLocal(running, owner, path, bindings),
    }, loopback, 0);

    api = http.createServer(async (request, response) => {
      if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
      if (rttMs) await pause(rttMs);
      if (request.method === 'GET' && request.url === '/remote/hosts') {
        return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ hosts: [
          { id: hostID, deviceName: name, platform: 'macos', remoteControlEnabled: true, online: true },
        ] }));
      }
      if (request.method === 'POST' && request.url === '/fixture/paired') {
        for await (const chunk of request) pairingReport = (pairingReport ?? '') + chunk.toString('utf8');
        return response.writeHead(204).end();
      }
      response.writeHead(404).end();
    });
    api.listen(0, loopback);
    await once(api, 'listening');
    const link = `auxremote://pair?${new URLSearchParams({ v: '2', id: host.id, name, account: String(accountId),
      pk: host.publicKey.toString('base64url'), s: invitation.secret.toString('base64url'), h: loopback,
      p: String(direct.port), rh: hostID })}`;
    return {
      config: { apiPort: api.address().port, token, hostID }, link, calls, chats, model: model.requests,
      get pairingReport() { return pairingReport; },
      hold() { gate = Promise.withResolvers(); },
      release() { gate?.resolve(); gate = undefined; },
      async close() {
        gate?.resolve();
        model.restore();
        await Promise.all([direct.close(), new Promise((done, fail) => api.close(error => error ? fail(error) : done()))]);
        await daemon.close();
      },
    };
  } catch (error) {
    model.restore();
    api?.close();
    await direct?.close();
    await daemon.close();
    throw error;
  }
}

/** The simulator, read and driven through one `axe serve` session (a sample takes a fraction of a second, where a fresh
 * AXe process each time takes several), the way a person sees and touches it. */
function device(udid) {
  const simctl = (args, options) => run('xcrun', ['simctl', ...args], { timeout: 120_000, ...options });
  const server = spawn('axe', ['serve', '--udid', udid], { stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let queue = replies.next();
  const axe = command => {
    const reply = queue.catch(() => {}).then(async () => {
      server.stdin.write(`${command}\n`);
      const { value, done } = await Promise.race([replies.next(),
        pause(60_000, undefined, { ref: false }).then(() => { throw new Error(`AXe did not answer ${command}`); })]);
      assert(!done, 'axe serve stopped');
      const answer = JSON.parse(value);
      if (answer.didError) throw new Error(`axe ${command}: ${answer.error?.message}`);
      return answer.data;
    });
    queue = reply;
    return reply;
  };
  const elements = function* (nodes) {
    for (const node of nodes) {
      yield node;
      yield* elements(node.children ?? []);
    }
  };
  const said = node => [node.AXLabel, node.AXValue].filter(value => typeof value === 'string');
  return {
    simctl,
    async screen() { return [...elements((await axe('describe-ui --minimal-keys')).result)]; },
    find: (screen, match) => screen.find(typeof match === 'function' ? match : node => said(node).some(value => value.includes(match))),
    tap({ frame: { x, y, width, height } }) { return axe(`tap -x ${Math.round(x + width / 2)} -y ${Math.round(y + height / 2)}`); },
    type: words => axe(`type ${JSON.stringify(words)}`),
    home: () => axe('button home'),
    close() { server.stdin.end(); },
  };
}

/** Polls the screen until `match` (words, or a test of one element) shows. The time is when a sample first had it (an
 * upper bound); `rangeMs` also gives the start of the last sample without it, so the change happened inside the range. */
async function until(sim, match, { start = performance.now(), timeout = 30_000, absent, onScreen, what, finished } = {}) {
  const deadline = start + timeout;
  let lastMissing = start, lastError, screen = [];
  while (performance.now() < deadline) {
    if (finished?.()) return;
    const sampled = performance.now();
    try { screen = await sim.screen(); } catch (error) { lastError = error.message; continue; }
    await onScreen?.(screen);
    const node = sim.find(screen, match);
    if (node) {
      const seen = performance.now();
      return { node, seen, ms: tenths(seen - start), rangeMs: [tenths(lastMissing - start), tenths(seen - start)] };
    }
    if (absent) assert(!sim.find(screen, absent), `The screen showed “${absent}” while waiting for ${match}`);
    lastMissing = sampled;
  }
  const shown = screen.map(node => [node.type, node.AXLabel?.slice(0, 60), node.AXValue?.slice(0, 60)].filter(Boolean).join(' '))
    .filter(line => line.includes(' ')).slice(0, 40).join(' | ');
  throw new Error(`${typeof match === 'string' ? `“${match}”` : what ?? 'The element'} did not show within ${timeout} ms` +
    `${lastError ? ` (last AXe error: ${lastError})` : ''}. On screen: ${shown}`);
}

const median = values => {
  const sorted = values.toSorted((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const scenarioNames = ['launch.cold', 'chat.open', 'launch.warm', 'chat.reopen', 'notify.background', 'notify.cold', 'send.firstToken'];
const transcriptPaths = ['sessions.get', 'sessions.turns.list', 'sessions.turns.messages', 'sessions.turns.activeMessages', 'sessions.messageRows'];
const git = async (directory, ...args) => (await run('git', ['-C', directory, ...args])).stdout.trim();

async function measure(options) {
  const simctl = args => run('xcrun', ['simctl', ...args], { timeout: 300_000 });
  const devices = JSON.parse((await simctl(['list', 'devices', '-j'])).stdout).devices;
  const simulator = Object.values(devices).flat().find(entry => entry.udid === options.udid);
  assert(simulator, `No simulator ${options.udid}; use one made for timing, since the run replaces Aux on it`);
  // A simulator the run boots is shut down when it ends, so idle simulators don't load the Mac.
  const booted = simulator.state !== 'Booted';
  if (booted) await simctl(['boot', options.udid]);
  try {
    await simctl(['bootstatus', options.udid, '-b']);
    return await measureOn({ ...options, simulator });
  } finally {
    if (booted) await simctl(['shutdown', options.udid]);
  }
}

async function measureOn({ macCheckout, udid, app, runs, only, simulator, shots, rttMs }) {
  const sim = device(udid);
  const launcher = await readFile(join(app, 'Aux'));
  // Xcode puts simulated entitlements in the executable's Mach-O sections, separate from the signing blob.
  assert(launcher.includes('<key>application-identifier</key>'),
    'Build with CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- so the Simulator Keychain can save the fixture pairing');
  const executable = await readFile(join(app, 'Aux.debug.dylib')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return launcher;
  });
  assert(executable.includes('AUX_MAC_CHAT_TIMING'), 'Build Aux in Debug for Simulator');

  const mac = { checkout: resolve(macCheckout), commit: await git(macCheckout, 'rev-parse', '--short', 'HEAD'),
    changedFiles: (await git(macCheckout, 'status', '--porcelain', '--untracked-files=no')).split('\n').filter(Boolean).length };
  await sim.simctl(['install', udid, app], { timeout: 600_000 });
  const fixture = await startFixture(macCheckout, { rttMs });
  const { chats, calls } = fixture;
  const environment = JSON.stringify(fixture.config);
  const launch = () => sim.simctl(['launch', '--terminate-running-process', udid, bundleID, '-AuxSkipOnboarding', 'YES', '-AuxScreen', 'code'],
    { env: { ...process.env, SIMCTL_CHILD_AUX_MAC_CHAT_TIMING: environment } });
  const terminate = () => sim.simctl(['terminate', udid, bundleID]).catch(() => {});
  const container = async () => (await sim.simctl(['get_app_container', udid, bundleID, 'data'])).stdout.trim();
  // A transcript call answered before the words showed means the Mac drew them; otherwise they came from the phone.
  const answeredBefore = (since, seen) => calls.some(call => call.at >= since && transcriptPaths.includes(call.path) && call.replyAt <= seen);
  const timedLaunch = async () => {
    const start = performance.now();
    // A busy CoreSimulator can hold the command before the process even starts.
    // Keep every millisecond in the sample, but give the launched app its full observation window.
    await launch();
    return until(sim, chats.open.title, { start, timeout: performance.now() - start + 30_000, absent: 'No chats yet' });
  };
  const openRow = async chat => {
    const row = await until(sim, chat.title);
    const start = performance.now();
    await sim.tap(row.node);
    const shown = await until(sim, chat.marker, { start });
    return { ...shown, fromPhone: !answeredBefore(start, shown.seen) };
  };
  const payloadFile = join(await mkdtemp(join(tmpdir(), 'aux-metrics-')), 'push.json');
  // The alert the Mac pushes through Aux names its chat and Mac (Notifier.respond).
  const notifyTap = async () => {
    const title = `Metrics ${randomUUID().slice(0, 8)}`;
    await writeFile(payloadFile, JSON.stringify({ aps: { alert: { title, body: 'Waiting for you' }, sound: 'default' },
      sessionId: chats.notify.id, host: fixture.config.hostID }));
    await sim.simctl(['push', udid, bundleID, payloadFile]);
    // The banner slides in: tap it once two samples agree on where it is.
    let banner = await until(sim, title), settled;
    while (!settled) {
      const again = await until(sim, title);
      settled = JSON.stringify(again.node.frame) === JSON.stringify(banner.node.frame);
      banner = again;
    }
    const start = performance.now();
    await sim.tap(banner.node);
    try {
      const shown = await until(sim, chats.notify.marker, { start });
      return { ...shown, fromPhone: !answeredBefore(start, shown.seen) };
    } catch (error) {
      const running = (await sim.simctl(['spawn', udid, 'launchctl', 'list'])).stdout.includes(`UIKitApplication:${bundleID}`);
      if (!running) throw new Error('Aux quit after the tap (see its crash report in ~/Library/Logs/DiagnosticReports)');
      throw error;
    }
  };
  const sendFirstToken = async () => {
    const field = await until(sim, node => node.type === 'TextField', { what: 'The message field' });
    await sim.tap(field.node);
    // Digits, which the keyboard's autocorrection leaves alone.
    const token = String(randomInt(1e7, 1e8));
    const prompt = `Send ${token} 20`;
    // A key at a time, at a person's pace or slower. AXe's burst (about 6 ms a key, faster than anyone types) sometimes
    // left the composer's cursor a few characters back, so the words came out in the wrong order.
    for (const key of prompt) await sim.type(key);
    await until(sim, node => node.type === 'TextField' && node.AXValue === prompt, { what: `The typed “${prompt}”` });
    const send = await until(sim, node => node.type === 'Button' && node.AXLabel === 'Send', { what: 'The Send button' });
    const start = performance.now();
    await sim.tap(send.node);
    const shown = await until(sim, `Send answer ${token}.`, { start });
    const request = fixture.model.find(entry => entry.token === token);
    chats.send.marker = prompt;
    await until(sim, 'More detail follows.');
    return { ...shown, macModelRequestMs: tenths(request.at - start), macFirstChunkMs: tenths(request.firstChunkAt - start) };
  };

  const results = Object.fromEntries(scenarioNames.map(name => [name, []]));
  const wanted = name => !only || only.includes(name);
  // Screenshots, when asked for, of what a person saw: failed steps, then one unmeasured cold launch and alert tap.
  const screenshots = [];
  const shot = async name => {
    const file = join(shots.dir, `${shots.label}-${name}.png`);
    await mkdir(shots.dir, { recursive: true });
    await sim.simctl(['io', udid, 'screenshot', file]);
    screenshots.push(file);
  };
  const load = [os.loadavg()[0]];
  try {
    await sim.simctl(['launch', '--terminate-running-process', udid, bundleID], {
      env: { ...process.env, SIMCTL_CHILD_AUX_MAC_CHAT_TIMING: JSON.stringify({ ...fixture.config, invitation: fixture.link }) },
    });
    // Pairing asks for notifications as a real sign-in does; the run allows them so the alert scenarios can show.
    const allow = await until(sim, node => node.type === 'Button' && node.AXLabel === 'Allow', {
      timeout: 60_000, finished: () => !!fixture.pairingReport,
    }).catch(() => undefined);
    if (allow) await sim.tap(allow.node);
    for (let waited = 0; !fixture.pairingReport && waited < 300; waited++) await pause(100);
    assert.equal(fixture.pairingReport, 'paired', 'The Simulator did not report local pairing');
    // A launch from a notification gets no simctl environment: the simulator's launchd hands the fixture to it.
    await sim.simctl(['spawn', udid, 'launchctl', 'setenv', 'AUX_MAC_CHAT_TIMING', environment]);
    // Warm-up, unrecorded: the first launch after install, and each chat once.
    await timedLaunch();
    for (const chat of [chats.notify, chats.send]) {
      await launch();
      await openRow(chat);
    }

    // The app's own marks (SpeedMarks in MacChatTimingFixture.swift), by the wall clock it shares with this Mac.
    const marksSince = async since => (await readFile(join(await container(), 'tmp', 'aux-speed-marks.jsonl'), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(mark => mark.at >= since);
    const appTime = (name, marks) => {
      const first = (mark, chat) => marks.find(each => each.mark === mark && (!chat || each.chat === chat))?.at;
      const between = (from, to) => from === undefined || to === undefined || to < from ? null : tenths(to - from);
      const chat = { 'chat.open': chats.open, 'chat.reopen': chats.open, 'notify.background': chats.notify, 'notify.cold': chats.notify }[name]?.id;
      // A launch is held to the app's own part, from its init: before that the simulator's dyld loads every system
      // framework just in time (about 1.2 s of 1.6 s under load), which a device does from its shared cache.
      if (name.startsWith('launch.')) return between(first('init'), first('rows'));
      if (name === 'notify.cold') return between(first('init'), first('drawn', chat));
      return chat ? between(first('open', chat), first('drawn', chat)) : null;
    };

    for (let index = 0; index < runs; index++) {
      // A step that fails is recorded with its reason, and the run goes on to the next.
      const step = async (name, work) => {
        let sample;
        const since = Date.now();
        try {
          const { node, seen, ...kept } = await work();
          const marks = await marksSince(since), started = marks.find(mark => mark.mark === 'process')?.at;
          const preMain = marks.find(mark => mark.mark === 'init')?.at - started;
          sample = { ...kept, appMs: appTime(name, marks), ...preMain >= 0 && { preMainMs: tenths(preMain) },
            ...started && { appMarks: Object.fromEntries(marks.filter(mark => mark.mark !== 'process').map(mark => [mark.chat ? `${mark.mark} ${mark.chat}` : mark.mark, tenths(mark.at - started)])) } };
        } catch (error) {
          const [reason, shown] = error.message.split('. On screen: ');
          sample = { ms: null, error: reason, ...shown && { onScreen: shown } };
          if (shots) await shot(`${name}-failed-${index + 1}`).catch(() => {});
        }
        if (wanted(name)) results[name].push(sample);
        console.error(`[${index + 1}/${runs}] ${name} ${sample.ms === null ? `failed: ${sample.error}` : `${sample.ms} ms` +
          (sample.appMs == null ? '' : ` (in app ${sample.appMs} ms)`)}`);
        return sample.ms !== null;
      };
      if (wanted('launch.cold') || wanted('chat.open')) {
        await terminate();
        const root = await container();
        await Promise.all(macCaches.map(path => rm(join(root, path), { recursive: true, force: true })));
        if (await step('launch.cold', timedLaunch)) await step('chat.open', () => openRow(chats.open));
      }
      if (wanted('launch.warm') || wanted('chat.reopen')) {
        await terminate();
        fixture.hold();
        const since = performance.now();
        const shown = await step('launch.warm', async () => {
          try {
            const shown = await timedLaunch();
            return { ...shown, fromPhone: !calls.some(call => call.at >= since && call.replyAt <= shown.seen) };
          } finally {
            fixture.release();
          }
        });
        if (shown) await step('chat.reopen', () => openRow(chats.open));
      }
      if (wanted('notify.background')) {
        await step('notify.background', async () => {
          await launch();
          await until(sim, chats.open.title);
          await sim.home();
          await until(sim, 'Settings');
          return notifyTap();
        });
      }
      if (wanted('notify.cold')) {
        await step('notify.cold', async () => {
          await terminate();
          await until(sim, 'Settings');
          return notifyTap();
        });
      }
      if (wanted('send.firstToken')) {
        await step('send.firstToken', async () => {
          await launch();
          await openRow(chats.send);
          return sendFirstToken();
        });
      }
    }
    let screenshotError;
    if (shots) try {
      await terminate();
      const root = await container();
      await Promise.all(macCaches.map(path => rm(join(root, path), { recursive: true, force: true })));
      await launch();
      await shot('cold-first-frame');
      await until(sim, chats.open.title, { absent: 'No chats yet' });
      await shot('cold-content');
      await sim.home();
      await until(sim, 'Settings');
      try {
        await notifyTap();
      } finally {
        await shot('notify-chat');
      }
    } catch (error) {
      screenshotError = error.message.split('. On screen')[0];
    }
    load.push(os.loadavg()[0]);
    const macTiming = {};
    for (const call of calls) if (call.startedAt) (macTiming[call.path] ??= []).push(call.replyAt - call.startedAt);
    return {
      simulator: simulator.name, ...shots && { screenshots, screenshotError }, mac, route: 'sealed direct TCP (loopback)', rttMs, chats: fillerCount + 3, runs,
      loadAverage: load.map(tenths),
      scenarios: Object.fromEntries(Object.entries(results).filter(([name]) => wanted(name)).map(([name, samples]) => {
        const times = samples.map(sample => sample.ms).filter(ms => ms !== null);
        const inApp = samples.map(sample => sample.appMs).filter(ms => ms != null);
        return [name, { medianMs: times.length ? tenths(median(times)) : null, minMs: times.length ? Math.min(...times) : null,
          maxMs: times.length ? Math.max(...times) : null, appMedianMs: inApp.length ? tenths(median(inApp)) : null,
          failures: samples.length - times.length, samples }];
      })),
      macProcedureMs: Object.fromEntries(Object.entries(macTiming).sort().map(([path, times]) =>
        [path, { calls: times.length, medianMs: tenths(median(times)), maxMs: tenths(Math.max(...times)) }])),
    };
  } finally {
    await rm(dirname(payloadFile), { recursive: true, force: true });
    await sim.simctl(['spawn', udid, 'launchctl', 'unsetenv', 'AUX_MAC_CHAT_TIMING']).catch(() => {});
    try {
      await terminate();
    } finally {
      sim.close();
      await fixture.close();
    }
  }
}

/** What a scenario is held to: the app's own time where it marks one, else the time seen on screen. */
const judged = scenario => scenario.appMedianMs ?? scenario.medianMs;

function table(report, budgets) {
  const rows = [['scenario', 'in app ms', 'on screen ms', 'range ms', 'budget ms', 'from phone', '']];
  for (const [name, scenario] of Object.entries(report.scenarios)) {
    const { medianMs, appMedianMs, minMs, maxMs, failures, samples } = scenario;
    const budget = budgets[name]?.medianMs;
    const phone = samples.filter(sample => 'fromPhone' in sample);
    rows.push([name, appMedianMs ?? '—', medianMs ?? '—', minMs === null ? '—' : `${minMs}–${maxMs}`, budget ?? '—',
      phone.length ? `${phone.filter(sample => sample.fromPhone).length}/${phone.length}` : '',
      [failures ? `${failures} failed` : '', budget && (judged(scenario) === null || judged(scenario) > budget) ? 'OVER BUDGET' : ''].filter(Boolean).join(', ')]);
  }
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => String(row[column]).length)));
  return rows.map(row => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    mac: { type: 'string', default: resolve(import.meta.dirname, '../../..') }, udid: { type: 'string' }, app: { type: 'string' }, runs: { type: 'string', default: '5' },
    label: { type: 'string', default: 'run' }, out: { type: 'string' }, only: { type: 'string' }, shots: { type: 'string' },
    budgets: { type: 'string', default: new URL('ios-metrics-budgets.json', import.meta.url).pathname }, rtt: { type: 'string' },
  } });
  assert(values.mac && values.udid && values.app,
    'Usage: node tools/ios-metrics.mjs --mac <Mac checkout> --udid <simulator> --app <Debug Simulator Aux.app> [--runs 5] [--label before] [--out dir] [--only a,b] [--shots dir] [--rtt ms]');
  const only = values.only?.split(',');
  assert(!only || only.every(name => scenarioNames.includes(name)), `Scenarios: ${scenarioNames.join(', ')}`);
  const budgetFile = JSON.parse(await readFile(values.budgets, 'utf8')), budgets = budgetFile.scenarios;
  const rttMs = Number(values.rtt ?? budgetFile.rttMs ?? 0);
  const report = { label: values.label, at: new Date().toISOString(), app: resolve(values.app),
    ...await measure({ macCheckout: values.mac, udid: values.udid, app: resolve(values.app), runs: Number(values.runs), only, rttMs,
      shots: values.shots && { dir: resolve(values.shots), label: values.label } }) };
  const over = Object.entries(report.scenarios).filter(([name, scenario]) => budgets[name] && (judged(scenario) === null || judged(scenario) > budgets[name].medianMs));
  report.overBudget = over.map(([name]) => name);
  console.log(table(report, budgets));
  if (values.out) {
    await mkdir(values.out, { recursive: true });
    const file = join(values.out, `${values.label}-${report.at.replaceAll(':', '-').slice(0, 19)}.json`);
    await writeFile(file, JSON.stringify(report, null, 2) + '\n');
    console.log(`\n${file}`);
  } else {
    console.log(JSON.stringify(report));
  }
  if (over.length || Object.values(report.scenarios).some(({ failures }) => failures)) process.exitCode = 1;
}
