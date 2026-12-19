// A chat's messages as the terminal draws them: the person's messages after an accent mark, replies
// in Markdown, each tool step folded to one line (Ctrl-O opens them all), an edit's diff under its step, a to-do list
// as its items, and sub-agents as an indented tree of their steps.
import {clip, textWidth, wrapSpans} from './ansi.mjs';
import {counts, hunks, lineDiff, parsePatch, renderDiff} from './diff.mjs';
import {renderMarkdown} from './markdown.mjs';

const SHOWN_SYSTEM_KINDS = new Set(['routine_trigger', 'memory_signal', 'agent_message', 'pull_request_watch']);
const SUBAGENT_DONE = /^Subagent \S+ \(.*\) finished: \w+\.(?: Error: [\s\S]*)? Use subagent_wait for its result\.$/;
const ABORT_TEXTS = new Set(['request was aborted', 'request was aborted.', 'the operation was aborted.']);

export const textOf = content => typeof content === 'string' ? content
  : (content ?? []).map(block => block?.type === 'text' ? block.text : '').join('');

/**
 * The transcript's entries, in order: each person's message, each reply with its tool results, and the notes Aux shows.
 * An entry is `settled` once nothing about it can still change: a reply whose steps all have results, or any entry of a
 * chat that is no longer running.
 */
export function entriesOf(messages, {running = false} = {}) {
  const entries = [], calls = new Map();
  let attachments;
  for (const message of messages) {
    const role = message?.role;
    if (role === 'user-message-metadata') { attachments = message.attachments; continue; }
    if (role === 'user') {
      entries.push({kind: 'user', key: `u${message.timestamp}`, text: textOf(message.content), attachments: message.attachments ?? attachments, settled: true});
      attachments = undefined;
    } else if (role === 'steering') {
      const text = textOf(message.content);
      if ((message.sourceRole ?? 'user') === 'user' && !SUBAGENT_DONE.test(text)) entries.push({kind: 'user', key: `s${message.id}`, text, steered: true, settled: true});
    } else if (role === 'assistant') {
      const entry = {kind: 'reply', key: `a${message.timestamp}`, message, results: new Map(), settled: false};
      for (const block of message.content ?? []) if (block?.type === 'toolCall') calls.set(block.id, entry);
      entries.push(entry);
    } else if (role === 'toolResult') {
      calls.get(message.toolCallId)?.results.set(message.toolCallId, message);
    } else if (role === 'system-message' && SHOWN_SYSTEM_KINDS.has(message.kind)) {
      entries.push({kind: 'note', key: `n${message.timestamp}`, text: message.content, settled: true});
    } else if (role === 'compaction') {
      entries.push({kind: 'note', key: `c${message.timestamp}`, text: 'Earlier messages were summarized to make room.', settled: true});
    } else if (role === 'model-handoff') {
      entries.push({kind: 'note', key: `h${message.timestamp}`, text: `Switched to ${message.to?.modelId ?? 'another model'}.`, settled: true});
    } else if (role === 'verify-evidence') {
      entries.push({kind: 'note', key: `v${message.timestamp}`, text: message.passed ? `Checks passed (${message.checks?.length ?? 0}).` : 'Checks failed.', failed: !message.passed, settled: true});
    }
  }
  for (const entry of entries) {
    if (entry.kind !== 'reply') continue;
    const toolCalls = (entry.message.content ?? []).filter(block => block?.type === 'toolCall');
    entry.settled = !running || toolCalls.every(call => entry.results.has(call.id));
  }
  return entries;
}

// ---- tool steps --------------------------------------------------------------------------------------------------
const WORDS = {
  read_file: ['Reading', 'Read'], write_file: ['Writing', 'Wrote'], edit_file: ['Editing', 'Edited'], apply_patch: ['Editing', 'Edited'],
  bash: ['Running', 'Ran'], bash_interact: ['Typing', 'Typed'], rg: ['Searching', 'Searched'], fd: ['Finding', 'Found'],
  webfetch: ['Fetching', 'Fetched'], websearch: ['Searching', 'Searched'], write_todos: ['Updating', 'Updated'],
  subagent: ['Agent', 'Agent'], subagent_wait: ['Waiting', 'Waited'], message_agent: ['Messaging', 'Messaged'],
  memory_search: ['Searching memory', 'Searched memory'], memory_read: ['Reading memory', 'Read memory'],
  history_search: ['Searching history', 'Searched history'], browsing_history_search: ['Searching history', 'Searched history'],
  browser_open: ['Opening', 'Opened'], browser_observe: ['Reading', 'Read'], browser_act: ['Working in', 'Worked in'],
  browser_look: ['Looking at', 'Looked at'], browser_close: ['Closing', 'Closed'], browser: ['Browsing', 'Browsed'],
  mac_open: ['Opening', 'Opened'], mac_observe: ['Reading', 'Read'], mac_act: ['Working in', 'Worked in'], mac_look: ['Looking at', 'Looked at'],
  repl: ['Running actions', 'Ran actions'], generate_image: ['Generating image', 'Generated image'], bg_start: ['Starting', 'Started'],
  bg_kill: ['Stopping', 'Stopped'], bg_status: ['Checking', 'Checked'], notification: ['Notifying', 'Notified'],
  ask_user_question: ['Asking', 'Asked'], request_action_confirmation: ['Asking to confirm', 'Asked to confirm'],
};
const text = value => typeof value === 'string' ? value : '';
const resultText = result => (result?.content ?? []).map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? '[image]' : '').join('');
const hostOf = url => { try { return new URL(url).host; } catch { return url; } };

/** A path as the person thinks of it: inside the chat's folder, relative to it. */
export const shortPath = (file, cwd) => {
  const value = text(file);
  if (cwd && value.startsWith(`${cwd}/`)) return value.slice(cwd.length + 1);
  return value;
};
const pathOf = args => text(args.path) || text(args.file_path) || text(args.filePath) || (Array.isArray(args.paths) ? text(args.paths[0]) : '');

/** One step's verb and what it was about. */
export function stepTitle(call, {state, cwd}) {
  const args = call.arguments ?? {}, name = call.name ?? '';
  const done = state !== 'running';
  if (name.startsWith('mcp__')) {
    const [, server = '', tool = ''] = name.split('__');
    return {action: `${server} · ${tool.replace(/_/g, ' ')}`, detail: ''};
  }
  const words = WORDS[name];
  const action = words ? words[done ? 1 : 0] : name.replace(/_/g, ' ').replace(/^\w/, letter => letter.toUpperCase());
  const detail = (() => {
    switch (name) {
      case 'read_file': case 'write_file': case 'edit_file':
        return shortPath(pathOf(args), cwd) + (Array.isArray(args.paths) && args.paths.length > 1 ? ` +${args.paths.length - 1}` : '');
      case 'apply_patch': return parsePatch(text(args.input) || text(args.patch)).map(file => shortPath(file.path, cwd)).join(', ');
      case 'bash': return text(args.title) || text(args.description) || text(args.command).split('\n')[0];
      case 'bash_interact': return text(args.input);
      case 'rg': case 'fd': return text(args.pattern) || text(args.query) || text(args.glob);
      case 'webfetch': return hostOf(text(args.url));
      case 'websearch': {
        const queries = Array.isArray(args.search_queries) ? args.search_queries.map(text).filter(Boolean) : [];
        return (queries.length ? queries : [text(args.query) || text(args.objective)]).map(query => `“${query}”`).join(', ');
      }
      case 'subagent': return text(args.description) || text(args.prompt).split('\n')[0];
      case 'write_todos': return 'to-do list';
      case 'message_agent': return text(args.to);
      default: return text(args.title) || text(args.description) || text(args.query) || text(args.url) || pathOf(args);
    }
  })();
  return {action, detail};
}

/** The before and after an edit's arguments carry, whichever tool's names they use. */
function editsOf(args) {
  if (Array.isArray(args.edits)) return args.edits.map(edit => ({before: text(edit.oldText ?? edit.old_string ?? edit.old_str), after: text(edit.newText ?? edit.new_string ?? edit.new_str)}));
  const cli = args.cliInput && typeof args.cliInput === 'object' ? args.cliInput : args;
  if (Array.isArray(cli.edits)) return editsOf({edits: cli.edits});
  if ('old_string' in cli || 'new_string' in cli || 'oldText' in cli) return [{before: text(cli.old_string ?? cli.oldText), after: text(cli.new_string ?? cli.newText)}];
  if (typeof args.appendText === 'string') return [{before: '', after: args.appendText}];
  return [];
}

/** The lines of one tool step: its title line, then what it shows folded (an edit's diff, a to-do list, an error) or, open,
 * everything it returned. */
export function renderStep(call, result, live, {width, theme, expanded, cwd, indent = '  '}) {
  const running = !result;
  const failed = !!result?.isError;
  const state = running ? 'running' : failed ? 'error' : 'done';
  const {action, detail} = stepTitle(call, {state, cwd});
  const args = call.arguments ?? {};
  const lines = [];
  const glyph = running ? theme.paint('◌', 'dim') : failed ? theme.paint('✕', 'fail') : theme.paint('▸', 'dim');
  let meta = '';
  const diffs = [];
  if (call.name === 'edit_file' || call.name === 'write_file' || call.name === 'apply_patch') {
    if (call.name === 'apply_patch') {
      for (const file of parsePatch(text(args.input) || text(args.patch))) diffs.push({path: shortPath(file.path, cwd), lines: file.lines});
    } else if (call.name === 'write_file') {
      const content = text(args.content);
      const ops = content ? content.replace(/\n$/, '').split('\n').map((line, at) => ({op: '+', text: line, new: at + 1})) : [];
      diffs.push({lines: expanded ? ops : [], added: ops.length});
    } else {
      for (const edit of editsOf(args)) diffs.push({lines: hunks(lineDiff(edit.before, edit.after))});
    }
    const total = diffs.reduce((sum, file) => {
      const {added, removed} = counts(file.lines);
      return {added: sum.added + (file.added ?? added), removed: sum.removed + removed};
    }, {added: 0, removed: 0});
    if (total.added || total.removed) meta = ` +${total.added} −${total.removed}`;
  }
  if (call.name === 'bash' && result) {
    const exit = result.details?.exitCode ?? result.details?.exit_code;
    if (Number.isInteger(exit) && exit !== 0) meta = ` exit ${exit}`;
  }
  const head = [[action, failed ? 'fail' : ''], ...detail ? [[` ${detail}`, 'dim']] : [], ...meta ? [[meta, failed || /exit/.test(meta) ? 'fail' : 'dim']] : []];
  lines.push(...wrapSpans(head, width, theme, {indent: `${indent}${glyph} `, hang: `${indent}  `}));
  const inner = `${indent}  `;
  // Sub-agents: their own steps, as a tree under the step.
  const activity = result?.details?.cliAgent ?? live?.cliAgent;
  if (call.name === 'subagent' || activity) {
    const work = Array.isArray(activity?.work) ? activity.work : [];
    const children = work.map(step => stepTitle({name: step.name, arguments: step.arguments}, {state: 'done', cwd}));
    if (!work.length && activity?.latestAction) children.push({action: activity.latestAction, detail: ''});
    // The reply's first line closes the tree when the sub-agent is done; until then the last step does.
    const summary = result && !failed && !expanded ? resultText(result).trim().split('\n').find(Boolean) : undefined;
    children.forEach((child, at) => {
      const branch = at === children.length - 1 && !summary ? '└ ' : '├ ';
      lines.push(...wrapSpans([[child.action, 'dim'], ...child.detail ? [[` ${child.detail}`, 'dim']] : []], width, theme, {indent: `${inner}${theme.paint(branch, 'dim')}`, hang: `${inner}  `}));
    });
    if (summary) {
      lines.push(...wrapSpans([[clip(summary, Math.max(20, width - textWidth(inner) - 2)), 'dim']], width, theme, {indent: `${inner}${theme.paint('└ ', 'dim')}`}));
    }
  }
  if (call.name === 'write_todos' && Array.isArray(args.todos)) {
    for (const todo of args.todos) {
      const status = text(todo?.status);
      const mark = status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : '○';
      lines.push(...wrapSpans([[text(todo?.content) || text(todo?.title), status === 'completed' ? 'dim' : '']], width, theme, {indent: `${inner}${theme.paint(mark, status === 'in_progress' ? 'accent' : 'dim')} `, hang: `${inner}  `}));
    }
  }
  for (const file of diffs) {
    if (!file.lines.length) continue;
    if (file.path && diffs.length > 1) lines.push(`${inner}${theme.paint(file.path, 'dim')}`);
    lines.push(...renderDiff(file.lines, width, theme, inner));
  }
  if (failed && !expanded) {
    const reason = resultText(result).trim();
    const first = ABORT_TEXTS.has(reason.toLowerCase()) ? 'Interrupted' : reason.split('\n').find(Boolean);
    if (first) lines.push(...wrapSpans([[first, 'fail']], width, theme, {indent: inner}));
  }
  if (expanded) {
    if (call.name === 'bash' && text(args.command).includes('\n')) lines.push(...wrapSpans([[text(args.command), '']], width, theme, {indent: `${inner}$ `, hang: `${inner}  `, hard: true}));
    const output = resultText(result).replace(/\s+$/, '');
    if (output && !['edit_file', 'write_file', 'apply_patch'].includes(call.name)) lines.push(...wrapSpans([[output, failed ? 'fail' : 'dim']], width, theme, {indent: inner, hard: true}));
  }
  return lines;
}

// ---- entries -----------------------------------------------------------------------------------------------------
/** The lines of one entry at `width`. `live` is the current tool activity by call id (a CLI sub-agent's steps). */
export function renderEntry(entry, {width, theme, expanded = false, cwd, live = new Map()}) {
  if (entry.kind === 'user') {
    const lines = wrapSpans([[entry.text || ' ', '']], width, theme, {indent: `${theme.paint('›', 'accent')} `, hang: '  '});
    const names = (entry.attachments ?? []).map(attachment => attachment?.name).filter(Boolean);
    if (names.length) lines.push(...wrapSpans([[names.join(', '), 'dim']], width, theme, {indent: '  '}));
    if (entry.steered) lines.push(`  ${theme.paint('sent while it worked', 'dim')}`);
    return lines;
  }
  if (entry.kind === 'note') return wrapSpans([[entry.text, entry.failed ? 'fail' : 'dim']], width, theme, {indent: '  '});
  const {message} = entry, lines = [];
  const gap = () => { if (lines.length && lines.at(-1) !== '') lines.push(''); };
  let previous;
  for (const block of message.content ?? []) {
    if (block?.type === 'text') {
      const shown = text(block.text).replace(/<aux-[\w-]+>[\s\S]*?<\/aux-[\w-]+>/g, '').trim();
      if (!shown) continue;
      gap();
      lines.push(...renderMarkdown(shown, width, theme, {indent: '  '}));
    } else if (block?.type === 'thinking') {
      const thought = text(block.thinking).trim();
      if (!thought) continue;
      gap();
      if (expanded) lines.push(...renderMarkdown(thought, width, theme, {indent: '  ', style: 'dim italic'}));
      else lines.push(`  ${theme.paint('Thought', 'dim italic')}`);
    } else if (block?.type === 'toolCall') {
      if (block.name === 'ask_user_question' && !entry.results.has(block.id)) continue;
      if (previous !== 'toolCall') gap();
      lines.push(...renderStep(block, entry.results.get(block.id), live.get(block.id), {width, theme, expanded, cwd}));
    }
    previous = block?.type;
  }
  if (message.stopReason === 'error' && message.errorMessage) {
    gap();
    lines.push(...wrapSpans([[message.errorMessage, 'fail']], width, theme, {indent: `  ${theme.paint('✕', 'fail')} `, hang: '    '}));
  } else if (message.stopReason === 'aborted') {
    gap();
    lines.push(`  ${theme.paint('Stopped', 'dim')}`);
  }
  return lines;
}
