/** The sidebar's recent tasks, per account: pinned tasks, the newest unpinned ones up to the
 * account's limit including completed CLI tasks, plus CLI tasks still running or waiting. Kept in the supplied caches,
 * which the bundle clears when tasks change, and rebuilt from the task store on demand.
 * `library` is the swipe-in Library's view: the same tasks grouped by Project, without the limit,
 * each coding chat with a second line: its branch, the branch's pull request and the agent on it.
 * `chromeFeed` answers the native Library and chats feed: each reply carries a `revision`, so a poll that
 * names it with `since` is answered `{unchanged: true, revision}`, and every row keeps the supplied `status`
 * beside its `state` (stores/chatState.mjs, added to the bundle's sidebar row), and both carry `needsYou`.
 * `searchChats` and `chromeSearch` are full-text search over chats (chat-search.mjs has the contract).
 * The feeds are an inbox (chatInbox.mjs): a row that asks something of the person carries `inbox` ({status, since}), a
 * settled one `settled: true`, and a feed with any `shelves` ({working, needsYou}: ids, Needs you in priority order).
 * `menuBar` is the Mac menu bar item's list: what needs the person, what runs, and unread completions. */
import {existsSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {NEEDS_YOU, chatState, createFeed, feedReply, storedRead} from './chatState.mjs';
import {activityPage, withLibraryActivity} from '../library-activity.mjs';
import {createChatSearch} from '../chat-search.mjs';
import {BLOCKING, byUrgency, inboxIndex, needsAttention, shelvesOf, withInbox} from './chatInbox.mjs';

/** The git directory of a folder's repository, or undefined: the first `.git` up from the folder (a
 * worktree's file names its directory). The search stops at the home folder: a repository there would
 * claim every chat folder under it. */
export function gitDirOf(cwd, home = homedir()) {
  for (let folder = cwd && path.resolve(cwd); folder; folder = path.dirname(folder)) {
    if (folder === home && cwd !== home) return undefined;
    const dotGit = path.join(folder, '.git');
    if (existsSync(dotGit)) {
      try {
        return statSync(dotGit).isDirectory() ? dotGit
          : path.resolve(folder, /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim() ?? '');
      } catch {
        return undefined;
      }
    }
    if (path.dirname(folder) === folder) return undefined;
  }
  return undefined;
}

/** The branch a git directory's HEAD is on (a short commit when detached), or undefined. */
export function branchAt(gitDir) {
  try {
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? (/^[0-9a-f]{7,}$/.test(head) ? head.slice(0, 7) : undefined);
  } catch {
    return undefined;
  }
}

/** The branch a folder's repository is on, or undefined. */
export function branchOf(cwd, home = homedir()) {
  const gitDir = gitDirOf(cwd, home);
  return gitDir ? branchAt(gitDir) : undefined;
}

/** The coding agents a chat can run on, by the model's provider, as the Library names them. */
const AGENTS = Object.freeze({'openai-codex': 'Codex', 'claude-code': 'Claude Code', 'cursor-cli': 'Cursor', 'grok-cli': 'Grok Build',
  'opencode-cli': 'OpenCode', 'copilot-cli': 'Copilot', 'gemini-cli': 'Gemini CLI', 'local-agent-cli': 'Custom agent'});
const PR_STATES = Object.freeze({open: 'open', draft: 'draft', merged: 'merged', closed: 'closed'});
const CHECKS = Object.freeze({failing: 'checks failing', pending: 'checks running', passing: 'checks passed'});

/** A coding chat's second line in the Library: branch, pull request and its checks while it is open, agent. */
export function codeDetail({branch, pr, provider}) {
  const checks = pr?.state === 'open' || pr?.state === 'draft' ? CHECKS[pr?.checks] : undefined;
  return [branch, pr?.number && `PR #${pr.number}${PR_STATES[pr.state] ? ` ${PR_STATES[pr.state]}` : ''}`, checks, AGENTS[provider]].filter(Boolean).join(' · ');
}

/** When a chat was last worked in: its latest run's start, else its creation (the lists' own order). */
export const activeAt = chat => new Date(chat.latestRun?.startedAt ?? chat.createdAt ?? 0).getTime() || 0;

/** Tasks the Library lists per Project, and for tasks in no Project; beyond it the Project's page has the rest. */
export const LIBRARY_PER_PROJECT = 50;

/** How long a folder's repository and a repository's branch are trusted before they are read again. */
const REPOSITORY_TTL_MS = 60_000, BRANCH_TTL_MS = 5000;
/** Events that change a row of the Library or the chats feed; anything else shows within the feeds' TTL. */
const FEED_EVENTS = ['session:created', 'session:updated', 'session:deleted', 'session:tabs-updated', 'routine:changed'], FEED_KINDS = ['library', 'activity', 'chats', 'menu'];

export function create({stateDb, stores: {recentSessions: r}}, {home} = {}) {
  const repositories = new Map(), branches = new Map();
  const fresh = (cache, key, ttl, read) => {
    let entry = cache.get(key);
    if (!entry || Date.now() - entry.at > ttl) cache.set(key, entry = {at: Date.now(), value: read()});
    return entry.value;
  };
  /** A folder's branch: its repository is found again each minute, and each repository's HEAD read at most
   * every five seconds however many chats share it. */
  const branchFor = cwd => {
    const gitDir = fresh(repositories, cwd, REPOSITORY_TTL_MS, () => gitDirOf(cwd, home));
    return gitDir ? fresh(branches, gitDir, BRANCH_TTL_MS, () => branchAt(gitDir)) : undefined;
  };
  /** A chat as the Library shows it: a coding chat with its branch, the branch's pull request (the code
   * namespace reads it in the background) and its agent. */
  const withBranch = accountId => item => {
    if (!item.cwd) return item;
    const branch = branchFor(item.cwd);
    if (!branch) return item;
    const pr = globalThis.__auxCode?.prFor?.(item.cwd, branch, accountId, item) ?? null;
    return {...item, branch, detail: codeDetail({branch, pr, provider: item.model?.provider})};
  };
  /** A list read from the account's database, kept until the database changes (chatState.mjs storedRead). */
  const stored = (accountId, name, read) => {
    const database = stateDb?.(accountId)?.$client;
    return database ? storedRead(database, name, read) : read();
  };
  const recent = {library: true, parent: 'root', archived: 'exclude', ephemeral: 'exclude', routines: 'exclude', coders: 'exclude', order: 'desc'};
  /** The lists' rows: a compare group is one row (stores/sessions.mjs `compare`). */
  const listed = {...recent, compare: 'lead'};
  // Within one database revision a full preview can also answer an activity
  // request. Never return a partial preview to a caller that needs full turns.
  const previews = (accountId, name, options, activityOnly) => {
    const entries = stored(accountId, options.chatSpace ? name + options.chatSpace.key : name, () => ({}));
    if (entries.full) return entries.full;
    if (activityOnly) return entries.activity ??= r.SessionStore.listPreviewItems(accountId, {...options, activityOnly: true});
    entries.full = r.SessionStore.listPreviewItems(accountId, options);
    entries.activity = undefined;
    return entries.full;
  };
  const cliTasksOf = (accountId, activityOnly = false, chatSpace) => previews(accountId, 'cli-tasks',
    {...recent, chatSpace, ephemeral: 'only', statuses: ['running', 'suspended', 'idle']}, activityOnly).filter(r.shouldSurfaceCliEphemeral);
  const withCliTasks = (cliTasks, items) => {
    const byId = new Map();
    for (const item of [...cliTasks, ...items]) byId.set(item.id, item);
    return [...byId.values()].sort(r.compareSessionListOrder);
  };
  // Apply the person's Recents setting after merging. Unread completions used to bypass it
  // indefinitely. Keep ongoing work reachable even when it falls outside the recent window.
  // The Library and Mini have their own lists and retain all the same rows as before.
  const sidebarRecents = (accountId, activityOnly, chatSpace) => {
    const limit = Number(r.settings(accountId).get('sidebarRecentChatLimit'));
    const items = withCliTasks(cliTasksOf(accountId, activityOnly, chatSpace),
      previews(accountId, `recents:${limit}`, {...listed, chatSpace, pinned: 'exclude', limit}, activityOnly));
    const mark = markRow(accountId);
    let completed = 0;
    return items.filter(row => {
      const state = chatState(mark(row));
      if (state === 'working' || state === 'waiting' || NEEDS_YOU.includes(state) || r.hasRunningWork?.(accountId, row.id)) return true;
      return ++completed <= limit;
    });
  };
  const loadCache = accountId => {
    const pinned = previews(accountId, 'pinned', {...listed, pinned: 'only'}, false);
    const recents = sidebarRecents(accountId, false);
    r.chatsCache.set(accountId, {pinned, recents});
    r.cache.set(accountId, recents);
  };
  /** Marks a chat that waits on an armed automation, for its state; one query per list. */
  /** A row's source with what its state needs beyond the row: an armed automation, and an ephemeral CLI chat's visit. */
  const markRow = accountId => {
    const waiting = new Set(stored(accountId, 'waiting', () => r.SessionStore.listWaitingForEvents?.(accountId) ?? []));
    return item => {
      const seenAt = r.SessionStore.auxSeenAt(item.id);
      return waiting.has(item.id) || seenAt ? {...item, ...waiting.has(item.id) ? {waitingForEvents: true} : {}, ...seenAt ? {seenAt} : {}} : item;
    };
  };
  const listChats = (accountId, {activityOnly = false, chatSpace} = {}) => {
    const mark = markRow(accountId);
    if (activityOnly || chatSpace) {
      const pinned = previews(accountId, 'pinned', {...listed, chatSpace, pinned: 'only'}, activityOnly);
      const recents = sidebarRecents(accountId, activityOnly, chatSpace);
      return {pinned: pinned.map(mark), recents: recents.map(mark)};
    }
    if (!r.chatsCache.has(accountId)) loadCache(accountId);
    const {pinned = [], recents = []} = r.chatsCache.get(accountId) ?? {};
    return {pinned: pinned.map(mark), recents: recents.map(mark)};
  };
  /** Pinned tasks; each unarchived Project, most recently active first, with its newest tasks; and the tasks
   * in no Project. Every Project's newest tasks come from one query. */
  const projectFields = project => ({id: project.id, name: project.name, icon: project.icon, color: project.color,
    lastActiveAt: project.lastActiveAt ? project.lastActiveAt.getTime() : null});
  const library = (accountId, perProject = LIBRARY_PER_PROJECT, mode = 'full', chatSpace) => {
    const activityOnly = mode !== 'full', projectsOnly = mode === 'projects';
    const visible = stored(accountId, 'projects', () => r.ProjectStore.list(accountId)).filter(project => !project.archivedAt && (!chatSpace || chatSpace.hasProject(project.id)));
    if (projectsOnly && !visible.length) return {projects: []};
    const mark = projectsOnly ? item => item : markRow(accountId), cliTasks = cliTasksOf(accountId, activityOnly, chatSpace).map(mark), groups = new Map();
    for (const item of previews(accountId, `library:${perProject}`, {...listed, chatSpace, pinned: 'exclude', perProject: perProject + 1}, activityOnly)) {
      const key = item.projectId ?? null;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(mark(item));
    }
    const group = projectId => {
      const chats = withCliTasks(cliTasks.filter(task => !task.pinned && (task.projectId ?? null) === projectId), groups.get(projectId) ?? []);
      return {chats: projectsOnly ? chats.slice(0, perProject) : chats.slice(0, perProject).map(withBranch(accountId)), more: chats.length > perProject};
    };
    // Projects by their most recently worked-in chat; those with no chats last, by when they were active.
    const newest = entry => Math.max(0, ...entry.chats.map(activeAt));
    const lastActive = entry => entry.project.lastActiveAt?.getTime() ?? 0;
    const projects = visible
      .map(project => ({project, ...group(project.id)}))
      .sort((a, b) => (newest(b) > 0) - (newest(a) > 0) || (newest(b) || lastActive(b)) - (newest(a) || lastActive(a)));
    if (projectsOnly) return {projects};
    const pinned = previews(accountId, 'pinned', {...listed, chatSpace, pinned: 'only'}, activityOnly);
    return {pinned: pinned.map(item => withBranch(accountId)(mark(item))), projects, loose: group(null)};
  };

  /** How many chats need the user: the Dock badge's count. */
  const needsYouOf = (accountId, chatSpace) => {
    const mark = markRow(accountId), counted = new Set();
    for (const chat of [...stored(accountId, 'needs-you' + (chatSpace?.key ?? ''), () => r.SessionStore.listPreviewItems(accountId, {...recent, chatSpace, activityOnly: true, routines: 'include', statuses: ['suspended', 'errored', 'aborted']})), ...cliTasksOf(accountId, true, chatSpace)])
      if (NEEDS_YOU.includes(chatState(mark(chat)))) counted.add(chat.id);
    return counted.size;
  };
  const search = stateDb && createChatSearch(accountId => stateDb(accountId).$client, {logger: r.logger});
  /** Full-text matches, one per chat, newest first: {sessionId, match}. */
  const searchChats = (accountId, query, options) => search ? search.search(accountId, query, options) : [];

  /** What a chat in the sidebar's bell is doing: waiting on the person, browsing a site in a tab it
   * opened, or working in its Project. Read from the chat's own tabs and Project, never its messages. */
  const activityOf = (accountId, row) => {
    if (row.state === 'approval' || row.state === 'answer') return {kind: row.state};
    if (row.state !== 'working') return undefined;
    const time = tab => new Date(tab.updatedAt ?? tab.createdAt ?? 0).getTime() || 0;
    let tabs = [];
    try { tabs = r.listSessionTabs?.(accountId, row.id, {includeChildSessions: true}) ?? []; } catch {}
    const tab = tabs.filter(tab => tab.ownership === 'owned' && /^https?:/i.test(tab.url ?? '')).sort((a, b) => time(b) - time(a))[0];
    if (tab) {
      try { return {kind: 'browsing', detail: new URL(tab.url).hostname.replace(/^www\./, '')}; } catch {}
    }
    const project = row.projectId ? r.ProjectStore.get(accountId, row.projectId) : undefined;
    return project?.name ? {kind: 'project', detail: project.name} : {kind: 'working'};
  };
  const withActivity = (accountId, rows) => (Array.isArray(rows) ? rows : []).map(row => {
    const activity = row && typeof row === 'object' ? activityOf(accountId, row) : undefined;
    return activity ? {...row, activity} : row;
  });

  /** Each chat's inbox entry by id (chatInbox.mjs), with what lives in memory: an ephemeral CLI chat's visit, and live work. */
  const inboxFor = (accountId, ids) => {
    const database = stateDb?.(accountId)?.$client;
    return database ? inboxIndex(database, {ids, seenAt: id => r.SessionStore.auxSeenAt(id),
      background: id => r.hasRunningWork?.(accountId, id) || globalThis.__auxCode?.hasBackgroundWork?.(accountId, id)}) : new Map();
  };
  /** A Library reply's rows marked by `mark`, every list of it. */
  const markLibrary = (library, mark) => ({...library, pinned: mark(library.pinned), loose: {...library.loose, chats: mark(library.loose.chats)},
    projects: library.projects.map(project => ({...project, chats: mark(project.chats)})), ...library.activityChats ? {activityChats: mark(library.activityChats)} : {}});
  const libraryRows = library => [...library.pinned, ...library.projects.flatMap(project => project.chats), ...library.loose.chats, ...library.activityChats ?? []];
  const withShelves = (value, rows) => {
    const shelves = shelvesOf(rows);
    return shelves ? {...value, shelves} : value;
  };

  /** The native feeds, one per account and kind, shared by every window that polls them. */
  const feeds = new Map(), contextMenus = new Map();
  const invalidate = (kind, accountId) => {
    const prefix = `${kind}:${accountId}`;
    for (const [key, feed] of feeds) if (key === prefix || key.startsWith(prefix + ':')) feed.invalidate();
  };
  r.EventBus?.on('code:changed', ({data}) => invalidate('activity', data?.accountId));
  // A branch or pull request changed (code-status.mjs): the Library shows it now, not at its next rebuild.
  r.EventBus?.on('code:branch-changed', () => {
    branches.clear();
    for (const [key, feed] of feeds) if (!key.startsWith('chats:')) feed.invalidate();
  });
  for (const event of FEED_EVENTS) r.EventBus?.on(event, ({data}) => {
    for (const kind of FEED_KINDS) invalidate(kind, data?.accountId);
  });
  /** The native Library, rows by `toRow` (the bundle's sidebar row). A coding chat's row has a second line,
   * `detail`; `activeAt` places it under Today, Yesterday and so on. */
  const chromeLibrary = (accountId, toRow, chatSpace) => {
    const shown = library(accountId, LIBRARY_PER_PROJECT, 'native', chatSpace);
    const row = chat => Object.assign(toRow(chat), {activeAt: activeAt(chat)}, chat.detail ? {detail: chat.detail} : {});
    return {pinned: shown.pinned.map(row),
      projects: shown.projects.map(({project, chats, more}) => ({...projectFields(project), more, chats: chats.map(row)})),
      loose: {more: shown.loose.more, chats: shown.loose.chats.map(row)}};
  };

  return {
    loadCache,
    list(accountId, chatSpace) {
      if (chatSpace) return sidebarRecents(accountId, false, chatSpace);
      if (!r.cache.has(accountId)) loadCache(accountId);
      return [...r.cache.get(accountId) ?? []];
    },
    listChats,
    library,
    chromeLibrary,
    chromeProjects: (accountId, chatSpace) => library(accountId, LIBRARY_PER_PROJECT, 'projects', chatSpace).projects.map(({project}) => projectFields(project)),
    /** Each chat's inbox entry by id: what the chat lists (sessions.listPreviewItems) add to their rows. */
    inboxIndex: inboxFor,
    searchChats,
    /** The native Library's search: each matching chat's Library row with the message that matched. Archived chats,
     * which the Library doesn't list, only when `archived` (the route's `archived=1`). */
    chromeSearch(accountId, query, limit, toRow, archived = false, chatSpace) {
      const matches = searchChats(accountId, query, {limit: Math.min(200, Math.max(1, Number(limit) || 50)), archived, visible: chatSpace?.includes});
      if (!matches.length) return {chats: []};
      const mark = markRow(accountId), items = new Map(r.SessionStore.listPreviewItems(accountId,
        {library: true, chatSpace, parent: 'root', archived: archived ? 'include' : 'exclude', ephemeral: 'exclude', routines: 'include', sessionIds: matches.map(match => match.sessionId)}).map(item => [item.id, item]));
      return {chats: matches.filter(match => items.has(match.sessionId)).map(({sessionId, match}) => {
        const chat = withBranch(accountId)(mark(items.get(sessionId)));
        return Object.assign(toRow(chat), {activeAt: activeAt(chat), match}, chat.detail ? {detail: chat.detail} : {});
      })};
    },
    /** A native feed's reply through the route's Hono context: `build(context)` makes the whole reply, from a
     * context whose `json` returns it, only when the feed must be built again. */
    async chromeFeed(request, kind, build, settledOf, chatSpace) {
      const activity = kind === 'library' && request.req.query('activity') === '1';
      const key = `${activity ? 'activity' : kind}:${request.get('accountId')}` + (chatSpace ? ':' + chatSpace.key : '');
      if (!feeds.has(key)) feeds.set(key, createFeed(async context => {
        const accountId = context.get('accountId'), value = await build({get: name => context.get(name), req: context.req, json: value => value});
        const feed = activity ? withLibraryActivity(value, stateDb(accountId).$client, {
          seenAt: id => r.SessionStore.auxSeenAt(id),
          isVisibleCli: r.shouldSurfaceCliEphemeral, chatSpace,
          hasBackgroundWork: id => r.hasLiveWork?.(accountId, id) || globalThis.__auxCode?.hasBackgroundWork?.(accountId, id),
        }) : value;
        const rows = kind === 'library' ? libraryRows(feed) : [...feed.pinned ?? [], ...feed.recents ?? []];
        const index = inboxFor(accountId, rows.map(row => row.id)), settled = settledOf?.(accountId), mark = rows => withInbox(rows, index, settled);
        if (kind === 'library') {
          const library = markLibrary(feed, mark);
          return withShelves({...library, needsYou: needsYouOf(accountId, chatSpace)}, libraryRows(library));
        }
        const shown = kind === 'chats' && value && typeof value === 'object'
          ? {...value, pinned: mark(withActivity(accountId, value.pinned)), recents: mark(withActivity(accountId, value.recents))} : value;
        return withShelves({...shown, needsYou: needsYouOf(accountId, chatSpace)}, kind === 'chats' ? [...shown.pinned, ...shown.recents] : []);
      }));
      const feed = await feedReply(feeds.get(key), request.req.query('since'), request);
      if (!activity || feed.unchanged) return request.json(feed);
      const revision = request.req.query('activityRevision'), offset = request.req.query('activityOffset');
      if (offset !== undefined && Number(revision) !== feed.revision) return request.json({revision: feed.revision}, 409);
      const page = activityPage(feed, offset === undefined ? undefined : Number(offset));
      return page ? request.json(page) : request.json({error: 'Invalid Library activity page'}, 400);
    },
    /** The Mac menu bar item's list, revisioned as the feeds are (`since`): `needsYou` (approvals and questions from any
     * chat of the account, a sub-chat's and a routine run's too, as only the person can answer them; then the listed chats'
     * failures and plans), `running` (including background work), and `recent` (unread completions), newest first within
     * each priority. `badge` counts chats that can't go on without the person. A row: id, title, Project, inbox status,
     * `since`, and what `describe(chat)` adds (what it waits for, the popover that answers it). Settled chats are left out. */
    menuBar(accountId, since, settledOf, describe, readMenu) {
      const key = `menu:${accountId}`, contextMenu = readMenu?.();
      if (contextMenu !== contextMenus.get(accountId)) {
        contextMenus.set(accountId, contextMenu);
        feeds.get(key)?.invalidate();
      }
      if (!feeds.has(key)) feeds.set(key, createFeed(async () => {
        const index = inboxFor(accountId), settled = settledOf?.(accountId) ?? (() => false), ids = [...index.keys()];
        const chats = ids.length ? r.SessionStore.listPreviewItems(accountId, {parent: 'all', archived: 'exclude', ephemeral: 'include', routines: 'include', sessionIds: ids}) : [];
        const names = new Map(), project = id => {
          if (!names.has(id)) names.set(id, r.ProjectStore.get(accountId, id)?.name ?? null);
          return names.get(id);
        };
        const rows = chats.flatMap(chat => {
          const inbox = index.get(chat.id), asks = inbox.status === 'approval' || inbox.status === 'question';
          const listed = chat.trigger?.source !== 'slipstream' && !chat.parentId && !chat.routineId && (!chat.ephemeral || r.shouldSurfaceCliEphemeral(chat));
          if (!asks && (!listed || settled(chat.id))) return [];
          return [{id: chat.id, title: chat.title ?? '', projectId: chat.projectId ?? null, ...chat.projectId && project(chat.projectId) ? {project: project(chat.projectId)} : {},
            ...chat.parentId ? {parentId: chat.parentId} : {}, ...inbox, ...describe?.(chat)}];
        });
        const newest = (a, b) => b.since - a.since;
        const needsYou = rows.filter(needsAttention).sort(byUrgency);
        const running = rows.filter(row => row.status === 'working').sort(newest);
        const recent = rows.filter(row => row.status === 'done').sort(newest);
        const menu = contextMenus.get(accountId);
        return {needsYou, running, recent, ...menu && {contextMenu: menu}, badge: needsYou.filter(row => BLOCKING.includes(row.status)).length};
      }));
      return feedReply(feeds.get(key), since);
    },
  };
}
