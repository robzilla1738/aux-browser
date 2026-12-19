// The Mac side of Aux Link v1, backed by development fixtures. See docs/aux-link-v1.md.
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  DEFAULT_PORT, FrameDecoder, SERVICE_TYPE, SecureChannel, VERSION,
  b64u, deriveKeys, encodeFrame, invitationURL, isoDate, keyPair, proof,
} from './protocol.mjs';
import { createDevState, messagesOf, snapshotOf } from './fixtures.mjs';
import { deltas, fakeAnswer, fakeSources, readPage } from './browse.mjs';
import { createRoutineStore, parseRRule } from './routines.mjs';

export const CAPABILITIES = ['state', 'tabs', 'pins', 'favicons', 'agent', 'browse', 'page.read', 'routines'];
const MAX_PAIRING_FAILURES = 5;

class LinkFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const followUp = Symbol('followUp');
const withFollowUp = (result, fn) => ({ [followUp]: fn, result });

export async function startLinkServer({
  port = DEFAULT_PORT,
  host = '0.0.0.0',
  name = 'Dev Mac',
  stateDir,
  bonjour = true,
  includeLoopback = true,
  pairingWindowMs = 10 * 60_000,
  turnPacingMs = 110,
  browsePacing = { min: 250, max: 500, delta: 30 },
  pageReadTimeoutMs = 15_000,
  log = (...args) => console.log(new Date().toLocaleTimeString(), ...args),
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  fs.mkdirSync(stateDir, { recursive: true });

  const macFile = path.join(stateDir, 'mac.json');
  const phonesFile = path.join(stateDir, 'phones.json');
  let mac = readJSON(macFile);
  if (!mac) {
    const generated = keyPair();
    mac = { macID: crypto.randomUUID(), privateKey: b64u.encode(generated.privateKey) };
    writeJSON(macFile, mac);
  }
  const macKey = keyPair(b64u.decode(mac.privateKey, 32));
  let phones = readJSON(phonesFile) ?? [];
  const savePhones = () => writeJSON(phonesFile, phones);

  const state = createDevState();
  const connections = new Set();
  const turns = new Map();
  const approvals = new Map();
  const browses = new Map();
  const routines = createRoutineStore();
  let invitation = null;
  let listenPort = port;
  let hosts = [];

  const snapshot = () => snapshotOf(state, isoDate);

  const bump = () => {
    state.revision += 1;
    const data = snapshot();
    for (const conn of connections) if (conn.subscribed) sendEvent(conn, 'state.snapshot', data);
  };

  const server = net.createServer((socket) => handleSocket(socket));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  listenPort = server.address().port;
  hosts = advertisedHosts(includeLoopback);

  let dnsSD = null;
  if (bonjour) {
    dnsSD = spawn('dns-sd', ['-R', name, SERVICE_TYPE, 'local', String(listenPort), `id=${mac.macID}`, `v=${VERSION}`], { stdio: 'ignore' });
    dnsSD.on('error', (error) => log(`Bonjour advertising failed: ${error.message}`));
  }

  function newInvitation() {
    invitation = { secret: crypto.randomBytes(32), expiresAt: Date.now() + pairingWindowMs, used: false, failures: 0 };
    const url = invitationURL({ macID: mac.macID, name, publicKey: macKey.publicKey, secret: invitation.secret, hosts, port: listenPort });
    fs.writeFileSync(path.join(stateDir, 'invitation.txt'), `${url}\n`);
    return url;
  }

  function handleSocket(socket) {
    const conn = { socket, phase: 'hello', channel: null, phone: null, subscribed: false, closed: false, label: socket.remoteAddress };
    connections.add(conn);
    const decoder = new FrameDecoder();
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        return drop(conn, error.message);
      }
      for (const frame of frames) {
        if (conn.closed) return;
        try {
          onFrame(conn, frame);
        } catch (error) {
          drop(conn, error.message);
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      conn.closed = true;
      connections.delete(conn);
      for (const [turnID, turn] of turns) if (turn.conn === conn) cancelTurn(turnID);
      for (const [runID, run] of browses) {
        if (run.conn !== conn) continue;
        run.cancelled = true;
        browses.delete(runID);
      }
      if (conn.phone) log(`${conn.phone.phoneName} disconnected`);
    });
  }

  function drop(conn, why) {
    if (conn.closed) return;
    log(`Dropping ${conn.phone?.phoneName ?? conn.label}: ${why}`);
    conn.closed = true;
    conn.socket.destroy();
  }

  function rejectPlain(conn, reason, extra = {}) {
    log(`Rejecting ${conn.label}: ${reason}`);
    conn.socket.end(encodeFrame(JSON.stringify({ type: 'reject', reason, ...extra })));
    conn.closed = true;
  }

  function sendEncrypted(conn, value) {
    if (conn.closed) return;
    conn.socket.write(encodeFrame(conn.channel.sealJSON(value)));
  }

  function sendEvent(conn, event, data) {
    if (conn.phase === 'ready') sendEncrypted(conn, { event, data });
  }

  function onFrame(conn, frame) {
    if (conn.phase === 'hello') return onHello(conn, frame);
    if (conn.phase === 'auth') return onAuth(conn, frame);
    const message = conn.channel.openJSON(frame);
    if (typeof message.id === 'number' && typeof message.method === 'string') return onRequest(conn, message);
    log(`Ignoring message without id/method from ${conn.phone.phoneName}`);
  }

  function onHello(conn, frame) {
    let hello;
    try {
      hello = JSON.parse(frame.toString('utf8'));
    } catch {
      return rejectPlain(conn, 'Expected a hello.');
    }
    if (hello?.type !== 'hello') return rejectPlain(conn, 'Expected a hello.');
    if (hello.v !== VERSION) return rejectPlain(conn, `This Mac speaks Aux Link v${VERSION}.`, { v: VERSION });
    if (hello.mode !== 'pair' && hello.mode !== 'resume') return rejectPlain(conn, 'Unknown mode.');
    if (typeof hello.phoneID !== 'string' || !hello.phoneID || typeof hello.phoneName !== 'string') {
      return rejectPlain(conn, 'The hello is missing the phone ID or name.');
    }

    let phonePub, phoneEph;
    try {
      phonePub = b64u.decode(hello.phonePub, 65);
      phoneEph = b64u.decode(hello.ephPub, 65);
      b64u.decode(hello.nonce, 16);
    } catch {
      return rejectPlain(conn, 'The hello has a malformed key or nonce.');
    }

    let secret = null;
    if (hello.mode === 'pair') {
      if (!invitation || invitation.used || Date.now() > invitation.expiresAt) {
        return rejectPlain(conn, `No pairing code is open on ${name}. Show a new one on your Mac.`);
      }
      secret = invitation.secret;
    } else {
      const known = phones.find((p) => p.phonePub === hello.phonePub && p.phoneID === hello.phoneID);
      if (!known) return rejectPlain(conn, `This phone isn't paired with ${name}. Pair it again.`);
    }

    const ephemeral = keyPair();
    const serverHello = Buffer.from(JSON.stringify({
      type: 'hello', v: VERSION, macID: mac.macID, ephPub: b64u.encode(ephemeral.publicKey), nonce: b64u.encode(crypto.randomBytes(16)),
    }));
    let keys;
    try {
      keys = deriveKeys({
        ephemeralShared: ephemeral.agree(phoneEph),
        staticShared: macKey.agree(phonePub),
        secret,
        clientHello: frame,
        serverHello,
      });
    } catch {
      return rejectPlain(conn, 'The hello has an invalid key.');
    }
    conn.socket.write(encodeFrame(serverHello));
    Object.assign(conn, { phase: 'auth', hello, keys, channel: new SecureChannel(keys.s2c, keys.c2s), label: `${hello.phoneName} (${conn.label})` });
  }

  function onAuth(conn, frame) {
    const { hello, keys } = conn;
    let ok = false;
    try {
      const auth = conn.channel.openJSON(frame);
      const expected = proof(keys.confirm, 'phone', keys.salt);
      const given = b64u.decode(auth.mac, 32);
      ok = auth.type === 'auth' && crypto.timingSafeEqual(expected, given);
    } catch {
      ok = false;
    }
    if (!ok) {
      if (hello.mode === 'pair' && invitation && ++invitation.failures >= MAX_PAIRING_FAILURES) invitation.used = true;
      return rejectPlain(conn, hello.mode === 'pair' ? "The pairing code didn't match. Scan it again." : "This phone's key didn't match.");
    }

    const now = isoDate();
    let phone;
    if (hello.mode === 'pair') {
      invitation.used = true;
      phones = phones.filter((p) => p.phoneID !== hello.phoneID);
      phone = { phoneID: hello.phoneID, phoneName: hello.phoneName, phonePub: hello.phonePub, pairedAt: now, lastSeenAt: now };
      phones.push(phone);
      log(`Paired with ${hello.phoneName} (dev server approves automatically; Aux asks first)`);
    } else {
      phone = phones.find((p) => p.phonePub === hello.phonePub);
      Object.assign(phone, { phoneName: hello.phoneName, lastSeenAt: now });
      log(`${hello.phoneName} resumed`);
    }
    savePhones();
    conn.phone = phone;
    conn.phase = 'ready';
    sendEncrypted(conn, {
      type: 'welcome',
      mac: b64u.encode(proof(keys.confirm, 'mac', keys.salt)),
      macName: name,
      appVersion: 'aux-link-dev-server',
      capabilities: CAPABILITIES,
      hosts,
      port: listenPort,
    });
  }

  function onRequest(conn, { id, method, params }) {
    log(`${conn.phone.phoneName} → ${method}`, params === undefined ? '' : JSON.stringify(params).slice(0, 200));
    const reply = (output) => {
      const result = output && output[followUp] ? output.result : output;
      sendEncrypted(conn, { id, result });
      if (output && output[followUp]) output[followUp]();
    };
    const fail = (error) => {
      const code = error instanceof LinkFailure ? error.code : 'internal';
      if (code === 'internal') log(error);
      sendEncrypted(conn, { id, error: { code, message: error.message } });
    };
    const handler = handlers[method];
    try {
      if (!handler) throw new LinkFailure('bad_request', `Unknown method ${method}.`);
      const output = handler(params ?? {}, conn);
      if (output instanceof Promise) output.then(reply, fail);
      else reply(output);
    } catch (error) {
      fail(error);
    }
  }

  const requireString = (value, field) => {
    if (typeof value !== 'string' || !value) throw new LinkFailure('bad_request', `${field} is required.`);
    return value;
  };
  const requireURL = (value) => {
    try {
      return new URL(requireString(value, 'url')).href;
    } catch (error) {
      throw error instanceof LinkFailure ? error : new LinkFailure('bad_request', 'url is not a valid URL.');
    }
  };
  const requireSpace = (spaceID) => {
    if (!state.spaces.some((s) => s.id === spaceID)) throw new LinkFailure('not_found', `No Space ${spaceID}.`);
    return spaceID;
  };
  const shortID = (prefix) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  const handlers = {
    ping: () => ({}),
    'state.snapshot': () => snapshot(),
    'state.subscribe': ({ since }, conn) => {
      conn.subscribed = true;
      return withFollowUp({}, () => {
        if (since !== state.revision) sendEvent(conn, 'state.snapshot', snapshot());
      });
    },
    'tabs.open': ({ url, spaceID }) => {
      const href = requireURL(url);
      const space = spaceID == null ? (state.tabs.find((t) => t.isActive)?.spaceID ?? state.spaces[0].id) : requireSpace(spaceID);
      for (const t of state.tabs) t.isActive = false;
      const tab = { id: shortID('tab'), spaceID: space, title: new URL(href).hostname, url: href, lastActiveAt: new Date(), isActive: true };
      state.tabs.unshift(tab);
      bump();
      return { id: tab.id };
    },
    'tabs.close': ({ id }) => {
      const index = state.tabs.findIndex((t) => t.id === id);
      if (index < 0) throw new LinkFailure('not_found', `No tab ${id}.`);
      state.tabs.splice(index, 1);
      bump();
      return {};
    },
    'pins.add': ({ url, title, spaceID }) => {
      const href = requireURL(url);
      requireSpace(requireString(spaceID, 'spaceID'));
      const order = Math.max(-1, ...state.pins.filter((p) => p.spaceID === spaceID).map((p) => p.order)) + 1;
      const pin = { id: shortID('pin'), spaceID, title: typeof title === 'string' && title ? title : new URL(href).hostname, url: href, order };
      state.pins.push(pin);
      bump();
      return { id: pin.id };
    },
    'pins.remove': ({ id }) => {
      const index = state.pins.findIndex((p) => p.id === id);
      if (index < 0) throw new LinkFailure('not_found', `No pin ${id}.`);
      state.pins.splice(index, 1);
      bump();
      return {};
    },
    'favicon.get': ({ url }) => {
      const href = requireURL(url);
      return { png: solidPNG(new URL(href).hostname).toString('base64') };
    },
    'agent.chat.messages': ({ chatID }) => {
      const messages = messagesOf(state, chatID, isoDate);
      if (!messages) throw new LinkFailure('not_found', `No chat ${chatID}.`);
      return messages;
    },
    'agent.chat.send': ({ chatID, text, context }, conn) => {
      requireString(text, 'text');
      let chat;
      if (chatID != null) {
        chat = state.chats.find((c) => c.id === chatID);
        if (!chat) throw new LinkFailure('not_found', `No chat ${chatID}.`);
      } else {
        chat = { id: shortID('chat'), title: text.slice(0, 48), updatedAt: new Date(), status: 'idle' };
        state.chats.unshift(chat);
        state.messages[chat.id] = [];
      }
      state.messages[chat.id].push({ id: shortID('msg'), role: 'user', text, createdAt: new Date(), citations: [] });
      Object.assign(chat, { status: 'working', updatedAt: new Date() });
      const turnID = shortID('turn');
      turns.set(turnID, { conn, chatID: chat.id, cancelled: false, approvalID: null });
      bump();
      return withFollowUp({ chatID: chat.id, turnID }, () => {
        runTurn(conn, chat, turnID, text, context).catch((error) => log('Turn failed', error));
      });
    },
    'agent.turn.cancel': ({ turnID }) => {
      if (!turns.has(turnID)) throw new LinkFailure('not_found', `No running turn ${turnID}.`);
      cancelTurn(turnID);
      return {};
    },
    'agent.approval.respond': ({ id, allow }) => {
      const approval = approvals.get(id);
      if (!approval) throw new LinkFailure('not_found', `No pending approval ${id}.`);
      approvals.delete(id);
      approval.resolve(allow === true);
      return {};
    },
    'browse.start': ({ query, spaceID }, conn) => {
      const text = requireString(String(query ?? '').trim(), 'query');
      if (spaceID != null) requireSpace(spaceID);
      const runID = shortID('browse');
      browses.set(runID, { conn, cancelled: false });
      return withFollowUp({ runID }, () => {
        runBrowse(conn, runID, text).catch((error) => log('Browse failed', error));
      });
    },
    'browse.cancel': ({ runID }) => {
      if (!browses.has(runID)) throw new LinkFailure('not_found', `No running browse ${runID}.`);
      return withFollowUp({}, () => endBrowse(runID));
    },
    'page.read': ({ url }) => {
      const href = requireURL(url);
      if (!['http:', 'https:'].includes(new URL(href).protocol)) throw new LinkFailure('bad_request', 'Only http and https pages can be read.');
      return readPage(href, { timeoutMs: pageReadTimeoutMs });
    },
    'routines.list': () => routines.list().map(routineJSON),
    'routines.create': ({ name, prompt, rrule, details }) => {
      requireString(String(name ?? '').trim(), 'name');
      requireString(String(prompt ?? '').trim(), 'prompt');
      requireRule(rrule);
      return routineJSON(routines.create({ name: name.trim(), prompt: prompt.trim(), rrule, details }));
    },
    'routines.update': ({ id, name, prompt, rrule, status, details }) => {
      if (rrule != null) requireRule(rrule);
      if (status != null && !['active', 'paused'].includes(status)) throw new LinkFailure('bad_request', 'status must be active or paused.');
      const routine = routines.update(requireString(id, 'id'), { name, prompt, rrule, status, details });
      if (!routine) throw new LinkFailure('not_found', `No routine ${id}.`);
      return routineJSON(routine);
    },
    'routines.delete': ({ id }) => {
      if (!routines.remove(requireString(id, 'id'))) throw new LinkFailure('not_found', `No routine ${id}.`);
      return {};
    },
    'routines.run': ({ id }) => {
      const routine = routines.get(requireString(id, 'id'));
      if (!routine) throw new LinkFailure('not_found', `No routine ${id}.`);
      const chat = { id: shortID('chat'), title: routine.name, updatedAt: new Date(), status: 'unread' };
      state.chats.unshift(chat);
      state.messages[chat.id] = [
        { id: shortID('msg'), role: 'user', text: routine.prompt, createdAt: new Date(), citations: [] },
        { id: shortID('msg'), role: 'assistant', text: fakeAnswer(routine.prompt), createdAt: new Date(), citations: [] },
      ];
      routines.markRun(routine.id);
      bump();
      return { chatID: chat.id };
    },
  };

  function requireRule(rrule) {
    if (!parseRRule(rrule)) throw new LinkFailure('bad_request', 'rrule must be DAILY, WEEKLY with BYDAY, or HOURLY.');
  }

  function routineJSON(routine) {
    const date = (value) => (value ? isoDate(value) : null);
    const { createdAt, ...rest } = routine;
    return { ...rest, nextRunAt: date(routine.nextRunAt), lastRunAt: date(routine.lastRunAt) };
  }

  /** Stops a browse run and sends its final event. */
  function endBrowse(runID, type = 'done', extra = {}) {
    const run = browses.get(runID);
    if (!run) return;
    run.cancelled = true;
    browses.delete(runID);
    sendEvent(run.conn, 'browse.event', { runID, type, ...extra });
  }

  async function runBrowse(conn, runID, query) {
    const run = browses.get(runID);
    const emit = (type, extra = {}) => {
      if (!run.cancelled) sendEvent(conn, 'browse.event', { runID, type, ...extra });
    };
    const pause = (ms = browsePacing.min + Math.random() * (browsePacing.max - browsePacing.min)) => new Promise((resolve) => setTimeout(resolve, ms));
    const show = ({ skip, ...source }, state) => emit('source', { source: { ...source, state } });

    emit('searching');
    await pause();
    const sources = fakeSources(query);
    for (const source of sources) show(source, 'waiting');
    for (const source of sources) {
      if (run.cancelled) return;
      show(source, 'reading');
      await pause();
      show(source, source.skip ? 'skipped' : 'read');
    }
    emit('writing');
    await pause();
    for (const text of deltas(fakeAnswer(query))) {
      if (run.cancelled) return;
      emit('delta', { text });
      await pause(browsePacing.delta);
    }
    endBrowse(runID);
  }

  function cancelTurn(turnID) {
    const turn = turns.get(turnID);
    if (!turn) return;
    turn.cancelled = true;
    if (turn.approvalID && approvals.has(turn.approvalID)) {
      approvals.get(turn.approvalID).resolve(false);
      approvals.delete(turn.approvalID);
    }
  }

  async function runTurn(conn, chat, turnID, text, context) {
    const turn = turns.get(turnID);
    const emit = (kind, extra = {}) => sendEvent(conn, 'agent.turn', { chatID: chat.id, turnID, kind, ...extra });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let reply = '';
    const say = async (sentence) => {
      for (const word of sentence.split(/(?<= )/)) {
        if (turn.cancelled) return;
        reply += word;
        emit('text', { text: word });
        await sleep(turnPacingMs);
      }
    };

    const toolID = shortID('tool');
    emit('toolStarted', { toolID, name: 'browser', summary: 'Opening the page' });
    await sleep(turnPacingMs * 3);
    emit('toolFinished', { toolID, ok: true, summary: context?.title ? `Read “${context.title}”` : 'Nothing to open on the dev server' });
    await say(`This is the Aux Link dev server echoing you, not the real agent. You said: “${text}”.${context?.title ? ` You were looking at ${context.title}.` : ''}`);

    const wants = /\b(buy|send)\b/i.exec(text);
    if (wants && !turn.cancelled) {
      const verb = wants[1].toLowerCase();
      const approval = {
        id: shortID('approval'),
        title: verb === 'buy' ? 'Buy this?' : 'Send this?',
        detail: `The dev server is pretending to ${verb} something for “${text}”. Nothing real happens either way.`,
      };
      turn.approvalID = approval.id;
      Object.assign(chat, { status: 'needsApproval', updatedAt: new Date() });
      bump();
      emit('approval', { approval });
      const allowed = await new Promise((resolve) => approvals.set(approval.id, { resolve }));
      turn.approvalID = null;
      if (!turn.cancelled) {
        Object.assign(chat, { status: 'working', updatedAt: new Date() });
        bump();
        await say(allowed ? ' Approved. Pretending it is done.' : ' Okay, I won’t do that.');
      }
    }

    turns.delete(turnID);
    state.messages[chat.id].push({ id: shortID('msg'), role: 'assistant', text: reply.trim() || '(Cancelled)', createdAt: new Date(), citations: [] });
    Object.assign(chat, { status: 'unread', updatedAt: new Date() });
    bump();
    emit('done');
  }

  return {
    macID: mac.macID,
    publicKey: macKey.publicKey,
    get port() { return listenPort; },
    get hosts() { return hosts; },
    get phones() { return phones; },
    state,
    newInvitation,
    revoke(phoneID) {
      phones = phones.filter((p) => p.phoneID !== phoneID);
      savePhones();
      for (const conn of connections) if (conn.phone?.phoneID === phoneID) drop(conn, 'revoked');
    },
    async close() {
      dnsSD?.kill();
      for (const conn of connections) conn.socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** LAN IPv4s, the Bonjour host name, Tailscale (MagicDNS name, then 100.x), then loopback for the Simulator. */
export function advertisedHosts(includeLoopback) {
  const lan = [];
  const tailnet = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const [first, second] = a.address.split('.').map(Number);
      if (first === 100 && second >= 64 && second <= 127) tailnet.push(a.address);
      else lan.push(a.address);
    }
  }
  const hosts = [...lan];
  try {
    hosts.push(`${execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 1000 }).trim()}.local`);
  } catch {
    hosts.push(os.hostname().endsWith('.local') ? os.hostname() : `${os.hostname()}.local`);
  }
  if (tailnet.length) {
    try {
      const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }));
      const dnsName = status?.Self?.DNSName?.replace(/\.$/, '');
      if (dnsName) hosts.push(dnsName);
    } catch {
      // The Tailscale CLI is optional; the 100.x address still works.
    }
    hosts.push(...tailnet);
  }
  if (includeLoopback) hosts.push('127.0.0.1');
  return [...new Set(hosts)];
}

/** A 32×32 solid PNG whose color comes from the host name. */
export function solidPNG(seed) {
  const [r, g, b] = crypto.createHash('sha256').update(seed).digest();
  const size = 32;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJSON(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
