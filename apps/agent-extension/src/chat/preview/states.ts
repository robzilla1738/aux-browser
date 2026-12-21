// The composer's states the chat preview can be put in: the chat's record, and what is done to the composer
// once the chat is open.
import {STAND_IN_AGENT_FILES, STAND_IN_SKILLS, type StandIn, type StandInOptions} from '../session/stand-in.ts';
import type {Session} from '../session/store.ts';
import {assistant, call, result, text, thinking, user} from '../testing.ts';
import {DaemonError} from '../../platform/daemon.ts';
import {SESSION_STATES} from '../session/preview-states.ts';
import {KEYS_STATES} from '../keys/preview-states.ts';

/** `host`: what the page around the composer gives in this state (a folder picker, the Projects it offers). `qol`: the
 * page's services (ChatQoLContext) answer from the stand-in daemon, as the side panel's and the app's do. */
export type State = {name: string; session?: Partial<Session> | null; replies?: StandInOptions['replies']; arrange?(standIn: StandIn): unknown;
  host?: {pickFolder?(): Promise<{status?: string; path?: string}>; projects?: {id: string; name: string}[]}; qol?: boolean};

// ── Per-chat MCP servers and exact commands: begin ──
const MCP_SERVERS = ['github', 'linear', 'notion', 'sentry'];
/** `mcp.chatServers` as the daemon answers it: the chat's own choice once it makes one, else its Project's (Linear off). */
function mcpReplies(own: string[] | null) {
  let mcpOff = own;
  const servers = () => {
    const off = new Set(mcpOff ?? ['linear']);
    return {reaches: true, own: Array.isArray(mcpOff), inProject: true, servers: MCP_SERVERS.map(name => ({name, on: !off.has(name)}))};
  };
  return {'mcp.chatServers': servers, 'mcp.newChatServers': servers, 'sessions.update': ({runtimeConfig}: {runtimeConfig?: {mcpOff?: string[] | null}}) => void (runtimeConfig && 'mcpOff' in runtimeConfig && (mcpOff = runtimeConfig.mcpOff ?? null))};
}
const exactCard = (toolCallId: string, command: string, project: string | null) => ({status: 'suspended' as const, suspension: {toolCallId, kind: 'approval' as const,
  request: {scope: {type: 'tool', tool: 'bash', args: {command, auxApproval: {source: 'cli', kind: 'command'}}}, exactCommand: {command, project}}}});
const LONG_COMMAND = 'pnpm --filter @atlas/web exec playwright test tests/checkout/payment-flow.spec.ts --project=chromium --reporter=line --retries=2 --workers=4';
const COMPOUND = 'git fetch origin && git rebase origin/main && pnpm install --frozen-lockfile && pnpm test -- --run';
const MCP_AND_COMMAND_STATES: State[] = [
  {name: 'mcp: a chat’s MCP servers, following its Project', qol: true, session: {projectId: 'p1'}, replies: mcpReplies(null)},
  {name: 'mcp: a chat’s own MCP servers', qol: true, session: {projectId: 'p1'}, replies: mcpReplies(['notion', 'sentry'])},
  {name: 'mcp: a new chat’s MCP servers, before its first message', qol: true, session: null, replies: mcpReplies(null)},
  {name: 'approval: a command, kept exactly in its Project', session: exactCard('x1', 'git push origin main', 'Atlas')},
  {name: 'approval: a very long command, kept exactly', session: exactCard('x2', LONG_COMMAND, 'Atlas web checkout and payments')},
  {name: 'approval: a compound command, kept whole', session: exactCard('x3', COMPOUND, 'Atlas')},
  {name: 'approval: a command in a chat with no Project', session: exactCard('x4', 'npm test', null)},
];
// ── Per-chat MCP servers and exact commands: end ──

const QUEUED = [user(9_001, 'Then check the train times for Saturday'), user(9_002, 'And book a table for four near the harbour, somewhere quiet, not too late in the evening'), user(9_003, 'Send me the summary')];
const FILES = [
  {id: 'a1', type: 'file', name: 'quarterly-plan-final-v3.pdf', mimeType: 'application/pdf'},
  {id: 'a2', type: 'tab', targetId: 'T1', name: 'Train times: Lisbon to Porto', url: 'https://www.cp.pt/'},
  {id: 'a3', type: 'directory', name: 'trips', path: '/Users/someone/Documents/trips'},
];
/** What the pill states mention: a tab, a model and a chat. */
const PILLED = [
  {id: 'tab:T1', type: 'tab', targetId: 'T1', name: 'Train times: Lisbon to Porto', url: 'https://www.cp.pt/'},
  {id: 'model:muse/ember', type: 'model', provider: 'muse', modelId: 'ember', name: 'Ember'},
  {id: 'chat:chat-1', type: 'chat', chatId: 'chat-1', name: 'Trip plan'},
];
/** A small picture for an image chip: a 2 x 2 PNG in two blues. */
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGOwbrom59/FAMRAFgAhjAUVHXi9VgAAAABJRU5ErkJggg==';
/** A made-up Mac window for the Mac view: a title bar and three lines, drawn as an SVG picture. */
const MAC_WINDOW = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="900"><rect width="1440" height="900" rx="24" fill="#fdfcf7"/><rect width="1440" height="72" rx="24" fill="#ece9df"/><circle cx="48" cy="36" r="12" fill="#ff5f57"/><circle cx="88" cy="36" r="12" fill="#febc2e"/><circle cx="128" cy="36" r="12" fill="#28c840"/><rect x="120" y="180" width="900" height="36" rx="8" fill="#d8d4c8"/><rect x="120" y="260" width="1100" height="24" rx="8" fill="#e6e2d6"/><rect x="120" y="310" width="1000" height="24" rx="8" fill="#e6e2d6"/></svg>')}`;
const VISUAL = `<!doctype html><html><head><title>Lisbon to Porto, fares by month</title><style>
.bars{display:flex;gap:10px;align-items:flex-end;height:140px;padding:12px;border:1px solid var(--border);border-radius:var(--radius)}
.bars div{flex:1;border-radius:6px 6px 0 0}
p{color:var(--muted-foreground);margin:8px 0 0}
</style></head><body>
<div class="bars"><div style="height:40%;background:var(--chart-1)"></div><div style="height:70%;background:var(--chart-2)"></div><div style="height:55%;background:var(--chart-3)"></div><div style="height:90%;background:var(--chart-4)"></div><div style="height:65%;background:var(--chart-5)"></div><div style="height:80%;background:var(--chart-6)"></div></div>
<p>Cheapest in March. <a href="https://www.cp.pt/">Train times</a></p>
</body></html>`;

const PULL_REQUESTS = [
  {number: 4821, title: 'Composer: inline chips for files, chats and pull requests', url: 'https://github.com/example/aux/pull/4821', state: 'open', head: 'switch/mac-ux', base: 'main', repository: 'example/aux', author: 'someone', linked: true},
  {number: 4817, title: 'Move the parser into its own module and keep every old entry point working while callers move over', url: 'https://github.com/example/aux/pull/4817', state: 'draft', head: 'parser-module', base: 'main', repository: 'example/aux', linked: false},
  {number: 4790, title: 'Faster tab restore', url: 'https://github.com/example/aux/pull/4790', state: 'merged', head: 'restore-speed', base: 'main', repository: 'example/aux', linked: false},
  {number: 4702, title: 'Old sync experiment', url: 'https://github.com/example/aux/pull/4702', state: 'closed', head: 'sync-try', base: 'main', repository: 'example/aux', linked: false},
];
const prReference = (row: typeof PULL_REQUESTS[number]) => ({id: `pr:${row.repository}#${row.number}`, type: 'pull-request', name: String(row.number), number: row.number, title: row.title, url: row.url, repository: row.repository, head: row.head, base: row.base, state: row.state});
/** The mentions the inline chip states write: a file and a folder of the workspace, a chat with a long title, a pull request. */
const INLINE = [
  {id: 'workspace-path:["/repo","src/chat/composer/rich/editor.ts"]', type: 'file', name: 'src/chat/composer/rich/editor.ts', path: '/repo/src/chat/composer/rich/editor.ts', mimeType: 'application/octet-stream'},
  {id: 'folder-trips', type: 'directory', name: 'trips', path: '/Users/someone/Documents/trips'},
  {id: 'chat:chat-2', type: 'chat', chatId: 'chat-2', name: 'Weekend in Porto: trains, the harbour, and where to eat on Saturday night'},
  prReference(PULL_REQUESTS[1]!),
];
/** Pictures to mark up, drawn as SVG: a wide screenshot and a tall page. A new chat holds them, as it holds any file. */
const picture = (width: number, height: number, body: string) => btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#f4f2ec"/>${body}</svg>`);
const WIDE = picture(1600, 900, '<rect width="1600" height="64" fill="#e2ded3"/><rect x="80" y="140" width="700" height="44" rx="10" fill="#cfc9ba"/><rect x="80" y="220" width="1300" height="24" rx="8" fill="#ddd8cb"/><rect x="80" y="270" width="1150" height="24" rx="8" fill="#ddd8cb"/><rect x="80" y="360" width="560" height="380" rx="18" fill="#9db4d6"/><rect x="700" y="360" width="560" height="380" rx="18" fill="#d6b49d"/>');
const TALL = picture(600, 2400, '<rect width="600" height="56" fill="#e2ded3"/>' + Array.from({length: 18}, (_, row) => `<rect x="40" y="${120 + row * 120}" width="${520 - (row % 3) * 90}" height="28" rx="8" fill="#d8d2c4"/>`).join(''));
const markUp = (name: string, data: string, mimeType: string): State => ({name, session: null, arrange: ({chat}) => (chat.attach({id: `pic-${name}`, type: 'file', name: mimeType === 'image/png' ? 'tiny-icon.png' : `${name.split(' ').at(-1)}-screenshot.svg`, mimeType, data}), chat.typed('What is wrong here?'))});
/** When the continued chats' session began in its own tool. */
const CONTINUED_AT = Date.parse('2026-11-14T15:20:00Z');

function usageLimit(name: string, armed: boolean): State {
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  let limit = {resetAt, armed};
  return {name, session: {status: 'errored'}, replies: {
    'sessions.messages': [user(1_000, 'Refactor the parser into its own module'), assistant(2_000, [], {stopReason: 'error', errorMessage: 'Claude AI usage limit reached', provider: 'claude-code', failure: {class: 'usage_limit', retryable: true, resetAt}})],
    'chats.limit': () => limit,
    'chats.resumeAtReset': () => (limit = {resetAt, armed: true}),
    'chats.cancelResume': () => ((limit = {resetAt, armed: false}), {cancelled: true}),
  }};
}

/** Where a new chat works: a repository Project, a folder within it, the Project's default, Local or New
 * worktree, and the folder picker's answers. */
const REPOSITORY = {id: 'p-aux', name: 'aux', workspacePath: '/Users/someone/Code/aux'};
const NOTES = {id: 'p-notes', name: 'Trip notes', workspacePath: '/Users/someone/Documents/trips'};
const DEEP = '/Users/someone/Code/aux/apps/agent-extension/src/chat/composer/view/rich-editor-and-its-many-long-named-parts';
const startState = (name: string, {folder, project = REPOSITORY, git = true, workspace = 'local', choose, picker, send, typed, isUnchosen, refused}: {folder?: string; project?: typeof REPOSITORY; git?: boolean;
  workspace?: 'local' | 'worktree'; choose?: 'local' | 'worktree'; picker?: {status?: string; path?: string} | Error; send?: 'pending' | 'failed'; typed?: string;
  /** Nothing chosen yet: a new chat a folder is dropped on. */ isUnchosen?: boolean; /** What `projects.forFolder` says of any folder. */ refused?: Error}): State => ({
  name: `start: ${name}`, session: null,
  host: {projects: [REPOSITORY, NOTES], pickFolder: async () => { if (picker instanceof Error) throw picker; return picker ?? {path: folder ?? project.workspacePath}; }},
  replies: {
    'projects.get': () => ({...project, newChat: {git, workspace}}),
    'projects.forFolder': refused ?? (({folder: asked}: {folder: string}) => ({project, created: false, folder: asked, git})),
    'projects.warmWorktree': {warming: git},
    ...(send === 'pending' ? {'sessions.createAndPrompt': () => new Promise(() => {})} : {}),
    ...(send === 'failed' ? {'sessions.createAndPrompt': new DaemonError('The worktree wasn’t made: fatal: a branch named ‘aux/fix-the-parser-a1b2c3’ already exists.', 500, 'INTERNAL_SERVER_ERROR', 'WORKTREE_FAILED')} : {}),
  },
  arrange: async ({chat}) => {
    if (folder) await chat.workIn(folder);
    else if (!isUnchosen) chat.setProject(project.id);
    if (choose) chat.setWorkspace(choose);
    if (typed ?? send) chat.typed(typed ?? 'Fix the parser so nested quotes survive a round trip');
    if (send) void chat.send(false);
  },
});
const START_STATES: State[] = [
  startState('a git Project, Local', {}),
  startState('a git Project whose default is New worktree', {workspace: 'worktree'}),
  startState('work in a subfolder, Local', {folder: `${REPOSITORY.workspacePath}/apps/agent-extension`}),
  startState('work in a subfolder, New worktree', {folder: `${REPOSITORY.workspacePath}/apps/agent-extension`, choose: 'worktree'}),
  startState('a long folder name', {folder: DEEP, choose: 'worktree'}),
  startState('a folder outside git', {folder: `${NOTES.workspacePath}/porto`, project: NOTES, git: false}),
  startState('worktree being made', {choose: 'worktree', send: 'pending'}),
  startState('worktree failed, Retry', {choose: 'worktree', send: 'failed'}),
  startState('folder picker unavailable', {picker: {status: 'unavailable'}}),
  startState('folder picker failed', {picker: new Error('The picker closed unexpectedly.')}),
  startState('folder picker cancelled', {picker: {status: 'cancelled'}}),
  startState('a new chat to drop a folder on', {isUnchosen: true, typed: 'Fix the parser so nested quotes survive a round trip'}),
  startState('a dropped folder that can’t be used', {isUnchosen: true, typed: 'Fix the parser so nested quotes survive a round trip', refused: new DaemonError(`There is no folder at ${REPOSITORY.workspacePath}/packages/web.`, 404, 'NOT_FOUND')}),
];

export const STATES: State[] = [
  {name: 'idle, empty'},
  ...(['same', 'copy'] as const).map((mode): State => ({name: mode === 'same' ? 'continued from Claude Code' : 'copied from Codex', session: {model: {provider: mode === 'same' ? 'claude-code' : 'openai-codex', modelId: mode === 'same' ? 'sonnet' : 'gpt-5.5', thinkingLevel: 'medium', fastMode: false}}, replies: {'sessions.messages': [
    {role: 'session-origin', tool: mode === 'same' ? 'claude' : 'codex', sessionId: 'a1b2c3', date: CONTINUED_AT, mode, follow: mode === 'same', continuedAt: CONTINUED_AT, timestamp: CONTINUED_AT},
    user(CONTINUED_AT + 1, 'Find where the parser loses the line numbers in multi-line strings'),
    assistant(CONTINUED_AT + 40_000, [call('g1', 'grep', {pattern: 'lineNumber', path: 'src/parser'})], {stopReason: 'toolUse', provider: mode === 'same' ? 'claude-code' : 'openai-codex'}),
    result('g1', 'src/parser/tokens.ts:88: lineNumber += 1', {toolName: 'grep', timestamp: CONTINUED_AT + 41_000}),
    assistant(CONTINUED_AT + 90_000, [text('The tokenizer counts a line only at the end of a token, so a string that spans lines is counted once. I’ll count each newline inside the string as it is read.')], {provider: mode === 'same' ? 'claude-code' : 'openai-codex'}),
  ]}})),
  {name: 'a cited answer', replies: {'sessions.messages': [
    user(1_000, 'How often do trains run from Lisbon to Porto?'),
    assistant(1_500, [call('f1', 'webfetch', {url: 'https://www.cp.pt/en/timetables'})], {stopReason: 'toolUse'}),
    result('f1', 'Trains leave hourly.', {toolName: 'webfetch', details: {title: 'Lisbon to Porto timetable', sources: [{id: 's1', url: 'https://www.cp.pt/en/timetables', title: 'Lisbon to Porto timetable', excerpt: 'Alfa Pendular and Intercidades trains leave Lisboa Santa Apolónia about every hour from 6 AM.'}, {id: 's2', url: 'https://www.seat61.com/portugal.htm', title: 'Train travel in Portugal', publishDate: '2026-10-02', excerpt: 'The fast Alfa Pendular takes about 2h 50m.'}]}}),
    assistant(2_000, [text('Trains run <citation refs="s1,s2">about every hour from early morning</citation>, and the fastest take just under three hours.')]),
  ], 'sessions.messageRows': [{id: '0', messageKey: 'user:1000', role: 'user'}, {id: '40', messageKey: 'assistant:2000', role: 'assistant'}],
  'sessions.listRuns': [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 100, memoryExtraction: {summary: 'Saved 2 memories: Travels from Lisbon to Porto by train most months and prefers the Alfa Pendular in a window seat on the coast side; Wants Saturday departures before 9 AM', files: ['episodic/2026-12-02.md']}}],
  'sessions.branch': {session: {id: 'branched'}}}},
  {name: 'a visual in the answer', replies: {'sessions.messages': [user(1_000, 'Chart the fares by month'), {role: 'assistant', content: [{type: 'text', text: `Here are the fares:\n\n\`\`\`visual\n${VISUAL}\n\`\`\``}], timestamp: 2_000, stopReason: 'stop'}]}},
  {name: 'draft cards in the answer', replies: {'sessions.messages': [user(1_000, 'help make this much better captivating tweet'), {role: 'assistant', content: [{type: 'text', text: [
    'My pick — lead with the ambiguity, then drop the proof:',
    '```x-tweet-draft\n{"profile":{"authorName":"Alex Rivera","handle":"demo_writer"},"body":"You type “git.”\\n\\nDo you mean the GitHub tab you already have open, the Git docs, or a web search?\\n\\nKeywords can’t tell. Neither can frequency.\\n\\nSo ⌘T and Mini in Aux now run a tiny 6 MB model, entirely on your Mac, that figures out what you meant — and learns what you reach for, separately in each Space.\\n\\nHow it works 👇\\nhttps://withaux.com/notes/launcher"}\n```',
    '**Two other angles if you want them:**',
    '*Punchiest / shortest:*',
    '```gmail-draft\n{"to":["casey@example.com"],"cc":["sam@example.com"],"subject":"Thursday review","body":"Hi Casey,\\n\\nCould we move the review to 2 p.m. Thursday?\\n\\nThanks,\\nAlex"}\n```',
    '```slack-draft\n{"workspace":"North Team","channel":"design","messages":[{"name":"Jay","timestamp":"4:02 PM","message":"Do we have the new mockups?"}],"draft":"The new mockups are in the project folder."}\n```',
    // A post by a headline alone, in the JSON a model writes slightly wrong; then a block broken past forgiving.
    "```linkedin-post-draft\n{'profile': {'headline': 'Founder at Aux'}, 'body': 'We shipped the launcher today.',}\n```",
    '```x-tweet-draft\n{"body": "Ship it", "likes": 12 13}\n```',
    '```calendar-event-draft\n{"title":"Design review","time":"Thu, Dec 4 · 2–3 PM","location":"Studio","attendees":[{"name":"Casey"},{"name":"Jay"}],"description":"Walk through the launcher mockups.","draft":"Hi both — bringing the new mockups. Shout if you need anything else."}\n```',
  ].join('\n\n')}], timestamp: 2_000, stopReason: 'stop'}]}},
  {name: 'markdown edge cases', replies: {'sessions.messages': [
    user(1_000, 'Audit the launcher and summarise'),
    assistant(1_500, [call('g1', 'read_file', {path: 'src/launcher.ts'}), call('g2', 'websearch', {objective: 'launcher ranking', search_queries: ['launcher ranking']}), call('g3', 'bash', {command: 'ls'}), call('g4', 'memory_search', {query: 'launcher'}), call('g5', 'webfetch', {url: 'https://example.com'})], {stopReason: 'toolUse'}),
    result('g1', 'export {}', {toolName: 'read_file'}), result('g2', 'results', {toolName: 'websearch'}), result('g3', 'file.txt', {toolName: 'bash'}), result('g4', 'nothing', {toolName: 'memory_search'}), result('g5', 'page', {toolName: 'webfetch'}),
    assistant(2_000, [text([
      'Three things stand out:',
      '1. **The ranking runs twice.** Once on each key press.\n\n   The second pass only re-sorts what the first found, so it can go.',
      '2. **Spaces share one model.** See [the notes](https://withaux.com/notes/launcher) and [launcher.ts](/Users/me/aux/src/launcher.ts).[^1]',
      `\`\`\`ts\n${Array.from({length: 30}, (_, line) => `const step${line} = rank(query, ${line});`).join('\n')}\n\`\`\``,
      `| Query | Before | After |\n|---|---|---|\n${Array.from({length: 18}, (_, row) => `| q${row} | ${40 + row} ms | ${12 + row} ms |`).join('\n')}`,
      '[^1]: Measured on build 757.',
    ].join('\n\n'))]),
  ]}},
  {name: 'a new chat', session: null},
  {name: 'planning (Plan mode on)', session: {status: 'running', toolState: {plan: true}}, replies: {'sessions.messages': [user(1_000, 'Split the parser into its own module')]}},
  {name: 'a plan ready to build', session: {toolState: {plan: true}}, replies: {'sessions.messages': [
    user(1_000, 'Split the parser into its own module'),
    assistant(1_500, [call('p1', 'read_file', {path: 'src/parser.ts'})], {stopReason: 'toolUse'}),
    result('p1', 'export function parse(text: string) { … }', {toolName: 'read_file'}),
    assistant(2_000, [text('## Plan: move the parser into `src/parse/`\n\n1. **Create `src/parse/index.ts`** with `parse` and its helpers, unchanged.\n2. **Point the three callers** (`cli.ts`, `server.ts`, `watch.ts`) at the new module.\n3. **Delete `src/parser.ts`** once nothing imports it.\n\nCheck: `pnpm test` passes and `rg "parser.ts"` finds nothing.')]),
  ]}},
  {name: 'text typed', arrange: ({chat}) => chat.typed('Compare the two plans and say which is cheaper.')},
  {name: 'a long draft', arrange: ({chat}) => chat.typed(Array.from({length: 18}, (_, line) => `Line ${line + 1} of a long message that wraps when the composer is narrow.`).join('\n'))},
  {name: 'attachments', arrange: ({chat}) => (FILES.forEach(chat.attach), chat.typed('What do these say?'))},
  {name: 'a run going (Stop)', session: {status: 'running'}},
  {name: 'a run going, text typed', session: {status: 'running'}, arrange: ({chat}) => chat.typed('Use the cheaper one')},
  {name: 'stopping', session: {status: 'running'}, arrange: ({chat}) => void chat.stop()},
  {name: 'a question waiting', session: {status: 'suspended', suspension: {toolCallId: 'q1', kind: 'ask-user-question', request: {questions: [{question: 'Which city should the trip start from?', header: 'City', options: [{label: 'Lisbon', description: 'Trains every hour'}, {label: 'Porto'}, {label: 'Faro'}]}, {question: 'How many nights?', header: 'Nights', options: [{label: 'Two'}, {label: 'Three'}]}]}}}},
  {name: 'a subagent\'s question put to the person', session: {status: 'suspended', toolState: {subagent: {subagents: {k1: {sessionId: 'k1', description: 'Plan the Lisbon weekend'}, k2: {sessionId: 'k2', description: 'Compare hotel prices near the harbour for three nights in late spring'}}}},
    suspension: {toolCallId: 'q2', kind: 'ask-user-question', request: {source: {taskId: 'k2', requestId: 'r1', title: 'Compare hotel prices near the harbour for three nights in late spring'}, questions: [{question: 'Is breakfast a must?', header: 'Breakfast', options: [{label: 'Yes', description: 'Only hotels that include it'}, {label: 'No'}]}]}}}},
  {name: 'a subagent\'s approval put to the person', session: {status: 'suspended', toolState: {subagent: {subagents: {k1: {sessionId: 'k1', description: 'Plan the Lisbon weekend'}}}},
    suspension: {toolCallId: 'a3', kind: 'approval', request: {source: {taskId: 'k1', requestId: 'r2', title: 'Plan the Lisbon weekend'}, scope: {type: 'tool', tool: 'bash', args: {title: 'Save the plan', command: 'cp plan.md ~/Documents/trips/'}}}}}},
  {name: 'an approval waiting', session: {status: 'suspended', suspension: {toolCallId: 'a1', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {title: 'Clean the build folder', command: 'rm -rf build && npm run build'}}}}}},
  {name: 'a command the sandbox refused, offered a run outside it', session: {status: 'suspended', suspension: {toolCallId: 'o1', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'touch ~/Desktop/aux712-sandbox-check.txt && echo touched', outsideSandbox: true}},
    reason: 'The sandbox refused part of this command (touch: /Users/admin/Desktop/aux712-sandbox-check.txt: Operation not permitted). Run it outside the sandbox, as Full access would?'}}}},
  {name: 'a routine asked more access than a Read only chat has', session: {status: 'suspended', permissionMode: 'read-only', suspension: {toolCallId: 'r1', kind: 'approval', request: {once: true, scope: {type: 'tool', tool: 'routine_update', args: {mode: 'create', name: 'r641', prompt: 'say hi', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', permissionMode: 'full-access'}}, reason: 'Create this routine\nName: r641\nSchedule: FREQ=DAILY;BYHOUR=9;BYMINUTE=0\nAccess: Full access\nPrompt: say hi'}}}},
  {name: 'a routine in a Read only chat', session: {status: 'suspended', permissionMode: 'read-only', suspension: {toolCallId: 'r2', kind: 'approval', request: {once: true, scope: {type: 'tool', tool: 'routine_update', args: {mode: 'create', name: 'r641', prompt: 'say hi', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'}}, reason: 'Create this routine\nName: r641\nSchedule: FREQ=DAILY;BYHOUR=9;BYMINUTE=0\nPrompt: say hi'}}}},
  {name: 'Computer Use needs you', session: {status: 'suspended', suspension: {toolCallId: 'h1', kind: 'approval', request: {scope: {type: 'tool', tool: 'computer_handoff', args: {action: 'Sign in to example.com', why: 'it needs you to sign in', risk: 'needs-you'}}}}}},
  {name: 'Computer Use asks for a new app', session: {status: 'suspended', suspension: {toolCallId: 'h2', kind: 'approval', request: {once: true, scope: {type: 'tool', tool: 'mac_open', args: {action: 'Work in Notes (“Groceries”)', why: 'Aux has not worked in this app in this chat yet', risk: 'scope'}}}}}},
  {name: 'Computer Use asks for a new site', session: {status: 'suspended', suspension: {toolCallId: 'h3', kind: 'approval', request: {scope: {type: 'tool', tool: 'browser_open', args: {action: 'Open example.com', why: 'the request didn’t name this site', risk: 'scope'}}}}}},
  {name: 'a dev server asks to start', session: {status: 'suspended', suspension: {toolCallId: 'd1', kind: 'approval', request: {scope: {type: 'tool', tool: 'dev_server', args: {command: 'pnpm dev'}}}}}},
  {name: 'Computer Use asks before a commit on a site', session: {status: 'suspended', suspension: {toolCallId: 'h4', kind: 'approval', request: {canGrant: true, scope: {type: 'tool', tool: 'browser_act', args: {action: 'Click “Send” (button) on mail.example.com', why: 'the control reads “Send”', risk: 'consequential', site: 'mail.example.com'}}}}}},
  {name: 'a confirmation waiting', session: {status: 'suspended', suspension: {toolCallId: 'c1', kind: 'action-confirmation', request: {title: 'Send this email?', message: 'I will send the itinerary to Sam.', artifact: {type: 'gmail-draft', data: {to: 'sam@example.com', subject: 'Lisbon itinerary', body: 'Here is the plan for the weekend.'}}}}}},
  {name: 'messages queued', session: {status: 'running', queuedMessages: QUEUED}},
  {name: 'queue paused after an interrupt', session: {status: 'interrupted', queuedMessages: QUEUED}},
  {name: 'editing a queued message', session: {status: 'running', queuedMessages: QUEUED}, arrange: ({chat}) => (chat.typed('A draft set aside'), chat.editQueued({timestamp: 9_002, text: 'And book a table for four near the harbour'}))},
  {name: '“Send message?” with a queue', session: {status: 'interrupted', queuedMessages: QUEUED}, arrange: ({chat}) => (chat.typed('Start over with the coast'), chat.send(false))},
  {name: 'a refused change (notice)', replies: {'sessions.update': new Error('The daemon refused the change: this chat belongs to another profile.')}, arrange: ({chat}) => chat.setAccess('full-access', false)},
  {name: 'connection interrupted', arrange: ({connection}) => connection({status: 'reconnecting', since: Date.now(), lastError: 'socket closed'})},
  {name: 'the chat’s model is gone (Send off)', session: {model: {provider: 'gone', modelId: 'gone', thinkingLevel: 'off', fastMode: false}}, arrange: ({chat}) => chat.typed('Hello')},
  {name: 'the agent at work: its tab and a Mac app', session: {status: 'running'}, replies: {'chats.macView': () => ({app: 'Notes', windowId: 4, live: true, at: 1, image: MAC_WINDOW, width: 1440, height: 900, corner: 24})}},
  {name: 'the agent in a Mac app without Screen Recording', session: {status: 'running'}, replies: {'chats.macView': () => ({app: 'Mail', windowId: 2, live: true, at: 0, needs: 'screen-recording'})}},
  {name: 'a remote picture in the answer is a link', replies: {'sessions.messages': [user(1_000, 'Show me the chart'), assistant(2_000, [text('Here is the one from the site:\n\n![The site’s own chart](https://charts.example/fares.png?seen=lisbon)')])]}},
  {name: 'an approval waiting for one file', session: {status: 'suspended', suspension: {toolCallId: 'a2', kind: 'approval', request: {scope: {type: 'file', mode: 'write', path: '/Users/someone/Documents/trips/porto.md'}}}}},
  {name: 'the person’s commands in the / list', replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES}, arrange: ({chat}) => chat.typed('/')},
  {name: 'skills and commands in the / list', replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES, 'projects.listSkills': STAND_IN_SKILLS}, arrange: ({chat}) => chat.typed('/')},
  {name: 'pills in the field', replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES, 'projects.listSkills': STAND_IN_SKILLS}, arrange: ({chat}) => {
    for (const attachment of PILLED) chat.attach(attachment);
    chat.typed('$pdf $quarterly-board-report-in-the-house-style from @Train times: Lisbon to Porto, ask @Ember, as in @Trip plan');
  }},
  {name: 'a command as a pill', replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES, 'projects.listSkills': STAND_IN_SKILLS}, arrange: ({chat}) => chat.typed('/review the parser change')},
  {name: 'sent messages with pills', replies: {'sessions.messages': [
    {role: 'user-message-metadata', timestamp: 999, attachments: [...PILLED, {id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf', creator: 'builtin'}, {id: 'skill:notion', type: 'skill', name: 'notion', skillPath: 'builtin/notion', creator: 'builtin'}]},
    user(1_000, '$pdf $notion Put the fares from @Train times: Lisbon to Porto into the trip page, ask @Ember to check them, as in @Trip plan'),
    assistant(2_000, [text('Done: the fares are on the trip page.')]),
    {role: 'user-message-metadata', timestamp: 2_999, attachments: [{id: 'command:review', type: 'command', name: 'review'}]},
    user(3_000, 'Use the subagent tool to hand this to the code-reviewer agent, then tell me what it reports:\n\nReview the parser change for bugs.'),
  ]}},
  {name: 'a sent message with a stack of attachments', replies: {'sessions.messages': [
    {role: 'user-message-metadata', timestamp: 999, attachments: [PILLED[0]!, {id: 'img1', type: 'file', name: 'harbour-at-dusk.png', mimeType: 'image/png', data: PICTURE}, PILLED[2]!]},
    user(1_000, 'Which of these places is closest to the station? Give me walking times for each, and say which one you would pick for an evening with friends.'),
    assistant(2_000, [text('The harbour is closest: about eight minutes on foot.')]),
  ]}},
  {name: 'a chat run as one of the person’s agents', session: {runtimeConfig: {agent: 'aux/writer'}}, replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES}},
  {name: 'a chat whose agent is missing', session: {runtimeConfig: {agent: 'claude/reviewer'}}, replies: {'projects.listAgentFiles': STAND_IN_AGENT_FILES}},
  {name: 'no provider connected (Send off)', session: null, replies: {'models.listAvailable': []}, arrange: ({chat}) => chat.typed('Plan a weekend in Porto')},
  {name: 'generating an image', session: {status: 'running'}, replies: {'sessions.messages': [
    user(1_000, 'Generate a smiley face image'),
    assistant(2_000, [
      text('Making your smiley face image now.'),
      call('img-gen-1', 'generate_image', {prompt: 'A warm minimalist yellow smiley face on a soft studio backdrop', shape: 'square'}),
    ], {stopReason: 'toolUse'}),
  ]}},
  {name: 'a picture the turn made', replies: {
    'sessions.messages': [user(1_000, 'Generate one small picture: a plain red circle on a white background.'), assistant(2_000, [text('Done: 1 image generated, `artifacts/red-circle.png`.')])],
    'sessions.messageRows': [{id: '0', messageKey: 'user:1000', role: 'user'}, {id: '1', messageKey: 'assistant:2000', role: 'assistant'}],
    'sessions.listRuns': [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 2, finishedAt: new Date(3_000).toISOString(), filesChanged: [{type: 'created', path: 'artifacts/red-circle.png'}]}],
  }},
  {name: 'a settings turn with thoughts and a failed step', replies: {'sessions.messages': [
    user(1_000, 'make my default model Muse Ember High via Meta'),
    assistant(2_000, [thinking('The user wants me to make their default model "Muse Ember High" via Meta.\n\nThis is an Aux settings task.'), text('I\'ll set your default model to Muse Ember High via Meta. First I\'m checking how Aux stores that setting.'),
      call('g1', 'getMcpTools', {server: 'aux', pattern: 'aux_settings|memory_search'}), call('s1', 'read_file', {path: '/Users/someone/Library/Application Support/Aux/skills/builtin/aux/SKILL.md'})], {stopReason: 'toolUse'}),
    result('g1', JSON.stringify({content: JSON.stringify({mode: 'search', pattern: 'aux_settings|memory_search', matches: [{namespace: 'aux', tool: 'aux_settings', description: 'Read and change anything in Aux\'s Settings for the user.'}, {namespace: 'aux', tool: 'memory_search', description: 'Search the agent\'s memory.'}]})})),
    result('s1', '---\nname: aux\n---'),
    assistant(3_000, [thinking('I need the full schema for aux_settings before calling it.'), call('d1', 'aux_settings', {action: 'describe', key: 'defaultModel'})], {stopReason: 'toolUse'}),
    result('d1', JSON.stringify({key: 'defaultModel', section: 'Models', description: 'The model and effort new chats use.', value: {provider: 'xai', modelId: 'grok-4', thinkingLevel: 'high', fastMode: false}}, null, 2), {details: {action: 'describe', target: 'defaultModel', changes: false}}),
    assistant(4_000, [thinking('I need to list available models to find the exact model id.'), call('o1', 'browser_observe', {handle: 'h1', read: true})], {stopReason: 'toolUse'}),
    result('o1', 'Error: TabNotAttachedError: tab BB2D59E1 is not attached: The target is outside its original task window or is not owned by this task.', {isError: true}),
    assistant(5_000, [call('c1', 'aux_settings', {action: 'call', procedure: 'models.listAvailable', input: {}})], {stopReason: 'toolUse'}),
    result('c1', JSON.stringify({procedure: 'models.listAvailable', result: [{provider: 'meta', id: 'muse-ember-1.0', name: 'Muse Ember', availableThinkingLevels: ['low', 'medium', 'high']}, {provider: 'xai', id: 'grok-4', name: 'Grok 4', availableThinkingLevels: ['high']}]}), {details: {action: 'call', target: 'models.listAvailable', changes: false}}),
    assistant(6_000, [text('Muse Ember on Meta is `muse-ember-1.0`, and High is a thinking level it supports. Setting that as the default now.'), call('x1', 'aux_settings', {action: 'set', key: 'defaultModel', value: {provider: 'meta', modelId: 'muse-ember-1.0', thinkingLevel: 'high'}})], {stopReason: 'toolUse'}),
    result('x1', JSON.stringify({key: 'defaultModel', value: {provider: 'meta', modelId: 'muse-ember-1.0', thinkingLevel: 'high', fastMode: false}}, null, 2), {details: {action: 'set', target: 'defaultModel', changes: true}}),
    assistant(26_000, [thinking('The setting was applied.'), text('New chats now default to **Muse Ember High** via Meta (`muse-ember-1.0`, high effort). This chat stays on its current model.')]),
  ]}},
  {name: 'chips: a file, a folder, a chat and a pull request as pills', arrange: ({chat}) => {
    for (const attachment of INLINE) chat.attach(attachment);
    chat.typed('Compare @src/chat/composer/rich/editor.ts with @trips and #4817, as we said in @Weekend in Porto: trains, the harbour, and where to eat on Saturday night');
  }},
  // A chat added from outside the field (Add to chat) is written in as its pill, not left a chip.
  {name: 'chips: a chat added from outside is written in', arrange: ({chat}) => (chat.typed('Pick up where this left off:'), chat.attach(INLINE[2]!))},
  {name: 'chips: # lists pull requests', replies: {'code.pullRequests': ({query}: {query?: string}) => ({pullRequests: PULL_REQUESTS.filter(row => !query || `${row.number} ${row.title}`.toLowerCase().includes(query.toLowerCase()))})}, arrange: ({chat}) => chat.typed('Review #')},
  {name: 'chips: # loading', replies: {'code.pullRequests': () => new Promise(() => {})}, arrange: ({chat}) => chat.typed('Review #')},
  {name: 'chips: # none', replies: {'code.pullRequests': {pullRequests: []}}, arrange: ({chat}) => chat.typed('Review #99')},
  {name: 'chips: # without GitHub CLI', replies: {'code.pullRequests': {pullRequests: [], reason: 'gh-missing'}}, arrange: ({chat}) => chat.typed('Review #')},
  {name: 'chips: # signed out of GitHub CLI', replies: {'code.pullRequests': {pullRequests: [], reason: 'signed-out'}}, arrange: ({chat}) => chat.typed('Review #')},
  {name: 'chips: # failed', replies: {'code.pullRequests': new Error('HTTP 502: GitHub is unavailable')}, arrange: ({chat}) => chat.typed('Review #')},
  // A real time, a few minutes ago, so the day stamp over the message reads as today, not 1970.
  {name: 'chips: a sent pull request pill', replies: {'sessions.messages': (sent => [
    {role: 'user-message-metadata', timestamp: sent - 1, attachments: [prReference(PULL_REQUESTS[1]!), INLINE[0]]},
    user(sent, 'Does #4817 keep @src/chat/composer/rich/editor.ts working?'),
    assistant(sent + 1_000, [text('Yes: every old entry point still calls through.')]),
  ])(Date.now() - 5 * 60_000)}},
  markUp('markup: wide', WIDE, 'image/svg+xml'),
  markUp('markup: tall', TALL, 'image/svg+xml'),
  markUp('markup: tiny', PICTURE, 'image/png'),
  usageLimit('a usage limit (Resume at reset)', false),
  usageLimit('a usage limit, continuing at the reset (Cancel)', true),
  ...START_STATES,
  ...SESSION_STATES,
  ...KEYS_STATES,
  ...MCP_AND_COMMAND_STATES,
  {name: 'a new chat with a dictation notice', session: null, arrange: ({chat}) => chat.notify('Nothing was heard. Try again.')},
  {name: 'approval during Mac use', session: exactCard('mac-approval', LONG_COMMAND.repeat(6), 'Atlas'),
    replies: {'chats.macView': () => ({app: 'Notes', windowId: 4, live: true, at: 1, image: MAC_WINDOW, width: 1440, height: 900, corner: 24})}},
  {name: 'a model with Fast mode', session: {model: {provider: 'openai-codex', modelId: 'codex', thinkingLevel: 'medium', fastMode: false}},
    replies: {'models.listAvailable': [{provider: 'openai-codex', id: 'codex', name: 'Codex', availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'], supportsFastMode: true}]}},
];

export const AGENT_TABS = [
  {id: 't1', sessionId: 'chat1', ownership: 'owned' as const, targetId: 'T1', url: 'https://www.cp.pt/en/timetables', data: {title: 'Lisbon to Porto timetable'}, createdAt: 2},
  {id: 't2', sessionId: 'chat1', ownership: 'owned' as const, targetId: 'T2', url: 'https://www.seat61.com/portugal.htm', data: {title: 'Train travel in Portugal'}, createdAt: 1},
];

