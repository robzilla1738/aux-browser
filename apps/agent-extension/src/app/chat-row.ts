import {githubDraftId} from '../chat/code/github-task.ts';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {plainText} from '../chat/plain-text.ts';
import {t} from '../strings/t.ts';
import {terminalTabOf, type TerminalTab} from '../platform/terminal-tab.ts';
import {parseAuxLink} from '../platform/aux-links.ts';

dayjs.extend(relativeTime);

export type ChatItem = {
  id: string;
  title?: string;
  /** Already the first question of an `ask-user-question` suspension, the message of an `action-confirmation`, else the last assistant text. */
  previewText?: string;
  updatedAt: string;
  status: 'idle' | 'running' | 'suspended' | 'aborted' | 'errored' | 'interrupted' | (string & {});
  /** Only ever true for an idle chat. */
  unread?: boolean;
  pinned?: boolean;
  routine?: {id: string; name: string; scheduleLabel?: string};
  suspension?: Suspension | null;
  error?: {title?: string} | null;
  trigger?: {type?: string; source?: string; routineId?: string; compare?: {id: string; index: number}} | null;
  channel?: {name: string};
  projectId?: string | null;
  /** An agent-started idle chat with coding work still pending. */
  waiting?: boolean;
  isCoder?: boolean;
  /** The model it runs on, where the page knows it: a coding tool's CLI offers the ways back to that tool. */
  model?: {provider: string; modelId: string};
  /** The row stands for a message sent to several models at once, as the daemon lists a group (`compare: 'lead'`): its
   * group, and how many of its chats in this Project are not archived. */
  compared?: {id: string; count: number};
  /** Server-owned lifecycle fields (omitted when unset). */
  settledAt?: string | null;
  snoozedUntil?: string | null;
  snoozeWakeOn?: readonly ('timer' | 'error' | 'approval' | 'pr')[];
  groupId?: string | null;
  groupName?: string | null;
  needsYouReason?: 'approval' | 'secret' | 'answer' | 'error' | 'pr-ready' | null;
  /** What the chat asks of the person and since when (vendor/aux-daemon/stores/chatInbox.mjs); absent when nothing. */
  inbox?: Inbox;
  /** Where a coding chat works: its folder, its branch, and whether that folder is a worktree (a path or a flag). */
  cwd?: string | null;
  branch?: string | null;
  worktree?: string | boolean | null;
};

/** What a suspended chat waits on. `toolCallId` and `id` (or `suspensionId`) answer it; a preview row may leave them out. */
export type Suspension = {id?: string; suspensionId?: string; toolCallId?: string; kind: 'approval' | 'action-confirmation' | 'ask-user-question' | 'secret-request' | (string & {}); request?: unknown};

/* See THIRD_PARTY.md for applicable source credits. */
export type InboxStatus = 'approval' | 'question' | 'failed' | 'working' | 'plan' | 'done';
/** `since`: when it started asking, working or ended (ms); `waiting`: working only on background work or sub-chats. */
export type Inbox = {status: InboxStatus; since: number; waiting?: true};

/** A row's status mark; `since` (ms) when it shows a running timer. */
export type Mark = {kind: 'badge'; text: string; since?: number} | {kind: 'unread'}
  | {kind: 'pill'; tone: 'waiting' | 'failed' | 'running' | 'plan'; text: string; since?: number} | undefined;
const AWAITING: Record<string, string> = {
  'action-confirmation': t('Awaiting review'),
  approval: t('Awaiting approval'),
  'ask-user-question': t('Awaiting answer'),
  'secret-request': t('Awaiting secret'),
};
/** The inbox status as a mark: what it asks with how long it has asked, a failure, the work with how long it has run, a
 * plan to build, an unseen reply. */
function inboxMark(chat: ChatItem, inbox: Inbox): Mark {
  const {status, since} = inbox;
  if (status === 'approval' || status === 'question') return {kind: 'badge', text: AWAITING[chat.suspension?.kind ?? ''] ?? (status === 'question' ? t('Awaiting answer') : t('Awaiting approval')), since};
  if (status === 'failed') return {kind: 'pill', tone: 'failed', text: chat.status === 'aborted' ? t('Aborted') : t('Failed')};
  if (status === 'working') return inbox.waiting ? {kind: 'pill', tone: 'waiting', text: t('Waiting'), since} : {kind: 'pill', tone: 'running', text: t('Working'), since};
  if (status === 'plan') return {kind: 'pill', tone: 'plan', text: t('Plan ready')};
  return {kind: 'unread'};
}
/** What a chat needs, else that it is unread, else its status: the first that applies. The daemon's inbox status says it
 * when given; a row without one (an older list) reads it from the record. */
export function statusMark(chat: ChatItem): Mark {
  if (chat.inbox) return inboxMark(chat, chat.inbox);
  const awaiting = chat.status === 'suspended' ? AWAITING[chat.suspension?.kind ?? ''] : undefined;
  if (awaiting) return {kind: 'badge', text: awaiting};
  if (chat.unread) return {kind: 'unread'};
  if (chat.status === 'suspended') return {kind: 'pill', tone: 'waiting', text: t('Waiting')};
  if (chat.status === 'aborted' || chat.status === 'errored') return {kind: 'pill', tone: 'failed', text: chat.status === 'errored' ? t('Failed') : t('Aborted')};
  return chat.status === 'running' ? {kind: 'pill', tone: 'running', text: t('Running')} : undefined;
}
/** The row's status for its styles. */
export const rowStatus = (chat: ChatItem): 'waiting' | 'error' | 'running' | undefined => (chat.status === 'suspended' ? 'waiting' : chat.status === 'aborted' || chat.status === 'errored' ? 'error' : chat.status === 'running' ? 'running' : undefined);

/** How long since `since`, as a running timer reads: "40s", "2m 14s", "1h 05m", "3d 4h". */
export function elapsed(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days) return t('{1}d {2}h', days, hours % 24);
  if (hours) return t('{1}h {2}m', hours, String(minutes % 60).padStart(2, '0'));
  return minutes ? t('{1}m {2}s', minutes, seconds % 60) : t('{1}s', seconds);
}

const KNOWN = ['idle', 'running', 'suspended', 'aborted', 'errored', 'interrupted'];
/** The preview line: why a chat failed or what it waits for, a status the page does not know, else the chat's last text. */
export function previewOf(chat: ChatItem): string {
  if (chat.status === 'errored') return chat.error?.title || t('Task failed');
  // The daemon already gives a review's message or the first question as the preview; an approval has neither.
  if (chat.status === 'suspended') return (chat.suspension?.kind === 'approval' ? '' : chat.previewText) || t('Waiting for your approval');
  // A reply's preview is its markdown: shown as the words a reader sees, not its marks.
  return KNOWN.includes(chat.status) ? plainText(chat.previewText ?? '') : chat.status;
}
export const titleOf = (chat: ChatItem): string => chat.title || t('New chat');

const withoutTrailingSlash = (path: string) => path.replace(/\/+$/, '');
/** The branch or worktree a coding chat works on, for its row: its branch, else the folder's name when the folder is a
 * worktree (under a `worktrees` folder, or flagged as one and not the Project's own folder). */
export function worktreeBadgeOf(chat: ChatItem, projectWorkspacePath?: string | null): string | null {
  if (chat.branch) return chat.branch;
  const cwd = chat.cwd ? withoutTrailingSlash(chat.cwd) : '';
  if (!cwd) return null;
  const isWorktree = cwd.includes('/worktrees/') || (Boolean(chat.worktree) && cwd !== withoutTrailingSlash(projectWorkspacePath ?? ''));
  return isWorktree ? cwd.split('/').at(-1) || null : null;
}

/** What a Needs you row can answer in place: an approval, a confirmation or a question; else nothing. */
const NEEDS_YOU_KINDS = ['approval', 'action-confirmation', 'ask-user-question'] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];
export const isNeedsYouKind = (kind: string | undefined): kind is NeedsYouKind => NEEDS_YOU_KINDS.includes(kind as NeedsYouKind);
export function needsYouKindOf(chat: ChatItem): NeedsYouKind | undefined {
  const kind = chat.suspension?.kind;
  if (isNeedsYouKind(kind)) return kind;
  return chat.needsYouReason === 'approval' ? 'approval' : chat.needsYouReason === 'answer' ? 'ask-user-question' : undefined;
}
/** Whether a suspension carries what `sessions.resolveSuspension` needs. */
export const isAnswerable = (suspension: Suspension | null | undefined): suspension is Suspension & {toolCallId: string} =>
  Boolean(suspension?.toolCallId && (suspension.id ?? suspension.suspensionId));
/** The reply to an approval or a confirmation: allowed (confirmed) or denied, this once. */
export const verdictOf = (kind: NeedsYouKind, isAllowed: boolean) =>
  kind === 'action-confirmation' ? {verdict: isAllowed ? 'confirm' : 'deny'} : {verdict: isAllowed ? 'allow' : 'deny', always: false};

export type Question = {question: string; header?: string; options?: {label: string; description?: string}[]; multiple?: boolean; secret?: boolean};
/** The questions an `ask-user-question` suspension asks. */
export function questionsOf(request: unknown): Question[] {
  const questions = (request as {questions?: unknown} | null | undefined)?.questions;
  return Array.isArray(questions) ? questions.filter((each): each is Question => typeof each?.question === 'string') : [];
}
/** The reply to one question: the text, and which option it is when it is one. */
export const answerOf = (question: Question, answer: string, picked?: number) =>
  ({answers: [{header: question.header ?? question.question, answer, ...(question.options?.length ? {selectedIndices: picked === undefined ? [] : [picked]} : {})}]});

/** The browser uses the document title for both the tab and its tooltip. Keep the full saved title inside the chat. */
export function chatTabTitle(title: string): string {
  const line = (title.trim().split(/\r?\n/, 1)[0] ?? '').replace(/\s+/g, ' ');
  // Titles can contain serialized results after the readable subject, including truncated JSON.
  const payload = line.search(/\[\s*[\[{"]|\{\s*"/);
  const subject = (payload > 0 ? line.slice(0, payload).trimEnd() : line) || t('New chat');
  const characters = [...subject];
  if (characters.length <= 48) return subject;
  const excerpt = characters.slice(0, 47).join('');
  const space = excerpt.lastIndexOf(' ');
  return (space >= 32 && characters[47] !== ' ' ? excerpt.slice(0, space) : excerpt.trimEnd()) + '…';
}
/** The marks beside a title, each only when it applies: a stand-alone routine's chat, a pin, Remote Control, Aux Code. */
export const titleMarks = (chat: ChatItem) => ({isRoutine: chat.trigger?.type === 'standalone-routine', isPinned: chat.pinned === true, isRemote: chat.trigger?.source === 'remote', isCode: chat.isCoder === true});

const DAY_MS = 86_400_000;
const startOfDay = (at: number): number => new Date(at).setHours(0, 0, 0, 0);
export function dayHeading(updatedAt: string, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(Date.parse(updatedAt))) / DAY_MS);
  if (days <= 0) return t('Today');
  if (days === 1) return t('Yesterday');
  if (days < 7) return t('Previous 7 days');
  if (days < 30) return t('Previous 30 days');
  return t('Older');
}

export const ago = (updatedAt: string, now: number): string => dayjs(updatedAt).from(dayjs(now));
/** The chats under day headings, in the order given (latest change first). */
export function byDay(chats: readonly ChatItem[], now: number): {heading: string; chats: ChatItem[]}[] {
  const groups: {heading: string; chats: ChatItem[]}[] = [];
  for (const chat of chats) {
    const heading = dayHeading(chat.updatedAt, now);
    if (groups.at(-1)?.heading === heading) groups.at(-1)!.chats.push(chat);
    else groups.push({heading, chats: [chat]});
  }
  return groups;
}

export type Filter = 'all' | 'needs-you' | 'chats' | 'routines' | `channel:${string}`;
/** The filter chips: All, Needs you (only when count > 0), Chats, Routines, then each channel. */
export const filtersFor = (channels: readonly string[], needsYouCount = 0): {id: Filter; label: string}[] => [
  {id: 'all', label: t('All')},
  ...(needsYouCount > 0 ? [{id: 'needs-you' as const, label: t('Needs you · {1}', needsYouCount)}] : []),
  {id: 'chats', label: t('Chats')},
  {id: 'routines', label: t('Routines')},
  ...[...new Set(channels)].map(channel => ({id: `channel:${channel}` as const, label: channel})),
];
export const isSettledChat = (chat: ChatItem): boolean => Boolean(chat.settledAt);
export const isSnoozedChat = (chat: ChatItem, now = Date.now()): boolean => {
  if (!chat.snoozedUntil) return false;
  const ms = Date.parse(chat.snoozedUntil);
  return Number.isFinite(ms) && ms > now;
};
/** The rows from `from` to `to` in the list's order, both included: what a settle drag covers. */
export function rangeOf(ids: readonly string[], from: string, to: string): string[] {
  const start = ids.indexOf(from), end = ids.indexOf(to);
  if (start < 0) return [];
  if (end < 0) return [from];
  return ids.slice(Math.min(start, end), Math.max(start, end) + 1);
}
/** How long Undo is offered after a settle. */
export const SETTLE_UNDO_MS = 5000;
/** On the Working shelf: running, or waiting on its background work and sub-chats. */
export const isWorkingChat = (chat: ChatItem): boolean => (chat.inbox ? chat.inbox.status === 'working' : chat.status === 'running');
export const isNeedsYouChat = (chat: ChatItem, now = Date.now()): boolean =>
  !isSettledChat(chat) &&
  !isSnoozedChat(chat, now) &&
  (Boolean(chat.needsYouReason) ||
    (chat.status === 'suspended' && Boolean(chat.suspension?.kind)) ||
    chat.status === 'errored');
export const needsYouReasonLabel = (reason: ChatItem['needsYouReason']): string | undefined =>
  reason === 'approval' ? t('Awaiting approval')
    : reason === 'secret' ? t('Awaiting secret')
      : reason === 'answer' ? t('Awaiting answer')
        : reason === 'error' ? t('Failed')
          : reason === 'pr-ready' ? t('PR ready')
            : undefined;
export function partitionThreadGroups(chats: readonly ChatItem[]): {
  grouped: {id: string; name: string; chats: ChatItem[]}[];
  ungrouped: ChatItem[];
} {
  const byId = new Map<string, {id: string; name: string; chats: ChatItem[]}>();
  const ungrouped: ChatItem[] = [];
  for (const chat of chats) {
    if (chat.groupId) {
      let bucket = byId.get(chat.groupId);
      if (!bucket) {
        bucket = {id: chat.groupId, name: chat.groupName || t('Group'), chats: []};
        byId.set(chat.groupId, bucket);
      }
      bucket.chats.push(chat);
    } else {
      ungrouped.push(chat);
    }
  }
  return {grouped: [...byId.values()], ungrouped};
}
export const matches = (chat: ChatItem, filter: Filter, now = Date.now()): boolean => (
  filter === 'all' ? true
    : filter === 'needs-you' ? isNeedsYouChat(chat, now)
      : filter === 'routines' ? Boolean(chat.routine)
        : filter === 'chats' ? !chat.routine && !chat.channel
          : chat.channel?.name === filter.slice('channel:'.length)
);

export const PAGE = 30;
export const POLL_MS = 5_000;
export const SEARCH_WAIT_MS = 250;
/** A burst of the daemon's events is one more read, after this pause. */
export const REREAD_AFTER_MS = 250;
/** The most rows the daemon gives in one answer (`sessionPreviewItemsOptionsSchema`). */
export const LARGEST_ANSWER = 200;
/** The status filter's choices as the daemon's statuses: Failed is a chat that failed or was aborted. */
const STATUSES: Record<string, string[]> = {running: ['running'], suspended: ['suspended'], errored: ['errored', 'aborted']};
export const hasStatus = (chat: ChatItem, status: string): boolean => !status || (STATUSES[status] ?? [status]).includes(chat.status);
/** What is asked of the daemon, without the rows to take. It filters what it can itself: the search, the status, and the
 * Routines chip down to routine chats; the Chats and channel chips it has no filter for, and the page picks those out. */
export const listRequest = (accountId: number, search: string, more: {projectId?: string; filter?: Filter; status?: string} = {}) => ({
  accountId,
  order: 'desc' as const,
  routines: 'include' as const,
  ...(more.projectId ? {projectId: more.projectId} : {}),
  ...(search.trim() ? {q: search.trim()} : {}),
  ...(more.status && STATUSES[more.status] ? {statuses: STATUSES[more.status]} : {}),
  ...(more.filter === 'routines' ? {standaloneRoutines: 'only' as const} : {}),
  // A message sent to several models is one row, unless a search or a status picks out the chats themselves.
  ...(!search.trim() && !more.status ? {compare: 'lead' as const} : {}),
});

/** The first `wanted` chats that match, whether there are more, and every channel met on the way (for the chips).
 * With nothing for the page to pick out it is one window from the top, as before: `wanted` and one more. With a chip the
 * daemon cannot filter by, the list is read on, 200 at a time, until enough match or it ends: a filter is over the whole
 * list, never over the rows that happened to be loaded. */
export async function readChats(ask: (rows: {limit: number; cursor?: number}) => Promise<ChatItem[]>, wanted: number, isMatch?: (chat: ChatItem) => boolean): Promise<{chats: ChatItem[]; hasMore: boolean; channels: string[]}> {
  const found = new Map<string, ChatItem>();
  const channels = new Set<string>();
  for (let cursor = 0; ; ) {
    const limit = isMatch ? LARGEST_ANSWER : Math.min(wanted + 1 - found.size, LARGEST_ANSWER);
    const rows = await ask({limit, ...(cursor ? {cursor} : {})});
    for (const chat of rows) {
      if (chat.channel?.name) channels.add(chat.channel.name);
      if (!isMatch || isMatch(chat)) found.set(chat.id, chat);
    }
    cursor += rows.length;
    if (found.size > wanted || rows.length < limit) break;
  }
  const chats = [...found.values()];
  return {chats: chats.slice(0, wanted), hasMore: chats.length > wanted, channels: [...channels]};
}
/** The list is asked for again while any listed chat is running or waiting. */
export const isActive = (chats: readonly ChatItem[]): boolean => chats.some(chat => chat.status === 'running' || chat.status === 'suspended');

export type Route =
  | TerminalTab
  | {accountId: string; page: 'chats'; filter?: Filter | undefined; selected?: string[]; continueIn?: ContinueIn}
  | {accountId: string; page: 'compare'; groupId: string}
  | {accountId: string; page: 'chat'; chatId: string; target?: import('../chat/runs.ts').MessageTarget; action?: ChatOpening}
  | {accountId: string; page: 'new'; projectId: string | null; picksProject: boolean; githubTaskId?: string; diagnosticId?: string; deskId?: string}
  | {accountId: string; page: 'projects'; isCreating: boolean; cloneSource?: string}
  | {accountId: string; page: 'github-inbox'}
  /** The worktree cockpit: a Project's chats side by side, or every Project's. */
  | {accountId: string; page: 'cockpit'; projectId?: string}
  | {accountId: string; page: 'audio-brain'; sessionId?: string}
  | {accountId: string; page: 'swarm'; swarmId?: string}
  | {accountId: string; page: 'project'; projectId: string};
/** The Code card's chat actions a chat's address may ask for as it opens (`?action=`): the agent panel opens a coding chat
 * in its full page at the place one of them asks for (CodeCard's ask). */
export const CODE_OPENINGS = ['changes', 'commit', 'push', 'pr', 'review', 'worktree'] as const;
export type CodeOpening = (typeof CODE_OPENINGS)[number];
const isCodeOpening = (value: string | null): value is CodeOpening => CODE_OPENINGS.includes(value as CodeOpening);
/** What else a chat's address may ask for as it opens: its plan panel (the panel beside a tab opens it so). */
export type ChatOpening = CodeOpening | 'plan-panel';
const isChatOpening = (value: string | null): value is ChatOpening => isCodeOpening(value) || value === 'plan-panel';
/** An aux://continue link's ask: which tool's session to bring into Aux, or which folder's. The
 * Library page hands it to the importer as an `aux:continue-in-aux` event. */
export type ContinueIn = {tool?: string; session?: string; folder?: string};
const continueOf = (params: URLSearchParams): ContinueIn | undefined => params.get('continue') === null ? undefined
  : {...(params.get('tool') ? {tool: params.get('tool')!} : {}), ...(params.get('session') ? {session: params.get('session')!} : {}), ...(params.get('folder') ? {folder: params.get('folder')!} : {})};

export function routeOf(hash: string): Route | undefined {
  const terminal = terminalTabOf(hash);
  if (terminal) return terminal;
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const [, accountId, section, id] = /^\/u\/([^/]+)\/(tasks|projects|compare|audio-brain|swarm)(?:\/([^/]+))?\/?$/.exec(path) ?? [];
  if (!accountId || (section === 'compare' && !id)) return undefined;
  if (section === 'compare') return {accountId, page: 'compare', groupId: decodeURIComponent(id!)};
  if (section === 'audio-brain') return {accountId, page: 'audio-brain', ...(id ? {sessionId: decodeURIComponent(id)} : {})};
  if (section === 'swarm') return {accountId, page: 'swarm', ...(id ? {swarmId: decodeURIComponent(id)} : {})};
  const params = new URLSearchParams(query);
  if (section === 'tasks' && id === 'new') {
    const githubTaskId = githubDraftId(params.get('githubTask'));
    const diagnosticId = githubDraftId(params.get('diagnostics'));
    const deskId = githubDraftId(params.get('desk'));
    return {accountId, page: 'new', projectId: params.get('projectId'), picksProject: params.get('pick') === 'project',
      ...(githubTaskId ? {githubTaskId} : diagnosticId ? {diagnosticId} : deskId ? {deskId} : {})};
  }
  if (section === 'tasks' && id) {
    const turnId = params.get('turnId'), role = params.get('role'), action = params.get('action');
    return {accountId, page: 'chat', chatId: decodeURIComponent(id),
      ...(turnId && (role === 'user' || role === 'assistant') ? {target: {turnId, role, query: params.get('q') ?? ''}} : {}),
      ...(isChatOpening(action) ? {action} : {})};
  }
  if (section === 'tasks') {
    const continueIn = continueOf(params);
    return {accountId, page: 'chats', ...(params.get('filter') ? {filter: params.get('filter') as Filter} : {}), ...(params.get('select') ? {selected: params.get('select')!.split(',')} : {}), ...(continueIn ? {continueIn} : {})};
  }
  if (params.get('view') === 'cockpit') return {accountId, page: 'cockpit', ...(id ? {projectId: decodeURIComponent(id)} : {})};
  if (id) return {accountId, page: 'project', projectId: decodeURIComponent(id)};
  if (params.get('view') === 'github-inbox') return {accountId, page: 'github-inbox'};
  return {
    accountId, page: 'projects', isCreating: params.get('mode') === 'create',
    ...(params.get('mode') === 'clone' ? {cloneSource: params.get('source') ?? ''} : {}),
  };
}

/**
 * Addresses the app answers by going elsewhere (extension-surfaces.md, `main.html`'s routes): the root to a new
 * chat; a browser profile to its account (an id that is not digits is 0), the rest and the query kept; a
 * channel's conversations to the Chats page showing that channel. Every one replaces, so none adds history.
 */
export function redirectOf(hash: string, accountId: string): string | undefined {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  if (path === '' || path === '/') return `/u/${accountId}/tasks/new`;
  const profile = /^\/profile\/([^/]+)(\/.*)?$/.exec(path);
  if (profile) return `/u/${/^\d+$/.test(profile[1]!) ? profile[1] : '0'}${profile[2] ?? ''}${query ? `?${query}` : ''}`;
  // An Aux link the browser opened (aux://chat/<id>, aux://project/<id>, aux://continue?…; native deep links) is its page here.
  if (path === '/link') return linkTarget(new URLSearchParams(query).get('to') ?? '', accountId);
  const channel = /^\/u\/([^/]+)\/experimental\/v2(?:\/channels(?:\/([^/]+))?)?\/?$/.exec(path);
  if (channel) return `/u/${channel[1]}/tasks/${channel[2] ? `?${new URLSearchParams({filter: `channel:${decodeURIComponent(channel[2])}`})}` : ''}`;
  return undefined;
}

/** Where an Aux link goes in the app: a chat's page, a Project's, or the Library with a continue ask; any other the Library. */
function linkTarget(to: string, accountId: string): string {
  const link = parseAuxLink(to), base = `/u/${accountId}`;
  if (link?.kind === 'chat') return `${base}/tasks/${encodeURIComponent(link.id)}`;
  if (link?.kind === 'project') return `${base}/projects/${encodeURIComponent(link.id)}`;
  if (link?.kind === 'continue') return `${base}/tasks/?${new URLSearchParams({continue: '', ...(link.tool ? {tool: link.tool} : {}), ...(link.session ? {session: link.session} : {}), ...(link.folder ? {folder: link.folder} : {})})}`;
  return `${base}/tasks/`;
}

/** Whether the app itself serves an address; anything else opens the page that does (platform/pages.ts). */
export const isAppAddress = (path: string): boolean => routeOf(`#${path}`) !== undefined || /^\/u\/[^/?]+\/?(\?.*)?$/.test(path);
