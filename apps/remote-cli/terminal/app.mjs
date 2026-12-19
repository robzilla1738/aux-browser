// The terminal client: one Aux chat in the terminal, live with the same chat in Aux and on the phone.
//
// It draws inline, never on the alternate screen: what is finished goes up into the terminal's own scrollback once, and
// only the part still changing (a reply as it streams, steps still running, the spinner, the composer and the status
// line) is redrawn below it. The terminal's own scrolling, selection and search keep working, and no mouse is asked for.
import {askBackground, clip, colorDepth, createTheme, groundFromEnv, textWidth, wrapSpans} from './ansi.mjs';
import {formatAttachmentSize, loadAttachment, parsePastedPaths} from './attachments.mjs';
import {openChat} from './chat.mjs';
import {ACCESS, accessLabel, commandsMatching, discoverCustomCommands, helpNote, mergeRemoteCommands, parseCommand, runCommand} from './commands.mjs';
import {createComposer} from './composer.mjs';
import {createKeyReader} from './keys.mjs';
import {entriesOf, renderEntry, textOf} from './transcript.mjs';
import {describeWaiting} from './waiting.mjs';
import {fitThinkingLevel} from '../../shared/thinking-level.ts';

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const THINKING = {off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra'};
const PROVIDERS = {aux: 'Aux', anthropic: 'Anthropic', 'claude-code': 'Claude', openai: 'OpenAI', 'openai-codex': 'ChatGPT', 'cursor-cli': 'Cursor',
  'cursor-sdk': 'Cursor SDK', 'grok-cli': 'Grok Build', 'opencode-cli': 'OpenCode CLI', 'muse-cli': 'Muse Code', 'droid-cli': 'Factory Droid', 'fx-cli': 'fx',
  'pi-cli': 'Pi', 'kiro-cli': 'Kiro CLI', 'antigravity-cli': 'Antigravity CLI', 'copilot-cli': 'GitHub Copilot CLI', 'gemini-cli': 'Gemini CLI',
  'local-agent-cli': 'Custom agents', google: 'Google', 'github-copilot': 'GitHub Copilot', xai: 'xAI', openrouter: 'OpenRouter', deepseek: 'DeepSeek',
  groq: 'Groq', mistral: 'Mistral', moonshotai: 'Moonshot', zai: 'Z.ai'};
const QUIT_WINDOW_MS = 3000, NOTICE_MS = 4000;
const providerLabel = model => model.providerName ?? PROVIDERS[model.provider] ?? model.provider;
const elapsed = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
};
const home = process.env.HOME ?? '';
const shortFolder = folder => folder && home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder ?? '';

const formatCount = n => {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
};

const formatCost = usd => {
  if (!Number.isFinite(usd) || usd <= 0) return '';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
};

const formatRelativeAge = (timestamp, nowMs) => {
  const ts = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp ?? ''));
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diff = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86_400)}d ago`;
};

/** Formats compact live token / context-window / cost telemetry for `statusLine()`. */
export function formatStatusMeter(usage, telemetry, messages = []) {
  const parts = [];
  const used = Number(usage?.totalUsed ?? usage?.measurement?.tokens ?? usage?.usedTokens ?? usage?.totalTokens ?? usage?.contextTokens ?? 0);
  const max = Number(usage?.contextWindow ?? usage?.maxTokens ?? 0);
  let fallbackTokens = 0;
  let totalCost = Number(usage?.costUsd ?? usage?.totalCostUsd ?? 0);
  if (!used || !totalCost) {
    for (const msg of messages ?? []) {
      const u = msg?.usage;
      if (!u || typeof u !== 'object') continue;
      if (!used) {
        const msgTotal = Number(u.totalTokens ?? ((Number(u.input ?? 0) + Number(u.output ?? 0) + Number(u.cacheRead ?? 0) + Number(u.cacheWrite ?? 0))));
        if (msgTotal > fallbackTokens) fallbackTokens = msgTotal;
      }
      if (!totalCost) {
        const c = typeof u.cost === 'number' ? u.cost : Number(u.cost?.total ?? 0);
        if (Number.isFinite(c) && c > 0) totalCost += c;
      }
    }
  }
  const telTokens = Number(telemetry?.totalTokens ?? telemetry?.tokens ?? telemetry?.outputTokens ?? 0);
  const telCost = Number(telemetry?.costUsd ?? telemetry?.cost ?? 0);
  const effectiveTokens = used || fallbackTokens || telTokens;
  const effectiveCost = totalCost || telCost;

  if (effectiveTokens > 0 && max > 0) {
    const pct = Math.min(100, Math.round((effectiveTokens / max) * 100));
    parts.push(`${formatCount(effectiveTokens)}/${formatCount(max)} (${pct}%)`);
  } else if (effectiveTokens > 0) {
    parts.push(`${formatCount(effectiveTokens)} tok`);
  }
  const tps = Number(telemetry?.tokPerSec ?? telemetry?.tokensPerSec ?? 0);
  if (Number.isFinite(tps) && tps > 0) parts.push(`${Math.round(tps)} tok/s`);
  const costStr = formatCost(effectiveCost);
  if (costStr) parts.push(costStr);
  return parts.join(' · ');
}

/** The terminal's look: its own background when it answers, else COLORFGBG, else dark; 16 colours when that is all. */
export async function detectTheme(input, output, env = process.env) {
  const depth = colorDepth(env, output);
  const background = depth === 'none' ? undefined : await askBackground(input, output).catch(() => undefined);
  return createTheme({depth, ground: groundFromEnv(env) ?? 'dark', background});
}

/** Draws inline: lines to commit to the scrollback, then the live region with the cursor where it belongs. */
export function createScreen(write) {
  let above = 0;
  return {
    draw(commit, live, cursor) {
      let out = '\x1b[?2026h\x1b[?25l';
      if (above) out += `\x1b[${above}A`;
      out += '\r\x1b[J';
      for (const line of commit) out += `${line}\r\n`;
      out += live.join('\r\n');
      const up = live.length - 1 - cursor.row;
      if (up > 0) out += `\x1b[${up}A`;
      out += `\r${cursor.column ? `\x1b[${cursor.column}C` : ''}`;
      above = cursor.row;
      write(`${out}${cursor.hidden ? '' : '\x1b[?25h'}\x1b[?2026l`);
    },
    /** Clears the screen and its scrollback, for a reprint at a new width. */
    reset() {
      write('\x1b[2J\x1b[3J\x1b[H');
      above = 0;
    },
  };
}

/**
 * Runs the client on `transport` for `chatId` until the person leaves. `input`/`output` are a TTY's streams; `theme` from
 * detectTheme. Resolves with the chat it ended on.
 */
export async function runApp({transport, chatId, input, output, theme, now = Date.now}) {
  const screen = createScreen(text => output.write(text));
  const composer = createComposer();
  const answerBox = createComposer();
  const keys = createKeyReader();
  const log = [];
  let pendingNotes = [], reprint = true, chat, available, branch, customCommands = [], scheduled, spinnerTimer, spin = 0, finish;
  const ui = {expanded: false, menu: undefined, picker: undefined, card: undefined, notice: undefined, busy: undefined, quitArmedAt: 0, sending: [], attachments: []};
  let searchTimer, searchSeq = 0;

  // ---- drawing ---------------------------------------------------------------------------------------------------
  const schedule = () => { scheduled ??= setTimeout(() => { scheduled = undefined; draw(); }, 16); };
  const state = () => chat.state;
  const session = () => chat.state.session ?? {};
  const isRunning = () => chat.state.running || session().status === 'running';
  const waiting = () => session().status === 'suspended' ? session().suspension : undefined;
  const width = () => Math.max(20, (output.columns || 80) - 1);
  /** One line of styled spans, cut to the width. */
  const fit = (spans, room = width()) => spans.map(([text, style]) => {
    if (room <= 0 || !text) return '';
    const piece = textWidth(text) <= room ? text : clip(text, room);
    room -= textWidth(piece);
    return theme.paint(piece, style);
  }).join('');
  const height = () => Math.max(10, output.rows || 24);

  function currentEntries() {
    const {messages, live} = state();
    const entries = entriesOf(live ? [...messages, live] : messages, {running: isRunning()});
    if (live && entries.at(-1)?.kind === 'reply') entries.at(-1).settled = false;
    return entries;
  }
  const entryLines = entry => ['', ...renderEntry(entry, {width: width(), theme, expanded: ui.expanded, cwd: session().cwd, live: state().liveTools})];
  const headerLines = () => {
    const title = session().title || 'New chat';
    return wrapSpans([['Aux', 'bold'], [`  ${title}`, '']], width(), theme, {indent: '  ', hang: '  '});
  };
  const logLines = item => item.entry ? entryLines(item.entry) : item.header ? headerLines() : ['', ...item.note(width(), theme)];

  function draw() {
    if (!chat) return;
    const entries = currentEntries();
    const committed = log.filter(item => item.entry);
    // A transcript that no longer starts with what was printed (another page's history, a compaction) is printed again.
    if (committed.some((item, index) => entries[index]?.key !== item.entry.key)) reprint = true;
    let commit = [];
    if (reprint) {
      reprint = false;
      screen.reset();
      const notes = log.filter(item => item.note);
      log.length = 0;
      log.push({header: true});
      for (const entry of entries) { if (!entry.settled) break; log.push({entry}); }
      log.push(...notes);
      commit = log.flatMap(logLines);
    } else {
      for (let at = committed.length; at < entries.length && entries[at].settled; at++) {
        log.push({entry: entries[at]});
        commit.push(...entryLines(entries[at]));
      }
    }
    for (const note of pendingNotes) { log.push({note}); commit.push(...logLines({note})); }
    pendingNotes = [];
    const done = log.filter(item => item.entry).length;
    const moving = entries.slice(done).flatMap(entryLines);
    const {lines: bottom, cursor} = bottomLines();
    const room = height() - 1 - bottom.length;
    const shown = moving.length > room ? [theme.paint('  ⋯', 'dim'), ...moving.slice(moving.length - Math.max(0, room - 1))] : moving;
    const live = [...shown, ...bottom];
    screen.draw(commit, live, {row: shown.length + cursor.row, column: cursor.column, hidden: cursor.hidden});
  }

  /** The working line, the queue, the composer or the card, and the status line or a menu under it. */
  function bottomLines() {
    const lines = [''], w = width();
    const card = waiting();
    if (ui.busy) lines.push(fit([['  ', ''], [SPINNER[spin % SPINNER.length], 'accent'], [` ${ui.busy}`, '']]));
    else if (isRunning() && !card) {
      const started = state().runStartedAt, retry = state().retry;
      const what = state().compacting ? 'Summarizing earlier messages' : retry ? `Retrying (${retry.attempt} of ${retry.maxAttempts})` : 'Working';
      const hint = composer.text.trim() ? (state().followUp === 'steer' ? 'Enter to steer · Tab to queue' : 'Enter to queue · Tab to steer') : 'Ctrl-C to stop';
      lines.push(fit([['  ', ''], [SPINNER[spin % SPINNER.length], 'accent'], [` ${what}`, ''], [started ? ` ${elapsed(now() - started)}` : '', 'dim'], [`  ${hint}`, 'dim']]));
    }
    for (const message of session().queuedMessages ?? []) {
      if (message?.role === 'user') lines.push(fit([[`  Queued  ${textOf(message.content).replace(/\s+/g, ' ')}`, 'dim']]));
    }
    for (const text of ui.sending) lines.push(fit([[`  Sending  ${text.replace(/\s+/g, ' ')}`, 'dim']]));
    const failure = state().gone ? 'This chat was deleted. /new starts another.' : state().error;
    if (failure) lines.push(...wrapSpans([[failure, 'fail']], w, theme, {indent: `  ${theme.paint('✕', 'fail')} `, hang: '    '}));
    if (ui.notice && now() - ui.notice.at < NOTICE_MS) lines.push(...wrapSpans([[ui.notice.text, ui.notice.style]], w, theme, {indent: '  '}));
    if (lines.length > 1) lines.push('');
    let cursor;
    if (card && !ui.picker) cursor = cardLines(card, lines);
    else cursor = composerLines(lines);
    if (ui.picker) lines.push(...pickerLines());
    else if (ui.menu?.items.length) lines.push(...menuLines());
    else lines.push(statusLine());
    return {lines, cursor};
  }

  function composerLines(lines) {
    if (ui.attachments.length) {
      const chips = ui.attachments.map((item, idx) => `${idx + 1}:${item.name} (${formatAttachmentSize(item.sizeBytes)})`).join(' · ');
      lines.push(fit([['  📎 ', 'accent'], [chips, ''], ['  /detach to clear', 'dim']]));
    }
    const {rows, cursorRow, cursorColumn} = composer.layout(width(), 2);
    const top = lines.length;
    if (!composer.text) lines.push(`${theme.paint('›', 'accent')} ${theme.paint(isRunning() ? 'Steer or queue a message' : 'Ask Aux, or / for commands', 'dim')}`);
    else rows.forEach((row, index) => lines.push(`${index === 0 ? theme.paint('›', 'accent') : ' '} ${row}`));
    return {row: top + (composer.text ? cursorRow : 0), column: 2 + (composer.text ? cursorColumn : 0)};
  }

  function cardLines(waitingOn, lines) {
    const card = currentCard(waitingOn), w = width();
    lines.push(...wrapSpans([['● ', 'needs'], [card.title, 'bold']], w, theme, {indent: '', hang: '  '}));
    for (const spans of card.body) lines.push(...wrapSpans(spans, w, theme, {indent: '  ', hard: spans.some(([, style]) => style === 'code')}));
    if (card.body.length) lines.push('');
    const picked = ui.card.progress.picked;
    card.choices.forEach((choice, index) => {
      const selected = index === ui.card.index && !ui.card.writing && !answerBox.text;
      const mark = card.multiple ? (picked.includes(index) ? '✓ ' : '○ ') : '';
      const label = `${index < 9 ? index + 1 : ' '} ${mark}${choice.label}`;
      lines.push(...wrapSpans([[label, selected ? 'accent' : ''], ...choice.about ? [[`  ${choice.about}`, 'dim']] : []], w, theme,
        {indent: `  ${selected ? theme.paint('›', 'accent') : ' '} `, hang: '      '}));
    });
    const field = ui.card.writing ?? card.field;
    let cursor = {row: lines.length - 1, column: 0, hidden: true};
    if (field) {
      if (card.choices.length) lines.push('');
      const shown = field.secret ? '•'.repeat([...answerBox.text].length) : answerBox.text;
      const top = lines.length;
      // The field takes the focus mark once something is typed (or a choice opened it); until then a choice has it.
      const focused = ui.card.writing || !card.choices.length;
      if (!shown) lines.push(`  ${focused ? theme.paint('›', 'accent') : ' '} ${theme.paint(field.placeholder, 'dim')}`);
      else {
        const box = field.secret ? {rows: [shown], cursorRow: 0, cursorColumn: textWidth(shown)} : answerBox.layout(width() - 2, 2);
        box.rows.forEach((row, index) => lines.push(`  ${index === 0 ? theme.paint('›', 'accent') : ' '} ${row}`));
        cursor = {row: top + box.cursorRow, column: 4 + box.cursorColumn};
      }
      if (!shown) cursor = {row: top, column: 4};
    }
    const keysHint = [card.choices.length ? (card.multiple ? 'number to pick · Enter to send' : 'number or Enter to answer') : 'Enter to send',
      ui.card.writing ? 'Esc to go back' : card.cancel ? 'Esc to decline' : ''].filter(Boolean).join(' · ');
    if (ui.card.answering) lines.push('', theme.paint('  Sending…', 'dim'));
    else lines.push('', theme.paint(`  ${keysHint}`, 'dim'));
    return cursor;
  }

  function statusLine() {
    const w = width(), current = session().model ?? {};
    const model = available?.find(each => each.provider === current.provider && each.id === current.modelId);
    const levels = model?.availableThinkingLevels ?? [];
    const name = model?.name ?? current.modelId ?? '';
    const thinking = current.thinkingLevel && (levels.length > 1 || current.thinkingLevel !== 'off') ? ` ${THINKING[current.thinkingLevel] ?? current.thinkingLevel}` : '';
    const meter = formatStatusMeter(state().usage, state().telemetry, state().messages);
    const left = [[name ? `${name}${thinking}` : '', 'dim'], [`${name ? ' · ' : ''}${accessLabel(session().permissionMode)}`, 'dim'],
      ...session().toolState?.plan === true ? [[' · ', 'dim'], ['Plan', 'accent']] : [],
      ...meter ? [[' · ', 'dim'], [meter, 'dim']] : [],
      ...state().connection === 'reconnecting' ? [[' · Reconnecting…', 'dim']] : []];
    const right = [shortFolder(session().cwd), branch].filter(Boolean).join(' · ');
    const room = w - 2 - textWidth(left.map(([text]) => text).join(''));
    if (right && room > textWidth(right) + 2) return fit([['  ', ''], ...left, [' '.repeat(room - textWidth(right)), ''], [right, 'dim']]);
    return fit([['  ', ''], ...left]);
  }

  function menuLines() {
    const {items, index} = ui.menu;
    const start = Math.max(0, Math.min(index - 3, items.length - 8));
    const shown = items.slice(start, start + 8);
    // The descriptions line up in one column, as in the help.
    const column = Math.max(...shown.map(item => textWidth(item.label))) + 2;
    return shown.map((item, at) => {
      const selected = start + at === index;
      return fit([['  ', ''], [selected ? '›' : ' ', 'accent'], [` ${item.label}`, selected ? 'accent' : ''],
        [item.about ? `${' '.repeat(column - textWidth(item.label))}${item.about}` : '', 'dim']]);
    });
  }

  function pickerLines() {
    const picker = ui.picker, lines = [''];
    if (picker.kind === 'access') {
      lines.push(`  ${theme.paint('Access', 'bold')}`);
      const column = Math.max(...ACCESS.map(each => textWidth(each.label))) + 2;
      ACCESS.forEach((each, index) => {
        const selected = index === picker.index, current = session().permissionMode === each.mode;
        lines.push(fit([['  ', ''], [selected ? '›' : ' ', 'accent'], [` ${each.label.padEnd(column)}`, selected ? 'accent' : ''], [`${each.hint}${current ? '  current' : ''}`, 'dim']]));
      });
      const offered = ACCESS[picker.index].mode !== 'read-only';
      if (offered) lines.push(`    ${theme.paint(picker.finalConfirm ? '✓' : '○', picker.finalConfirm ? 'accent' : 'dim')} ${theme.paint('Ask before actions like send, pay, delete, or submit', 'dim')}`);
      lines.push('', theme.paint(`  ↑↓ choose${offered ? ' · Space asks before actions' : ''} · Enter · Esc`, 'dim'));
      return lines;
    }
    if (picker.kind === 'resume') {
      const needle = picker.query.trim().toLowerCase();
      const rows = (picker.sessions ?? []).filter(item =>
        !needle || [item.title, item.id, item.cwd].some(v => String(v ?? '').toLowerCase().includes(needle)));
      picker.index = Math.min(picker.index, Math.max(0, rows.length - 1));
      lines.push(`  ${theme.paint('Resume chat', 'bold')}  ${picker.query ? picker.query : theme.paint('type to filter', 'dim')}`);
      const room = Math.max(5, Math.min(12, height() - 12));
      const start = Math.max(0, Math.min(picker.index - Math.floor(room / 2), Math.max(0, rows.length - room)));
      if (!picker.sessions) lines.push(theme.paint('  Loading chats…', 'dim'));
      else if (!rows.length) lines.push(theme.paint('  No matching chats.', 'dim'));
      for (let i = start; i < Math.min(rows.length, start + room); i++) {
        const item = rows[i];
        const selected = i === picker.index, current = item.id === state().chatId;
        const age = formatRelativeAge(item.updatedAt ?? item.createdAt, now());
        const meta = [item.status && item.status !== 'idle' ? item.status : '', age, shortFolder(item.cwd), current ? 'current' : ''].filter(Boolean).join(' · ');
        lines.push(fit([['  ', ''], [selected ? '›' : ' ', 'accent'], [` ${item.title || 'Untitled chat'}`, selected ? 'accent' : ''], [meta ? `  ${meta}` : '', 'dim']]));
      }
      lines.push('', theme.paint('  ↑↓ choose · Enter switch · Esc', 'dim'));
      return lines;
    }
    const rows = modelRows(picker.query);
    picker.index = Math.min(picker.index, Math.max(0, rows.filter(row => row.model).length - 1));
    lines.push(`  ${theme.paint('Model', 'bold')}  ${picker.query ? picker.query : theme.paint('type to filter', 'dim')}`);
    const selectable = rows.filter(row => row.model), chosen = selectable[picker.index];
    const at = rows.indexOf(chosen), room = Math.max(5, Math.min(14, height() - 12));
    const start = Math.max(0, Math.min(at - Math.floor(room / 2), rows.length - room));
    if (!selectable.length) lines.push(theme.paint(available ? '  No model matches.' : '  Loading models…', 'dim'));
    for (const row of rows.slice(start, start + room)) {
      if (!row.model) { lines.push(theme.paint(`  ${row.title}`, 'dim')); continue; }
      const selected = row === chosen, current = session().model?.provider === row.model.provider && session().model?.modelId === row.model.id;
      const levels = row.model.availableThinkingLevels ?? [];
      const level = levels.length > 1 ? `  ${THINKING[levelOf(row.model)] ?? levelOf(row.model)}` : '';
      lines.push(fit([['  ', ''], [selected ? '›' : ' ', 'accent'], [` ${row.model.name}`, selected ? 'accent' : ''], [`${selected ? level : ''}${current ? '  current' : ''}`, 'dim']]));
    }
    lines.push('', theme.paint('  ↑↓ choose · ←→ thinking · Enter · Esc', 'dim'));
    return lines;
  }

  // ---- the model picker ------------------------------------------------------------------------------------------
  function modelRows(query) {
    const needle = query.trim().toLowerCase(), current = session().model ?? {};
    const isCurrent = model => model.provider === current.provider && model.id === current.modelId;
    const models = (available ?? []).filter(model => (model.provenance?.source !== 'provider-list' || isCurrent(model))
      && [model.name, model.id, providerLabel(model)].some(label => label.toLowerCase().includes(needle)));
    const providers = [...new Set(models.map(model => model.provider))]
      .sort((a, b) => providerLabel(models.find(model => model.provider === a)).localeCompare(providerLabel(models.find(model => model.provider === b)), undefined, {sensitivity: 'base'}));
    return providers.flatMap(provider => {
      const own = models.filter(model => model.provider === provider);
      return [{title: providerLabel(own[0])}, ...own.map(model => ({model}))];
    });
  }
  const levelOf = model => ui.picker?.levels.get(`${model.provider}:${model.id}`)
    ?? fitThinkingLevel(model.availableThinkingLevels ?? [], session().model?.thinkingLevel);
  async function loadModels() {
    try { available = await transport.query('models.listAvailable', {}); } catch { available ??= []; }
    schedule();
  }

  // ---- the card --------------------------------------------------------------------------------------------------
  function currentCard(waitingOn) {
    const id = waitingOn.suspensionId ?? waitingOn.id ?? waitingOn.toolCallId;
    if (ui.card?.id !== id) {
      ui.card = {id, index: 0, progress: {step: 0, answers: [], picked: []}, writing: undefined, answering: false};
      answerBox.clear();
    }
    return describeWaiting(waitingOn, ui.card.progress);
  }
  async function settle(waitingOn, outcome) {
    if (!outcome) return;
    if (outcome.next) {
      ui.card.progress = outcome.next;
      ui.card.index = 0;
      answerBox.clear();
      return schedule();
    }
    ui.card.answering = true;
    schedule();
    try { await chat.answer(waitingOn, outcome.answer); }
    catch (error) { notify(error.message, 'fail'); }
    finally { if (ui.card) ui.card.answering = false; schedule(); }
  }
  function cardKey(event, waitingOn) {
    const card = currentCard(waitingOn);
    if (ui.card.answering) return;
    const field = ui.card.writing ?? card.field;
    if (event.name === 'escape') {
      if (ui.card.writing) { ui.card.writing = undefined; answerBox.clear(); return; }
      if (card.cancel) void settle(waitingOn, {answer: card.cancel});
      return;
    }
    if (event.name === 'enter' && !event.meta) {
      if (field && answerBox.text) {
        const typed = answerBox.text;
        const outcome = ui.card.writing ? {answer: ui.card.writing.send(typed.trim())} : field.send(typed);
        if (outcome) { answerBox.clear(); ui.card.writing = undefined; void settle(waitingOn, outcome); }
        return;
      }
      if (card.multiple && ui.card.progress.picked.length) return void settle(waitingOn, card.finishPicked(ui.card.progress.picked));
      return choose(card, ui.card.index, waitingOn);
    }
    const digit = event.name === 'text' && !answerBox.text && /^[1-9]$/.test(event.text) ? Number(event.text) - 1 : -1;
    if (digit >= 0 && digit < card.choices.length) {
      if (card.multiple) {
        const picked = ui.card.progress.picked;
        ui.card.progress.picked = picked.includes(digit) ? picked.filter(each => each !== digit) : [...picked, digit];
        ui.card.index = digit;
        return;
      }
      return choose(card, digit, waitingOn);
    }
    if (!answerBox.text && (event.name === 'up' || event.name === 'down') && card.choices.length) {
      ui.card.index = (ui.card.index + (event.name === 'up' ? -1 : 1) + card.choices.length) % card.choices.length;
      return;
    }
    if (field) answerBox.key(event);
  }
  function choose(card, index, waitingOn) {
    const choice = card.choices[index];
    if (!choice) return;
    if (choice.write) { ui.card.writing = choice.write; ui.card.index = index; answerBox.clear(); return; }
    if (choice.pick) return void settle(waitingOn, choice.pick());
    void settle(waitingOn, {answer: choice.answer});
  }

  // ---- what the person does --------------------------------------------------------------------------------------
  function notify(text, style = 'dim') { ui.notice = {text, style, at: now()}; schedule(); setTimeout(schedule, NOTICE_MS + 10); }
  const note = render => { pendingNotes.push(render); schedule(); };

  async function command(parsed) {
    try {
      await runCommand(parsed, {transport, chat, ui: {
        note, busy: label => { ui.busy = label; startSpinner(); schedule(); },
        pickModel: query => openModelPicker(query), pickAccess: () => openAccessPicker(),
        pickResume: query => openResumePicker(query),
        attach: filePath => attachFile(filePath),
        detach: arg => detachFiles(arg),
        sendExpanded: (prompt, label) => sendPromptText(prompt, false, label),
        togglePlan, toggleDetails: () => { ui.expanded = !ui.expanded; reprint = true; },
        clear: () => { reprint = true; }, help: () => note((w, t) => helpNote(w, t, customCommands)), exit: () => leave(), switchTo: id => switchTo(id),
      }});
    } catch (error) {
      notify(error.message, 'fail');
    } finally {
      ui.busy = undefined;
      void refreshBranch();
      schedule();
    }
  }

  function attachFile(filePath) {
    const item = loadAttachment(filePath, session().cwd || process.cwd());
    ui.attachments = [...ui.attachments, item];
    notify(`Attached ${item.name} (${formatAttachmentSize(item.sizeBytes)}).`);
  }

  function detachFiles(arg) {
    if (!ui.attachments.length) return notify('No attachments to clear.');
    const index = arg ? Number(arg) - 1 : -1;
    if (arg && Number.isInteger(index) && index >= 0 && index < ui.attachments.length) {
      const [removed] = ui.attachments.splice(index, 1);
      notify(`Removed ${removed.name}.`);
      return;
    }
    const count = ui.attachments.length;
    ui.attachments = [];
    notify(`Cleared ${count} attachment${count === 1 ? '' : 's'}.`);
  }

  async function sendPromptText(raw, other, label) {
    const text = raw.trim();
    const attachments = ui.attachments.slice();
    if (!text && !attachments.length) return;
    ui.attachments = [];
    const shown = label || text || `(${attachments.length} attachment${attachments.length === 1 ? '' : 's'})`;
    ui.sending.push(shown);
    schedule();
    try {
      const how = await chat.send(raw, {other, attachments});
      if (how === 'queued') notify('Queued. It goes when Aux finishes.');
      if (how === 'steered') notify('Sent. Aux reads it at its next step.');
    } catch (error) {
      if (!label) composer.set(raw);
      ui.attachments = attachments;
      notify(error.message, 'fail');
    } finally {
      const at = ui.sending.indexOf(shown);
      if (at >= 0) ui.sending.splice(at, 1);
      schedule();
    }
  }

  async function send(other) {
    const raw = composer.text, text = raw.trim();
    if (!text && !ui.attachments.length) return;
    const parsed = text ? parseCommand(text, customCommands) : undefined;
    if (raw.trim()) composer.remember(raw);
    composer.clear();
    ui.menu = undefined;
    if (parsed) return command(parsed);
    if (text.startsWith('/') && !text.includes(' ') && !text.slice(1).includes('/')) return notify(`${text} isn’t a command. /help lists them.`, 'fail');
    return sendPromptText(raw, other);
  }

  async function togglePlan() {
    const on = session().toolState?.plan !== true;
    try {
      await chat.setPlan(on);
      notify(on ? 'Plan mode: Aux plans first and builds after you approve.' : 'Plan mode is off.');
    } catch (error) { notify(error.message, 'fail'); }
  }
  function openModelPicker(query = '') {
    ui.picker = {kind: 'model', query, index: 0, levels: new Map()};
    const current = session().model ?? {};
    const rows = modelRows(query).filter(row => row.model);
    const at = rows.findIndex(row => row.model.provider === current.provider && row.model.id === current.modelId);
    if (at >= 0) ui.picker.index = at;
    if (!available) void loadModels();
    schedule();
  }
  function openAccessPicker() {
    ui.picker = {kind: 'access', index: Math.max(0, ACCESS.findIndex(each => each.mode === session().permissionMode)), finalConfirm: session().runtimeConfig?.finalConfirm === true};
    schedule();
  }
  function openResumePicker(query = '') {
    const picker = {kind: 'resume', query, index: 0, sessions: null};
    ui.picker = picker;
    schedule();
    void transport.query('sessions.list', {limit: 40}).then(res => {
      if (ui.picker !== picker) return;
      const list = Array.isArray(res) ? res : (res?.sessions ?? res?.items ?? []);
      picker.sessions = list
        .filter(item => item && item.id && !item.archivedAt)
        .sort((a, b) => (Number(b.updatedAt ?? 0) || Date.parse(String(b.updatedAt ?? 0)) || 0) - (Number(a.updatedAt ?? 0) || Date.parse(String(a.updatedAt ?? 0)) || 0));
      schedule();
    }).catch(error => {
      if (ui.picker !== picker) return;
      picker.sessions = [];
      notify(error.message, 'fail');
    });
  }
  async function pickerKey(event) {
    const picker = ui.picker;
    if (event.name === 'escape') { ui.picker = undefined; return; }
    if (picker.kind === 'access') {
      if (event.name === 'up' || event.name === 'down') picker.index = (picker.index + (event.name === 'up' ? -1 : 1) + ACCESS.length) % ACCESS.length;
      else if (event.name === 'text' && event.text === ' ') picker.finalConfirm = !picker.finalConfirm;
      else if (event.name === 'text' && /^[1-3]$/.test(event.text)) picker.index = Number(event.text) - 1;
      else if (event.name === 'enter') {
        ui.picker = undefined;
        try { await chat.setAccess(ACCESS[picker.index].mode, picker.finalConfirm); }
        catch (error) { notify(error.message, 'fail'); }
      }
      return;
    }
    if (picker.kind === 'resume') {
      const needle = picker.query.trim().toLowerCase();
      const rows = (picker.sessions ?? []).filter(item =>
        !needle || [item.title, item.id, item.cwd].some(v => String(v ?? '').toLowerCase().includes(needle)));
      const chosen = rows[picker.index];
      if (event.name === 'up' || event.name === 'down') picker.index = rows.length ? (picker.index + (event.name === 'up' ? -1 : 1) + rows.length) % rows.length : 0;
      else if (event.name === 'enter' && chosen) {
        ui.picker = undefined;
        if (chosen.id !== state().chatId) await switchTo(chosen.id);
      } else if (event.name === 'backspace') { picker.query = picker.query.slice(0, -1); picker.index = 0; }
      else if (event.name === 'text' || event.name === 'paste') { picker.query += event.text.replace(/\s+/g, ' '); picker.index = 0; }
      return;
    }
    const rows = modelRows(picker.query).filter(row => row.model), chosen = rows[picker.index]?.model;
    if (event.name === 'up' || event.name === 'down') picker.index = rows.length ? (picker.index + (event.name === 'up' ? -1 : 1) + rows.length) % rows.length : 0;
    else if ((event.name === 'left' || event.name === 'right') && chosen) {
      const levels = chosen.availableThinkingLevels ?? [];
      if (levels.length > 1) {
        const at = levels.indexOf(levelOf(chosen));
        picker.levels.set(`${chosen.provider}:${chosen.id}`, levels[Math.max(0, Math.min(levels.length - 1, at + (event.name === 'left' ? -1 : 1)))]);
      }
    } else if (event.name === 'enter' && chosen) {
      const thinkingLevel = levelOf(chosen), current = session().model ?? {};
      ui.picker = undefined;
      try {
        await chat.setModel({provider: chosen.provider, modelId: chosen.id, thinkingLevel, fastMode: chosen.supportsFastMode === true && current.fastMode === true});
      } catch (error) { notify(error.message, 'fail'); }
    } else if (event.name === 'backspace') { picker.query = picker.query.slice(0, -1); picker.index = 0; }
    else if (event.name === 'text' || event.name === 'paste') { picker.query += event.text.replace(/\s+/g, ' '); picker.index = 0; }
  }

  /** The menu under the composer: commands after a leading /, files after @. */
  function updateMenu() {
    const token = composer.token();
    if (!token) { ui.menu = undefined; return; }
    if (token.kind === 'command') {
      const items = commandsMatching(token.query, customCommands).map(each => ({label: `/${each.name}${each.args ? ` ${each.args}` : ''}`, about: each.about, command: each}));
      ui.menu = {token, items, index: Math.min(ui.menu?.index ?? 0, Math.max(0, items.length - 1))};
      return;
    }
    clearTimeout(searchTimer);
    const seq = ++searchSeq;
    searchTimer = setTimeout(async () => {
      try {
        const {files} = await transport.query('code.searchFiles', {sessionId: state().chatId, query: token.query, limit: 8});
        if (seq !== searchSeq) return;
        ui.menu = {token, items: files.map(file => ({label: `@${file.path}`, insert: `@${file.path} `})), index: 0};
      } catch {
        if (seq === searchSeq) ui.menu = undefined;
      }
      schedule();
    }, 60);
  }
  function acceptMenu(run) {
    const {token, items, index} = ui.menu, item = items[index];
    ui.menu = undefined;
    if (!item) return;
    if (item.command) {
      const optionalArgs = !item.command.args || item.command.args.startsWith('[');
      if (run && (!item.command.args || (optionalArgs && token.query.toLowerCase() === item.command.name))) {
        composer.set(`/${item.command.name}`);
        return void send(false);
      }
      composer.replace(token.start, token.end, `/${item.command.name} `);
      return;
    }
    composer.replace(token.start, token.end, item.insert);
  }

  function composerKey(event) {
    if (ui.menu?.items.length) {
      if (event.name === 'up' || event.name === 'down') {
        ui.menu.index = (ui.menu.index + (event.name === 'up' ? -1 : 1) + ui.menu.items.length) % ui.menu.items.length;
        return;
      }
      if (event.name === 'tab' && !event.shift) return acceptMenu(false);
      if (event.name === 'enter' && !event.meta) return acceptMenu(true);
      if (event.name === 'escape') { ui.menu = undefined; return; }
    }
    if (event.name === 'tab' && event.shift) return void togglePlan();
    if (event.name === 't' && event.ctrl) return openModelPicker();
    if (event.name === 'g' && event.ctrl) return openAccessPicker();
    if (event.name === 'enter' && !event.meta) {
      const before = composer.text.slice(0, composer.cursor);
      if (before.endsWith('\\')) { composer.replace(composer.cursor - 1, composer.cursor, '\n'); return; }
      return void send(false);
    }
    if (event.name === 'tab' && composer.text.trim()) return void send(true);
    if (event.name === 'paste') {
      const pastedFiles = parsePastedPaths(event.text, session().cwd || process.cwd());
      if (pastedFiles.length) {
        try {
          for (const file of pastedFiles) attachFile(file);
        } catch (error) {
          notify(error.message, 'fail');
        }
        return;
      }
    }
    if (event.name === 'text' && event.text === '?' && !composer.text) return note((w, t) => helpNote(w, t, customCommands));
    if (composer.key(event)) updateMenu();
  }

  function onKey(event) {
    if (event.name === 'c' && event.ctrl) return interrupt();
    if (event.name !== 'c') ui.quitArmedAt = 0;
    if (event.name === 'd' && event.ctrl && !composer.text && !ui.picker) return leave();
    if (event.name === 'l' && event.ctrl) { reprint = true; return; }
    if (event.name === 'o' && event.ctrl) { ui.expanded = !ui.expanded; reprint = true; return; }
    if (ui.notice?.style !== 'fail') ui.notice = undefined;
    if (ui.picker) return void pickerKey(event).finally(schedule);
    const waitingOn = waiting();
    if (waitingOn) return cardKey(event, waitingOn);
    composerKey(event);
  }

  function interrupt() {
    const armed = now() - ui.quitArmedAt < QUIT_WINDOW_MS;
    if (armed) return leave();
    if (ui.picker || ui.menu || ui.card?.writing) {
      ui.picker = undefined;
      ui.menu = undefined;
      if (ui.card) ui.card.writing = undefined;
      return;
    }
    if (isRunning() || waiting()) {
      ui.quitArmedAt = now();
      chat.interrupt().catch(error => notify(error.message, 'fail'));
      return notify('Stopping. Ctrl-C again to leave.');
    }
    if (composer.text) { composer.clear(); ui.menu = undefined; return; }
    ui.quitArmedAt = now();
    notify('Ctrl-C again to leave. The chat stays in Aux.');
  }

  // ---- the chat --------------------------------------------------------------------------------------------------
  async function refreshCustomCommands() {
    const local = discoverCustomCommands(session().cwd || process.cwd());
    customCommands = local;
    try {
      const res = await transport.query('projects.listAgentFiles', {projectId: session().projectId ?? null});
      const remoteRows = Array.isArray(res?.commands) ? res.commands : [];
      customCommands = mergeRemoteCommands(local, remoteRows);
    } catch {
      // Optional on older daemons or minimal fakes.
    }
    schedule();
  }
  async function refreshBranch() {
    try { branch = (await transport.query('code.status', {sessionId: state().chatId}))?.branch || undefined; }
    catch { branch = undefined; }
    schedule();
  }
  function startSpinner() {
    if (spinnerTimer) return;
    spinnerTimer = setInterval(() => {
      if (!ui.busy && !(chat && isRunning())) { clearInterval(spinnerTimer); spinnerTimer = undefined; return; }
      spin++;
      draw();
    }, 80);
  }
  let wasRunning = false;
  async function switchTo(id) {
    chat?.close();
    ui.card = undefined;
    ui.picker = undefined;
    ui.menu = undefined;
    log.length = 0;
    pendingNotes = [];
    reprint = true;
    chat = openChat(transport, id, {onChange: () => {
      const running = isRunning();
      if (running) startSpinner();
      if (wasRunning && !running) void refreshBranch();
      wasRunning = running;
      schedule();
    }, now});
    await chat.start();
    // ↑ recalls this chat's own earlier messages first.
    for (const entry of entriesOf(chat.state.messages)) if (entry.kind === 'user') composer.remember(entry.text);
    void refreshBranch();
    void refreshCustomCommands();
    schedule();
  }

  // ---- the terminal ----------------------------------------------------------------------------------------------
  let escapeTimer;
  const onData = chunk => {
    clearTimeout(escapeTimer);
    for (const event of keys.feed(chunk.toString('utf8'))) onKey(event);
    // A lone Escape is a key of its own once nothing follows it.
    escapeTimer = setTimeout(() => { for (const event of keys.flush()) onKey(event); schedule(); }, 40);
    schedule();
  };
  let resizeTimer;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { reprint = true; schedule(); }, 50); };
  function leave() {
    if (!finish) return;
    const done = finish;
    finish = undefined;
    clearTimeout(scheduled);
    clearInterval(spinnerTimer);
    input.off('data', onData);
    output.off('resize', onResize);
    // The finished transcript stays; the composer and status line go.
    screen.draw([], [''], {row: 0, column: 0});
    output.write('\x1b[?2004l');
    const id = state().chatId;
    output.write(`${theme.paint(`  The chat stays in Aux: aux://chat/${id}`, 'dim')}\r\n`);
    chat.close();
    done(id);
  }

  output.write('\x1b[?2004h');
  input.on('data', onData);
  output.on('resize', onResize);
  void loadModels();
  const ended = new Promise(resolve => { finish = resolve; });
  await switchTo(chatId);
  return ended;
}
