// For the terminal client's tests and review captures: a fake daemon that answers as Aux's does (one chat, its stream and
// the event bus), and a small terminal emulator for the escapes the client writes, so a run can be read back as the
// screen a person would see.
import {EventEmitter} from 'node:events';
import {graphemeWidth, splitGraphemes} from './ansi.mjs';

/** A fake daemon for one chat. `calls` records every procedure; `commands` every chat command; `emit`/`update` drive it. */
export function fakeDaemon({session, rows = [], models = [], settings = {}, status = {repo: true, branch: 'main'}, answers = {}} = {}) {
  const calls = [], commands = [], streams = new Set();
  let current = {status: 'idle', permissionMode: 'guard', toolState: {}, ...session};
  let transcript = rows.map((msg, index) => ({id: `r${index}`, msg}));
  const sendTo = (kind, frame) => { for (const stream of streams) if (stream.kind === kind && stream.open) stream.handlers.onMessage?.(frame); };
  let seq = 0;
  const daemon = {
    calls, commands,
    get session() { return current; },
    /** A chat event, as the run sends it. */
    emit(event) {
      if (event.type === 'message_end') transcript = [...transcript, {id: `r${transcript.length}`, msg: event.message}];
      if (event.type === 'agent_start') current = {...current, status: 'running'};
      if (event.type === 'agent_end') current = {...current, status: 'idle'};
      sendTo('chat', {op: 'event', runId: 'run-1', seq: ++seq, event});
    },
    /** The chat's record changed (as session:updated says it). */
    update(patch) {
      current = {...current, ...patch};
      sendTo('bus', {op: 'event', name: 'session:updated', data: {sessionId: current.id, session: current}});
    },
    closeChat(code) { for (const stream of streams) if (stream.kind === 'chat') { stream.open = false; stream.handlers.onClose?.(code); } },
    transport: {
      where: 'fake',
      async query(path, input) { calls.push([path, input]); return answer(path, input); },
      async mutate(path, input) { calls.push([path, input]); return answer(path, input); },
      socket(path, handlers) {
        const kind = path.startsWith('/agents/chat/') ? 'chat' : 'bus';
        const stream = {kind, path, handlers, open: true, sent: [],
          send(frame) {
            stream.sent.push(frame);
            if (frame.op !== 'command') return;
            commands.push(frame.command);
            queueMicrotask(() => {
              handlers.onMessage?.({op: 'ack', commandId: frame.commandId});
              if (frame.command.type === 'prompt') {
                daemon.emit({type: 'message_start', message: frame.command.message});
                daemon.emit({type: 'message_end', message: frame.command.message});
                daemon.emit({type: 'agent_start'});
              }
            });
          },
          close() { stream.open = false; streams.delete(stream); }};
        streams.add(stream);
        queueMicrotask(() => {
          handlers.onOpen?.();
          if (kind === 'bus') return handlers.onMessage?.({op: 'ready'});
          handlers.onMessage?.({op: 'ready', running: current.status === 'running'});
          handlers.onMessage?.({op: 'snapshot', rows: transcript, truncated: false, checkpoint: {runId: 'run-1', seq, live: null, cliAgents: {}}});
        });
        return stream;
      },
      close() {},
    },
  };
  function answer(path, input) {
    if (path in answers) return typeof answers[path] === 'function' ? answers[path](input, daemon) : answers[path];
    switch (path) {
      case 'sessions.get': return current;
      case 'sessions.transcriptPage': return {generation: 'g1', rows: transcript, runs: []};
      case 'settings.getAll': return settings;
      case 'models.listAvailable': return models;
      case 'code.status': return status;
      case 'sessions.update': current = {...current, ...input, runtimeConfig: {...current.runtimeConfig, ...input.runtimeConfig}}; return current;
      case 'sessions.interrupt': current = {...current, status: 'interrupted'}; return current;
      case 'sessions.resolveSuspension': case 'sessions.rejectSuspension': current = {...current, status: 'running', suspension: undefined}; return current;
      case 'models.providerCliSetPlan': return {plan: input.on};
      default: throw Object.assign(new Error(`The fake daemon has no ${path}.`), {code: 'NOT_FOUND'});
    }
  }
  return daemon;
}

/** A stdin as a TTY in raw mode: `type(text)` sends keys. */
export function fakeInput() {
  const input = new EventEmitter();
  Object.assign(input, {isTTY: true, isRaw: false, setRawMode(on) { input.isRaw = on; return input; }, resume() {}, pause() {},
    type(text) { input.emit('data', Buffer.from(text)); }});
  return input;
}

const NAMED = {
  dark: ['#1c1c1e', '#f29086', '#7fcf9a', '#e5c07b', '#6d8fd0', '#c678dd', '#56b6c2', '#d0d0d0', '#5c6370', '#ff8f85', '#8fe0aa', '#f0d090', '#8fb0ec', '#d79ce8', '#79d3dd', '#ffffff'],
  light: ['#000000', '#b42318', '#1d7a3e', '#8a6100', '#2c5fbf', '#8a3fa8', '#0f7c8a', '#d0d0d0', '#686d76', '#c4321f', '#23894a', '#9a6e00', '#3a6ed0', '#9a4fbb', '#178a99', '#ffffff'],
};
const cubeColor = n => {
  if (n < 16) return undefined;
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `#${v.toString(16).padStart(2, '0').repeat(3)}`; }
  const steps = [0, 95, 135, 175, 215, 255], i = n - 16;
  return `#${[Math.floor(i / 36), Math.floor(i / 6) % 6, i % 6].map(c => steps[c].toString(16).padStart(2, '0')).join('')}`;
};

/** A terminal `columns` wide and `rows` tall that keeps its scrollback, for the escapes the client writes. */
export function virtualTerminal({columns = 80, rows = 24} = {}) {
  const output = new EventEmitter();
  const lines = [[]];
  let top = 0, row = 0, column = 0, pendingWrap = false, style = {};
  const line = at => { while (lines.length <= at) lines.push([]); return lines[at]; };
  const newline = () => {
    row++;
    if (row - top >= rows) top = row - rows + 1;
    line(row);
  };
  const sgr = params => {
    const values = params === '' ? [0] : params.split(';').map(Number);
    for (let at = 0; at < values.length; at++) {
      const value = values[at];
      if (value === 0) style = {};
      else if (value === 1) style = {...style, bold: true};
      else if (value === 2) style = {...style, faint: true};
      else if (value === 3) style = {...style, italic: true};
      else if (value === 4) style = {...style, underline: true};
      else if (value === 7) style = {...style, inverse: true};
      else if (value === 9) style = {...style, strike: true};
      else if (value === 22) style = {...style, bold: false, faint: false};
      else if (value === 23) style = {...style, italic: false};
      else if (value === 24) style = {...style, underline: false};
      else if (value === 27) style = {...style, inverse: false};
      else if (value === 29) style = {...style, strike: false};
      else if (value >= 30 && value <= 37) style = {...style, fg: {named: value - 30}};
      else if (value >= 90 && value <= 97) style = {...style, fg: {named: value - 82}};
      else if (value === 39) style = {...style, fg: undefined};
      else if (value >= 40 && value <= 47) style = {...style, bg: {named: value - 40}};
      else if (value >= 100 && value <= 107) style = {...style, bg: {named: value - 92}};
      else if (value === 49) style = {...style, bg: undefined};
      else if (value === 38 || value === 48) {
        const key = value === 38 ? 'fg' : 'bg';
        if (values[at + 1] === 2) { style = {...style, [key]: {rgb: `#${values.slice(at + 2, at + 5).map(c => c.toString(16).padStart(2, '0')).join('')}`}}; at += 4; }
        else if (values[at + 1] === 5) { const n = values[at + 2]; style = {...style, [key]: n < 16 ? {named: n} : {rgb: cubeColor(n)}}; at += 2; }
      }
    }
  };
  const put = grapheme => {
    const width = graphemeWidth(grapheme);
    if (width === 0) return;
    if (pendingWrap || column + width > columns) { newline(); column = 0; pendingWrap = false; }
    const cells = line(row);
    while (cells.length < column) cells.push({text: ' ', style: {}});
    cells[column] = {text: grapheme, style};
    if (width === 2) cells[column + 1] = {text: '', style};
    column += width;
    if (column >= columns) { column = columns - 1; pendingWrap = true; }
  };
  Object.assign(output, {
    columns, rows, isTTY: true,
    write(data) {
      const text = String(data);
      for (let at = 0; at < text.length;) {
        const rest = text.slice(at);
        const csi = /^\x1b\[([?]?)([\d;]*)([ -/]*)([@-~])/.exec(rest);
        if (csi) {
          at += csi[0].length;
          const [, , params, , final] = csi, n = Number(params) || 1;
          if (final === 'm') sgr(params);
          else if (final === 'A') { row = Math.max(top, row - n); pendingWrap = false; }
          else if (final === 'B') { row = Math.min(top + rows - 1, row + n); line(row); }
          else if (final === 'C') column = Math.min(columns - 1, column + n);
          else if (final === 'J') {
            if (params === '2' || params === '3') {
              if (params === '3') { lines.splice(0, top); row -= top; top = 0; }
              for (let at2 = top; at2 < lines.length; at2++) lines[at2] = [];
            } else {
              line(row).length = Math.min(line(row).length, column);
              lines.length = row + 1;
            }
          } else if (final === 'H') { row = top; column = 0; pendingWrap = false; }
          continue;
        }
        const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest);
        if (osc) { at += osc[0].length; continue; }
        const char = text[at];
        if (char === '\r') { column = 0; pendingWrap = false; at++; continue; }
        if (char === '\n') { newline(); pendingWrap = false; at++; continue; }
        if (char === '\x1b') { at++; continue; }
        const [grapheme] = splitGraphemes(rest);
        put(grapheme);
        at += grapheme.length;
      }
      return true;
    },
    resize(newColumns, newRows) { output.columns = columns = newColumns; output.rows = rows = newRows; output.emit('resize'); },
    /** Every line written, scrollback and screen, as plain text. */
    text() { return lines.map(cells => cells.map(cell => cell.text).join('').replace(/\s+$/, '')).join('\n').replace(/\n+$/, ''); },
    /** The screen, as styled cells. */
    screen() { return lines.slice(top, top + rows); },
    /** The whole buffer as HTML, coloured as a terminal with the `ground` scheme draws it. */
    html({ground = 'dark', background, foreground, font = 'SF Mono, Menlo, monospace', title = ''} = {}) {
      const palette = NAMED[ground], bg = background ?? (ground === 'dark' ? '#1c1c1e' : '#ffffff'), fg = foreground ?? (ground === 'dark' ? '#e6e6e8' : '#1c1c1e');
      const colour = value => value?.rgb ?? (value?.named !== undefined ? palette[value.named] : undefined);
      const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      const body = lines.map(cells => cells.map(cell => {
        const s = cell.style ?? {};
        let fore = colour(s.fg) ?? fg, back = colour(s.bg);
        if (s.inverse) [fore, back] = [back ?? bg, fore];
        const css = [`color:${fore}`, back ? `background:${back}` : '', s.bold ? 'font-weight:600' : '', s.faint ? 'opacity:.6' : '', s.italic ? 'font-style:italic' : '',
          s.underline || s.strike ? `text-decoration:${[s.underline ? 'underline' : '', s.strike ? 'line-through' : ''].join(' ')}` : ''].filter(Boolean).join(';');
        return cell.text ? `<span style="${css}">${escape(cell.text)}</span>` : '';
      }).join('')).join('\n');
      return `<!doctype html><meta charset="utf-8"><title>${escape(title)}</title><style>html,body{margin:0;background:${bg}}pre{margin:0;padding:18px 20px;font:13px/1.45 ${font};color:${fg};white-space:pre;width:${columns}ch}</style><pre>${body}</pre>`;
    },
  });
  return output;
}

/** Waits for the client to settle: queued microtasks, its 16 ms frame and any timers due in `ms`. */
export const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
