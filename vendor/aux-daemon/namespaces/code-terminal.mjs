/* See THIRD_PARTY.md for applicable source credits. */
import {randomInt} from 'node:crypto';
import {createPtyInput, scriptPty, writePtyBytes} from './code-pty-sidecar.mjs';
import {StringDecoder} from 'node:string_decoder';
import {spawn} from 'node:child_process';
import {closeSync, createReadStream, existsSync, readFileSync, write as fsWrite} from 'node:fs';
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {macUtilities} from './code-git.mjs';
import {refuseMove} from './code-moves.mjs';
import {commandLabel, readMarks, shellFilesRoot, shellLaunch} from './code-shell-marks.mjs';

/** How shell mode reads the terminal (shellRun): a shell that just started has drawn its prompt once its output has gone
 * quiet for `startQuietMs`. A run's output has stopped once nothing came for `quietMs`; a shell that marks nothing is read
 * so from `unmarkedMs` after the run starts, and one expected to mark its commands that has sent no mark yet (its rc file
 * may have dropped the hook) from `marksGraceMs`, which is also how often a fish login that hasn't drawn its first prompt
 * is looked at. */
export const SHELL_RUN_PACE = Object.freeze({startQuietMs: 250, quietMs: 300, unmarkedMs: 700, marksGraceMs: 5_000});

const {TERMINAL_START, TERMINAL_PIPE, TERMINAL_MARK, connectScript} = scriptPty();
export {TERMINAL_START, TERMINAL_PIPE, TERMINAL_MARK};
const TERMINAL_KEEP = 512 * 1024;

/* See THIRD_PARTY.md for applicable source credits. */
export function terminalEnv(base) {
  const env = {...base, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Aux', LANG: base.LANG || 'en_US.UTF-8'};
  if (!env.fish_features?.includes('query-term')) env.fish_features = env.fish_features ? `${env.fish_features},no-query-term` : 'no-query-term';
  return env;
}

/* See THIRD_PARTY.md for applicable source credits. */
const isCsiFinal = code => code >= 0x40 && code <= 0x7e;
const isCancel = code => code === 0x18 || code === 0x1a;
function stripCsi(body, final) {
  if (final === 'n') return true;
  if (final === 'R' && /^[0-9;?]*$/.test(body)) return true;
  if (final === 'c' && /^[>0-9;?]*$/.test(body)) return true;
  // DECRQM and its reply; the $ keeps setters.
  if ((final === 'p' || final === 'y') && /^[0-9;?]*\$$/.test(body)) return true;
  // XTVERSION (>q); DECSCUSR (space q) stays.
  if (final === 'q' && /^>[0-9;]*$/.test(body)) return true;
  // The kitty keyboard query (?u); restore-cursor (bare u) stays.
  if (final === 'u' && body.startsWith('?')) return true;
  return false;
}
// DECRQSS and XTGETTCAP; OSC 10, 11 and 12 color queries.
const stripDcs = content => /^[01]?[$+][qr]/.test(content);
const stripOsc = content => /^(10|11|12);(?:\?|rgb:)/.test(content);
const withoutTerminator = value => value.endsWith('\x1b\\') ? value.slice(0, -2) : /[\x07\x9c]$/.test(value) ? value.slice(0, -1) : value;
function terminatorAt(input, start) {
  for (let index = start; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code === 0x07 || code === 0x9c || isCancel(code)) return index + 1;
    // As in xterm.js, an ESC that doesn't start ST ends the string and starts the next sequence.
    if (code === 0x1b) return index + 1 >= input.length ? null : input.charCodeAt(index + 1) === 0x5c ? index + 2 : index;
  }
  return null;
}
function escapeEnd(input, start) {
  let cursor = start;
  while (cursor < input.length && input.charCodeAt(cursor) >= 0x20 && input.charCodeAt(cursor) <= 0x2f) cursor += 1;
  if (cursor >= input.length) return null;
  if (input.charCodeAt(cursor) === 0x1b) return cursor;
  const code = input.charCodeAt(cursor);
  return code >= 0x30 && code <= 0x7e ? cursor + 1 : start + 1;
}
/** `data` (after `pending`, an unfinished sequence from before) without its terminal queries: {visibleText,
 * pendingControlSequence}, the second a sequence the data ends inside of. */
export function stripTerminalQueries(pending, data) {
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
      for (; cursor < input.length; cursor += 1) {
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

/** A terminal's output as offsets into everything it printed: the newest TERMINAL_KEEP characters are kept,
 * trimmed at a line, so a reader that fell behind starts again from the oldest kept line. Output read again
 * (`replay`, or a reader that fell behind) comes without its terminal queries; an unfinished one at the end
 * waits for the next read. */
export function terminalBuffer(keep = TERMINAL_KEEP) {
  // Absolute UTF-16 offsets stay stable as complete blocks of old output fall away.
  const blockSize = 8192;
  const blocks = [];
  let firstBlock = 0;
  let base = 0;
  let end = 0;
  let snapshot;

  function range(start, stop) {
    if (start >= stop) return '';
    const first = Math.floor(start / blockSize);
    const last = Math.floor((stop - 1) / blockSize);
    const left = start % blockSize;
    const right = (stop - 1) % blockSize + 1;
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
      if (typeof chunk !== 'string') chunk = '' + chunk;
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
      // A line farther than 4,095 characters past the cut stays on screen.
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
      const {visibleText, pendingControlSequence} = stripTerminalQueries('', data);
      return {data: visibleText, offset: end - pendingControlSequence.length, reset};
    },
  };
}

/** How much of a terminal's screen is saved: its newest lines, up to this many characters. */
export const TERMINAL_HISTORY_KEEP = 256 * 1024;
/* See THIRD_PARTY.md for applicable source credits. */
const INHERITED_INPUT_RESET = '\x1b[?1049h\x1b[<100u\x1b[=0;1u\x1b[?1049l\x1b[?1;9;66;67;1000;1002;1003;1004;1005;1006;1015;2004l\x1b[?25;1035;1036h\x1b[<100u\x1b[=0;1u\x1b[>4m';

/* See THIRD_PARTY.md for applicable source credits. */
export function neutralizeInheritedHistory(history, keep = TERMINAL_HISTORY_KEEP) {
  let text = String(history ?? '');
  if (!text) return '';
  if (text.length > keep) {
    const cut = text.length - keep, line = text.indexOf('\n', cut);
    text = text.slice(line >= 0 && line - cut < 4096 ? line + 1 : cut);
  }
  let alternate;
  if (text.includes('\x1b')) {
    for (const match of text.matchAll(/\x1b(?:\[\?([0-9;]+)([hl])|(c))/g)) {
      if (match[3]) alternate = undefined;
      for (const parameter of (match[1] ?? '').split(';')) {
        const mode = Number(parameter);
        if (mode === 47 || mode === 1047 || mode === 1049) alternate = match[2] === 'h' ? (alternate ?? mode) : undefined;
      }
    }
  }
  const leave = alternate === undefined ? '' : `\x1b7\x1b[?${alternate}l`;
  return `${text}${leave}${text.includes('\x1b') ? INHERITED_INPUT_RESET : ''}${/\n$/.test(text) ? '' : '\r\n'}`;
}

const stripTerminalControls = text => text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1bP[^\x1b]*\x1b\\/g, '')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][0-9A-Za-z]/g, '').replace(/\x1b[=>@-_]/g, '');

/** A command's output as plain text, from what the terminal drew after it was typed: no escape sequences, a
 * line redrawn by carriage returns kept as it ended, its own echoed command line and the next prompt left
 * out, and long output kept as its start and its end. */
export function cleanTerminalOutput(raw, command = '', limit = 20_000) {
  let text = String(raw ?? '');
  // A shell that marks its commands (OSC 133 or 633: C where output starts, D where it ends) says exactly which part is the command's.
  const start = /\x1b\](?:133|633);C[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(text), marked = !!start;
  if (start) {
    text = text.slice(start.index + start[0].length);
    const end = /\x1b\](?:133|633);D/.exec(text);
    if (end) text = text.slice(0, end.index);
  }
  text = stripTerminalControls(text);
  text = text.replace(/\r\n/g, '\n').split('\n').map(line => {
    let out = '';
    for (const part of line.split('\r')) out = part.length >= out.length ? part : part + out.slice(part.length);
    while (/[^\x08]\x08/.test(out)) out = out.replace(/[^\x08]\x08/, '');
    return out.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  });
  const lines = text, wanted = command.trim();
  if (!marked && wanted && lines.length && lines[0].includes(wanted.slice(0, 200))) lines.shift();
  if (!marked && lines.length > 1) lines.pop();
  let result = lines.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
  if (result.length > limit) result = `${result.slice(0, Math.floor(limit / 5))}\n… (${result.length - limit} characters left out)\n${result.slice(-(limit - Math.floor(limit / 5)))}`;
  return result;
}

/** A chat's terminal (SM-12): starting while its shell launches, running while it lives, exited after (the
 * one terminal phase). A close while it starts means the shell is never launched; a close while it runs
 * stops it. Exits and closes after the end change nothing. */
export const TERMINAL_PHASES = Object.freeze(['starting', 'running', 'exited']);
export const TERMINAL_MOVES = Object.freeze({
  starting: Object.freeze({launched: 'running', failed: 'exited', close: 'exited'}),
  running: Object.freeze({exit: 'exited', close: 'exited'}),
  exited: Object.freeze({exit: 'exited', close: 'exited'}),
});
export function terminalNext(state, event, {strict = false} = {}) {
  const phase = TERMINAL_MOVES[state.phase]?.[event.type];
  if (!phase) return refuseMove('terminal', state, event, strict);
  return {state: {...state, phase}, effects: state.phase === 'running' && event.type === 'close' ? ['stop'] : []};
}

/** Searches a terminal's retained scrollback (ANSI-stripped plain text) for literal or regex matches. */
export function searchTerminalBuffer(rawText, {query = '', caseSensitive = false, regex = false, limit = 200} = {}) {
  const needle = String(query ?? '');
  if (!needle) return {matches: [], total: 0};
  const maxMatches = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const plain = stripTerminalControls(String(rawText ?? '')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = plain.split('\n');
  let matcher = null;
  if (regex) {
    try {
      matcher = new RegExp(needle, caseSensitive ? 'g' : 'gi');
    } catch (error) {
      return {matches: [], total: 0, error: error instanceof Error ? error.message : 'Invalid regular expression'};
    }
  }
  const needleCmp = caseSensitive ? needle : needle.toLowerCase();
  const matches = [];
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    if (!lineText) continue;
    if (matcher) {
      matcher.lastIndex = 0;
      let hit;
      while ((hit = matcher.exec(lineText)) !== null) {
        total++;
        if (matches.length < maxMatches) {
          matches.push({line: i + 1, col: hit.index, length: hit[0].length, text: lineText.slice(0, 500)});
        }
        if (hit[0].length === 0) matcher.lastIndex += 1;
      }
    } else {
      const hay = caseSensitive ? lineText : lineText.toLowerCase();
      for (let at = hay.indexOf(needleCmp); at >= 0; at = hay.indexOf(needleCmp, at + needleCmp.length)) {
        total++;
        if (matches.length < maxMatches) {
          matches.push({line: i + 1, col: at, length: needle.length, text: lineText.slice(0, 500)});
        }
      }
    }
  }
  return {matches, total};
}

/** A chat's terminal sessions: its shell in the chat's folder, backed by a persistent out-of-process PTY
 * sidecar when configured, native `openpty()`/`resizePty()` when available, or `script(1)`/`stty` fallback.
 * Kept in `terminals` by chat while Aux runs, with its recent output, OSC 133/633/7 marks & CWD, live
 * WebSocket push subscriptions, and screen persistence across restarts. */
export function createTerminalSessions({terminals, processes, run, toolEnv, which, historyOf = () => null, logger, pace = SHELL_RUN_PACE, sidecar = null, useCustomLauncher = false}) {
  // A reconnect after a daemon restart must not mistake a new PTY for the previous one.
  let terminalAttempts = randomInt(2 ** 47), shellRuns = 0;
  const wake = term => { for (const waiter of [...term.waiters]) waiter(); };
  const emitSubscribers = (term, kind, payload) => {
    for (const sub of [...term.subscribers]) {
      try { sub[kind]?.(payload); } catch {}
    }
  };
  const step = (term, event) => {
    const {state, effects} = terminalNext({phase: term.phase}, event);
    term.phase = state.phase;
    if (term.phase !== 'running') term.script?.close();
    for (const effect of effects) {
      if (effect === 'stop') {
        if (term.sidecarKey && sidecar) term.stopped = sidecar.closePty(term.sidecarKey, !!term.dropHistoryOnClose, term.sidecarTerminal).catch(() => {});
        else if (term.stopDirect) term.stopped = term.stopDirect();
        else if (term.child) term.stopped = processes().terminate(term.child);
      }
    }
    if (term.phase === 'exited') {
      wake(term);
      emitSubscribers(term, 'onExit', term.exitCode);
      if (!term.sidecarKey) saveHistory(term);
    }
  };

  if (sidecar) {
    sidecar.onEvent(frame => {
      const term = terminals.get(frame.key);
      if (!term?.sidecarKey || frame.terminal !== term.sidecarTerminal) return;
      if (frame.event === 'output' && typeof frame.data === 'string' && frame.data) {
        term.buffer.append(frame.data);
        term.lastOutputAt = Date.now();
        term.outputs += 1;
        noteMarks(term, frame.data, term.isFish);
        emitSubscribers(term, 'onData', {data: frame.data, offset: term.buffer.end, reset: false});
        wake(term);
      } else if (frame.event === 'marks') {
        if (frame.cwd) {
          term.currentCwd = frame.cwd;
          term.osc7Seen = true;
        }
        term.front = frame.command?.label ?? null;
        if (frame.last) term.last = frame.last;
        emitSubscribers(term, 'onMarks', {command: chips(term).command, last: term.last, cwd: term.currentCwd});
        wake(term);
      } else if (frame.event === 'exit') {
        term.exitCode = frame.exitCode ?? null;
        term.front = null;
        step(term, {type: 'exit'});
      }
    });
  }

  // The saved screen (write-behind: only on change, batched, flushed when the shell ends).
  const saveHistory = term => {
    clearTimeout(term.saveTimer);
    term.saveTimer = null;
    term.unsavedSince = 0;
    if (!term.history || !term.dirty) return Promise.resolve();
    term.dirty = false;
    const text = neutralizeless(stripTerminalQueries('', term.buffer.text).visibleText), file = term.history, temporary = `${file}.${process.pid}.tmp`;
    term.saving = (term.saving ?? Promise.resolve()).then(async () => {
      await mkdir(path.dirname(file), {recursive: true});
      await writeFile(temporary, text, {mode: 0o600});
      await rename(temporary, file);
    }).catch(error => { logger?.warn?.('[code] the terminal’s screen wasn’t saved', {error: error.message}); unlink(temporary).catch(() => {}); });
    return term.saving;
  };
  const neutralizeless = text => text.length > TERMINAL_HISTORY_KEEP ? text.slice(text.length - TERMINAL_HISTORY_KEEP) : text;
  const changedScreen = term => {
    if (!term.history || term.sidecarKey) return;
    term.dirty = true;
    term.unsavedSince ||= Date.now();
    clearTimeout(term.saveTimer);
    term.saveTimer = setTimeout(() => saveHistory(term), Date.now() - term.unsavedSince > 4000 ? 0 : 1000);
    term.saveTimer.unref?.();
  };
  const stopSaving = term => {
    if (!term) return;
    clearTimeout(term.saveTimer);
    Object.assign(term, {saveTimer: null, history: null, dirty: false});
  };

  const dropHistory = async id => {
    const file = historyOf(id);
    if (file) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  };

  const noteMarks = (term, text, fish) => {
    const {marks, cwd, carry} = readMarks(term.markCarry, text);
    term.markCarry = carry;
    let marksChanged = false;
    if (cwd) {
      if (term.currentCwd !== cwd) {
        term.currentCwd = cwd;
        marksChanged = true;
      }
      term.osc7Seen = true;
    }
    for (const mark of marks) {
      if (mark.type === 'prompt' || mark.type === 'ready') {
        if (fish) {
          term.waitingForFishPrompt = false;
          if (mark.type === 'prompt' || mark.marked) term.marked = true;
          else term.marksExpected = false;
        }
        continue;
      }
      term.marked = true;
      if (mark.type === 'line') term.typedLine = mark.line;
      else if (mark.type === 'start') {
        term.front = commandLabel(mark.line ?? term.typedLine) ?? term.lastTyped ?? '';
        term.typedLine = null;
        marksChanged = true;
      } else {
        // A statusless prompt end without a running command says nothing about this command.
        if (term.front === null && mark.code === null) continue;
        const at = Date.now();
        if (term.front !== null || !term.last || at - term.last.at > 1500)
          term.last = {label: term.front === null ? term.lastTyped ?? null : term.front || null, exitCode: mark.code, at};
        else if (term.last.exitCode === null) term.last.exitCode = mark.code;
        term.front = null;
        term.ended = {code: mark.code, at};
        term.lastTyped = null;
        marksChanged = true;
      }
    }
    if (marksChanged) {
      emitSubscribers(term, 'onMarks', {command: chips(term).command, last: term.last, cwd: term.currentCwd});
    }
  };
  /** The shell's folder now: skipped completely when OSC 7 already reported the prompt CWD with no command
   * running in front; otherwise prefers native `libproc` (<1ms, zero forks) with `lsof` fallback. */
  async function refreshFolder(term) {
    if (term.launch) return; // SSH Projects: the shell is on the host; ssh's own folder here says nothing.
    if (term.phase !== 'running' || !term.shellPid || Date.now() - term.cwdInspectedAt < 3000 || term.cwdInspectedAt > term.lastOutputAt) return;
    if (term.osc7Seen && term.front === null) return;
    term.cwdInspectedAt = Date.now();
    const native = macUtilities();
    if (typeof native?.processTable === 'function') {
      try {
        const rows = native.processTable();
        const found = Array.isArray(rows) ? rows.find(row => row?.pid === term.shellPid) : null;
        if (typeof found?.cwd === 'string' && found.cwd) {
          term.currentCwd = found.cwd;
          return;
        }
      } catch {}
    }
    const result = await run('lsof', ['-a', '-p', String(term.shellPid), '-d', 'cwd', '-F0n'], {timeout: 1200}).catch(() => null);
    const directory = result?.code === 0 ? /(?:^|\0)n(\/[^\0]+)/.exec(result.stdout)?.[1] : undefined;
    if (directory) term.currentCwd = directory;
  }
  /** The terminal's chips: the command in front, and how the last one ended. */
  const chips = term => ({command: term.front ? {label: term.front} : null, last: term.last ?? null});

  const subscribeTerminal = (term, listener) => {
    term.subscribers.add(listener);
    return () => term.subscribers.delete(listener);
  };

  const writeTerminal = (term, data, packet) => term.input.send(data, packet);

  const closeTerminal = (term, {dropHistory: drop = false} = {}) => {
    term.dropHistoryOnClose = drop;
    step(term, {type: 'close'});
    return term.stopped ?? Promise.resolve();
  };
  // A reader waiting for output hears the chips change too: the marks that change them are output.
  const waitFor = (term, ms) => new Promise(resolve => {
    const done = () => { clearTimeout(timer); term.waiters.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    term.waiters.add(done);
  });
  // Resizes use native ioctl(TIOCSWINSZ) via `resizePty` or the sidecar when available, else serialized `stty`.
  const resizeTerminal = (term, size) => {
    if (size) term.size = size;
    if (term.resizing) return term.resizing;
    const want = () => `${term.size.cols}x${term.size.rows}`;
    term.resizing = (async () => {
      while (term.phase === 'running' && term.applied !== want()) {
        const {cols, rows} = term.size;
        if (term.sidecarKey && sidecar) {
          const res = await sidecar.resizePty(term.sidecarKey, cols, rows, term.sidecarTerminal).catch(() => ({resized: false}));
          if (!res?.resized) return false;
          term.applied = `${cols}x${rows}`;
          continue;
        }
        const native = macUtilities();
        if (typeof term.masterFd === 'number' && typeof native?.resizePty === 'function') {
          try {
            native.resizePty(term.masterFd, cols, rows);
            term.applied = `${cols}x${rows}`;
            continue;
          } catch {
            return false;
          }
        }
        if (!term.tty?.startsWith('/dev/')) break;
        const result = await run('stty', ['-f', term.tty, 'cols', String(cols), 'rows', String(rows)], {timeout: 3000});
        if (result.code !== 0) return false;
        term.applied = `${cols}x${rows}`;
      }
      return term.applied === want();
    })().finally(() => { term.resizing = null; });
    return term.resizing;
  };
  /** Starts a chat's terminal in `cwd`: in the map at once, so a second open joins it (D-9). The chat's saved
   * screen, if it has one, is drawn first (or re-attached live from the persistent PTY sidecar). */
  // SSH Projects: `launch` ({file, args, folder}) runs that program instead of the login shell, from `folder` on this
  // Mac (an `ssh -tt` session into the chat's folder on its host); `cwd` is then the host's folder.
  const startTerminal = (id, cwd, size, launch = null) => {
    const here = launch?.folder ?? cwd;
    const term = {id: ++terminalAttempts, phase: 'starting', cwd, size, launch, applied: null, buffer: terminalBuffer(), exitCode: null, tty: null, script: null,
      waiters: new Set(), subscribers: new Set(), child: null, stopped: null, resizing: null, history: historyOf(id), dirty: false, saveTimer: null, unsavedSince: 0, saving: null, restored: false,
      currentCwd: cwd, cwdInspectedAt: 0, shellPid: null, front: null, last: null, ended: null, markCarry: '', typedLine: null, lastTyped: null, lastOutputAt: 0, outputs: 0,
      osc7Seen: false, masterFd: null, writeFn: null, stopDirect: null, sidecarKey: null, isFish: false, dropHistoryOnClose: false};
    term.input = createPtyInput((data, state, packet) => {
      if (term.phase !== 'running' || terminals.get(id) !== term) throw new Error('The terminal has closed.');
      if (term.sidecarKey) {
        // The daemon's generation scopes its own clients. The surviving worker owns a separate PTY generation.
        const terminal = term.sidecarTerminal;
        const input = packet && {writerId: `${term.id}:${packet.writerId}`, seq: packet.seq, terminal};
        return sidecar.writePty(term.sidecarKey, data, input, terminal).then(result => {
          if (packet && (result?.terminal !== terminal || result.ackSeq !== packet.seq || !result.ok))
            throw new Error('The terminal did not acknowledge this input.');
          return result;
        });
      }
      return term.writeFn(data, state);
    });
    terminals.set(id, term);
    if (term.history && !sidecar) {
      let saved = '';
      try { saved = readFileSync(term.history, 'utf8'); } catch {}
      if (saved) Object.assign(term, {restored: true}), term.buffer.append(neutralizeInheritedHistory(saved));
    }
    term.ready = (async () => {
      try {
        const base = await toolEnv(), shell = launch?.file ?? which(base.SHELL ?? '', base.PATH) ?? '/bin/zsh';
        const fish = !launch && path.basename(shell).replace(/^-/, '') === 'fish';
        term.isFish = fish;
        // Without its marks the shell still starts, as a plain login shell, and its chips stay empty.
        const marks = launch ? {args: launch.args, env: {}, marks: false} : await shellFilesRoot().then(root => shellLaunch(shell, base, root), error => {
          logger?.warn?.('[code] the terminal’s command marks could not be written', {error: error.message});
          return {args: ['-l'], env: {}, marks: false};
        });
        term.marksExpected = marks.marks === true;
        term.waitingForFishPrompt = fish && term.marksExpected;
        if (term.phase !== 'starting') return;
        const env = {...terminalEnv(base), ...marks.env};

        // 1. Persistent out-of-process PTY sidecar (shells survive daemon restarts & Sparkle updates).
        // Fall back to the local terminal path if the worker is unavailable.
        if (sidecar) {
          try {
            const opened = await sidecar.openPty({key: id, cwd: here, shell, args: marks.args, env, cols: size.cols, rows: size.rows, historyPath: term.history});
            if (term.phase !== 'starting') {
              if (opened.started) await sidecar.closePty(id, false, opened.terminal).catch(() => {});
              return;
            }
            const attached = await sidecar.attach({key: id, terminal: opened.terminal, since: 0, replay: true});
            if (attached.terminal !== opened.terminal)
              throw Object.assign(new Error('The terminal has been replaced.'), {code: 'TERMINAL_REPLACED'});
            if (term.phase !== 'starting') {
              await sidecar.detach(id, attached.terminal).catch(() => {});
              return;
            }
            Object.assign(term, {
              sidecarKey: id,
              sidecarTerminal: attached.terminal,
              // An older sidecar can stay alive through an update. Its plain writes are not replayable.
              sidecarInputAck: Number.isSafeInteger(attached.terminal) && opened.inputAck === true && attached.inputAck === true,
              tty: opened.ttyName ?? attached.ttyName ?? null,
              shellPid: opened.shellPid ?? attached.shellPid ?? null,
              currentCwd: launch ? cwd : attached.currentCwd ?? cwd,
              applied: `${size.cols}x${size.rows}`,
              restored: !!opened.restored,
              front: attached.command?.label ?? null,
              last: attached.last ?? null,
              osc7Seen: !!attached.osc7Seen,
              child: {pid: opened.pid ?? attached.pid ?? null, stdin: {write: data => writeTerminal(term, data)}},
            });
            if (attached.data) {
              term.buffer.append(attached.data);
              term.lastOutputAt = Date.now();
              term.outputs += 1;
            }
            step(term, {type: 'launched'});
            return;
          } catch (error) {
            term.sidecarKey = null;
            // A different shell won the race. Never start another local shell for this stale attempt.
            if (error?.code === 'TERMINAL_REPLACED') throw error;
            logger?.warn?.('[code] PTY sidecar unavailable; falling back to local terminal', {error: error?.message});
            if (term.phase !== 'starting') return;
          }
        }

        const decoder = new StringDecoder('utf8');
        const take = (chunk, source = decoder) => {
          let text = source.write(chunk);
          if (source === decoder && term.script) text = term.script.read(text);
          if (!text) return; // The tty announcement alone says nothing about the shell's first prompt.
          term.buffer.append(text);
          term.lastOutputAt = Date.now();
          term.outputs += 1;
          noteMarks(term, text, fish);
          changedScreen(term);
          emitSubscribers(term, 'onData', {data: text, offset: term.buffer.end, reset: false});
          wake(term);
        };

        // 2. Native POSIX openpty() + ioctl(TIOCSWINSZ) when addon is loaded and raw spawn is allowed.
        const native = !useCustomLauncher ? macUtilities() : null;
        if (typeof native?.openpty === 'function') {
          let masterFd = null;
          let slaveFd = null;
          try {
            const opened = native.openpty(size.cols, size.rows);
            masterFd = opened.masterFd;
            slaveFd = opened.slaveFd;
            const {ttyName} = opened;
            // Pass slaveFd on stdio so it stays open across fork/exec while /bin/sh re-opens ttyName O_RDWR
            // after setsid() to acquire the controlling terminal, preventing premature master EOF on macOS.
            const child = spawn('/bin/sh', ['-c', 'exec 0<>"$1" 1>&0 2>&0; shift; exec "$@"', 'aux-pty', ttyName, shell, ...marks.args], {
              cwd: here, env, detached: true, stdio: [slaveFd, slaveFd, slaveFd],
            });
            try { closeSync(slaveFd); } catch {}
            slaveFd = null;
            let masterClosed = false;
            const closeMaster = () => {
              if (masterClosed) return;
              masterClosed = true;
              term.masterFd = null;
              try { closeSync(masterFd); } catch {}
            };
            const reader = createReadStream('', {fd: masterFd, autoClose: false, highWaterMark: 16_384});
            const writeFn = (data, state) => writePtyBytes(fsWrite, masterFd, () => masterClosed, data, state);
            Object.assign(term, {
              child: Object.assign(child, {stdin: {write: data => writeTerminal(term, data), destroy: closeMaster}}),
              tty: ttyName,
              shellPid: child.pid ?? null,
              masterFd,
              applied: `${size.cols}x${size.rows}`,
              writeFn,
              stopDirect: () => new Promise(resolve => {
                if (child.exitCode !== null || child.signalCode !== null) {
                  if (child.pid > 0) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
                  closeMaster();
                  return resolve();
                }
                const timer = setTimeout(() => { if (child.pid > 0) try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000);
                child.once('exit', () => { clearTimeout(timer); if (child.pid > 0) try { process.kill(-child.pid, 'SIGKILL'); } catch {} closeMaster(); resolve(); });
                if (child.pid > 0) {
                  try { process.kill(-child.pid, 'SIGHUP'); } catch {}
                  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
                }
              }),
            });
            reader.on('data', take);
            reader.on('error', err => {
              if (err?.code !== 'EIO' && err?.code !== 'EBADF') term.buffer.append(`\r\n${err.message}\r\n`);
            });
            reader.on('close', closeMaster);
            child.on('exit', code => {
              reader.destroy();
              closeMaster();
              term.exitCode = typeof code === 'number' ? code : null;
              term.front = null;
              step(term, {type: 'exit'});
            });
            child.on('error', error => {
              reader.destroy();
              closeMaster();
              term.buffer.append(`\r\n${error.message}\r\n`);
              term.exitCode = -1;
              step(term, {type: 'exit'});
            });
            step(term, {type: 'launched'});
            return;
          } catch {
            if (slaveFd !== null) try { closeSync(slaveFd); } catch {}
            if (masterFd !== null) try { closeSync(masterFd); } catch {}
            term.masterFd = null;
            term.tty = null;
          }
        }

        // 3. Fallback: supervised launcher with script(1) + stty.
        const child = processes().launch('/bin/sh', ['-c', TERMINAL_PIPE, 'aux-terminal', TERMINAL_START, String(size.cols), String(size.rows), shell, ...marks.args],
          {cwd: here, env, stdin: 'pipe', unconfined: true});
        const script = connectScript(child, () => term.phase === 'running' && terminals.get(id) === term, (tty, shellPid) => {
          Object.assign(term, {tty, shellPid});
          resizeTerminal(term);
        });
        Object.assign(term, {child, script, writeFn: script.write, applied: `${size.cols}x${size.rows}`});
        child.stdout.on('data', take);
        const errors = new StringDecoder('utf8');
        child.stderr.on('data', chunk => take(chunk, errors));
        child.on('exit', () => {
          child.stdin.destroy();
          if (script.pending) term.buffer.append(script.pending);
          term.front = null;
          step(term, {type: 'exit'});
        });
        child.on('error', error => { term.buffer.append(`\r\n${error.message}\r\n`); term.exitCode = -1; step(term, {type: 'exit'}); });
        step(term, {type: 'launched'});
      } catch (error) {
        term.buffer.append(`\r\n${error.message}\r\n`);
        term.exitCode = -1;
        step(term, {type: 'failed'});
      }
    })();
    return term;
  };
  const folderOf = chat => chat.cwd && existsSync(chat.cwd) ? chat.cwd : homedir();
  /** The chat moved to another folder: a running shell starts again there (E-5). */
  const followFolder = (id, cwd) => {
    const term = terminals.get(id);
    if (!term || term.phase === 'exited' || term.cwd === cwd) return;
    closeTerminal(term);
    // SSH Projects: a host's session is opened again by its chat, with the command for the new folder.
    if (!term.launch) startTerminal(id, cwd, term.size);
  };

  /** Shell mode (OC-18): runs `command` in the chat's shell as if typed there, once the shell is at its prompt
   * and nothing else runs in front, and follows it until the shell has the terminal again. Its output and exit
   * status are read with shellRunOf. */
  const runs = new Map();
  const quiet = (term, ms) => Date.now() - term.lastOutputAt >= ms;
  const waitForFishPrompt = async term => {
    let probeAt = Date.now() + pace.marksGraceMs;
    while (term.phase === 'running' && term.waitingForFishPrompt) {
      const untilProbe = probeAt - Date.now();
      if (untilProbe > 0) {
        await waitFor(term, untilProbe);
        continue;
      }
      probeAt = Date.now() + pace.marksGraceMs;
      // An exec in config.fish prevents its first-prompt hook from running. Check only the PTY's
      // original shell PID once it has printed output beyond the bootstrap TTY marker.
      if (!term.shellPid || term.outputs === 0) continue;
      const pid = String(term.shellPid);
      const result = await run('lsof', ['-a', '-p', pid, '-d', 'cwd', '-F0pc'], {timeout: 1200}).catch(() => null);
      if (!term.waitingForFishPrompt || result?.code !== 0) continue;
      const fields = result.stdout.split(/[\0\n]/);
      const command = fields.find(field => field.startsWith('c') && field.length > 1)?.slice(1);
      if (fields.includes('p' + pid) && command && command !== 'fish') {
        term.waitingForFishPrompt = false;
        term.marksExpected = false;
      }
    }
  };
  const settle = async term => {
    // A fish login can print its greeting before it starts accepting input.
    if (term.waitingForFishPrompt) await waitForFishPrompt(term);
    // A shell that just started: its prompt is drawn once output has come and gone quiet.
    for (const until = Date.now() + 5000; Date.now() < until && term.phase === 'running' && (term.outputs === 0 || !quiet(term, pace.startQuietMs));) await new Promise(resolve => setTimeout(resolve, 50));
  };
  const shellRun = async (id, command) => {
    const term = terminals.get(id);
    if (!term) throw new Error('The terminal isn’t running.');
    await term.ready;
    await settle(term);
    if (term.phase !== 'running' || !term.child) throw new Error('The terminal isn’t running.');
    if (term.front !== null) throw Object.assign(new Error(term.front ? `${term.front} is running in the terminal. Wait for it to finish, or stop it there.` : 'A command is running in the terminal. Wait for it to finish, or stop it there.'), {busy: true});
    const entry = {id: `${term.id}-${++shellRuns}`, term, command, startedAt: Date.now(), from: term.buffer.end, done: false, exitCode: null, output: '', waiters: new Set()};
    runs.set(entry.id, entry);
    for (const [old, other] of runs) if (runs.size > 20 && other.done) runs.delete(old);
    const endedBefore = term.ended;
    term.lastTyped = commandLabel(command);
    await writeTerminal(term, `${command}\r`);
    const finish = () => {
      if (entry.done) return;
      const read = term.buffer.since(entry.from);
      Object.assign(entry, {done: true, endedAt: Date.now(), output: cleanTerminalOutput(read.reset ? `… (earlier output left out)\n${read.data}` : read.data, command),
        exitCode: term.ended && term.ended !== endedBefore ? term.ended.code : term.last && term.last.at >= entry.startedAt ? term.last.exitCode : null, shellEnded: term.phase === 'exited'});
      for (const waiter of [...entry.waiters]) waiter();
    };
    const answered = () => {
      if (term.lastOutputAt < entry.startedAt) return false;
      const data = term.buffer.since(entry.from).data, line = data.indexOf('\n');
      return line >= 0 && /\S/.test(stripTerminalControls(stripTerminalQueries('', data.slice(line + 1)).visibleText));
    };
    (async () => {
      while (!entry.done) {
        await waitFor(term, pace.quietMs);
        if (term.phase !== 'running') return finish();
        if (term.ended !== endedBefore) return finish();
        else if (term.marked) continue;
        else if (Date.now() - entry.startedAt > (term.marksExpected ? pace.marksGraceMs : pace.unmarkedMs) && quiet(term, pace.quietMs) && answered()) return finish();
      }
    })().catch(finish);
    return {id: entry.id};
  };
  /** A shell-mode command's state: its output so far, and whether it finished. `wait` holds until it does, up to that long. */
  const shellRunOf = async (id, runId, wait = 0) => {
    const entry = runs.get(runId);
    if (!entry || terminals.get(id) !== entry.term) return null;
    if (!entry.done && wait) await new Promise(resolve => { const done = () => { clearTimeout(timer); entry.waiters.delete(done); resolve(); }; const timer = setTimeout(done, wait); entry.waiters.add(done); });
    const output = entry.done ? entry.output : cleanTerminalOutput(entry.term.buffer.since(entry.from).data, entry.command) ;
    return {id: entry.id, command: entry.command, done: entry.done, exitCode: entry.exitCode, output, startedAt: entry.startedAt, endedAt: entry.endedAt ?? null};
  };
  const searchTerminal = (term, options) => searchTerminalBuffer(term?.buffer?.text ?? '', options);
  return {wake, step, closeTerminal, waitFor, resizeTerminal, startTerminal, writeTerminal, subscribeTerminal, searchTerminal, folderOf, followFolder, chips, refreshFolder, saveHistory, stopSaving, dropHistory, shellRun, shellRunOf};
}
