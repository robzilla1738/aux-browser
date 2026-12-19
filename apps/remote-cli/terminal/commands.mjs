// The composer's slash commands: built-in git/chat controls,
// `/resume`, `/moa`, `/swarm`, `/goal`, `/attach`, `/detach`, plus auto-discovered user/project
// custom slash commands from `.aux`/`.claude`/`.agents`/`.opencode/commands` and the daemon.
import {randomUUID} from 'node:crypto';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {wrapSpans} from './ansi.mjs';
import {counts, hunks, lineDiff, renderDiff} from './diff.mjs';

// `about` is the menu's one line; /help adds `more`.
export const COMMANDS = [
  {name: 'changes', args: '[file]', about: 'What this chat changed, or one file’s diff'},
  {name: 'commit', args: '[message]', about: 'Commit every change', more: 'Aux writes the message when you leave it out'},
  {name: 'push', about: 'Push this branch'},
  {name: 'pr', args: '[title]', about: 'Commit, push, and open a pull request'},
  {name: 'resume', args: '[query]', about: 'Switch to another recent Aux chat'},
  {name: 'moa', args: '<prompt>', about: 'Run Mixture-of-Agents multi-model synthesis'},
  {name: 'swarm', args: '[status|start|post|stop]', about: 'Inspect, start, post to, or stop a Swarm'},
  {name: 'goal', args: '[set|pause|resume|clear|status]', about: 'Set, pause, resume, clear, or inspect this chat’s Goal'},
  {name: 'attach', args: '<path>', about: 'Attach a local image or file to the next message'},
  {name: 'detach', args: '[n]', about: 'Clear attached images/files (or remove one by number)'},
  {name: 'open', about: 'Show this chat in Aux'},
  {name: 'model', args: '[name]', about: 'Choose the model (Ctrl-T)'},
  {name: 'access', args: '[read-only|auto|full]', about: 'Choose what Aux may do (Ctrl-G)'},
  {name: 'plan', about: 'Plan first, build after you approve (⇧Tab)'},
  {name: 'stop', about: 'Stop the turn (Ctrl-C)'},
  {name: 'new', args: '[message]', about: 'Start a new chat in this folder'},
  {name: 'details', about: 'Show or fold every step (Ctrl-O)'},
  {name: 'clear', about: 'Clear the screen (Ctrl-L)'},
  {name: 'help', about: 'Keys and commands'},
  {name: 'exit', about: 'Leave; the chat stays in Aux'},
];
const ALIASES = {diff: 'changes', quit: 'exit', q: 'exit', switch: 'resume'};
export const ACCESS = [
  {mode: 'read-only', label: 'Read only', hint: 'Looks, and changes nothing.'},
  {mode: 'guard', label: 'Auto', hint: 'Asks before it changes anything.'},
  {mode: 'full-access', label: 'Full access', hint: 'Acts without asking.'},
];
const ACCESS_WORDS = {'read-only': 'read-only', read: 'read-only', readonly: 'read-only', auto: 'guard', guard: 'guard', full: 'full-access', 'full-access': 'full-access'};
export const accessLabel = mode => ACCESS.find(each => each.mode === mode)?.label ?? 'Auto';

export const KEYS = [
  ['Enter', 'Send; while Aux works, steer or queue by your Follow-up setting'],
  ['Tab', 'While Aux works: send the other way'],
  ['Alt-Enter, Ctrl-J, \\ Enter', 'New line'],
  ['↑ ↓', 'Earlier messages'],
  ['@', 'Mention a file'],
  ['/', 'Commands (built-in + custom .claude/.agents/.opencode/.aux commands)'],
  ['Paste path', 'Drag or paste an image/file path to attach it'],
  ['⇧Tab', 'Plan mode'],
  ['Ctrl-T, Ctrl-G', 'Model, access'],
  ['Ctrl-O', 'Show or fold every step'],
  ['Ctrl-C', 'Stop the turn; again to leave'],
];

/** Parses optional YAML frontmatter (`description`, `argument-hint`/`args`) and body from a custom command `.md` file. */
function parseCommandMarkdown(raw, fallbackName) {
  let body = raw.replace(/^\uFEFF/, '');
  let description = '';
  let args = '';
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(body);
  if (fm) {
    body = fm[2];
    for (const line of fm[1].split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].replace(/^['"]|['"]$/g, '').trim();
      if (key === 'description') description = val;
      else if (key === 'argument-hint' || key === 'args') args = val;
    }
  }
  const firstLine = body.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  return {
    about: description || firstLine.slice(0, 80) || `Custom command /${fallbackName}`,
    args: args || undefined,
    template: body.trim(),
  };
}

function scanCommandDir(dir, source, prefix = '', depth = 0) {
  if (depth > 3 || !statSync(dir, {throwIfNoEntry: false})?.isDirectory()) return [];
  const found = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...scanCommandDir(full, source, prefix ? `${prefix}:${entry.name}` : entry.name, depth + 1));
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const base = entry.name.slice(0, -3).replace(/[^a-zA-Z0-9_-]+/g, '-');
    if (!base) continue;
    const name = (prefix ? `${prefix}:${base}` : base).toLowerCase();
    try {
      const parsed = parseCommandMarkdown(readFileSync(full, 'utf8'), name);
      if (!parsed.template) continue;
      found.push({name, ...parsed, source, filePath: full, custom: true});
    } catch {
      // Skip unreadable command files.
    }
  }
  return found;
}

/** Auto-discovers custom slash commands from project and user `.aux`, `.claude`, `.agents`, and `.opencode` command directories. */
export function discoverCustomCommands(cwd, {homeDir = os.homedir()} = {}) {
  const dirs = [];
  if (cwd && statSync(cwd, {throwIfNoEntry: false})?.isDirectory()) {
    const resolved = path.resolve(cwd);
    dirs.push(
      [path.join(resolved, '.aux', 'commands'), 'project:.aux'],
      [path.join(resolved, '.claude', 'commands'), 'project:.claude'],
      [path.join(resolved, '.agents', 'commands'), 'project:.agents'],
      [path.join(resolved, '.opencode', 'commands'), 'project:.opencode'],
    );
  }
  if (homeDir) {
    const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config');
    dirs.push(
      [path.join(xdg, 'aux', 'commands'), 'user:aux'],
      [path.join(homeDir, '.claude', 'commands'), 'user:.claude'],
      [path.join(homeDir, '.agents', 'commands'), 'user:.agents'],
      [path.join(homeDir, '.opencode', 'commands'), 'user:.opencode'],
    );
  }
  const builtInNames = new Set(COMMANDS.map(c => c.name));
  const seen = new Set();
  const out = [];
  for (const [dir, source] of dirs) {
    for (const cmd of scanCommandDir(dir, source)) {
      if (builtInNames.has(cmd.name) || seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Merges daemon-reported `projects.listAgentFiles` commands with local custom commands without duplicating built-ins. */
export function mergeRemoteCommands(localCommands, remoteRows = []) {
  const builtInNames = new Set(COMMANDS.map(c => c.name));
  const byName = new Map(localCommands.map(cmd => [cmd.name, cmd]));
  for (const row of remoteRows ?? []) {
    if (!row || row.enabled === false || row.overriddenBy) continue;
    const rawName = String(row.name ?? row.slug ?? '').replace(/^\/+/, '').trim().toLowerCase();
    const template = String(row.template ?? row.body ?? row.content ?? '').trim();
    if (!rawName || !template || builtInNames.has(rawName) || byName.has(rawName)) continue;
    byName.set(rawName, {
      name: rawName,
      about: String(row.description ?? '').trim() || `Custom command /${rawName}`,
      args: typeof row.argumentHint === 'string' && row.argumentHint.trim() ? row.argumentHint.trim() : undefined,
      template,
      source: row.source ?? 'remote',
      custom: true,
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Expands `$ARGUMENTS` and `$1`..`$9` placeholders in a custom slash command template. */
export function expandCommandTemplate(template, arg = '') {
  const trimmed = arg.trim();
  const tokens = trimmed ? trimmed.match(/(?:"[^"]*"|'[^']*'|\S+)/g)?.map(t => t.replace(/^['"]|['"]$/g, '')) ?? [] : [];
  let substituted = false;
  let expanded = template.replace(/\$ARGUMENTS\b/g, () => { substituted = true; return trimmed; });
  expanded = expanded.replace(/\$([1-9])\b/g, (_m, n) => { substituted = true; return tokens[Number(n) - 1] ?? ''; });
  if (!substituted && trimmed) expanded = `${expanded}\n\n${trimmed}`;
  return expanded.trim();
}

/** `/name rest` as the command and its argument, or undefined for text that is not one. */
export function parseCommand(text, customCommands = []) {
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return undefined;
  const raw = match[1].toLowerCase();
  const name = ALIASES[raw] ?? raw;
  const arg = (match[2] ?? '').trim();
  if (COMMANDS.some(command => command.name === name)) return {name, arg};
  const custom = customCommands.find(command => command.name === raw);
  if (custom) return {name: custom.name, arg, custom};
  return undefined;
}

/** The commands (built-in + custom) whose names match `query`. */
export const commandsMatching = (query, customCommands = []) => {
  const needle = query.toLowerCase();
  const all = [...COMMANDS, ...customCommands];
  return all.filter(command => command.name.startsWith(needle) || (needle && command.name.includes(needle)));
};

const say = (text, style = '') => (width, theme) => wrapSpans([[text, style]], width, theme, {indent: '  '});

/** A file's diff, as /changes shows it. */
export function fileDiffNote(file, result) {
  return (width, theme) => {
    if (result.binary) return [`  ${theme.paint(file, 'bold')} ${theme.paint('binary file changed', 'dim')}`];
    const ops = lineDiff(result.before ?? '', result.after ?? ''), {added, removed} = counts(ops);
    return [`  ${theme.paint(file, 'bold')} ${theme.paint(`+${added} −${removed}`, 'dim')}`, ...renderDiff(hunks(ops), width, theme, '  ')];
  };
}

/** The files a chat changed, as /changes lists them. */
export function changesNote(changes) {
  return (width, theme) => {
    if (!changes.files?.length) return [`  ${theme.paint('No changes yet.', 'dim')}`];
    const header = changes.since === 'turn' ? 'Changed by this chat' : 'Changed since the last commit';
    const widest = Math.max(...changes.files.map(file => file.path.length));
    return [`  ${theme.paint(header, 'bold')}`, ...changes.files.map(file => {
      const stat = theme.paint(`+${file.added ?? 0} −${file.removed ?? 0}`, 'dim');
      const name = file.from ? `${file.from} → ${file.path}` : file.path;
      return `  ${theme.paint(file.status ?? 'M', 'dim')} ${name}${' '.repeat(Math.max(1, Math.min(widest, 48) - name.length + 2))}${stat}`;
    }), theme.paint('  /changes <file> shows its diff', 'dim')];
  };
}

/**
 * Runs `/name arg`. `ui` is the front end's: `{note(render), busy(label), pickModel(query), pickAccess(), pickResume(query),
 * attach(path), detach(arg), sendExpanded(text), togglePlan(), toggleDetails(), clear(), help(), exit(), switchTo(chat)}`.
 */
export async function runCommand({name, arg, custom}, {transport, chat, ui}) {
  const sessionId = chat.state.chatId, scoped = input => ({sessionId, ...input});
  const commandId = () => randomUUID();
  if (custom) {
    const prompt = expandCommandTemplate(custom.template, arg);
    return ui.sendExpanded(prompt, `/${custom.name}`);
  }
  switch (name) {
    case 'changes': {
      if (arg) {
        ui.busy('Reading the diff');
        ui.note(fileDiffNote(arg, await transport.query('code.fileDiff', scoped({path: arg}))));
      } else {
        ui.busy('Reading changes');
        ui.note(changesNote(await transport.query('code.changes', scoped())));
      }
      return;
    }
    case 'commit': {
      ui.busy(arg ? 'Committing' : 'Writing the commit message');
      const preview = await transport.query('code.commitPreview', scoped());
      if (!preview.files.length) return ui.note(say('Nothing to commit.', 'dim'));
      const result = await transport.mutate('code.gitAction', scoped({action: 'commit', scope: {all: true}, revision: preview.revision, ...arg ? {message: arg} : {}, commandId: commandId()}));
      ui.note(say(`Committed ${String(result.commit).slice(0, 7)} (${preview.files.length} ${preview.files.length === 1 ? 'file' : 'files'}).`));
      return;
    }
    case 'push': {
      ui.busy('Pushing');
      await transport.mutate('code.gitAction', scoped({action: 'push', commandId: commandId()}));
      const status = await transport.query('code.status', scoped()).catch(() => undefined);
      ui.note(say(status?.branch ? `Pushed ${status.branch}.` : 'Pushed.'));
      return;
    }
    case 'pr': {
      ui.busy('Preparing the pull request');
      const preview = await transport.query('code.commitPreview', scoped());
      const action = preview.files.length ? {action: 'commit_push_pr', scope: {all: true}, revision: preview.revision} : {action: 'create_pr'};
      const {prDraft: draft} = await transport.mutate('code.gitAction', scoped({...action, commandId: commandId()}));
      ui.busy('Opening the pull request');
      const opened = await transport.mutate('code.pullRequest', scoped({title: arg || draft.title, body: draft.body, head: draft.head, reviewedBranch: draft.branch,
        reviewedBase: draft.base, ...draft.repository ? {reviewedRepository: draft.repository} : {}, ...draft.headRepository ? {reviewedHeadRepository: draft.headRepository} : {},
        ...'login' in draft ? {reviewedLogin: draft.login ?? null} : {}, commandId: commandId()}));
      ui.note((width, theme) => [
        ...wrapSpans([[arg || draft.title, 'bold']], width, theme, {indent: '  '}),
        ...wrapSpans([[opened.created ? 'Opened ' : 'Finish it on GitHub: ', 'dim'], [opened.url, 'underline']], width, theme, {indent: '  '}),
      ]);
      return;
    }
    case 'resume':
      return ui.pickResume(arg);
    case 'moa': {
      if (!arg) throw new Error('Usage: /moa <prompt>');
      ui.busy('Running Mixture of Agents');
      const result = await transport.mutate('sessions.runMoa', scoped({prompt: arg}));
      const synth = result?.attribution?.synthesizer?.displayName ?? result?.attribution?.synthesizer?.modelId;
      const modelCount = Array.isArray(result?.attribution?.models) ? result.attribution.models.length : undefined;
      const meta = [modelCount ? `${modelCount} models` : '', synth ? `synthesized by ${synth}` : ''].filter(Boolean).join(', ');
      ui.note(say(`MoA complete${meta ? ` (${meta})` : ''}.`, 'dim'));
      return;
    }
    case 'swarm': {
      const [sub = 'status', ...rest] = arg ? arg.split(/\s+/) : [];
      const tail = rest.join(' ').trim();
      if (sub === 'start') {
        if (!tail) throw new Error('Usage: /swarm start <prompt>');
        ui.busy('Starting swarm');
        const started = await transport.mutate('swarm.start', {sessionId, prompt: tail});
        ui.note(say(`Started swarm ${started?.swarmId ?? ''}.`));
        return;
      }
      const belonging = await transport.query('swarm.forSession', scoped());
      const swarmId = belonging?.swarmId;
      if (!swarmId) {
        const listed = await transport.query('swarm.list', {}).catch(() => ({swarms: []}));
        const count = listed?.swarms?.length ?? 0;
        ui.note(say(count ? `This chat isn’t in a swarm (${count} active elsewhere). Use /swarm start <prompt> to start one.` : 'No active swarm for this chat. Use /swarm start <prompt>.', 'dim'));
        return;
      }
      if (sub === 'stop') {
        ui.busy('Stopping swarm');
        await transport.mutate('swarm.stop', {swarmId});
        ui.note(say(`Stopped swarm ${swarmId}.`));
        return;
      }
      if (sub === 'post') {
        if (!tail) throw new Error('Usage: /swarm post <message>');
        ui.busy('Posting to swarm board');
        const posted = await transport.mutate('swarm.post', {swarmId, text: tail});
        ui.note(say(`Posted #${posted?.head ?? '?'} to swarm ${swarmId}.`));
        return;
      }
      ui.busy('Checking swarm');
      const detail = await transport.query('swarm.get', {swarmId});
      const members = (detail?.members ?? []).map(m => `${m.name} (${m.state})`).join(', ');
      ui.note(say(`Swarm ${detail?.swarm?.title || swarmId} [${detail?.swarm?.status ?? 'waiting'}] — ${members || 'no members'}.`));
      return;
    }
    case 'goal': {
      const [sub = 'status', ...rest] = arg ? arg.split(/\s+/) : [];
      const tail = rest.join(' ').trim();
      if (sub === 'stop' || sub === 'clear') {
        ui.busy('Clearing goal');
        await transport.mutate('sessions.goal', scoped({action: 'clear'}));
        ui.note(say('Cleared this chat’s goal.'));
        return;
      }
      if (sub === 'pause' || sub === 'resume') {
        ui.busy(sub === 'pause' ? 'Pausing goal' : 'Resuming goal');
        await transport.mutate('sessions.goal', scoped({action: sub}));
        ui.note(say(sub === 'pause' ? 'Paused this chat’s goal.' : 'Resumed this chat’s goal.'));
        return;
      }
      if (sub === 'set' || (sub !== 'status' && arg)) {
        const objective = sub === 'set' ? tail : arg;
        if (!objective) throw new Error('Usage: /goal set <objective>');
        ui.busy('Starting goal');
        await transport.mutate('sessions.goal', scoped({action: 'set', objective}));
        ui.note(say(`Goal started: ${objective}`));
        return;
      }
      const current = chat.state.session?.toolState?.goal;
      const shown = current?.objective ?? current?.goal;
      ui.note(say(shown ? `Goal (${current.status ?? 'active'}): ${shown}` : 'No active goal. Use /goal set <objective> to start one.', 'dim'));
      return;
    }
    case 'attach':
      if (!arg) throw new Error('Usage: /attach <file-path>');
      return ui.attach(arg);
    case 'detach':
      return ui.detach(arg);
    case 'open':
      await transport.mutate('cli.open', {chatId: sessionId});
      ui.note(say('Showing this chat in Aux.', 'dim'));
      return;
    case 'model': return ui.pickModel(arg);
    case 'access': {
      const mode = ACCESS_WORDS[arg.toLowerCase()];
      if (!arg) return ui.pickAccess();
      if (!mode) throw new Error('Access is read-only, auto or full.');
      await chat.setAccess(mode);
      return;
    }
    case 'plan': return ui.togglePlan();
    case 'stop': return chat.interrupt();
    case 'new': {
      const folder = chat.state.session?.cwd;
      if (!folder) throw new Error('This chat has no folder.');
      ui.busy('Starting a new chat');
      const made = await transport.mutate('cli.code', {folder, here: true, ...arg ? {prompt: arg} : {}});
      return ui.switchTo(made.chatId);
    }
    case 'details': return ui.toggleDetails();
    case 'clear': return ui.clear();
    case 'help': return ui.help();
    case 'exit': return ui.exit();
    default:
  }
}

/** The keys and commands, as /help and ? print them. */
export const helpNote = (width, theme, customCommands = []) => {
  const lines = [`  ${theme.paint('Keys', 'bold')}`];
  const keyWidth = Math.max(...KEYS.map(([keys]) => keys.length)) + 2;
  for (const [keys, about] of KEYS) lines.push(...wrapSpans([[keys.padEnd(keyWidth), ''], [about, 'dim']], width, theme, {indent: '  ', hang: ' '.repeat(keyWidth + 2)}));
  lines.push('', `  ${theme.paint('Commands', 'bold')}`);
  const all = [...COMMANDS, ...customCommands];
  const nameWidth = Math.max(...all.map(command => command.name.length + (command.args ? command.args.length + 1 : 0))) + 3;
  for (const command of COMMANDS) {
    const name = `/${command.name}${command.args ? ` ${command.args}` : ''}`;
    lines.push(...wrapSpans([[name.padEnd(nameWidth), ''], [command.more ? `${command.about} (${command.more})` : command.about, 'dim']], width, theme, {indent: '  ', hang: ' '.repeat(nameWidth + 2)}));
  }
  if (customCommands.length) {
    lines.push('', `  ${theme.paint('Custom commands', 'bold')}`);
    for (const command of customCommands) {
      const name = `/${command.name}${command.args ? ` ${command.args}` : ''}`;
      lines.push(...wrapSpans([[name.padEnd(nameWidth), ''], [`${command.about} (${command.source})`, 'dim']], width, theme, {indent: '  ', hang: ' '.repeat(nameWidth + 2)}));
    }
  }
  return lines;
};
