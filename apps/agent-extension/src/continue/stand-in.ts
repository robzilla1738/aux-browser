// The `nativeSessions` namespace over made-up stores, for the previews and the tests of every page that shows another
// tool's sessions. Every repository, title and turn here is an example; nothing reads a real store.
import type {Message} from '../chat/messages.ts';
import type {Continued, Folder, NativeSession, ResumeCommand, Scan, SetupScan, ToolId, ToolSummary} from './native-sessions.ts';

/** `scanning`: the first scan still under way. `empty`: no tool has a session. `unreadable`: Cursor's store can't be read.
 * `long titles`: every title runs long. `failing`: the daemon refuses the namespace. */
export type SessionsStandIn = {state?: 'as usual' | 'scanning' | 'empty' | 'unreadable' | 'long titles' | 'failing'; /** The calls that never answer. */ unanswered?: readonly string[]};

const HOUR = 3_600_000, DAY = 24 * HOUR;
const HOME = '/Users/someone';

type FolderSeed = {key: string; path: string; name: string; worktrees?: string[]; projectId?: string};
const FOLDERS: FolderSeed[] = [
  {key: 'atlas', path: `${HOME}/Aux/projects/atlas`, name: 'atlas', projectId: 'atlas', worktrees: [`${HOME}/.codex/worktrees/a91f/atlas`]},
  {key: 'timetable', path: `${HOME}/Code/timetable`, name: 'timetable', worktrees: [`${HOME}/Code/timetable-wt/parser`, `${HOME}/Code/timetable-wt/fares`]},
  {key: 'harbour', path: `${HOME}/Documents/Harbour`, name: 'Harbour', projectId: 'harbour'},
  {key: 'field-notes', path: `${HOME}/Code/field-notes`, name: 'field-notes'},
  {key: 'pantry', path: `${HOME}/Code/pantry-app`, name: 'pantry-app'},
  {key: 'dotfiles', path: `${HOME}/.dotfiles`, name: '.dotfiles'},
  {key: 'tide-chart', path: `${HOME}/Code/tide-chart`, name: 'tide-chart'},
];

type SessionSeed = {tool: ToolId; title: string; firstPrompt?: string; branch?: string; ago: number; created?: number; turns: number; model?: string; state?: NativeSession['state']; holder?: string; chatId?: string; via?: 't3'; login?: string};
const SEEDS: Record<string, SessionSeed[]> = {
  atlas: [
    {tool: 'claude', title: 'Move the map tiles to the new CDN', branch: 'tiles-cdn', ago: 0.4 * HOUR, turns: 38, model: 'Opus 4.5', state: 'running'},
    {tool: 'codex', title: 'Fix the flaky geocoder test', branch: 'main', ago: 3 * HOUR, turns: 12, model: 'gpt-5.2-codex', state: 'openElsewhere', holder: 'Codex'},
    {tool: 'claude', title: 'Write the release notes for 2.4', branch: 'release-2.4', ago: 1.2 * DAY, turns: 9, model: 'Sonnet 4.5'},
    {tool: 'codex', title: 'Plan the offline mode', firstPrompt: 'Plan how the app keeps working without a connection', branch: 'offline', ago: 2 * DAY, turns: 44, model: 'gpt-5.2', via: 't3'},
    {tool: 'claude', title: 'Explain the tile cache eviction', branch: 'main', ago: 4 * DAY, turns: 6, model: 'Opus 4.5', state: 'inAux', chatId: 'c1', login: 'Work'},
    {tool: 'opencode', title: 'Add a dark style to the legend', branch: 'legend', ago: 9 * DAY, turns: 17, model: 'Kimi K2'},
    {tool: 'claude', title: '', firstPrompt: 'why does the search box lose focus after the first letter on Safari', branch: 'main', ago: 15 * DAY, turns: 4, model: 'Haiku 4.5'},
    {tool: 'grok', title: 'Bench the route planner', branch: 'perf', ago: 33 * DAY, turns: 21, model: 'grok-code-fast'},
    {tool: 'codex', title: 'Upgrade the build to Vite 7', branch: 'vite-7', ago: 61 * DAY, turns: 29, model: 'gpt-5.1-codex'},
    {tool: 'claude', title: 'Sketch the onboarding copy', branch: 'onboarding', ago: 140 * DAY, created: 141 * DAY, turns: 13, model: 'Opus 4.1'},
  ],
  timetable: [
    {tool: 'claude', title: 'Parse 9:02 as morning, not evening', branch: 'fix-hours', ago: 5 * HOUR, turns: 23, model: 'Opus 4.5'},
    {tool: 'cursor', title: 'Rename the stops table', branch: 'parser', ago: 1.5 * DAY, turns: 8, model: 'composer-1'},
    {tool: 'droid', title: 'Fares for the night trains', branch: 'fares', ago: 6 * DAY, turns: 31, model: 'Sonnet 4.5'},
    {tool: 'codex', title: 'Read the GTFS feed in a stream', branch: 'main', ago: 12 * DAY, turns: 15, model: 'gpt-5.2-codex'},
  ],
  harbour: [
    {tool: 'claude', title: 'Tidy the meeting notes into a summary', ago: 2 * DAY, turns: 5, model: 'Sonnet 4.5'},
    {tool: 'muse', title: 'Draft the berth booking email', ago: 8 * DAY, turns: 7, model: 'Muse Ember'},
  ],
  'field-notes': [
    {tool: 'opencode', title: 'Import the CSV of sightings', branch: 'import', ago: 3 * DAY, turns: 11, model: 'GLM 4.6'},
    {tool: 'pi', title: 'Try the new map projection', branch: 'projection', ago: 20 * DAY, turns: 3, model: 'Sonnet 4.5'},
  ],
  pantry: [
    {tool: 'codex', title: 'Barcode scanner on the shopping list', branch: 'scanner', ago: 5 * DAY, turns: 26, model: 'gpt-5.2-codex', via: 't3'},
    {tool: 'claude', title: 'Make the list sync between phones', branch: 'sync', ago: 18 * DAY, turns: 40, model: 'Opus 4.5', via: 't3'},
  ],
  dotfiles: [{tool: 'claude', title: 'Fish prompt with the git branch', ago: 44 * DAY, turns: 3, model: 'Haiku 4.5'}],
  'tide-chart': [{tool: 'gemini', title: 'Draw the tide curve with D3', branch: 'curve', ago: 70 * DAY, turns: 9, model: 'Gemini 3 Pro'}],
};
const LONG = ': the cache headers, the fallback when the CDN is down, the old URLs that still have to work and what the tests need';

/** The sessions, newest first, as `list` gives them. */
function sessionsOf(now: number, isLong: boolean): NativeSession[] {
  return Object.entries(SEEDS).flatMap(([folderKey, seeds]) => {
    const folder = FOLDERS.find(each => each.key === folderKey)!;
    return seeds.map((seed, index): NativeSession => {
      const nativeId = `${seed.tool === 'codex' ? '019a' : ''}${folderKey.slice(0, 4).padEnd(4, 'x')}${String(index).padStart(4, '0')}-6f1c-4b8e-9d2a-${(index * 7919).toString(16).padStart(12, '0')}`;
      return {
        key: `${seed.tool}:${nativeId}`, tool: seed.tool, nativeId, title: seed.title && isLong ? `${seed.title}${LONG}` : seed.title,
        ...(seed.firstPrompt ? {firstPrompt: seed.firstPrompt} : {}), cwd: seed.branch && folder.worktrees?.[0] && index % 3 === 1 ? folder.worktrees[0] : folder.path, folderKey,
        ...(seed.branch ? {branch: seed.branch} : {}), created: now - (seed.created ?? seed.ago + seed.turns * 0.05 * HOUR), lastActive: now - seed.ago, turns: seed.turns,
        ...(seed.model ? {model: seed.model} : {}), ...(seed.via ? {via: seed.via} : {}), ...(seed.login ? {login: seed.login} : {}),
        state: seed.state ?? 'none', ...(seed.holder ? {holder: seed.holder} : {}), ...(seed.chatId ? {chatId: seed.chatId} : {}),
      };
    });
  }).sort((a, b) => b.lastActive - a.lastActive);
}

const NAMES: Record<ToolId, string> = {claude: 'Claude Code', codex: 'Codex', t3: 'T3 Code', opencode: 'OpenCode', cursor: 'Cursor', grok: 'Grok Build', droid: 'Droid', pi: 'Pi', muse: 'Muse Code', gemini: 'Gemini CLI', copilot: 'Copilot CLI', kiro: 'Kiro', antigravity: 'Antigravity'};

function scanOf(sessions: readonly NativeSession[], state: SessionsStandIn['state']): Scan {
  const toolOf = (session: NativeSession): ToolId => (session.via === 't3' ? 't3' : session.tool);
  const folders: Folder[] = FOLDERS.map(seed => {
    const own = sessions.filter(session => session.folderKey === seed.key);
    const counts: Partial<Record<ToolId, number>> = {};
    for (const session of own) counts[toolOf(session)] = (counts[toolOf(session)] ?? 0) + 1;
    return {key: seed.key, path: seed.path, name: seed.name, worktrees: seed.worktrees ?? [], counts, total: own.length, lastActive: Math.max(...own.map(session => session.lastActive)), ...(seed.projectId ? {projectId: seed.projectId} : {})};
  });
  const tools: ToolSummary[] = (Object.keys(NAMES) as ToolId[]).flatMap(tool => {
    const own = sessions.filter(session => toolOf(session) === tool);
    if (tool === 'cursor' && state === 'unreadable') return [{tool, label: NAMES[tool], sessions: 0, folders: 0, error: {reason: 'Cursor is writing to its chat store. Quit Cursor, then try again.'}}];
    return own.length ? [{tool, label: NAMES[tool], sessions: own.length, folders: new Set(own.map(session => session.folderKey)).size}] : [];
  });
  return {state: state === 'scanning' ? 'scanning' : 'ready', tools, folders};
}

/** A made-up conversation for the preview: `turns` exchanges, a tool step in each, `PAGE` messages a page. */
function conversationOf(session: NativeSession): Message[] {
  const messages: Message[] = [];
  const count = Math.min(session.turns, 18);
  const start = session.created;
  const step = (session.lastActive - start) / Math.max(count, 1);
  for (let turn = 0; turn < count; turn++) {
    const at = start + turn * step;
    const id = `${session.nativeId}-${turn}`;
    messages.push({role: 'user', content: turn === 0 ? session.firstPrompt || session.title || 'Start here' : TURNS[turn % TURNS.length]!.ask, timestamp: at});
    messages.push({role: 'assistant', content: [{type: 'toolCall', id, name: 'read', arguments: {path: TURNS[turn % TURNS.length]!.file}}], timestamp: at + 4_000, stopReason: 'toolUse'} as Message);
    messages.push({role: 'toolResult', toolCallId: id, toolName: 'read', content: [{type: 'text', text: `${TURNS[turn % TURNS.length]!.file}: 120 lines`}], isError: false, timestamp: at + 5_000});
    messages.push({role: 'assistant', content: [{type: 'text', text: TURNS[turn % TURNS.length]!.answer}], timestamp: at + 30_000, stopReason: 'stop'} as Message);
  }
  return messages;
}
const TURNS = [
  {ask: 'Start with the tests that fail today.', file: 'src/tiles/cache.test.ts', answer: 'Two tests fail: both expect the old host. I’ll point them at the new one and keep a test for the fallback.'},
  {ask: 'What happens when the CDN is down?', file: 'src/tiles/fetch.ts', answer: 'Requests fall back to the origin after **800 ms**, and the tile is cached for an hour so the map doesn’t flicker.'},
  {ask: 'Keep the old URLs working.', file: 'src/tiles/routes.ts', answer: 'The old `/tiles/:z/:x/:y` paths now redirect with a `301` to the CDN, so saved links keep working.'},
  {ask: 'Run the whole suite.', file: 'package.json', answer: 'All 214 tests pass. The build is 3 KB smaller because the old retry helper is gone.'},
];
const PAGE = 24;

/** The procedures' answers, or undefined for a path that isn't the namespace's. Calls are recorded in `calls`. */
export function nativeSessionsStandIn(options: SessionsStandIn = {}, calls: [string, unknown][] = []) {
  const now = Date.now();
  const state = options.state ?? 'as usual';
  let sessions = state === 'empty' ? [] : sessionsOf(now, state === 'long titles');
  let scans = 0;
  return async (path: string, input: Record<string, unknown> = {}): Promise<unknown> => {
    if (!path.startsWith('nativeSessions.')) return undefined;
    if (options.unanswered?.includes(path)) return new Promise(() => {});
    if (!/\.(scan|inventory|list|read|setup|resumeCommand)$/.test(path)) calls.push([path, input]);
    if (state === 'failing') throw new Error('The daemon is not answering.');
    switch (path.slice('nativeSessions.'.length)) {
      case 'inventory':
        return {state: 'ready', tools: [], sessions: [
          {source: 'aux', key: 'work', title: 'Project notes', folder: 'QA', turns: 4, tokens: 12500, lastActive: now, chatId: 'work'},
          ...sessions.map(row => ({...row, source: row.via ?? row.tool, folder: row.folderKey})),
        ]};
      case 'scan':
        scans++;
        return scanOf(sessions, state === 'scanning' && scans < 3 ? 'scanning' : state);
      case 'list': {
        const query = String(input.query ?? '').toLowerCase();
        const found = sessions.filter(session => (!input.folder || session.folderKey === input.folder) && (!input.tool || (input.tool === 't3' ? session.via === 't3' : session.tool === input.tool && session.via !== 't3'))
          && (!query || `${session.title} ${session.firstPrompt ?? ''}`.toLowerCase().includes(query)));
        return {sessions: found} satisfies {sessions: NativeSession[]};
      }
      case 'read': {
        const session = sessions.find(each => each.key === input.key);
        if (!session) throw new Error('This session is gone from its tool.');
        const messages = conversationOf(session);
        const end = input.cursor ? Number(input.cursor) : messages.length;
        const from = Math.max(0, end - PAGE);
        return {messages: messages.slice(from, end), ...(from > 0 ? {cursor: String(from)} : {}), total: messages.length};
      }
      case 'continue': {
        const keys = input.keys as string[];
        const result: Continued = {chats: [], failed: []};
        for (const key of keys) {
          const session = sessions.find(each => each.key === key);
          if (!session) result.failed.push({key, reason: 'This session is gone from its tool.'});
          else result.chats.push({key, chatId: session.chatId ?? `n_${key.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`, title: session.title || session.firstPrompt || ''});
        }
        sessions = sessions.map(session => (keys.includes(session.key) && input.mode !== 'copy' ? {...session, state: 'inAux', chatId: result.chats.find(chat => chat.key === session.key)?.chatId} : session));
        return result;
      }
      case 'handBack':
      case 'resumeCommand': {
        const command: ResumeCommand = {tool: 'claude', nativeId: '6f1c4b8e-9d2a-4e17-8c3f-2a9b1d7e5c40', cwd: `${HOME}/Aux/projects/atlas`, command: 'claude --resume 6f1c4b8e-9d2a-4e17-8c3f-2a9b1d7e5c40'};
        return command;
      }
      case 'setup':
        return SETUP satisfies SetupScan;
      case 'importSetup':
        return {imported: input.ids, failed: []};
      case 'importFile':
        return {chats: [{key: 'claude:dropped', chatId: 'n_dropped', title: 'Move the map tiles to the new CDN'}], failed: []} satisfies Continued;
    }
    return undefined;
  };
}

const SETUP: SetupScan = {
  mcpServers: [
    {id: 'mcp:claude:github', tool: 'claude', label: 'github', detail: 'npx @modelcontextprotocol/server-github', already: false},
    {id: 'mcp:claude:linear', tool: 'claude', label: 'linear', detail: 'https://mcp.linear.app/sse', already: true},
    {id: 'mcp:codex:postgres', tool: 'codex', label: 'postgres', detail: 'npx @modelcontextprotocol/server-postgres', already: false},
    {id: 'mcp:opencode:sentry', tool: 'opencode', label: 'sentry', detail: 'https://mcp.sentry.dev/mcp', already: false},
  ],
  logins: [
    {id: 'login:claude:work', tool: 'claude', label: 'Work', detail: '~/.claude-work', already: false},
    {id: 'login:codex:personal', tool: 'codex', label: 'Personal', detail: '~/.codex-personal', already: false},
  ],
  t3Projects: [
    {id: 't3:pantry', tool: 't3', label: 'pantry-app', detail: '~/Code/pantry-app · 2 scripts', already: false},
    {id: 't3:atlas', tool: 't3', label: 'atlas', detail: '~/Aux/projects/atlas · 4 scripts', already: true},
  ],
  providerKeys: [
    {id: 'key:opencode:openrouter', tool: 'opencode', label: 'OpenRouter', detail: 'API key from OpenCode', already: false},
    {id: 'key:opencode:moonshot', tool: 'opencode', label: 'Moonshot AI', detail: 'API key from OpenCode', already: false},
  ],
};
