import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const MEMORY_FILES: PageDefinition = {page: 'memories/files', title: t('Saved memories'), sections: []};
export const MEMORY_HISTORY: PageDefinition = {page: 'memories/histories', title: t('History'), sections: []};

// ---- Files

export type MemoryFile = {path: string; absolutePath: string; sizeBytes: number; lastUpdatedAt: string | number | null};

const LARGE_BYTES = 256 * 1024;
/** A file this large waits for Open file. */
export const isLarge = (file: Pick<MemoryFile, 'sizeBytes'>): boolean => file.sizeBytes > LARGE_BYTES;
export const sizeLabel = (bytes: number): string => (bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

const MEMORY_LABELS: Record<string, string> = {
  'memory.md': t('Long-term memory'),
  'user.md': t('About you'),
  'taxonomy.md': t('Memory categories'),
  episodic: t('Daily notes'),
  daily: t('Daily notes'),
  people: t('People'),
  companies: t('Companies'),
  projects: t('Projects'),
  users: t('People and preferences'),
  sites: t('Websites'),
  routines: t('Routines'),
  spaces: t('Spaces'),
};

/** A readable name for a memory page or top-level folder. The original path still identifies the file. */
export function memoryLabel(path: string, locale?: string): string {
  const name = path.split('/').at(-1) ?? path;
  const local = path.replace(/^spaces\/[^/]+\//, '');
  const key = name.toLowerCase();
  if (!local.includes('/') && Object.hasOwn(MEMORY_LABELS, key)) return MEMORY_LABELS[key]!;
  const date = /^(\d{4}-\d{2}-\d{2})\.md$/i.exec(name)?.[1];
  if (date) {
    const day = new Date(`${date}T00:00:00`);
    if (!Number.isNaN(day.getTime())) return day.toLocaleDateString(locale, {dateStyle: 'medium'});
  }
  const stem = name.replace(/\.md$/i, '').replace(/-[0-9a-f]{8}$/i, '');
  return /^[a-z][a-z0-9-]*$/.test(stem) ? stem[0]!.toUpperCase() + stem.slice(1).replaceAll('-', ' ') : stem;
}

export type TreeNode = {name: string; path: string; file?: MemoryFile; month?: boolean; children: TreeNode[]};

const TOP_RANK: Readonly<Record<string, number>> = {episodic: 0, people: 1, companies: 2, projects: 3, users: 4, project: 5, sites: 6, 'MEMORY.md': 90, 'USER.md': 91, 'TAXONOMY.md': 92};
const isHidden = (path: string) => path.split('/').some(part => part === '' || part.startsWith('.'));

export function tree(files: readonly MemoryFile[]): TreeNode[] {
  const root: TreeNode = {name: '', path: '', children: []};
  for (const file of files.filter(each => !isHidden(each.path))) {
    let folder = root;
    const parts = file.path.split('/');
    parts.forEach((name, depth) => {
      const path = parts.slice(0, depth + 1).join('/');
      let node = folder.children.find(child => child.path === path);
      if (!node) folder.children.push((node = {name, path, children: [], ...(depth === parts.length - 1 ? {file} : {})}));
      folder = node;
    });
  }
  const rank = (node: TreeNode) => (node.path.includes('/') ? 0 : (TOP_RANK[node.name] ?? 50));
  const episodic = (path: string) => /(?:^|\/)episodic\//.test(path);
  const byName = (a: TreeNode, b: TreeNode) => (episodic(a.path) && episodic(b.path) ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name));
  const sorted = (nodes: TreeNode[]): TreeNode[] => nodes.map(node => ({...node, children: sorted(node.children)})).sort((a, b) => Number(a.file !== undefined) - Number(b.file !== undefined) || rank(a) - rank(b) || byName(a, b));
  return sorted(root.children);
}

/** The page shown when the address names none: the first file in the tree's order (the newest episodic page). */
export function firstFile(nodes: readonly TreeNode[]): MemoryFile | undefined {
  for (const node of nodes) {
    const found = node.file ?? firstFile(node.children);
    if (found) return found;
  }
  return undefined;
}

// ---- The editor's view of a file, and saving from it (section 2, Saving)

const withoutFinalNewline = (text: string): string => (text.endsWith('\n') ? text.slice(0, -1) : text);

/** The lines the editor shows: each with its place in the file, HTML comments taken out; a line that was only a comment is not shown. */
export function shownLines(lines: readonly string[]): {index: number; text: string}[] {
  const shown: {index: number; text: string}[] = [];
  let isInComment = false;
  lines.forEach((line, index) => {
    let text = '';
    let hadComment = isInComment;
    for (let rest = line; rest !== ''; ) {
      const at = rest.indexOf(isInComment ? '-->' : '<!--');
      if (at < 0) {
        if (!isInComment) text += rest;
        break;
      }
      if (!isInComment) text += rest.slice(0, at);
      rest = rest.slice(at + (isInComment ? 3 : 4));
      isInComment = !isInComment;
      hadComment = true;
    }
    if (!hadComment) shown.push({index, text: line});
    else if (text.trim() !== '') shown.push({index, text: text.trimEnd()});
  });
  return shown;
}

export const viewOf = (content: string): string => shownLines(withoutFinalNewline(content).split('\n')).map(line => line.text).join('\n');

/** Two lines are the same line when only the view's own style differs: the bullet's mark, spaces at the end. */
const normal = (line: string): string => line.replace(/\r$/, '').replace(/^(\s*)[*+] /, '$1- ').trimEnd();

const LCS_LIMIT = 4_000_000;
type Op = {kind: 'keep' | 'delete'; at: number} | {kind: 'insert'; text: string};

/** What turns `before` into `after`, line by line; lines are paired by their normal text. */
export function lineOps(before: readonly string[], after: readonly string[]): Op[] {
  let head = 0;
  while (head < before.length && head < after.length && normal(before[head]!) === normal(after[head]!)) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && normal(before[before.length - 1 - tail]!) === normal(after[after.length - 1 - tail]!)) tail++;
  const a = before.slice(head, before.length - tail).map(normal);
  const b = after.slice(head, after.length - tail);
  const ops: Op[] = Array.from({length: head}, (_, at) => ({kind: 'keep', at}));
  if (a.length * b.length > LCS_LIMIT) {
    // Too much changed to pair line by line: the middle is replaced whole.
    a.forEach((_, at) => ops.push({kind: 'delete', at: head + at}));
    b.forEach(text => ops.push({kind: 'insert', text}));
  } else {
    const width = b.length + 1;
    const lengths = new Int32Array((a.length + 1) * width);
    const bNormal = b.map(normal);
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lengths[i * width + j] = a[i] === bNormal[j] ? lengths[(i + 1) * width + j + 1]! + 1 : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    for (let i = 0, j = 0; i < a.length || j < b.length; ) {
      if (i < a.length && j < b.length && a[i] === bNormal[j]) ops.push({kind: 'keep', at: head + i++}), j++;
      // A replaced line is removed first, so what replaces it takes its place.
      else if (i < a.length && (j === b.length || lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) ops.push({kind: 'delete', at: head + i++});
      else ops.push({kind: 'insert', text: b[j++]!});
    }
  }
  for (let at = before.length - tail; at < before.length; at++) ops.push({kind: 'keep', at});
  return ops;
}

/**
 * The file to write: the file as it was, with only the lines changed in the editor's view put in. Every other
 * line stays byte for byte, the hidden ones included; a restyled line is still the file's own; an edit beside
 * hidden lines goes before them; a trailing newline is kept.
 */
export function mergedSave(original: string, edited: string): string {
  const lines = withoutFinalNewline(original).split('\n');
  const shown = shownLines(lines);
  const out: string[] = [];
  let at = 0;
  for (const op of lineOps(shown.map(line => line.text), edited === '' ? [] : withoutFinalNewline(edited).split('\n'))) {
    if (op.kind === 'insert') {
      out.push(op.text);
      continue;
    }
    const {index} = shown[op.at]!;
    // What lies before a shown line and was not shown is hidden: it stays.
    out.push(...lines.slice(at, index));
    if (op.kind === 'keep') out.push(lines[index]!);
    at = index + 1;
  }
  out.push(...lines.slice(at));
  return out.join('\n') + (original.endsWith('\n') ? '\n' : '');
}

export const CHANGED_SINCE_OPENED = t('This memory file changed since you opened it, so your edit wasn’t saved. Copy it, then open the file again.');

// ---- History

/** A changed page as the daemon records it: a listing carries the counts, one entry's page the two texts as well. */
export type Change = {path: string; status?: string; addedLines?: number; removedLines?: number; beforeContent?: string | null; afterContent?: string | null};
export type HistoryEntry = {
  id: string;
  type?: string;
  trigger?: string;
  status: 'success' | 'failed' | 'skipped';
  sessionId?: string;
  sessionTitle?: string;
  startedAt: string;
  finishedAt?: string;
  /** A revert's target. */
  targetHistoryEntryId?: string;
  elapsedMs?: number;
  model?: {provider: string; modelId: string};
  usage?: {input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; costUsd?: number};
  result?: {summary?: string; skippedReason?: string; errorMessage?: string};
  changes: Change[];
  messages?: {role?: string; timestamp?: number; content?: string | {type?: string; text?: string}[]}[];
};
export const HISTORY_PAGE = 50;

const TRIGGERS: Record<string, string> = {
  session_completed: t('Session completed'),
  manual_extraction: t('Manual extraction'),
  manual_dreaming: t('Manual dreaming'),
  nightly: t('Overnight curation'),
  taxonomy_migrate: t('Memory migration'),
  manual_revert: t('Manual revert'),
  settings_ui: t('Settings edit'),
  agent: t('Agent edit'),
};
/** An unknown kind shows as its raw name. */
export const triggerLabel = (trigger: string | undefined): string => (trigger === undefined ? '-' : (TRIGGERS[trigger] ?? trigger));

/** The lines a change added and removed: the daemon's counts, else counted from the two texts. */
export function countsOf(change: Change): {added: number; removed: number} {
  if (change.addedLines !== undefined || change.removedLines !== undefined) return {added: change.addedLines ?? 0, removed: change.removedLines ?? 0};
  const ops = diffOf(change);
  return {added: ops.filter(op => op.kind === 'insert').length, removed: ops.filter(op => op.kind === 'delete').length};
}
const linesOf = (text: string | null | undefined): string[] => (text ? withoutFinalNewline(text).split('\n') : []);
export const diffOf = (change: Change): Op[] => lineOps(linesOf(change.beforeContent), linesOf(change.afterContent));
/** A change's diff as lines to draw: what was removed, what was added, and what stayed. */
export function diffLines(change: Change): {mark: '+' | '-' | ' '; text: string}[] {
  const before = linesOf(change.beforeContent);
  return diffOf(change).map(op => (op.kind === 'insert' ? {mark: '+', text: op.text} : {mark: op.kind === 'delete' ? '-' : ' ', text: before[op.at]!}));
}
export const totalsOf = (entry: Pick<HistoryEntry, 'changes'>): {added: number; removed: number} => entry.changes.map(countsOf).reduce((sum, each) => ({added: sum.added + each.added, removed: sum.removed + each.removed}), {added: 0, removed: 0});

export function entryTitle(entry: HistoryEntry): string {
  if (entry.type === 'extraction') return entry.sessionTitle || (entry.sessionId ? t('Extracted from session') : t('Extracted memory'));
  if (entry.type === 'dreaming') return t('Memory review');
  if (entry.type === 'taxonomy_migrate') return t('Memory migration');
  if (entry.type === 'edit') return entry.changes[0] ? t('Edited {1}', memoryLabel(entry.changes[0].path)) : t('Edited memory');
  if (entry.type === 'revert') return entry.targetHistoryEntryId ? t('Reverted {1}', entry.targetHistoryEntryId) : t('Reverted memory');
  return entry.sessionTitle || triggerLabel(entry.trigger);
}
/** A run's time taken as a row says it: "Nms" under a second, else seconds to one place; "0ms" when unknown. */
export const shortDuration = (ms: number | undefined): string => (ms === undefined ? '0ms' : ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`);
export const filesChanged = (count: number): string => (count === 1 ? t('1 file changed') : t('{1} files changed', count));
/** A history group's heading, by the run's local day: "Today", "Yesterday", else the long date. */
export function historyDay(entry: Pick<HistoryEntry, 'startedAt' | 'finishedAt'>, now: number, locale?: string): string {
  const at = Date.parse(entry.finishedAt ?? entry.startedAt);
  if (Number.isNaN(at)) return t('Unknown');
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  return days === 0 ? t('Today') : days === 1 ? t('Yesterday') : new Date(at).toLocaleDateString(locale, {dateStyle: 'long'});
}
/** The note under the details: the error of a failed run, else why a run was skipped. */
export const entryNote = (entry: HistoryEntry): string | undefined => (entry.status === 'failed' ? (entry.result?.errorMessage ?? t('This run failed.')) : entry.status === 'skipped' ? entry.result?.skippedReason : undefined);
export const canRevert = (entry: HistoryEntry): boolean => entry.status === 'success' && entry.changes.length > 0;

export function details(entry: HistoryEntry): [label: string, value: string][] {
  const usage = entry.usage;
  const total = usage?.totalTokens ?? 0;
  const cache = (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  return [
    [t('Trigger'), triggerLabel(entry.trigger)],
    [t('Duration'), entry.elapsedMs === undefined ? '-' : shortDuration(entry.elapsedMs)],
    [t('Model'), entry.model ? `${entry.model.provider} / ${entry.model.modelId}` : '-'],
    [t('Tokens'), total ? `${total} (${usage?.input ?? 0} in · ${usage?.output ?? 0} out)` : '-'],
    [t('Cache'), cache && total ? `${Math.round(((usage?.cacheRead ?? 0) / total) * 100)}% (${usage?.cacheRead ?? 0} read · ${usage?.cacheWrite ?? 0} write)` : '-'],
    [t('Cost'), usage?.costUsd ? `$${usage.costUsd.toFixed(4)}` : '-'],
  ];
}

/** The entries under a heading for each day, in the order given (newest first). */
export function byDay(entries: readonly HistoryEntry[], dayOf: (entry: HistoryEntry) => string): {day: string; entries: HistoryEntry[]}[] {
  const days: {day: string; entries: HistoryEntry[]}[] = [];
  for (const entry of entries) {
    const day = dayOf(entry);
    if (days.at(-1)?.day === day) days.at(-1)!.entries.push(entry);
    else days.push({day, entries: [entry]});
  }
  return days;
}

/** The run's conversation as text: an assistant message that is only DONE or NONE is left out. */
export function conversation(entry: Pick<HistoryEntry, 'messages'>): {role: string; text: string; at?: number}[] {
  return (entry.messages ?? [])
    .map(message => ({role: message.role ?? 'assistant', ...(message.timestamp === undefined ? {} : {at: message.timestamp}), text: (typeof message.content === 'string' ? message.content : (message.content ?? []).map(part => part.text ?? '').join('')).trim()}))
    .filter(message => message.text !== '' && !(message.role === 'assistant' && /^(DONE|NONE)$/.test(message.text)));
}

/** Presentation only. Month groups never change a file's path, editor content or sort order. */
export function calendarTree(nodes: TreeNode[]): TreeNode[] {
  return nodes.map(node => {
    if (node.file) return node;
    const children = calendarTree(node.children);
    if (!['daily', 'episodic'].includes(node.name) || children.length <= 7) return {...node, children};
    const groups = new Map<string, TreeNode>();
    const grouped: TreeNode[] = [];
    for (const child of children) {
      const month = child.file && /^(\d{4}-(?:0[1-9]|1[012]))-\d\d\.md$/.exec(child.name)?.[1];
      if (!month) {
        grouped.push(child);
        continue;
      }
      let group = groups.get(month);
      if (!group) {
        const name = new Date(`${month}-01T00:00:00`).toLocaleDateString(undefined, {month: 'long', year: 'numeric'});
        group = {path: `${node.path}/.month-${month}`, name, children: [], month: true};
        groups.set(month, group);
        grouped.push(group);
      }
      group.children.push(child);
    }
    return {...node, children: grouped};
  });
}

/** Only the timestamped daily log format gets disclosures. Free-form pages stay whole Markdown documents. */
export function dailyEntries(path: string, content: string) {
  const day = /(?:^|\/)(?:daily|episodic)\/(\d{4}-\d\d-\d\d)\.md$/.exec(path)?.[1];
  if (!day || /^ {0,3}(?:```|~~~)/m.test(content)) return;
  const headers = Array.from(content.matchAll(/^#{2,3} +(\d\d:\d\d)(?: +[—–-] +(.+))?$/gm));
  if (!headers.length || content.slice(0, headers[0]!.index).trim() !== '# ' + day) return;
  return headers.map((header, index) => {
    const text = content.slice(header.index + header[0].length, headers[index + 1]?.index).trim();
    // Exact footer written by memory/extract.mjs. Free-form references stay in the note.
    const source = /\n\nReference: sessions\.get\("([A-Za-z0-9_-]+)"\)$/.exec(text);
    const body = source ? text.slice(0, source.index) : text;
    return {time: header[1]!, title: header[2]?.trim() || body.split('\n')[0] || t('Note'), body,
      ...(source ? {session: source[1]} : {})};
  });
}
