/* See THIRD_PARTY.md for applicable source credits. */
import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import {createRequire} from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import path from 'node:path';
import {finished} from 'node:stream/promises';
import {StringDecoder} from 'node:string_decoder';

export const SIDECAR_PROTOCOL_VERSION = 1;

/** Shared by the detached worker and in-process terminal. script(1) needs a pipe,
 * hence cat. Its tty setup can flush the first keystrokes. The shell announces
 * its tty and pid only after stty, before exec preserves that pid. */
export function scriptPty() {
  const TERMINAL_START = `stty cols "$1" rows "$2" 2>/dev/null; printf '\\033]6973;%s;%s\\007' "$(tty)" "$$"; shift 2; exec "$@"`;
  const TERMINAL_PIPE = 'start=$1; shift; cat | { /usr/bin/script -q /dev/null /bin/sh -c "$start" aux-terminal "$@"; kill -TERM $$; }';
  const TERMINAL_MARK = /\x1b\]6973;([^\x07]*)\x07/;

  function connectScript(child, current, named) {
    const ready = Promise.withResolvers();
    let pending = '', closed = false;
    function close() {
      closed = true;
      ready.resolve();
    }
    child.stdin.on('error', close);
    child.stdin.once('close', close);
    child.stdout.once('end', close);
    child.stdout.once('close', close);
    return {
      close,
      get pending() { return pending; },
      read(text) {
        if (pending === null) return text;
        text = pending + text;
        const mark = TERMINAL_MARK.exec(text);
        if (!mark) {
          // A preamble can be arbitrarily long. Carry only a possible split announcement.
          const start = text.lastIndexOf('\x1b');
          const tail = start < 0 ? '' : text.slice(start);
          const prefix = '\x1b]6973;';
          pending = prefix.startsWith(tail) || tail.startsWith(prefix) && !tail.includes('\x07') ? tail : '';
          return text.slice(0, text.length - pending.length);
        }
        pending = null;
        const parts = /^(.*);(\d+)$/.exec(mark[1].trim());
        named((parts ? parts[1] : mark[1]).trim() || null, parts ? Number(parts[2]) : null);
        ready.resolve();
        return text.replace(TERMINAL_MARK, '');
      },
      async write(data) {
        await ready.promise;
        if (closed || !current()) throw new Error('The terminal has closed.');
        await new Promise((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve()));
      },
    };
  }
  return {TERMINAL_START, TERMINAL_PIPE, TERMINAL_MARK, connectScript};
}

/** Scoped to one live PTY. Keep sequence numbers and, on interruption, a byte offset and payload digest.
 * The detached helper uses the same queue so losing its own response is retryable too. */
export function createPtyInput(write) {
  const writers = new Map();
  // The serialized worker has no module imports. Hash only interrupted writes, never store their input.
  const digest = data => process.getBuiltinModule('node:crypto').createHash('sha256').update(data).digest('hex');
  let tail = Promise.resolve();
  function send(data, packet) {
    const task = tail.then(async () => {
      if (!packet) {
        await write(data, {offset: 0});
        return {ok: true};
      }
      const {writerId, seq} = packet;
      const state = writers.get(writerId) ?? {ackSeq: 0, offset: 0};
      if (seq <= state.ackSeq) return {ok: true, ackSeq: state.ackSeq, duplicate: true};
      if (seq !== state.ackSeq + 1) throw new Error('Terminal input sequence is out of order.');
      writers.set(writerId, state);
      if (state.digest && state.digest !== digest(data)) throw new Error('Terminal retry does not match its interrupted write.');
      let applied;
      try {
        applied = await write(data, state, packet);
      } catch (error) {
        state.digest = digest(data);
        throw error;
      }
      state.digest = undefined;
      state.offset = 0;
      state.ackSeq = seq;
      return {ok: true, ackSeq: seq, ...(applied?.duplicate ? {duplicate: true} : {})};
    });
    // A failed packet can be retried; it must not poison the queue.
    tail = task.catch(() => {});
    return task;
  }
  return {send, ack: writerId => writers.get(writerId)?.ackSeq ?? 0};
}

export function writePtyBytes(write, fd, closed, data, state) {
  const bytes = Buffer.from(data, 'utf8');
  return new Promise((resolve, reject) => {
    function next() {
      if (state.offset === bytes.length) return resolve();
      if (closed()) return reject(new Error('The terminal has closed.'));
      write(fd, bytes, state.offset, bytes.length - state.offset, null, (error, written) => {
        if (error || !written) return reject(error ?? new Error('Terminal write made no progress.'));
        state.offset += written;
        next();
      });
    }
    next();
  });
}

/** Self-contained sidecar runtime with zero module-scope closures so the exact same implementation
 * runs both in-process (tests) and serialized into a detached standalone worker script even after
 * esbuild minification. */
function runPtySidecarRuntime(deps, config) {
  const {net: netMod, fs: fsMod, fsp: fspMod, cp: cpMod, crypto: cryptoMod, os: osMod, path: pathMod, StringDecoder: Decoder, createRequire: mkRequire} = deps;
  const TERMINAL_KEEP = config.keepBytes ?? 512 * 1024;
  const HISTORY_KEEP = config.historyKeepBytes ?? 256 * 1024;
  const SERVER_KEEP = config.serverKeepBytes ?? 200 * 1024;
  const IDLE_EXIT_MS = config.idleExitMs ?? 0;
  const PROTOCOL_VERSION = 1;

  const {TERMINAL_START, TERMINAL_PIPE, connectScript} = deps.scriptPty();
  const MARK_RE = /\x1b\](?:(133|633);([ACDE])((?:;[^\x07\x1b]*)?)|6973;fish-ready=(marked|plain)|7;(file:\/\/[^\x07\x1b]*))(?:\x07|\x1b\\)/g;
  const UNFINISHED_RE = /\x1b(?:\](?:1(?:3(?:3(?:;[^\x07\x1b]*\x1b?)?)?)?|6(?:3(?:3(?:;[^\x07\x1b]*\x1b?)?)?|9(?:7(?:3(?:;[^\x07\x1b]*\x1b?)?)?)?)?|7(?:;[^\x07\x1b]*\x1b?)?)?)?$/;

  const localHost = osMod.hostname().toLowerCase();
  const localShort = localHost.split('.')[0];

  function loadNativeUtilities() {
    if (deps.macUtilities) return deps.macUtilities;
    try {
      const linked = process._linkedBinding?.('aux_macos_utilities_builtin');
      if (linked && typeof linked.openpty === 'function') return linked;
    } catch {}
    if (config.nativeAddonPath && fsMod.existsSync(config.nativeAddonPath)) {
      try {
        const req = mkRequire(import.meta.url);
        const loaded = req(config.nativeAddonPath);
        if (loaded && typeof loaded.openpty === 'function') return loaded;
      } catch {}
    }
    return null;
  }

  const native = loadNativeUtilities();

  const isCsiFinal = code => code >= 0x40 && code <= 0x7e;
  const isCancel = code => code === 0x18 || code === 0x1a;
  function stripCsi(body, final) {
    if (final === 'n') return true;
    if (final === 'R' && /^[0-9;?]*$/.test(body)) return true;
    if (final === 'c' && /^[>0-9;?]*$/.test(body)) return true;
    if ((final === 'p' || final === 'y') && /^[0-9;?]*\$$/.test(body)) return true;
    if (final === 'q' && /^>[0-9;]*$/.test(body)) return true;
    if (final === 'u' && body.startsWith('?')) return true;
    return false;
  }
  const stripDcs = content => /^[01]?[$+][qr]/.test(content);
  const stripOsc = content => /^(10|11|12);(?:\?|rgb:)/.test(content);
  const withoutTerminator = value => value.endsWith('\x1b\\') ? value.slice(0, -2) : /[\x07\x9c]$/.test(value) ? value.slice(0, -1) : value;
  function terminatorAt(input, start) {
    for (let i = start; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code === 0x07 || code === 0x9c || isCancel(code)) return i + 1;
      if (code === 0x1b) return i + 1 >= input.length ? null : input.charCodeAt(i + 1) === 0x5c ? i + 2 : i;
    }
    return null;
  }
  function escapeEnd(input, start) {
    let cursor = start;
    while (cursor < input.length && input.charCodeAt(cursor) >= 0x20 && input.charCodeAt(cursor) <= 0x2f) cursor++;
    if (cursor >= input.length) return null;
    if (input.charCodeAt(cursor) === 0x1b) return cursor;
    const code = input.charCodeAt(cursor);
    return code >= 0x30 && code <= 0x7e ? cursor + 1 : start + 1;
  }
  function stripQueries(pending, data) {
    if (!pending && !data.includes('\x1b')) return {visibleText: data, pendingControlSequence: ''};
    const input = `${pending}${data}`, scanFrom = Math.max(0, pending.length - 1);
    let visibleText = '', index = 0;
    while (index < input.length) {
      if (input.charCodeAt(index) !== 0x1b) {
        const next = input.indexOf('\x1b', index + 1);
        visibleText += input.slice(index, next < 0 ? input.length : next);
        index = next < 0 ? input.length : next;
        continue;
      }
      const kind = input.charCodeAt(index + 1);
      if (Number.isNaN(kind)) return {visibleText, pendingControlSequence: input.slice(index)};
      if (kind === 0x5b) {
        let cursor = index + 2;
        for (; cursor < input.length; cursor++) {
          const code = input.charCodeAt(cursor), cancelled = isCancel(code);
          if (cancelled || isCsiFinal(code)) {
            if (cancelled || !stripCsi(input.slice(index + 2, cursor), input[cursor])) visibleText += input.slice(index, cursor + 1);
            index = cursor + 1;
            break;
          }
        }
        if (cursor >= input.length) return {visibleText, pendingControlSequence: input.slice(index)};
        continue;
      }
      if (kind === 0x5d || kind === 0x50 || kind === 0x5e || kind === 0x5f) {
        const end = terminatorAt(input, Math.max(index + 2, scanFrom));
        if (end === null) return {visibleText, pendingControlSequence: input.slice(index)};
        const content = withoutTerminator(input.slice(index + 2, end));
        if (!((kind === 0x5d && stripOsc(content)) || (kind === 0x50 && stripDcs(content)))) visibleText += input.slice(index, end);
        index = end;
        continue;
      }
      const end = escapeEnd(input, index + 1);
      if (end === null) return {visibleText, pendingControlSequence: input.slice(index)};
      visibleText += input.slice(index, end);
      index = end;
    }
    return {visibleText, pendingControlSequence: ''};
  }

  function createRingBuffer(keep = TERMINAL_KEEP) {
    const blockSize = 8192;
    const blocks = [];
    let firstBlock = 0, base = 0, end = 0, snapshot;
    function range(start, stop) {
      if (start >= stop) return '';
      const first = Math.floor(start / blockSize), last = Math.floor((stop - 1) / blockSize);
      const left = start % blockSize, right = (stop - 1) % blockSize + 1;
      if (first === last) return blocks[first - firstBlock].slice(left, right);
      const parts = blocks.slice(first - firstBlock, last - firstBlock + 1);
      parts[0] = parts[0].slice(left);
      parts[parts.length - 1] = parts[parts.length - 1].slice(0, right);
      return parts.join('');
    }
    const retained = () => snapshot ??= range(base, end);
    return {
      get text() { return retained(); },
      get base() { return base; },
      get end() { return end; },
      append(chunk) {
        if (typeof chunk !== 'string') chunk = String(chunk);
        if (!chunk.length) return;
        snapshot = undefined;
        for (let i = 0; i < chunk.length;) {
          const room = blockSize - end % blockSize;
          const part = chunk.slice(i, i + room);
          const block = Math.floor(end / blockSize) - firstBlock;
          blocks[block] = (blocks[block] ?? '') + part;
          end += part.length;
          i += part.length;
        }
        if (end - base <= keep) return;
        const cut = end - keep;
        const line = range(cut, Math.min(cut + 4096, end)).indexOf('\n');
        base = line < 0 ? cut : cut + line + 1;
        const next = Math.floor(base / blockSize);
        if (next !== firstBlock) blocks.splice(0, next - firstBlock);
        firstBlock = next;
      },
      since(offset, replay = false) {
        const reset = offset < base || offset > end;
        const start = reset ? base : base + (Math.trunc(offset - base) || 0);
        const data = start === base ? retained() : range(start, end);
        if (!replay && !reset) return {data, offset: end, reset};
        const {visibleText, pendingControlSequence} = stripQueries('', data);
        return {data: visibleText, offset: end - pendingControlSequence.length, reset};
      },
    };
  }

  const decodeUrl = text => { try { return decodeURIComponent(text); } catch { return text; } };
  const decodeVsCode = text => text.replace(/\\(?:x([0-9a-fA-F]{2})|\\)/g, (_, hex) => hex ? String.fromCharCode(parseInt(hex, 16)) : '\\');
  const commandLabel = line => line ? line.replace(/\s+/g, ' ').trim() || null : null;
  function parseOsc7(uri) {
    if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) return null;
    const rest = uri.slice(7), slash = rest.indexOf('/');
    if (slash < 0) return null;
    const host = rest.slice(0, slash).toLowerCase();
    if (host && host !== 'localhost' && host !== localHost && host !== localShort && host.split('.')[0] !== localShort) return null;
    const decoded = decodeUrl(rest.slice(slash));
    if (!decoded.startsWith('/') || decoded.includes('\0')) return null;
    return decoded.length > 1 && decoded.endsWith('/') ? decoded.slice(0, -1) : decoded;
  }
  function parseMarks(carry, text) {
    const scan = carry + text, marks = [];
    let after = 0;
    for (const match of scan.matchAll(MARK_RE)) {
      after = match.index + match[0].length;
      const fields = match[3] ? match[3].slice(1).split(';') : [];
      if (match[4]) marks.push({type: 'ready', marked: match[4] === 'marked'});
      else if (match[5]) {
        const cwd = parseOsc7(match[5]);
        if (cwd) marks.push({type: 'cwd', cwd});
      } else if (match[2] === 'A') marks.push({type: 'prompt'});
      else if (match[2] === 'C') {
        let line = null;
        for (const f of fields) {
          if (f.startsWith('cmdline_url=')) { line = decodeUrl(f.slice(12)); break; }
          if (f.startsWith('cmdline=')) { line = f.slice(8); break; }
        }
        marks.push({type: 'start', line});
      } else if (match[2] === 'E' && match[1] === '633') marks.push({type: 'line', line: fields[0] ? decodeVsCode(fields[0]) : null});
      else if (match[2] === 'D') marks.push({type: 'end', code: /^-?\d+$/.test(fields[0] ?? '') ? Number(fields[0]) : null});
    }
    const open = UNFINISHED_RE.exec(scan.slice(after))?.[0] ?? '';
    return {marks, carry: open.length <= TERMINAL_KEEP ? open : ''};
  }

  function signalGroup(pid, signal) {
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(-pid, signal); } catch {}
    }
  }

  function terminateChild(child, hangup = false) {
    if (!child) return Promise.resolve();
    return new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        signalGroup(child.pid, 'SIGKILL');
        return resolve();
      }
      const timer = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 2000);
      child.once('exit', () => { clearTimeout(timer); signalGroup(child.pid, 'SIGKILL'); resolve(); });
      if (hangup) signalGroup(child.pid, 'SIGHUP');
      signalGroup(child.pid, 'SIGTERM');
    });
  }

  const sessions = new Map();
  const tickets = new Map();
  const clients = new Set();
  const startedAt = Date.now();
  // Generations must stay distinct if the detached worker is itself restarted.
  let nextTerminalId = cryptoMod.randomInt(2 ** 47);
  let idleTimer = null;
  let closingServer = false;

  const expectedTokenBuf = Buffer.from(String(config.token ?? ''), 'utf8');
  function verifyToken(candidate) {
    if (typeof candidate !== 'string') return false;
    const given = Buffer.from(candidate, 'utf8');
    return given.length === expectedTokenBuf.length && given.length > 0 && cryptoMod.timingSafeEqual(given, expectedTokenBuf);
  }

  function sendJson(socket, payload) {
    if (!socket.destroyed && socket.writable) {
      try { socket.write(`${JSON.stringify(payload)}\n`); } catch {}
    }
  }

  function broadcast(session, eventPayload) {
    const line = `${JSON.stringify(eventPayload)}\n`;
    for (const sock of [...session.subscribers]) {
      if (sock.destroyed || !sock.writable) {
        session.subscribers.delete(sock);
        continue;
      }
      try { sock.write(line); } catch { session.subscribers.delete(sock); }
    }
  }

  function checkIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (!IDLE_EXIT_MS || closingServer) return;
    const active = [...sessions.values()].some(s => s.running);
    if (!active && clients.size === 0) {
      idleTimer = setTimeout(() => {
        const stillActive = [...sessions.values()].some(s => s.running);
        if (!stillActive && clients.size === 0) void shutdownServer();
      }, IDLE_EXIT_MS);
      idleTimer.unref?.();
    }
  }

  function savePtyHistory(session) {
    clearTimeout(session.saveTimer);
    session.saveTimer = null;
    session.unsavedSince = 0;
    if (!session.historyPath || !session.dirty) return Promise.resolve();
    session.dirty = false;
    const cleaned = stripQueries('', session.buffer.text).visibleText;
    const text = cleaned.length > HISTORY_KEEP ? cleaned.slice(cleaned.length - HISTORY_KEEP) : cleaned;
    const file = session.historyPath;
    const tmp = `${file}.${process.pid}.tmp`;
    session.saving = (session.saving ?? Promise.resolve()).then(async () => {
      await fspMod.mkdir(pathMod.dirname(file), {recursive: true});
      await fspMod.writeFile(tmp, text, {mode: 0o600});
      await fspMod.rename(tmp, file);
    }).catch(() => { fspMod.unlink(tmp).catch(() => {}); });
    return session.saving;
  }

  function scheduleHistorySave(session) {
    if (!session.historyPath) return;
    session.dirty = true;
    session.unsavedSince ||= Date.now();
    clearTimeout(session.saveTimer);
    session.saveTimer = setTimeout(() => void savePtyHistory(session), Date.now() - session.unsavedSince > 4000 ? 0 : 1000);
    session.saveTimer.unref?.();
  }

  function ptySummary(session) {
    return {
      key: session.key,
      kind: 'pty',
      terminal: session.terminalId,
      inputAck: true,
      cwd: session.cwd,
      currentCwd: session.currentCwd,
      cols: session.cols,
      rows: session.rows,
      running: session.running,
      exitCode: session.exitCode,
      pid: session.pid,
      shellPid: session.shellPid,
      ttyName: session.ttyName,
      offset: session.buffer.end,
      base: session.buffer.base,
      command: session.front ? {label: session.front} : null,
      last: session.last,
      osc7Seen: session.osc7Seen,
      startedAt: session.startedAt,
      nativePty: session.nativePty,
    };
  }

  function serverSummary(session) {
    return {
      key: session.key,
      kind: 'server',
      name: session.name,
      cwd: session.cwd,
      running: session.running,
      exitCode: session.exitCode,
      pid: session.pid,
      outputLength: session.outputLength,
      startedAt: session.startedAt,
    };
  }

  function applyMarks(session, text) {
    const {marks, carry} = parseMarks(session.markCarry, text);
    session.markCarry = carry;
    if (!marks.length) return;
    let changed = false;
    for (const mark of marks) {
      if (mark.type === 'cwd') {
        if (session.currentCwd !== mark.cwd) {
          session.currentCwd = mark.cwd;
          changed = true;
        }
        session.osc7Seen = true;
        continue;
      }
      if (mark.type === 'prompt' || mark.type === 'ready') continue;
      if (mark.type === 'line') session.typedLine = mark.line;
      else if (mark.type === 'start') {
        session.front = commandLabel(mark.line ?? session.typedLine) ?? '';
        session.typedLine = null;
        changed = true;
      } else if (mark.type === 'end') {
        if (session.front === null && mark.code === null) continue;
        const at = Date.now();
        if (session.front !== null || !session.last || at - session.last.at > 1500) {
          session.last = {label: session.front || null, exitCode: mark.code, at};
        } else if (session.last.exitCode === null) {
          session.last.exitCode = mark.code;
        }
        session.front = null;
        changed = true;
      }
    }
    if (changed) {
      broadcast(session, {
        event: 'marks',
        key: session.key,
        terminal: session.terminalId,
        command: session.front ? {label: session.front} : null,
        last: session.last,
        cwd: session.currentCwd,
      });
    }
  }

  async function applyResize(session, cols, rows) {
    session.cols = cols;
    session.rows = rows;
    if (!session.running) return false;
    const want = `${cols}x${rows}`;
    if (session.applied === want) return true;
    if (session.nativePty && typeof session.masterFd === 'number' && typeof native?.resizePty === 'function') {
      try {
        native.resizePty(session.masterFd, cols, rows);
        session.applied = want;
        return true;
      } catch {
        return false;
      }
    }
    if (!session.ttyName?.startsWith('/dev/')) return false;
    return new Promise(resolve => {
      cpMod.execFile('/bin/stty', ['-f', session.ttyName, 'cols', String(cols), 'rows', String(rows)], {timeout: 3000}, error => {
        if (!error) session.applied = want;
        resolve(!error);
      });
    });
  }

  function openPtySession(params) {
    const {key, cwd, shell, args = ['-l'], env = {}, cols = 80, rows = 24, historyPath = null} = params;
    const existing = sessions.get(key);
    if (existing && existing.kind === 'pty' && existing.running && existing.cwd === cwd) {
      void applyResize(existing, cols, rows);
      return {started: false, restored: false, ...ptySummary(existing)};
    }
    if (existing) void closeSession(key, false);

    const terminalId = ++nextTerminalId;
    const buffer = createRingBuffer(TERMINAL_KEEP);
    let restored = false;
    if (historyPath) {
      try {
        const saved = fsMod.readFileSync(historyPath, 'utf8');
        if (saved) {
          restored = true;
          buffer.append(saved.endsWith('\n') ? saved : `${saved}\r\n`);
        }
      } catch {}
    }

    const session = {
      key,
      kind: 'pty',
      terminalId,
      cwd,
      currentCwd: cwd,
      cols,
      rows,
      applied: `${cols}x${rows}`,
      running: true,
      exitCode: null,
      pid: null,
      shellPid: null,
      ttyName: null,
      masterFd: null,
      nativePty: false,
      child: null,
      writeFn: null,
      closeExtra: null,
      buffer,
      script: null,
      markCarry: '',
      front: null,
      last: null,
      typedLine: null,
      osc7Seen: false,
      historyPath,
      dirty: false,
      saveTimer: null,
      unsavedSince: 0,
      saving: null,
      subscribers: new Set(),
      startedAt: Date.now(),
    };
    sessions.set(key, session);

    const decoder = new Decoder('utf8');
    const onText = (raw, source = decoder) => {
      let text = typeof raw === 'string' ? raw : source.write(raw);
      if (source === decoder && session.script) text = session.script.read(text);
      if (!text) return;
      buffer.append(text);
      applyMarks(session, text);
      scheduleHistorySave(session);
      broadcast(session, {event: 'output', key, terminal: terminalId, data: text, offset: buffer.end});
    };

    const finishPty = code => {
      if (!session.running) return;
      session.running = false;
      session.exitCode = typeof code === 'number' ? code : null;
      session.front = null;
      session.script?.close();
      if (session.script?.pending) buffer.append(session.script.pending);
      if (session.closeExtra) {
        try { session.closeExtra(); } catch {}
        session.closeExtra = null;
      }
      void savePtyHistory(session);
      broadcast(session, {event: 'exit', key, terminal: terminalId, exitCode: session.exitCode});
      checkIdle();
    };

    let usedNative = false;
    if (typeof native?.openpty === 'function') {
      let masterFd = null;
      let slaveFd = null;
      try {
        const opened = native.openpty(cols, rows);
        masterFd = opened.masterFd;
        slaveFd = opened.slaveFd;
        const {ttyName} = opened;
        session.nativePty = true;
        session.masterFd = masterFd;
        session.ttyName = ttyName;
        // Keep slaveFd open across fork/exec via stdio so masterFd never sees premature EOF before /bin/sh
        // re-opens ttyName O_RDWR after setsid() to acquire it as the session's controlling terminal.
        const child = cpMod.spawn('/bin/sh', ['-c', 'exec 0<>"$1" 1>&0 2>&0; shift; exec "$@"', 'aux-pty', ttyName, shell, ...args], {
          cwd,
          env,
          detached: true,
          stdio: [slaveFd, slaveFd, slaveFd],
        });
        try { fsMod.closeSync(slaveFd); } catch {}
        slaveFd = null;
        session.child = child;
        session.pid = child.pid ?? null;
        session.shellPid = child.pid ?? null;
        let masterClosed = false;
        const closeMaster = () => {
          if (masterClosed) return;
          masterClosed = true;
          session.masterFd = null;
          try { fsMod.closeSync(masterFd); } catch {}
        };
        session.closeExtra = closeMaster;

        const reader = fsMod.createReadStream('', {fd: masterFd, autoClose: false, highWaterMark: 16_384});
        reader.on('data', onText);
        reader.on('error', err => {
          if (err?.code !== 'EIO' && err?.code !== 'EBADF') {
            buffer.append(`\r\n${err.message}\r\n`);
          }
        });
        reader.on('close', closeMaster);

        session.writeFn = (data, state) => deps.writePtyBytes(fsMod.write, masterFd, () => masterClosed, data, state);
        child.on('exit', code => {
          reader.destroy();
          closeMaster();
          finishPty(code);
        });
        child.on('error', err => {
          buffer.append(`\r\n${err.message}\r\n`);
          reader.destroy();
          closeMaster();
          finishPty(-1);
        });
        usedNative = true;
      } catch {
        if (slaveFd !== null) try { fsMod.closeSync(slaveFd); } catch {}
        if (masterFd !== null) try { fsMod.closeSync(masterFd); } catch {}
        session.nativePty = false;
        session.masterFd = null;
        session.ttyName = null;
      }
    }

    if (!usedNative) {
      const child = cpMod.spawn('/bin/sh', ['-c', TERMINAL_PIPE, 'aux-terminal', TERMINAL_START, String(cols), String(rows), shell, ...args], {
        cwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      session.child = child;
      session.pid = child.pid ?? null;
      session.script = connectScript(child, () => session.running && sessions.get(key) === session, (tty, pid) => {
        session.ttyName = tty;
        session.shellPid = pid;
        void applyResize(session, session.cols, session.rows);
      });
      session.writeFn = session.script.write;
      session.closeExtra = () => { try { child.stdin?.destroy(); } catch {} };
      child.stdout.on('data', onText);
      const errors = new Decoder('utf8');
      child.stderr.on('data', chunk => onText(chunk, errors));
      child.on('exit', code => finishPty(code));
      child.on('error', err => {
        buffer.append(`\r\n${err.message}\r\n`);
        finishPty(-1);
      });
    }

    return {started: true, restored, ...ptySummary(session)};
  }

  function spawnServerSession(params) {
    const {key, cwd, name, file, args = [], env = {}} = params;
    const existing = sessions.get(key);
    if (existing && existing.kind === 'server' && existing.running) {
      return {existing: true, ...serverSummary(existing)};
    }
    const child = cpMod.spawn(file, args, {cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe']});
    const session = {
      key,
      kind: 'server',
      name: name ?? file,
      cwd,
      running: true,
      exitCode: null,
      pid: child.pid ?? null,
      child,
      output: '',
      outputLength: 0,
      subscribers: new Set(),
      startedAt: Date.now(),
    };
    sessions.set(key, session);
    const append = chunk => {
      const text = String(chunk);
      session.output = (session.output + text).slice(-SERVER_KEEP);
      session.outputLength += text.length;
      broadcast(session, {event: 'server-output', key, data: text, to: session.outputLength});
    };
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);
    child.on('exit', code => {
      session.running = false;
      session.exitCode = typeof code === 'number' ? code : null;
      try { child.stdin.destroy(); } catch {}
      broadcast(session, {event: 'server-exit', key, exitCode: session.exitCode});
      checkIdle();
    });
    child.on('error', err => {
      append(`\n${err.message}\n`);
      session.running = false;
      session.exitCode = -1;
      broadcast(session, {event: 'server-exit', key, exitCode: -1});
      checkIdle();
    });
    return {existing: false, ...serverSummary(session)};
  }

  function sessionFor(key, terminal) {
    const session = sessions.get(key);
    if (session && terminal !== undefined && terminal !== session.terminalId)
      throw Object.assign(new Error('The terminal has been replaced.'), {code: 'TERMINAL_REPLACED'});
    return session;
  }

  async function closeSession(key, dropHistory = false, terminal) {
    const session = sessionFor(key, terminal);
    if (!session) return {closed: false};
    sessions.delete(key);
    session.script?.close();
    if (session.kind === 'pty') {
      clearTimeout(session.saveTimer);
      session.saveTimer = null;
      if (dropHistory) {
        session.dirty = false;
        const oldHistory = session.historyPath;
        session.historyPath = null;
        await terminateChild(session.child, !!session.nativePty);
        if (session.saving) await session.saving.catch(() => {});
        if (oldHistory) await fspMod.unlink(oldHistory).catch(() => {});
      } else {
        await terminateChild(session.child, !!session.nativePty);
        await savePtyHistory(session);
      }
    } else {
      await terminateChild(session.child);
    }
    checkIdle();
    return {closed: true};
  }

  function pruneExpiredTickets() {
    const now = Date.now();
    for (const [token, entry] of tickets) {
      if (entry.expiresAt <= now) tickets.delete(token);
    }
  }

  async function handleRequest(socket, msg) {
    const {op} = msg;
    if (op === 'ping') {
      return {pid: process.pid, protocolVersion: PROTOCOL_VERSION, sessions: sessions.size, uptimeMs: Date.now() - startedAt, nativePty: typeof native?.openpty === 'function'};
    }
    if (op === 'list') {
      return {sessions: [...sessions.values()].map(s => s.kind === 'pty' ? ptySummary(s) : serverSummary(s))};
    }
    if (op === 'openPty') return openPtySession(msg);
    if (op === 'writePty' || op === 'writePtyInput') {
      const s = sessionFor(msg.key, msg.terminal);
      if (!s || s.kind !== 'pty' || !s.running) throw new Error('The terminal isn’t running.');
      const packet = msg.packet;
      if (op === 'writePtyInput' || packet) {
        if (packet?.terminal !== s.terminalId) throw new Error('The terminal has been replaced.');
        if (typeof packet.writerId !== 'string' || !packet.writerId || !Number.isSafeInteger(packet.seq) || packet.seq < 1)
          throw new Error('Invalid terminal input sequence.');
      }
      s.input ??= deps.createPtyInput((data, state) => {
        if (!s.running || sessions.get(s.key) !== s) throw new Error('The terminal has been replaced.');
        return s.writeFn(data, state);
      });
      const result = await s.input.send(String(msg.data ?? ''), packet);
      return packet ? {...result, terminal: s.terminalId} : result;
    }
    if (op === 'resizePty') {
      const s = sessionFor(msg.key, msg.terminal);
      if (!s || s.kind !== 'pty' || !s.running) return {resized: false};
      return {resized: await applyResize(s, Number(msg.cols), Number(msg.rows))};
    }
    if (op === 'closePty') return closeSession(msg.key, !!msg.dropHistory, msg.terminal);
    if (op === 'checkpoint') {
      const s = sessions.get(msg.key);
      if (!s || s.kind !== 'pty') return {open: false, terminal: null, running: false, exitCode: null, data: '', offset: 0, base: 0, reset: Number(msg.since || 0) > 0};
      const read = s.buffer.since(Number(msg.since ?? s.buffer.base), !!msg.replay);
      return {open: true, ...ptySummary(s), ...read};
    }
    if (op === 'issueTicket') {
      pruneExpiredTickets();
      const s = sessions.get(msg.key);
      if (!s) throw new Error('Session not found.');
      const ticket = cryptoMod.randomBytes(32).toString('hex');
      const ttlMs = Math.min(Math.max(Number(msg.ttlMs) || 30_000, 1_000), 300_000);
      const expiresAt = Date.now() + ttlMs;
      tickets.set(ticket, {key: msg.key, expiresAt});
      return {ticket, key: msg.key, expiresAt};
    }
    if (op === 'attach') {
      pruneExpiredTickets();
      let targetKey = msg.key;
      if (msg.ticket) {
        const entry = tickets.get(msg.ticket);
        if (!entry || entry.expiresAt <= Date.now()) throw new Error('Invalid or expired re-attach ticket.');
        if (targetKey && entry.key !== targetKey) throw new Error('Ticket does not match session.');
        tickets.delete(msg.ticket);
        targetKey = entry.key;
      }
      const s = sessionFor(targetKey, msg.terminal);
      if (!s) throw new Error('Session not found.');
      s.subscribers.add(socket);
      if (s.kind === 'pty') {
        const read = s.buffer.since(msg.since !== undefined ? Number(msg.since) : s.buffer.base, msg.replay !== false);
        return {open: true, ...ptySummary(s), ...read};
      }
      const kept = s.outputLength - s.output.length;
      const from = Math.min(Math.max(Number(msg.from ?? kept), kept), s.outputLength);
      return {open: true, ...serverSummary(s), from, to: s.outputLength, text: s.output.slice(from - kept)};
    }
    if (op === 'detach') {
      const s = sessionFor(msg.key, msg.terminal);
      if (s) s.subscribers.delete(socket);
      return {detached: true};
    }
    if (op === 'spawnServer') return spawnServerSession(msg);
    if (op === 'readServer') {
      const s = sessions.get(msg.key);
      if (!s || s.kind !== 'server') return null;
      const kept = s.outputLength - s.output.length;
      const from = Math.min(Math.max(Number(msg.from ?? 0), kept), s.outputLength);
      return {from, to: s.outputLength, text: s.output.slice(from - kept), running: s.running, exitCode: s.exitCode, pid: s.pid};
    }
    if (op === 'stopServer') return closeSession(msg.key, false);
    if (op === 'shutdown') {
      setImmediate(() => void shutdownServer());
      return {shuttingDown: true};
    }
    throw new Error(`Unknown sidecar op: ${String(op)}`);
  }

  let server;
  async function shutdownServer() {
    if (closingServer) return;
    closingServer = true;
    clearTimeout(idleTimer);
    await Promise.all([...sessions.keys()].map(k => closeSession(k, false)));
    for (const sock of [...clients]) { try { sock.destroy(); } catch {} }
    clients.clear();
    await new Promise(resolve => server ? server.close(() => resolve()) : resolve());
    try { fsMod.unlinkSync(config.socketPath); } catch {}
    if (config.statePath) {
      try {
        const current = JSON.parse(fsMod.readFileSync(config.statePath, 'utf8'));
        if (current?.pid === process.pid) fsMod.unlinkSync(config.statePath);
      } catch {}
    }
    if (config.exitOnShutdown) process.exit(0);
  }

  return new Promise((resolve, reject) => {
    try {
      fsMod.mkdirSync(pathMod.dirname(config.socketPath), {recursive: true, mode: 0o700});
      try { fsMod.unlinkSync(config.socketPath); } catch {}
    } catch (error) {
      return reject(error);
    }

    server = netMod.createServer(socket => {
      clients.add(socket);
      clearTimeout(idleTimer);
      idleTimer = null;
      let authenticated = false;
      let carry = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        carry += chunk;
        for (let nl = carry.indexOf('\n'); nl >= 0; nl = carry.indexOf('\n')) {
          const rawLine = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (!rawLine.trim()) continue;
          let msg;
          try { msg = JSON.parse(rawLine); } catch {
            sendJson(socket, {ok: false, error: 'Malformed JSON'});
            continue;
          }
          if (!authenticated) {
            if (msg?.op === 'auth' && verifyToken(msg.token)) {
              authenticated = true;
              sendJson(socket, {id: msg.id, ok: true, result: {protocolVersion: PROTOCOL_VERSION, pid: process.pid}});
            } else {
              sendJson(socket, {id: msg?.id, ok: false, error: 'Unauthorized'});
              socket.destroy();
              return;
            }
            continue;
          }
          Promise.resolve(handleRequest(socket, msg)).then(
            result => sendJson(socket, {id: msg.id, ok: true, result}),
            error => sendJson(socket, {id: msg.id, ok: false, error: error?.message || String(error), code: error?.code}),
          );
        }
      });
      socket.on('close', () => {
        clients.delete(socket);
        for (const s of sessions.values()) s.subscribers.delete(socket);
        checkIdle();
      });
      socket.on('error', () => {
        clients.delete(socket);
        for (const s of sessions.values()) s.subscribers.delete(socket);
      });
    });

    server.once('error', reject);
    server.listen(config.socketPath, () => {
      try { fsMod.chmodSync(config.socketPath, 0o600); } catch {}
      if (config.statePath) {
        const tmp = `${config.statePath}.${process.pid}.tmp`;
        fsMod.writeFileSync(tmp, JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          pid: process.pid,
          socketPath: config.socketPath,
          token: config.token,
          startedAt,
        }), {mode: 0o600});
        fsMod.renameSync(tmp, config.statePath);
      }
      resolve({socketPath: config.socketPath, pid: process.pid, shutdown: shutdownServer});
    });
  });
}

/** Shortens Unix domain socket paths exceeding macOS's 104-byte sockaddr_un.sun_path limit deterministically. */
const MAX_UNIX_SOCKET_BYTES = 96;
function resolveSafeSocketPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || process.platform === 'win32') return rawPath;
  if (Buffer.byteLength(rawPath) <= MAX_UNIX_SOCKET_BYTES) return rawPath;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const hash = crypto.createHash('sha256').update(path.resolve(rawPath)).digest('hex').slice(0, 16);
  const base = path.join('/private/tmp', `aux-pty-${uid}`);
  try {
    const st = fs.lstatSync(base);
    if (st.isSymbolicLink() || !st.isDirectory() || (typeof uid === 'number' && st.uid !== uid)) {
      throw new Error(`Refusing unsafe PTY socket directory: ${base}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fs.mkdirSync(base, {mode: 0o700});
  }
  return path.join(base, `${hash}.sock`);
}

/** Starts an in-process PTY sidecar UDS server (useful for tests or embedded hosting). */
export function startPtySidecarServer(options) {
  const token = options.token ?? crypto.randomBytes(32).toString('hex');
  const socketPath = resolveSafeSocketPath(options.socketPath);
  const statePath = options.statePath ?? null;
  return runPtySidecarRuntime(
    {net, fs, fsp, cp, crypto, os, path, StringDecoder, createRequire, scriptPty, createPtyInput, writePtyBytes, macUtilities: options.macUtilities},
    {...options, token, socketPath, statePath, exitOnShutdown: false},
  ).then(handle => ({...handle, token}));
}

function buildDetachedWorkerSource() {
  return `import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import {createRequire} from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
process.on('SIGHUP', () => {});
// Once the daemon has its answer it stops reading this pipe; a later write has no one to tell.
process.stderr.on('error', () => {});
const fail = error => { process.stderr.write('PTY sidecar: ' + (error && error.stack || error) + '\\n'); process.exit(1); };
// The config (its token included) comes in a 0600 file the client wrote, read once and removed: an environment variable
// would reach every shell the sidecar starts, and Aux's launcher drops AUX_* names from a child's environment.
let config;
try {
  config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  fs.rmSync(process.argv[2], {force: true});
} catch (error) {
  fail(error);
}
const run = ${runPtySidecarRuntime.toString()};
run({net, fs, fsp, cp, crypto, os, path, StringDecoder, createRequire,
  scriptPty: ${scriptPty.toString()},
  createPtyInput: ${createPtyInput.toString()}, writePtyBytes: ${writePtyBytes.toString()}}, {...config, exitOnShutdown: true}).catch(fail);
`;
}

function ensureWorkerScript(dir) {
  const source = buildDetachedWorkerSource();
  const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
  const workerPath = path.join(dir, `pty-sidecar-${hash}.mjs`);
  if (!fs.existsSync(workerPath)) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const tmp = `${workerPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, source, {mode: 0o600});
    fs.renameSync(tmp, workerPath);
  }
  return workerPath;
}

function connectAndAuth(socketPath, token, onEvent, onClose, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const pending = new Map();
    let reqId = 0;
    let settled = false;
    let carry = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('PTY sidecar connection timed out'));
      }
    }, timeoutMs);
    timer.unref?.();

    const request = (op, payload = {}) => new Promise((res, rej) => {
      if (socket.destroyed || !socket.writable) return rej(new Error('PTY sidecar disconnected'));
      const id = ++reqId;
      pending.set(id, {res, rej});
      socket.write(`${JSON.stringify({id, op, ...payload})}\n`);
    });

    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      carry += chunk;
      for (let nl = carry.indexOf('\n'); nl >= 0; nl = carry.indexOf('\n')) {
        const line = carry.slice(0, nl);
        carry = carry.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.event) {
          onEvent(frame);
          continue;
        }
        const entry = pending.get(frame.id);
        if (!entry) continue;
        pending.delete(frame.id);
        if (frame.ok) entry.res(frame.result);
        else entry.rej(Object.assign(new Error(frame.error || 'PTY sidecar error'), {code: frame.code}));
      }
    });

    socket.on('connect', () => {
      request('auth', {token}).then(info => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          socket,
          info,
          request,
          disconnect: () => { socket.destroy(); },
        });
      }, error => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(error);
      });
    });

    socket.on('error', error => {
      clearTimeout(timer);
      for (const {rej} of pending.values()) rej(error);
      pending.clear();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    socket.on('close', () => {
      clearTimeout(timer);
      for (const {rej} of pending.values()) rej(new Error('PTY sidecar closed'));
      pending.clear();
      onClose();
    });
  });
}

function readStateFile(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed?.protocolVersion === SIDECAR_PROTOCOL_VERSION && typeof parsed.socketPath === 'string' && typeof parsed.token === 'string') {
      return parsed;
    }
  } catch {}
  return null;
}

/** Resolves the standalone Node binary and native macOS utilities addon path for spawning the detached
 * PTY sidecar. In a packaged `Aux.app` (`Aux Daemon.app/Contents/MacOS/aux-daemon` exits 64 on extra args),
 * locates the bundled `agent-runtime/node/bin/node` and `Contents/Resources/native/aux-macos-utilities.node`. */
export function resolveSidecarRuntime(execPath = process.execPath) {
  if (typeof execPath === 'string' && execPath.endsWith('/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon')) {
    const nodeCandidate = path.resolve(path.dirname(execPath), '../../../../../agent-runtime/node/bin/node');
    const addonCandidate = path.resolve(path.dirname(execPath), '../Resources/native/aux-macos-utilities.node');
    return {
      packaged: true,
      nodePath: fs.existsSync(nodeCandidate) ? nodeCandidate : null,
      nativeAddonPath: fs.existsSync(addonCandidate) ? addonCandidate : null,
    };
  }
  return {
    packaged: false,
    nodePath: execPath || null,
    nativeAddonPath: null,
  };
}

/** Connects to an existing detached PTY sidecar or spawns a new one under `dir`.
 * Calling `disconnect()` detaches this daemon cleanly while keeping all active shells & dev servers alive
 * across daemon restarts; calling `shutdown()` stops the sidecar process itself. */
export function createPtySidecarClient({
  dir,
  socketPath,
  statePath,
  token,
  autoSpawn = true,
  nodePath,
  nativeAddonPath,
  launchProcess = null,
  idleExitMs = 600_000,
  logger,
} = {}) {
  const baseDir = dir ?? path.dirname(socketPath ?? statePath);
  const resolvedSocket = resolveSafeSocketPath(socketPath ?? path.join(baseDir, 'pty-sidecar.sock'));
  const resolvedState = statePath ?? path.join(baseDir, 'sidecar.json');
  const runtime = resolveSidecarRuntime();
  const resolvedNode = nodePath !== undefined ? nodePath : runtime.nodePath;
  const resolvedAddon = nativeAddonPath !== undefined ? nativeAddonPath : runtime.nativeAddonPath;
  const listeners = new Set();
  let connection = null;
  let connecting = null;

  const dispatchEvent = frame => {
    for (const listener of [...listeners]) {
      try { listener(frame); } catch {}
    }
  };

  async function ensureConnected() {
    if (connection && !connection.socket.destroyed) return connection;
    if (connecting) return connecting;
    connecting = (async () => {
      // 1. Try existing sidecar via state file or explicit token.
      const saved = readStateFile(resolvedState);
      const trySocket = saved?.socketPath ?? resolvedSocket;
      const tryToken = token ?? saved?.token;
      if (tryToken && fs.existsSync(trySocket)) {
        try {
          connection = await connectAndAuth(trySocket, tryToken, dispatchEvent, () => { connection = null; });
          return connection;
        } catch {}
      }

      if (!autoSpawn) throw new Error('PTY sidecar is not running');
      if (!resolvedNode) throw new Error('No standalone Node binary available for PTY sidecar');

      // 2. Spawn detached out-of-process sidecar helper.
      fs.mkdirSync(baseDir, {recursive: true, mode: 0o700});
      const freshToken = token ?? crypto.randomBytes(32).toString('hex');
      const workerFile = ensureWorkerScript(baseDir);
      const childEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: process.env.HOME ?? os.homedir(),
      };
      const configFile = path.join(baseDir, `config-${crypto.randomBytes(8).toString('hex')}.json`);
      fs.writeFileSync(configFile, JSON.stringify({socketPath: resolvedSocket, statePath: resolvedState, token: freshToken,
        nativeAddonPath: resolvedAddon, idleExitMs}), {mode: 0o600, flag: 'wx'});

      let spawnFailure = null;
      let wakeFailure = null;
      const failed = new Promise(resolve => { wakeFailure = resolve; });
      const noteFailure = err => {
        if (!spawnFailure) {
          spawnFailure = err instanceof Error ? err : new Error(String(err));
          wakeFailure?.();
        }
      };

      let child;
      try {
        child = launchProcess
          ? launchProcess(resolvedNode, [workerFile, configFile], {cwd: baseDir, env: childEnv, stdin: 'ignore', unconfined: true})
          : cp.spawn(resolvedNode, [workerFile, configFile], {cwd: baseDir, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: childEnv});
      } catch (error) {
        fs.rmSync(configFile, {force: true});
        logger?.warn?.('[code] PTY sidecar spawn failed', {error: error?.message});
        throw error;
      }

      // What it says before it is ready, the end of it, is the reason it gives if it exits instead.
      let said = '';
      const hear = chunk => { said = (said + chunk).slice(-4096); };
      child?.stderr?.on?.('data', hear);
      const quiet = async () => {
        if (child?.stderr) await Promise.race([finished(child.stderr).catch(() => {}), new Promise(resolve => setTimeout(resolve, 200))]);
      };
      child?.once?.('error', err => noteFailure(err));
      child?.once?.('exit', (code, signal) => quiet().then(() => noteFailure(new Error(
        `PTY sidecar exited before ready (code=${code}, signal=${signal})${said.trim() ? `: ${said.trim()}` : ''}`))));
      // Ready: the sidecar outlives this daemon, so a direct child lets go of it (its stderr pipe included); the launcher's
      // child is the daemon's own stream and keeps draining.
      const ready = () => {
        if (launchProcess) child?.stderr?.off?.('data', hear);
        else { child.stderr?.destroy(); child.unref(); }
      };

      try {
        const deadline = Date.now() + 5_000;
        let lastError;
        while (Date.now() < deadline) {
          if (spawnFailure) throw spawnFailure;
          if (fs.existsSync(resolvedSocket)) {
            try {
              connection = await connectAndAuth(resolvedSocket, freshToken, dispatchEvent, () => { connection = null; }, 1000);
              ready();
              return connection;
            } catch (error) {
              lastError = error;
            }
          }
          await Promise.race([
            new Promise(resolve => setTimeout(resolve, 40)),
            failed,
          ]);
        }
        if (spawnFailure) throw spawnFailure;
        logger?.warn?.('[code] PTY sidecar did not become ready in time', {error: lastError?.message});
        throw lastError ?? new Error(`PTY sidecar failed to start${said.trim() ? `: ${said.trim()}` : ''}`);
      } finally {
        // Read and removed by a sidecar that started; one that didn't leaves it here.
        fs.rmSync(configFile, {force: true});
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }

  const call = async (op, payload) => (await ensureConnected()).request(op, payload);

  return {
    socketPath: resolvedSocket,
    statePath: resolvedState,
    ensureConnected,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ping: () => call('ping'),
    list: () => call('list'),
    openPty: params => call('openPty', params),
    // The dedicated operation cannot accidentally apply a retry on an older worker that ignores packet fields.
    writePty: (key, data, packet, terminal) => call(packet ? 'writePtyInput' : 'writePty', {key, data, packet, terminal}),
    resizePty: (key, cols, rows, terminal) => call('resizePty', {key, cols, rows, terminal}),
    closePty: (key, dropHistory = false, terminal) => call('closePty', {key, dropHistory, terminal}),
    checkpoint: (key, options = {}) => call('checkpoint', {key, ...options}),
    issueTicket: (key, ttlMs) => call('issueTicket', {key, ttlMs}),
    attach: params => call('attach', params),
    detach: (key, terminal) => call('detach', {key, terminal}),
    spawnServer: params => call('spawnServer', params),
    readServer: (key, from = 0) => call('readServer', {key, from}),
    stopServer: key => call('stopServer', {key}),
    /** Disconnects this daemon from the sidecar without stopping active shells or dev servers. */
    disconnect() {
      connection?.disconnect();
      connection = null;
    },
    /** Explicitly terminates the sidecar and all of its managed sessions. */
    async shutdown() {
      try {
        await call('shutdown');
      } catch {}
      connection?.disconnect();
      connection = null;
    },
  };
}
