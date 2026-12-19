// The app's pages over a made-up daemon, for their tests and the preview page. Nothing here reaches the daemon.
import {codeStandIn, hostAgentStandIn, type CodeStandInOptions} from '../chat/code/stand-in.ts';
import {createDraftStore} from '../chat/composer/draft-store.ts';
import {standInChat} from '../chat/session/stand-in.ts';
import type {Chat} from '../chat/session/store.ts';
import type {Message} from '../chat/messages.ts';
import type {Daemon} from '../platform/daemon.ts';
import {nativeSessionsStandIn, type SessionsStandIn} from '../continue/stand-in.ts';
import type {Project} from '../settings/pages/projects.ts';
import {createToaster} from '../settings/toasts.ts';
import type {ChatItem} from './chat-row.ts';
import type {AppEnv} from './env.ts';
import {COORDINATOR_ID, SWARM_DETAIL, SWARM_ID, SWARM_SUMMARY, swarmAnswer} from '../swarm/stand-in.ts';

export type AppOptions = {/** The account's swarms (swarm.md): none yet, as for anyone who has not typed /swarm, or a team at work. */ swarms?: 'none' | 'some'; chats?: ChatItem[] | 'none'; projects?: 'none' | 'one'; failing?: readonly string[]; /** Chats the daemon refuses to archive, unarchive or delete. */ stuckChats?: readonly string[]; archivedProject?: boolean; changedFileCount?: number; /** Where the coding chat's (c4) branch stands, and how its git actions answer (code/stand-in.ts). */ git?: Record<string, unknown>; gitFailure?: string; gitHangs?: boolean; bridge?: AppEnv['bridge']; /** No Aux account is signed in. */ account?: 'local'; /** Chats sync is off or paused for the account. */ chatsSyncOff?: boolean; createdFile?: 'artifacts/red-circle.png' | 'artifacts/train_schedule.py' | 'artifacts/chart.html'; /** The compared message went to a Project folder without git, so its chats plan. */ comparePlans?: boolean; /** The second compared model's run failed. */ compareFailed?: boolean; workspaceBrowser?: AppEnv['workspaceBrowser']; /** The dev servers the coding chat with its own folder (c8) runs. */ devServers?: number; /** Another chat works in c8's folder too. */ sharedFolder?: boolean; /** Calls that are done and then answered with a failure, as an answer lost on its way. */ lostAnswers?: readonly string[]; /** Mark chat c1 as eligible for Compile to Fast Action preview. */ compilableChat?: boolean; /** Paired hosts / SSH environments available for Continue on another machine. */ handoffTargets?: {id: string; kind: 'paired-host' | 'ssh'; name: string; detail?: string; available: boolean; route?: 'lan' | 'tailscale' | 'relay' | 'ssh'}[]; /** Saved SSH hosts for Project creation preview. */ sshHosts?: {id: string; name: string; host: string; user?: string; defaultPath?: string}[]; /** The open chat's (c1) to-do list (plan/PlanPanel.tsx): under way, or done. */ plan?: 'live' | 'done'; /** Other tools' sessions (Continue in Aux). */ sessions?: SessionsStandIn; /** The coding chat's (c4) code host and worktree merge. */ codeHost?: CodeStandInOptions['codeHost']; worktreeMerge?: CodeStandInOptions['merge']; /** SSH Projects: the coding chat's (c4) Project is on a host that stands so. */ sshCode?: CodeStandInOptions['ssh']; /** The person has no MCP servers turned on. */ mcpServers?: 'none'; /** SSH Projects: Trainer, on its host, in the GitHub inbox, its host reached or not. */ githubInboxOnHost?: 'reached' | 'unreachable';
  /** SSH Projects: Claude Code on the Project's host is missing or signed out there. */ hostAgent?: CodeStandInOptions['hostAgent'];
  /** SSH Projects: the keys in Aux a CLI on a saved host could use, by host id. */ hostKeys?: Record<string, {provider: string; name: string; product: string; on: boolean}[]>;
  /** Previews: a live React+Tailwind Canvas artifact and a multi-pane Worktree Cockpit. */ canvas?: 'sample'; cockpit?: 'sample'};
/** A plain red circle, as a picture a turn made. */
export const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#fff"/><circle cx="48" cy="48" r="36" fill="#f00"/></svg>';
/** A moment `daysAgo` days back at an hour of the local day, so the day headings come out the same in any time zone. */
function at(daysAgo: number, hour = 10): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, daysAgo === 0 ? Math.min(hour, now.getHours()) : hour).toISOString();
}

export function cockpitChats(): ChatItem[] {
  const ago = (seconds: number) => Date.now() - seconds * 1000;
  return [
    {id: 'wt1', title: 'Offline TSX Canvas transpiler', previewText: 'Wired hooks runtime and on-demand Tailwind CSS.', updatedAt: at(0, 10), status: 'running', isCoder: true, projectId: 'atlas', branch: 'feat/canvas-tsx', worktree: '/Users/someone/Aux/worktrees/canvas-tsx', cwd: '/Users/someone/Aux/worktrees/canvas-tsx', inbox: {status: 'working', since: ago(134)}, trigger: {type: 'user', source: 'tasks-page'}},
    {id: 'wt2', title: 'Hunk-level staging for CodeCard', previewText: 'Run pnpm --dir apps/agent-extension test?', updatedAt: at(0, 9), status: 'suspended', isCoder: true, projectId: 'atlas', branch: 'fix/hunk-staging', worktree: '/Users/someone/Aux/worktrees/hunk-staging', cwd: '/Users/someone/Aux/worktrees/hunk-staging', suspension: {id: 'sup-wt2', toolCallId: 'tc-wt2', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'pnpm --dir apps/agent-extension test'}}}}, needsYouReason: 'approval', inbox: {status: 'approval', since: ago(42)}, trigger: {type: 'user', source: 'tasks-page'}},
    {id: 'wt3', title: 'Multi-pane cockpit dispatch strip', previewText: 'Should new tasks default to creating a Git worktree?', updatedAt: at(0, 8), status: 'suspended', isCoder: true, projectId: 'harbour', branch: 'feat/cockpit-dispatch', worktree: '/Users/someone/Aux/worktrees/cockpit-dispatch', cwd: '/Users/someone/Aux/worktrees/cockpit-dispatch', suspension: {id: 'sup-wt3', toolCallId: 'tc-wt3', kind: 'ask-user-question', request: {questions: [{question: 'Should new cockpit tasks default to a new Git worktree?', options: [{label: 'Yes, for Git repos'}, {label: 'Ask each time'}]}]}}, needsYouReason: 'answer', inbox: {status: 'question', since: ago(68)}, trigger: {type: 'user', source: 'tasks-page'}},
    {id: 'wt4', title: 'Sync 25 locale catalogs', previewText: 'All 24 non-English catalogs pass strict validation.', updatedAt: at(0, 7), status: 'idle', isCoder: true, projectId: 'atlas', branch: 'chore/locale-catalogs', worktree: '/Users/someone/Aux/worktrees/locale-catalogs', cwd: '/Users/someone/Aux/worktrees/locale-catalogs', trigger: {type: 'user', source: 'tasks-page'}},
    {id: 'wt5', title: 'Update release checklist docs', previewText: 'Added guest-check gate and notarization steps.', updatedAt: at(1, 9), status: 'idle', isCoder: true, projectId: 'atlas', branch: 'docs/release-checklist', worktree: '/Users/someone/Aux/worktrees/release-checklist', cwd: '/Users/someone/Aux/worktrees/release-checklist', trigger: {type: 'user', source: 'tasks-page'}},
  ];
}

const CANVAS_REACT_V1 = `import React, {useState} from 'react';

export default function ReleaseReadiness() {
  const [filter, setFilter] = useState<'all' | 'ready'>('all');
  const lanes = [
    {name: 'Daemon Engine', status: 'ready', tests: '412 / 412'},
    {name: 'Browser & Canvas Tools', status: 'ready', tests: '298 / 298'},
    {name: 'Extension UI', status: 'in-progress', tests: '2,409 / 2,409'},
  ];
  const shown = filter === 'all' ? lanes : lanes.filter(l => l.status === 'ready');
  return (
    <div className="p-5 font-sans text-zinc-900 dark:text-zinc-100">
      <h1 className="text-lg font-semibold mb-3">Wave 3 Readiness</h1>
      <ul className="space-y-2">{shown.map(l => <li key={l.name}>{l.name}: {l.tests}</li>)}</ul>
    </div>
  );
}
`;

const CANVAS_REACT_V2 = `import React, {useState} from 'react';
import {Check, Clock} from 'lucide-react';

interface Lane { name: string; status: 'ready' | 'review'; tests: string; budget: string }

export default function ReleaseReadiness() {
  const [filter, setFilter] = useState<'all' | 'ready'>('all');
  const lanes: Lane[] = [
    {name: 'Daemon Engine & Swarms', status: 'ready', tests: '412 pass', budget: 'Cloud-free'},
    {name: 'Canvas & Custom Tools', status: 'ready', tests: '298 pass', budget: '6 RPCs'},
    {name: 'Extension SidePanel UI', status: 'review', tests: '2,409 pass', budget: '488 / 690 KB'},
  ];
  const shown = filter === 'all' ? lanes : lanes.filter(l => l.status === 'ready');
  return (
    <div className="p-5 space-y-4 text-zinc-900 dark:text-zinc-100">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold tracking-tight">Wave 3 Release Readiness</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">Offline React + Tailwind preview inside Aux sandbox</p>
        </div>
        <div className="flex gap-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 p-1 text-xs">
          <button type="button" onClick={() => setFilter('all')} className={filter === 'all' ? 'px-2.5 py-1 rounded-md bg-white dark:bg-zinc-700 font-medium shadow-xs' : 'px-2.5 py-1 text-zinc-500'}>All</button>
          <button type="button" onClick={() => setFilter('ready')} className={filter === 'ready' ? 'px-2.5 py-1 rounded-md bg-white dark:bg-zinc-700 font-medium shadow-xs' : 'px-2.5 py-1 text-zinc-500'}>Ready</button>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Bundle budget</div>
          <div className="text-lg font-semibold mt-0.5">488 KB</div>
          <div className="text-xs text-emerald-600 dark:text-emerald-400">201 KB headroom</div>
        </div>
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Locales</div>
          <div className="text-lg font-semibold mt-0.5">25 / 25</div>
          <div className="text-xs text-emerald-600 dark:text-emerald-400">0 strict warnings</div>
        </div>
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Secrets scan</div>
          <div className="text-lg font-semibold mt-0.5">0 leaks</div>
          <div className="text-xs text-zinc-500 dark:text-zinc-400">gitleaks clean</div>
        </div>
      </div>
      <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
        {shown.map(lane => (
          <div key={lane.name} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm">
            <div className="flex items-center gap-2 min-w-0">
              {lane.status === 'ready' ? <Check size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" /> : <Clock size={14} className="text-amber-600 dark:text-amber-400 shrink-0" />}
              <span className="font-medium truncate">{lane.name}</span>
            </div>
            <div className="flex items-center gap-3 text-xs text-zinc-500 dark:text-zinc-400 shrink-0">
              <span>{lane.tests}</span>
              <span className="rounded-full bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5">{lane.budget}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
`;

const CANVAS_MD = [
  '# Launch Notes',
  '',
  '- **SidePanel Canvas:** offline HTML, SVG, Markdown, and React TSX + Tailwind rendering inside `/aux-visual-frame.html`.',
  '- **Version history:** non-destructive revert and unified diff view.',
  '- **Worktree Cockpit:** monitor parallel coding agents with inline triage and quick steering.',
].join('\n');

export const CHATS: ChatItem[] = [
  {id: 'c1', title: 'Plan the Lisbon trip', previewText: 'Here is a three-day plan with trains and two dinners.', updatedAt: at(0), status: 'running', trigger: {type: 'user', source: 'tasks-page'}},
  {id: 'c2', title: 'Renew the domain', previewText: 'Pay 12.99 for another year?', updatedAt: at(0, 8), status: 'suspended', suspension: {kind: 'action-confirmation', request: {title: 'Renew', message: 'Pay 12.99 for another year?'}}, trigger: {type: 'user', source: 'sidepanel'}},
  {id: 'c7', title: 'Pick the venue', previewText: 'Which of the three venues do you prefer?', updatedAt: at(0, 7), status: 'suspended', suspension: {kind: 'ask-user-question', request: {questions: [{question: 'Which of the three venues do you prefer?'}]}}, trigger: {type: 'user', source: 'tasks-page'}},
  {id: 'c3', title: 'Morning brief', previewText: 'Three things changed overnight.', updatedAt: at(1), status: 'idle', unread: true, routine: {id: 'r1', name: 'Morning brief', scheduleLabel: 'Daily at 9:00 AM'}, trigger: {type: 'standalone-routine', routineId: 'r1'}},
  {id: 'c4', title: 'Fix the build', updatedAt: at(1, 7), status: 'errored', error: {title: 'The model did not answer.'}, isCoder: true, trigger: {type: 'agent'}},
  {id: 'c5', title: 'Notes from the call', previewText: 'Summary and four follow-ups.', updatedAt: at(3), status: 'idle', pinned: true, trigger: {type: 'user', source: 'tasks-page'}},
  {id: 'c6', title: 'Reply in #general', previewText: 'Posted the answer.', updatedAt: at(12), status: 'idle', channel: {name: '#general'}, trigger: {type: 'user', source: 'remote'}},
];

// ── Inbox: begin ──
/** The Chats page as an inbox: a chat in each status the daemon gives (`inbox`, vendor/aux-daemon/stores/chatInbox.mjs),
 * its timers counting from moments just past; the latest change first, as the daemon lists them. */
export function inboxChats(): ChatItem[] {
  const ago = (seconds: number) => Date.now() - seconds * 1000;
  const [lisbon, domain, venue, brief, build, notes, general] = CHATS;
  const chats: ChatItem[] = [
    {...domain!, inbox: {status: 'approval', since: ago(12)}},
    {...venue!, inbox: {status: 'question', since: ago(40)}},
    {...build!, inbox: {status: 'failed', since: ago(3600)}},
    {...lisbon!, inbox: {status: 'working', since: ago(134)}},
    {id: 'w1', title: 'Watch the deploy', previewText: 'Waiting for the preview build.', updatedAt: at(0, 6), status: 'idle', isCoder: true, trigger: {type: 'user', source: 'tasks-page'},
      inbox: {status: 'working', since: ago(40), waiting: true}},
    {id: 'p1', title: 'Move the blog to Astro', previewText: 'The plan: five steps, starting with the layouts.', updatedAt: at(0, 5), status: 'idle', trigger: {type: 'user', source: 'tasks-page'},
      inbox: {status: 'plan', since: ago(900)}},
    {...brief!, inbox: {status: 'done', since: ago(86_400)}},
    notes!,
    general!,
  ];
  return chats.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
// ── Inbox: end ──

/** The models of the compared message (COMPARED), as `models.listAvailable` lists them. */
const COMPARE_MODELS = [
  {provider: 'claude-code', id: 'opus', name: 'Claude Opus'},
  {provider: 'openai-codex', id: 'codex', name: 'GPT Codex'},
  {provider: 'muse-cli', id: 'ember', name: 'Muse Ember'},
];
const COMPARED = [
  {id: 'g1', model: {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high', fastMode: false}, status: 'idle', branch: 'aux/opus-g1a2b3', cost: 0.0412,
    answer: 'The parser read `9:02` as minutes past noon when the hour had one digit. It now pads the hour before parsing:\n\n```ts\nconst [hour, minute] = time.split(":").map(Number);\nreturn hour * 60 + minute;\n```\n\nI added a test for `9:02` and `21:02`; both pass.'},
  {id: 'g2', model: {provider: 'openai-codex', modelId: 'codex', thinkingLevel: 'medium', fastMode: false}, status: 'running', branch: 'aux/codex-g2c4d5', cost: 0,
    answer: 'Looking at `parseTime` in `src/timetable.ts`. The hour comes from a regular expression that expects two digits…'},
  {id: 'g3', model: {provider: 'muse-cli', modelId: 'ember', thinkingLevel: 'medium', fastMode: false}, status: 'suspended', branch: 'aux/ember-g3e6f7', cost: 0,
    answer: 'The hour is matched with `\\d{2}`, so `9:02` falls through to the evening table. I’ll run the timetable tests first to see what fails today.'},
] as const;

const SCHEDULE_SCRIPT = 'from datetime import time\n\nTRAIN_STOPS = ["Lisboa Santa Apolónia", "Lisboa Oriente", "Vila Franca de Xira", "Santarém", "Entroncamento", "Coimbra"]\nDEPARTURE = time(9, 2)\n';

/** The open chat's to-do list as its agent wrote it (write_todos): the trip under way, or every step done. */
function planSteps(stage: 'live' | 'done', at: number): Message[] {
  const steps = ['Find trains from Lisbon to Sintra and Cascais', 'Pick two dinners near the river', 'Book the Belém tower for the morning', 'Write the three-day plan'];
  const statuses = stage === 'done' ? ['completed', 'completed', 'completed', 'completed'] : ['completed', 'completed', 'in_progress', 'pending'];
  const todos = steps.map((content, index) => ({id: `todo-${index + 1}`, content, status: statuses[index]!}));
  return [
    {role: 'assistant', content: [{type: 'toolCall', id: 'td1', name: 'write_todos', arguments: {todos}}], timestamp: at, stopReason: 'toolUse'},
    {role: 'toolResult', toolCallId: 'td1', toolName: 'write_todos', content: [{type: 'text', text: 'Todo list updated.'}], details: {previousTodos: [], updatedTodos: todos}, isError: false, timestamp: at + 1_000},
  ];
}

export async function standInApp(options: AppOptions = {}) {
  const calls: [string, unknown][] = [];
  const went: unknown[][] = [];
  const browserUrls = new Map<string, string>();
  const hasSwarms = options.swarms === 'some';
  // The chat that leads the swarm, at the top of the list while its team works.
  const COORDINATOR_ROW: ChatItem = {id: COORDINATOR_ID, title: SWARM_SUMMARY.title, previewText: SWARM_SUMMARY.lastMessage?.text, updatedAt: SWARM_SUMMARY.updatedAt, status: 'running', isCoder: true, trigger: {type: 'user', source: 'tasks-page'}};
  let chats = options.chats === 'none' ? [] : options.cockpit === 'sample' ? cockpitChats() : [...(hasSwarms && !options.chats ? [COORDINATOR_ROW] : []), ...(options.chats ?? CHATS)];
  const canvasVersions: Record<string, {title: string; kind: 'react' | 'markdown'; versions: {content: string; author: 'agent' | 'user'; summary?: string; createdAt: number}[]}> = options.canvas === 'sample' ? {
    art1: {
      title: 'Release Readiness',
      kind: 'react',
      versions: [
        {content: CANVAS_REACT_V1, author: 'agent', summary: 'Initial lane checklist', createdAt: Date.now() - 22 * 60_000},
        {content: CANVAS_REACT_V2, author: 'user', summary: 'Add budget and locale cards', createdAt: Date.now() - 8 * 60_000},
        {content: CANVAS_REACT_V2.replace('All', 'All lanes'), author: 'agent', summary: 'Polish filter label and spacing', createdAt: Date.now() - 2 * 60_000},
      ],
    },
    art2: {
      title: 'Launch Notes',
      kind: 'markdown',
      versions: [{content: CANVAS_MD, author: 'agent', summary: 'Draft summary', createdAt: Date.now() - 5 * 60_000}],
    },
  } : {};
  const cockpitRows: Record<string, {id: string; msg: Record<string, unknown>}[]> = options.cockpit === 'sample' ? {
    wt1: [
      {id: '1', msg: {role: 'user', content: 'Build the offline TSX + Tailwind preview runtime for the Canvas side panel.'}},
      {id: '2', msg: {role: 'assistant', content: [{type: 'toolCall', id: 'tc1', name: 'edit_file', arguments: {path: 'apps/agent-extension/src/chat/code/canvas.ts'}}, {type: 'text', text: 'Implemented the self-contained TSX compiler, hooks runtime, and on-demand Tailwind CSS generator. Running the happy-dom verification tests now.'}]}},
    ],
    wt2: [
      {id: '1', msg: {role: 'user', content: 'Add hunk-level staging and unstaging to DiffRenderer and GitActions.'}},
      {id: '2', msg: {role: 'assistant', content: [{type: 'toolCall', id: 'tc2', name: 'edit_file', arguments: {path: 'apps/agent-extension/src/chat/code/DiffRenderer.tsx'}}, {type: 'text', text: 'Wired full patch headers into code.stageHunk and added staged-only commit scope. Ready to run the full extension test suite.'}]}},
    ],
    wt3: [
      {id: '1', msg: {role: 'user', content: 'Wire the compact New worktree task strip in the Worktree Cockpit.'}},
      {id: '2', msg: {role: 'assistant', content: [{type: 'text', text: 'The dispatch strip and project picker are wired to sessions.createAndPrompt. Confirm the default worktree toggle behavior before I finalize tests.'}]}},
    ],
    wt4: [
      {id: '1', msg: {role: 'user', content: 'Update all 25 locale catalogs for the new settings strings.'}},
      {id: '2', msg: {role: 'assistant', content: [{type: 'text', text: 'Localized all 68 strings across 24 non-English catalogs. Strict validation reports 0 errors and 0 warnings.'}]}},
    ],
    wt5: [
      {id: '1', msg: {role: 'user', content: 'Document the notarization and guest-check release checklist.'}},
      {id: '2', msg: {role: 'assistant', content: [{type: 'text', text: 'Updated docs/releases.md with the full guest-check requirement and signing steps.'}]}},
    ],
  } : {};
  /** The list's order, which an unarchived chat returns to, and the chats archived since. */
  const listed = chats.map(chat => chat.id);
  const archived = new Map<string, ChatItem>();
  const workspaces = new Map<string, string>();
  const MCP_SERVERS = ['github', 'linear', 'notion', 'sentry'], projectMcpOff: Record<string, string[]> = {atlas: ['linear']};
  let projects: (Project & {workspacePath?: string; additionalFolders?: string[]})[] = options.projects === 'none' ? [] : [
    {id: 'atlas', name: 'Atlas', color: 'sky', lastActiveAt: at(0), workspacePath: '/Users/someone/Aux/projects/atlas', ...(options.archivedProject ? {archivedAt: at(1)} : {})},
    ...options.projects === 'one' ? [] : [
    {id: 'harbour', name: 'Harbour notes', color: 'emerald', lastActiveAt: at(4), workspacePath: '/Users/someone/Documents/Harbour'},
    {id: 'old', name: 'Old site', lastActiveAt: at(90), archivedAt: at(60)},
    ],
    // SSH Projects: a Project whose folder is on a host, keyed as the daemon keys it (apps/daemon/src/ssh/identity.ts).
    ...options.sshCode ? [{id: 'trainer', name: 'Trainer', color: 'mono', lastActiveAt: at(2), workspacePath: 'ssh://gpu-1/home/dev/code/trainer'}] : [],
  ];
  let instruction = '# Atlas\n\nThis project is for the **atlas** rewrite.\n\n- Prefer primary sources\n- Prices in EUR\n';
  // SSH Projects: Trainer's files on its host, as the Files editor reads and saves them.
  const hostFiles = new Map<string, string>([
    ['README.md', '# Trainer\n\nFine-tunes the eval model on gpu-1.\n\n```sh\npip install -r requirements.txt\npython train.py --epochs 3\n```\n'],
    ['requirements.txt', 'torch==2.9.1\ntransformers==4.58.0\ndatasets==4.4.1\n'],
    ['train.py', ['import argparse', '', 'from datasets import load_dataset', 'from transformers import AutoModelForCausalLM, AutoTokenizer, Trainer, TrainingArguments', '',
      '', 'def main() -> None:', '    parser = argparse.ArgumentParser()', '    parser.add_argument("--epochs", type=int, default=3)', '    args = parser.parse_args()', '',
      '    tokenizer = AutoTokenizer.from_pretrained("aux/eval-base")', '    model = AutoModelForCausalLM.from_pretrained("aux/eval-base")',
      '    data = load_dataset("json", data_files="data/train.jsonl")["train"]', '',
      '    trainer = Trainer(model=model, args=TrainingArguments("out", num_train_epochs=args.epochs), train_dataset=data, tokenizer=tokenizer)',
      '    trainer.train()', '', '', 'if __name__ == "__main__":', '    main()', ''].join('\n')],
  ]);
  const code = codeStandIn({changedFileCount: options.changedFileCount, git: options.git, gitFailure: options.gitFailure, gitHangs: options.gitHangs,
    codeHost: options.codeHost, merge: options.worktreeMerge, ssh: options.sshCode, hostAgent: options.hostAgent /* SSH Projects */});
  const CHAT_FOLDER = '/Users/someone/Aux/Chats/make-a-simple-next-js-website';
  let devServers = [{id: 'd1', command: 'npm run dev', ports: [3000]}, {id: 'd2', command: 'npx prisma studio', ports: [5555]}, {id: 'd3', command: 'npm run watch', ports: []}]
    .slice(0, options.devServers ?? 1);
  /** The Project the coding chat in its own folder has been moved into. */
  let siteProject: string | null = null;
  /** Each shared chat, and whether its link shows the agent's tool steps. */
  const shared = new Map<string, boolean>();
  const sessions = nativeSessionsStandIn(options.sessions, calls);
  const answer = async (path: string, input: Record<string, unknown> = {}) => {
    if (path.startsWith('nativeSessions.')) return sessions(path, input);
    if (!/\.(list|get|read|preview)/.test(path) && !['chats.handoffTargets', 'chats.prepareHandoff', 'code.sshHosts', 'code.sshDetectProjects', 'code.sshBrowseFolders', 'code.sshRemoteServers'].includes(path)) calls.push([path, input]);
    if (options.failing?.includes(path)) throw new Error('');
    if (/^sessions\.(archive|unarchive|delete)$/.test(path) && options.stuckChats?.includes(input.sessionId as string)) throw new Error('');
    const swarmed = swarmAnswer(path, input, options.swarms);
    if (swarmed) return swarmed.answer;
    switch (path) {
      case 'sessions.listPreviewItems':
        // The Aux Code agents the Lisbon chat started (6.3): one working, one done.
        if (input.starterId)
          return input.starterId === 'c1'
            ? [
                {id: 'a1', title: 'Fix the timetable parser', cwd: '/Users/someone/Code/lisbon-trains', status: 'running', model: {provider: 'muse', modelId: 'spark'}, createdAt: at(0), updatedAt: at(0), latestRun: {startedAt: new Date(Date.now() - 95_000).toISOString()}, trigger: {starterId: 'c1'}},
                {id: 'a2', title: 'Add fare tests', cwd: '/Users/someone/Code/lisbon-trains', status: 'idle', model: {provider: 'muse', modelId: 'spark'}, previewText: 'Added 12 tests; all pass.', createdAt: at(0, 9), updatedAt: at(0, 9), trigger: {starterId: 'c1'}},
              ]
            : [];
        // The Lisbon chat's two sub-agents (6.3): one still booking, one done.
        if (input.sessionIds)
          return [
            {id: 'k2', status: 'running', model: {provider: 'muse', modelId: 'ember'}, updatedAt: at(0), latestRun: {startedAt: new Date(Date.now() - 64_000).toISOString()}},
            {id: 'k1', status: 'idle', model: {provider: 'local', modelId: 'pine'}, updatedAt: at(0), previewText: 'Three trains a day; the 9:02 is fastest.', latestRun: {startedAt: at(0, 9)}},
          ].filter(item => (input.sessionIds as string[]).includes(item.id));
        return chats.filter(chat => !input.projectId || (options.cockpit === 'sample' ? chat.projectId === input.projectId : ['c1', 'c5'].includes(chat.id))).filter(chat => !input.q || chat.title?.toLowerCase().includes(String(input.q).toLowerCase())).slice(0, input.limit as number);
      case 'sessions.update':
        return void (chats = chats.map(chat => (chat.id === input.sessionId ? {...chat, ...(input.title ? {title: input.title as string} : {}), ...(input.pinned === undefined ? {} : {pinned: input.pinned as boolean})} : chat)));
      case 'sessions.markRead':
      case 'sessions.markUnread':
        return void (chats = chats.map(chat => (chat.id === input.sessionId ? {...chat, unread: path === 'sessions.markUnread'} : chat)));
      case 'sessions.archive':
        chats.filter(chat => chat.id === input.sessionId).forEach(chat => archived.set(chat.id, chat));
        return void (chats = chats.filter(chat => chat.id !== input.sessionId));
      case 'sessions.unarchive':
        chats = [...chats, ...[archived.get(input.sessionId as string)].filter(chat => chat !== undefined)].sort((a, b) => listed.indexOf(a.id) - listed.indexOf(b.id));
        return void archived.delete(input.sessionId as string);
      case 'sessions.delete':
        return void (chats = chats.filter(chat => chat.id !== input.sessionId));
      case 'sessions.get':
        return input.sessionId === 'c8' ? {id: 'c8', title: 'Make a simple Next.js website', projectId: siteProject} : chats.find(chat => chat.id === input.sessionId) ?? null;
      case 'accounts.get':
        return options.account === 'local' ? {mode: 'local'} : {mode: 'cloud', authStatus: 'active', email: 'someone@example.com'};
      // Sharing (ShareDialog): no link until one is made; `tools` is what the dialog's switch says.
      case 'sessions.shareStatus':
        return shared.has(input.sessionId as string) ? {id: 's1', url: 'https://share.withaux.com/s/s1', tools: shared.get(input.sessionId as string)} : null;
      case 'sessions.share':
        return shared.set(input.sessionId as string, input.tools === true), {id: 's1', url: 'https://share.withaux.com/s/s1'};
      case 'sessions.unshare':
        return shared.delete(input.sessionId as string), {ok: true};
      case 'sessions.moveToProject':
        if (input.sessionId === 'c8') siteProject = input.projectId as string | null;
        chats = chats.map(chat => (chat.id === input.sessionId ? {...chat, projectId: input.projectId as string | null} : chat));
        if (options.lostAnswers?.includes(path)) throw new Error('');
        return undefined;
      case 'sync.overview':
        return {enabled: !options.chatsSyncOff, progress: {chats: {status: options.chatsSyncOff ? 'off' : 'synced'}}};
      case 'sessions.chatFolder':
        return input.sessionId === 'c8' ? {path: CHAT_FOLDER, shown: '~/Aux/Chats/make-a-simple-next-js-website', exists: true, shared: options.sharedFolder === true} : null;
      case 'code.openIn':
        return null;
      case 'code.githubInbox':
        // SSH Projects: a Project on a host in the inbox beside one here.
        if (options.githubInboxOnHost) return {projects: [{id: 'atlas', name: 'Atlas', color: 'sky', login: 'someone'}, {id: 'trainer', name: 'Trainer', color: 'mono', login: 'someone'}],
          chosen: ['atlas', 'trainer'], view: 'reviews', projectLimit: 20};
        return {projects: [], chosen: [], view: 'reviews', projectLimit: 8};
      case 'code.githubInboxItems':
        return options.githubInboxOnHost ? [
          {projectId: 'atlas', repository: 'someone/atlas', login: 'someone', scope: 'a', cursor: null, rows: [
            {id: 'PR_1', number: 41, title: 'Price the Lisbon trains in EUR', url: 'https://github.com/someone/atlas/pull/41', author: 'pat', draft: false, chats: []}]},
          options.githubInboxOnHost === 'unreachable' ? {projectId: 'trainer', error: 'host'}
            : {projectId: 'trainer', repository: 'someone/trainer', login: 'someone', scope: 'b', cursor: null, rows: [
              {id: 'PR_2', number: 7, title: 'Add the trainer', url: 'https://github.com/someone/trainer/pull/7', author: 'sam', draft: false, chats: []}]},
        ] : [];
      case 'projects.list':
        return projects;
      case 'models.listAvailable':
        return COMPARE_MODELS;
      case 'projects.linearProject':
        return null;
      case 'projects.setModelPolicy':
        return {policy: input.policy};
      case 'projects.get': {
        // Atlas is a git repository, so its new chats can start in a worktree of their own.
        const found = projects.find(project => project.id === input.projectId);
        return found ? {...found, newChat: {git: found.id === 'atlas', workspace: workspaces.get(found.id) ?? 'local'}} : null;
      }
      case 'projects.setWorkspace':
        workspaces.set(input.id as string, input.workspace as string);
        return {workspace: input.workspace};
      case 'projects.forFolder':
        return {project: projects[0], created: false, folder: input.folder, git: true};
      case 'projects.warmWorktree':
        return {warming: true};
      // ── Per-Project MCP servers: begin ──
      case 'mcp.projectServers':
        return {servers: options.mcpServers === 'none' ? [] : MCP_SERVERS.map(name => ({name, on: !(projectMcpOff[input.projectId as string] ?? []).includes(name)}))};
      case 'mcp.setProjectServers':
        projectMcpOff[input.projectId as string] = input.off as string[];
        return {servers: MCP_SERVERS.map(name => ({name, on: !(input.off as string[]).includes(name)}))};
      // ── Per-Project MCP servers: end ──
      case 'projects.setDictationVocabulary': {
        const words = input.words as string[];
        projects = projects.map(project => project.id === input.id ? {...project, dictationVocabulary: words} : project);
        return {words};
      }
      case 'projects.update': {
        const folders = input.sourceFolders as string[] | undefined;
        return void (projects = projects.map(project => (project.id === input.projectId ? {...project, ...(input.name ? {name: input.name as string} : {}), ...(input.color ? {color: input.color as string} : {}), ...(input.workspacePath ? {workspacePath: input.workspacePath as string} : {}), ...(folders?.length ? {workspacePath: folders[0]!, additionalFolders: folders.slice(1)} : {})} : project)));
      }
      case 'projects.archive':
        return void (projects = projects.map(project => (project.id === input.projectId ? {...project, archivedAt: at(0)} : project)));
      case 'projects.unarchive':
        return void (projects = projects.map(project => (project.id === input.projectId ? {...project, archivedAt: null} : project)));
      case 'projects.delete':
        return void (projects = projects.filter(project => project.id !== input.projectId));
      case 'projects.create':
        projects = [...projects, {id: (input.id as string | undefined) ?? String(input.name).toLowerCase(), name: input.name as string, lastActiveAt: at(0), workspacePath: input.workspacePath as string}];
        return projects.at(-1);
      case 'code.sshHosts':
        return {
          hosts: (options.sshHosts ?? []).map(h => ({...h, createdAt: at(1), updatedAt: at(0)})),
          bindings: {},
          forwards: [],
          connectedHostIds: [],
          configHosts: [{alias: 'gpu-box', hostName: '100.64.0.42', user: 'dev', source: 'ssh-config'}],
        };
      // ── SSH Projects, host sign-in: begin ── the Project's coding agents on its host, and the keys sent there.
      case 'code.sshAgents':
        return {host: {id: 'gpu-1', name: 'GPU Workstation'}, agents: options.hostAgent ? [hostAgentStandIn(options.hostAgent), {id: 'codex', product: 'Codex CLI', state: 'ready'}] : []};
      case 'code.sshHostKeys':
        return {keys: options.hostKeys?.[input.hostId as string] ?? []};
      case 'code.sshSetHostKey':
        return {sendKeys: input.on ? [input.provider] : []};
      case 'sessions.create':
        return options.hostAgent ? {id: 'c4'} : undefined;
      // ── SSH Projects, host sign-in: end ──
      case 'code.sshSaveHost':
        return {host: {id: 'ssh-new', name: String(input.name), host: String(input.host), ...(input.user ? {user: String(input.user)} : {}), ...(input.defaultPath ? {defaultPath: String(input.defaultPath)} : {})}};
      case 'code.sshDetectProjects':
        return {projects: [{path: '/home/dev/code/aux-eval', name: 'aux-eval', isGit: true, branch: 'main'}]};
      // ── SSH Projects: the host's test and folders; the Project's folder is the host's: begin ──
      case 'code.sshTestHost':
        return {ok: true, latencyMs: 18, socketPath: '/tmp/aux-ssh-501/c-gpu.sock', os: 'Linux', arch: 'x86_64', hostname: 'gpu-box'};
      case 'code.sshBrowseFolders': {
        const folder = String(input.path ?? '~').replace(/^~(?=\/|$)/, '/home/dev').replace(/\/+$/, '') || '/';
        const folders: Record<string, string[]> = {'/home/dev': ['code', 'notes'], '/home/dev/code': ['aux-eval', 'trainer'], '/home/dev/code/trainer': ['configs', 'scripts', 'src']};
        return {path: folder, home: '/home/dev', parent: folder === '/' ? null : folder.slice(0, folder.lastIndexOf('/')) || '/',
          folders: (folders[folder] ?? []).map(name => ({name, git: folder === '/home/dev/code'}))};
      }
      case 'code.sshCreateProject': {
        const id = String(input.id || input.name).toLowerCase();
        const made = {id, name: String(input.name), color: String(input.color || 'mono'), lastActiveAt: at(0), workspacePath: `ssh://${encodeURIComponent(String(input.hostId))}${String(input.remotePath)}`};
        projects = [...projects, made];
        return {project: made, binding: {projectId: id, hostId: String(input.hostId), remotePath: String(input.remotePath)}};
      }
      case 'code.sshMoveProject': {
        const workspacePath = `ssh://${encodeURIComponent(String(input.hostId))}${String(input.remotePath)}`;
        projects = projects.map(project => project.id === input.projectId ? {...project, workspacePath} : project);
        return {project: projects.find(project => project.id === input.projectId), binding: {projectId: input.projectId, hostId: String(input.hostId), remotePath: String(input.remotePath)}};
      }
      // ── SSH Projects: end ──
      case 'chats.handoffTargets':
        return {targets: options.handoffTargets ?? []};
      case 'chats.prepareHandoff':
        return {
          sessionId: String(input.sessionId),
          title: chats.find(c => c.id === input.sessionId)?.title ?? 'Chat',
          messageCount: 14,
          hasGitRepo: true,
          branch: 'feat/remote-ssh',
          head: 'a'.repeat(40),
          dirtyCount: 3,
          untrackedCount: 1,
          estimatedBytes: 184_320,
          maxBytes: 50 * 1024 * 1024,
          withinLimit: true,
        };
      case 'chats.sendHandoff':
        return {
          handoffId: 'handoff-preview-1',
          status: 'completed',
          targetKind: input.targetKind,
          targetId: input.targetId,
          targetName: (options.handoffTargets ?? []).find(t => t.id === input.targetId)?.name ?? String(input.targetId),
          bytesTransferred: 184_320,
          canRollback: true,
        };
      case 'chats.rollbackHandoff':
        return {handoffId: String(input.handoffId), role: 'sender', rolledBack: true, remoteRolledBack: true, details: ['Rolled back both machines']};
      case 'projects.defaultWorkspacePath':
        return {projectsDir: '/Users/someone/Aux/projects', defaultWorkspacePath: `/Users/someone/Aux/projects/${input.projectId as string}`};
      case 'projects.readFile':
        return {content: input.projectId === 'atlas' ? instruction : ''};
      case 'projects.writeFile':
        return void (instruction = input.content as string);
      // ── SSH Projects, a host file in the Files editor: begin ──
      case 'projects.hostFile': {
        const text = hostFiles.get(input.path as string);
        return text === undefined ? {path: input.path, missing: true, text: null} : {path: input.path, size: text.length, binary: false, text, writable: true};
      }
      case 'projects.saveHostFile':
        hostFiles.set(input.path as string, input.text as string);
        return {path: input.path};
      // The host's formatter and language server for a Python file, as the host would answer.
      case 'projects.hostEditorTools':
        return String(input.path).endsWith('.py') ? {formatter: 'ruff', formatOnSave: false, languageServer: 'pyright'} : {formatter: null, formatOnSave: false, languageServer: null};
      case 'projects.hostFormatFile': {
        const text = String(input.text), formatted = text.replace(/ +$/gm, '');
        return {text: formatted, formatter: 'ruff', changed: formatted !== text};
      }
      case 'projects.hostLspDiagnostics':
        return {server: 'pyright', fresh: true, diagnostics: String(input.text).includes('undefined_name')
          ? [{severity: 'error', line: 1, character: 0, endLine: 1, endCharacter: 14, message: '"undefined_name" is not defined', source: 'Pyright'}] : []};
      case 'projects.hostLspHover':
        return {contents: '(function) def main() -> None'};
      case 'projects.hostLspDefinition':
      case 'projects.hostLspReferences':
        return {server: 'pyright', locations: []};
      // ── SSH Projects, a host file in the Files editor: end ──
      case 'projects.listFiles':
        if (input.projectId === 'trainer') return [...input.includeHidden ? ['.gitignore'] : [], 'AGENTS.md', 'README.md', 'requirements.txt', 'train.py'];
        return input.projectId === 'atlas' ? [...input.includeHidden ? ['.env.example'] : [], 'AGENTS.md', 'brief.pdf', 'budget.xlsx', 'notes'] : [];
      case 'sessions.tabs.list':
        return input.sessionId === 'c1' ? [{id: 't1', sessionId: 'c1', ownership: 'owned', targetId: 'T1', url: 'https://trains.example/lisbon', data: {title: 'Lisbon trains'}, createdAt: 2}, {id: 't2', sessionId: 'c1', ownership: 'borrowed', targetId: 'T2', url: 'https://mine.example', createdAt: 3}] : [];
      case 'sessions.files.list':
        if (input.sessionId !== 'c1') return [];
        return options.createdFile ? [options.createdFile] : ['plan.md', 'trains/schedule.csv', 'Lisbon.app/Contents/Info.plist'];
      case 'sessions.liveToolCalls':
        if (options.cockpit === 'sample' && input.sessionId === 'wt1') {
          return [{type: 'toolCall', id: 'wt-tc1', name: 'edit_file', arguments: {path: 'apps/agent-extension/src/chat/code/canvas.ts'}}];
        }
        return input.sessionId === 'k2' ? [{type: 'toolCall', id: 'x1', name: 'read_file', arguments: {path: 'menu.md'}}, {type: 'toolCall', id: 'x2', name: 'webfetch', arguments: {url: 'https://tasca.example/booking'}}] : [];
      case 'sessions.transcriptPage':
        if (options.cockpit === 'sample') {
          return {generation: 'preview-1', rows: cockpitRows[String(input.sessionId)] ?? [], runs: []};
        }
        return undefined;
      case 'sessions.steer':
      case 'sessions.queue':
        if (options.cockpit === 'sample') {
          const sid = String(input.sessionId);
          cockpitRows[sid] = [...(cockpitRows[sid] ?? []), {id: String(Date.now()), msg: {role: 'user', content: String(input.prompt ?? '')}}];
          return chats.find(c => c.id === sid) ?? null;
        }
        return undefined;
      case 'sessions.resolveSuspension':
        if (options.cockpit === 'sample') {
          chats = chats.map(c => c.id === input.sessionId ? {...c, status: 'running', suspension: null, needsYouReason: null, inbox: {status: 'working', since: Date.now()}} : c);
          return {ok: true};
        }
        return undefined;
      case 'canvas.list':
        return {artifacts: Object.entries(canvasVersions).map(([id, entry]) => ({id, title: entry.title, kind: entry.kind, currentVersion: entry.versions.length, versionCount: entry.versions.length, sizeBytes: entry.versions.at(-1)!.content.length, createdAt: entry.versions[0]!.createdAt, updatedAt: entry.versions.at(-1)!.createdAt}))};
      case 'canvas.get': {
        const entry = canvasVersions[String(input.artifactId)];
        if (!entry) return null;
        const ver = typeof input.version === 'number' ? input.version : entry.versions.length;
        const stored = entry.versions[ver - 1] ?? entry.versions.at(-1)!;
        return {id: String(input.artifactId), sessionId: String(input.sessionId), title: entry.title, kind: entry.kind, currentVersion: entry.versions.length, version: ver, versionCount: entry.versions.length, content: stored.content, ...(stored.summary ? {summary: stored.summary} : {}), author: stored.author, createdAt: entry.versions[0]!.createdAt, updatedAt: stored.createdAt};
      }
      case 'canvas.versions': {
        const entry = canvasVersions[String(input.artifactId)];
        if (!entry) return null;
        return {artifactId: String(input.artifactId), title: entry.title, kind: entry.kind, currentVersion: entry.versions.length, versions: entry.versions.map((v, idx) => ({version: idx + 1, author: v.author, createdAt: v.createdAt, sizeBytes: v.content.length, ...(v.summary ? {summary: v.summary} : {})}))};
      }
      case 'canvas.diff':
        return {
          artifactId: String(input.artifactId),
          fromVersion: Number(input.fromVersion ?? 1),
          toVersion: Number(input.toVersion ?? 3),
          diff: [
            '--- a/Release Readiness.tsx',
            '+++ b/Release Readiness.tsx',
            '@@ -16,7 +16,7 @@ export default function ReleaseReadiness() {',
            '           <p className="text-xs text-zinc-500 dark:text-zinc-400">Offline React + Tailwind preview inside Aux sandbox</p>',
            '         </div>',
            '         <div className="flex gap-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 p-1 text-xs">',
            '-          <button type="button" onClick={() => setFilter(\'all\')} className={filter === \'all\' ? \'px-2.5 py-1 rounded-md bg-white dark:bg-zinc-700 font-medium shadow-xs\' : \'px-2.5 py-1 text-zinc-500\'}>All</button>',
            '+          <button type="button" onClick={() => setFilter(\'all\')} className={filter === \'all\' ? \'px-2.5 py-1 rounded-md bg-white dark:bg-zinc-700 font-medium shadow-xs\' : \'px-2.5 py-1 text-zinc-500\'}>All lanes</button>',
            '           <button type="button" onClick={() => setFilter(\'ready\')} className={filter === \'ready\' ? \'px-2.5 py-1 rounded-md bg-white dark:bg-zinc-700 font-medium shadow-xs\' : \'px-2.5 py-1 text-zinc-500\'}>Ready</button>',
            '         </div>',
            '       </div>',
          ].join('\n'),
          linesAdded: 1,
          linesDeleted: 1,
        };
      case 'canvas.update': {
        const id = String(input.artifactId ?? `art${Object.keys(canvasVersions).length + 1}`);
        const existing = canvasVersions[id];
        if (existing) {
          existing.versions.push({content: String(input.content ?? ''), author: 'user', ...(input.summary ? {summary: String(input.summary)} : {}), createdAt: Date.now()});
        } else {
          canvasVersions[id] = {title: String(input.title ?? 'Untitled'), kind: (input.kind as 'react' | 'markdown') ?? 'markdown', versions: [{content: String(input.content ?? ''), author: 'user', createdAt: Date.now()}]};
        }
        const entry = canvasVersions[id]!;
        const stored = entry.versions.at(-1)!;
        return {id, sessionId: String(input.sessionId), title: entry.title, kind: entry.kind, currentVersion: entry.versions.length, version: entry.versions.length, versionCount: entry.versions.length, content: stored.content, ...(stored.summary ? {summary: stored.summary} : {}), author: stored.author, createdAt: entry.versions[0]!.createdAt, updatedAt: stored.createdAt};
      }
      case 'canvas.revert': {
        const entry = canvasVersions[String(input.artifactId)];
        if (!entry) return null;
        const target = entry.versions[Number(input.version) - 1] ?? entry.versions[0]!;
        entry.versions.push({content: target.content, author: 'user', summary: `Reverted to v${String(input.version)}`, createdAt: Date.now()});
        const stored = entry.versions.at(-1)!;
        return {id: String(input.artifactId), sessionId: String(input.sessionId), title: entry.title, kind: entry.kind, currentVersion: entry.versions.length, version: entry.versions.length, versionCount: entry.versions.length, content: stored.content, ...(stored.summary ? {summary: stored.summary} : {}), author: stored.author, createdAt: entry.versions[0]!.createdAt, updatedAt: stored.createdAt};
      }
      case 'meta.listOpenApps':
        // A full answer for the plan (icons, a long name, many apps), none for the timetable, a failure for anything else.
        if (input.path === 'trains/schedule.csv' || input.path === options.createdFile) return {apps: []};
        if (input.path !== 'plan.md') throw new Error('File not found');
        return {
          apps: [
            {appName: 'Xcode', appPath: '/Applications/Xcode.app', default: true, iconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMEIRjuRYiHEzMb/q2UsqAQEBAQEBAQEBAQEBAQGBdOABicmEl6O3InAAAAAASUVORK5CYII='},
            {appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app', iconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAMElEQVR4nO3OIQEAAAgDMAIQkP6SEhDjZmJ+tdOXVAICAgICAgICAgICAgICAunAA8NZNIjCjsmNAAAAAElFTkSuQmCC'},
            {appName: 'Visual Studio Code – Insiders Edition with a Long Name', appPath: '/Applications/Visual Studio Code - Insiders.app', iconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMFIQipoEhRg3E/Or3rmkEhAQEBAQEBAQEBAQEBAQSAcel1EIebXuD7YAAAAASUVORK5CYII='},
            ...['BBEdit', 'Nova', 'Sublime Text', 'Zed', 'Typora', 'iA Writer', 'Obsidian'].map(appName => ({appName, appPath: `/Applications/${appName}.app`})),
          ],
        };
      case 'meta.resolvePath':
        return {absolutePath: `/Users/someone/Aux/sessions/${String((input.session as {id?: string} | undefined)?.id)}/${String(input.path)}`};
      // The daemon's refusals for a chat's own file (ae362d856): reveal can't reach Aux's folders; opening a file that runs code is refused.
      case 'meta.open':
        if (input.session) throw new Error(input.mode === 'reveal' ? 'Aux can’t open or show a file in its own folders yet.' : 'This file runs code when opened, so Aux doesn’t open it from a chat: show it in Finder instead.');
        return null;
      case 'meta.openWith':
      case 'meta.copyFile':
      case 'sessions.files.rename':
      case 'sessions.files.delete':
        return null;
      // A message compared across three models (chat/compare): one done, one working, one waiting on an approval.
      case 'sessions.compareGroup':
        return input.groupId === 'cmp1' ? COMPARED.map(({id, model, status, branch}, index) => ({id, model, status, branch: options.comparePlans ? null : branch, trigger: {type: 'user', compare: {id: 'cmp1', index, ...(options.comparePlans ? {plans: true} : {})}}})) : [];
      case 'sessions.compare':
        return {id: 'cmp1', chats: COMPARED.map(({id, model}) => ({sessionId: id, model}))};
      case 'sessions.childSessions':
        return [{id: 'k1', title: 'Find trains', status: 'idle', updatedAt: at(0, 9)}, {id: 'k2', title: 'Book dinner', status: 'running', updatedAt: at(0, 9)}, {id: 'k3', title: 'Check museums', status: 'errored', updatedAt: at(0, 8)}];
      case 'sessions.tabs.remove':
        return null;
      case 'routines.summary':
        return input.routineId === 'r1' ? {id: 'r1', name: 'Morning brief', status: 'active', environment: 'device', deviceId: 'D1', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', nextRunAt: new Date(Date.now() + 9 * 3_600_000).toISOString(), lastRunAt: null, isCurrentDevice: true} : null;
      case 'routines.list':
        if (input.parentSessionId) return input.parentSessionId === 'c1' ? [{id: 'r9', name: 'Check fares daily', status: 'active', parentSessionId: 'c1'}] : [];
        return input.projectId === 'atlas' ? [{id: 'r1', name: 'Weekly review', status: 'active', rrule: 'FREQ=WEEKLY;BYDAY=FR;BYHOUR=16;BYMINUTE=0'}] : [];
      case 'playbooks.previewFromChat':
        if (options.compilableChat && input.sessionId === 'c1') {
          return {
            eligible: true,
            stepCount: 4,
            domains: ['browser', 'mac'],
            draft: {
              name: 'Check Lisbon train fares',
              description: 'Search Lisbon rail schedules and save results to Notes',
              kind: 'workflow',
              space: 'home',
              target: 'https://trains.example',
              params: [
                {name: 'date', label: 'Date', type: 'string', kind: 'date', defaultValue: '2026-12-15', required: false},
                {name: 'destination', label: 'Destination', type: 'string', kind: 'query', defaultValue: 'Porto', required: false},
              ],
              steps: [
                {domain: 'browser', action: 'open', url: 'https://trains.example/search', intent: 'Open https://trains.example/search'},
                {domain: 'browser', action: 'type', target: {role: 'textbox', name: 'Destination'}, text: '{{destination}}', intent: 'Type {{destination}} into Destination'},
                {domain: 'browser', action: 'type', target: {role: 'textbox', name: 'Departure date'}, text: '{{date}}', intent: 'Type {{date}} into Departure date'},
                {domain: 'mac', op: 'act', bundleId: 'com.apple.Notes', elementId: 'u19', role: 'AXButton', name: 'New Note', intent: 'Create summary note in Notes'},
              ],
            },
          };
        }
        return {eligible: false, stepCount: 0, domains: []};
      case 'playbooks.compileFromChat':
        return {
          id: `pb-${String(input.sessionId)}`,
          slug: String(input.name ?? 'fast-action').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          name: String(input.name ?? 'Fast action'),
          description: input.description ? String(input.description) : undefined,
          kind: 'workflow',
          space: 'home',
          target: 'https://trains.example',
          params: Array.isArray(input.params) ? input.params : [],
          steps: [],
        };
      // Import a chat (ChatImport.tsx): an Export as JSON file opens as "Notes from the call"; anything else is refused in
      // the daemon's words (apps/daemon/src/chat-transfer.ts).
      case 'chats.import':
        if ((JSON.parse(String(input.text)) as {kind?: unknown} | null)?.kind !== 'aux.chat') throw new Error('This file isn’t a chat exported from Aux. Choose a .json file from Export as JSON.');
        return {session: {id: 'c5'}, created: true};
      // ── Inbox: begin ── settling a range of chats, and its undo.
      case 'sessions.settleMany': {
        const ids = new Set(input.sessionIds as string[]), settled = input.settled === true;
        const changed = chats.filter(chat => ids.has(chat.id) && Boolean(chat.settledAt) !== settled).map(chat => chat.id);
        chats = chats.map(chat => (changed.includes(chat.id) ? {...chat, settledAt: settled ? new Date().toISOString() : null} : chat));
        return {settled, changed};
      }
      // ── Inbox: end ──
      default:
        if (path === 'code.clearScript' && input.sessionId === 'c8') return (devServers = devServers.filter(server => server.id !== input.id)), {cleared: true};
        if (path.startsWith('code.')) return input.sessionId === 'c4' ? code(path.slice(5), input) : input.sessionId === 'c8' ? {repo: false, cwd: CHAT_FOLDER, ...devServers.length ? {devServers} : {}} : {repo: false};
        return undefined;
    }
  };
  const daemon = {binding: async () => ({accountId: 4, browserProfile: {profileId: 'P1'}}), query: answer, mutate: answer} as unknown as Daemon;
  // The pages give every chat a draft store; so does the stand-in, so the tests take the same path.
  const memory = () => {
    const items = new Map<string, string>();
    return {getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
  };
  const drafts = createDraftStore({session: memory(), local: memory()}, {later: () => 0, cancel() {}});
  const draft = await standInChat({session: null, drafts, draftScope: 'account', onCompared: groupId => void went.push(['compared', groupId])});
  // A side chat of its own, which says when it is created, as a page's does (the side panel then keeps its id).
  let sideCreated: ((id: string) => void) | undefined;
  const side = await standInChat({session: null, drafts, draftScope: 'side-chat', onCreated: id => sideCreated?.(id)});
  // An open chat in the Atlas Project, started by another chat, for the chat page.
  // Its one run started two sub-agents (6.3) and wrote the plan (9.6).
  const asked = Date.parse(at(0, 9));
  const spawn = (id: string, description: string) => ({type: 'toolCall' as const, id, name: 'subagent', arguments: {action: 'spawn', description, prompt: description}});
  const started = (id: string, taskId: string) => ({role: 'toolResult' as const, toolCallId: id, toolName: 'subagent', content: [{type: 'text' as const, text: `task_id: ${taskId}`}], details: {taskId, status: 'running'}, isError: false, timestamp: asked + 31_000});
  const opened = await standInChat({session: {id: 'c1', title: 'Plan the Lisbon trip', projectId: 'atlas', parentId: 'c5'}, messages: [
    // What the person gave it (the Summary's Sources): a page, a picture kept under the chat's attachments, another chat.
    {role: 'user', content: 'Plan three days in Lisbon by train.', timestamp: asked, attachments: [
      {id: 'at1', type: 'tab', name: 'Lisbon trains and timetables', url: 'https://trains.example/lisbon'},
      {id: 'at2', type: 'file', name: 'itinerary.png', mimeType: 'image/png', path: './attachments/itinerary.png'},
      {id: 'at3', type: 'chat', chatId: 'c5', name: 'Notes from the call'},
    ]},
    {role: 'assistant', content: [spawn('s1', 'Find trains'), spawn('s2', 'Book dinner'), {type: 'toolCall', id: 's3', name: 'start_coder', arguments: {description: 'Fix the timetable parser', prompt: 'The 9:02 is parsed as 21:02.'}}], timestamp: asked + 30_000, stopReason: 'toolUse'},
    started('s1', 'k1'),
    started('s2', 'k2'),
    {role: 'toolResult', toolCallId: 's3', toolName: 'start_coder', content: [{type: 'text', text: 'Started Aux Code a1'}], details: {taskId: 'a1', title: 'Fix the timetable parser'}, isError: false, timestamp: asked + 31_000},
    ...(options.plan ? planSteps(options.plan, asked + 40_000) : []),
    {role: 'assistant', content: [{type: 'text', text: options.createdFile?.endsWith('.py') ? ['```python', SCHEDULE_SCRIPT, '```'].join('\n') : 'Here is a three-day plan with trains and two dinners.'}], timestamp: asked + 64_000, stopReason: 'stop'},
  ], replies: {
    'sessions.messageRows': [{id: '0', messageKey: `user:${asked}`, role: 'user'}, {id: '1', messageKey: `assistant:${asked + 30_000}`, role: 'assistant'}, {id: '5', messageKey: `assistant:${asked + 64_000}`, role: 'assistant'}],
    'sessions.listRuns': [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 6, finishedAt: new Date(asked + 64_000).toISOString(), filesChanged: options.createdFile ? [{type: 'created', path: options.createdFile}] : [{type: 'created', path: 'plan.md'}, {type: 'updated', path: 'trains/schedule.csv', linesAdded: 4, linesDeleted: 1}, {type: 'updated', path: 'Lisbon.app/Contents/Info.plist', linesAdded: 1, linesDeleted: 1}]}],
  }});
  // A routine's own chat (12a), for its Routine details card.
  const routine = await standInChat({session: {id: 'c3', title: 'Morning brief', trigger: {type: 'standalone-routine', routineId: 'r1'}}, messages: [
    {role: 'user', content: 'Summarize what changed overnight.', timestamp: Date.parse(at(1))},
    {role: 'assistant', content: [{type: 'text', text: 'Three things changed overnight.'}], timestamp: Date.parse(at(1)) + 20_000, stopReason: 'stop'},
  ]});
  const site = await standInChat({session: {id: 'c8', title: 'Make a simple Next.js website', model: {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high', fastMode: false}}, messages: [
    {role: 'user', content: 'Make a simple nextjs website and run dev locally on local host', timestamp: asked},
    {role: 'assistant', content: [{type: 'text', text: 'The site is in your chat’s folder, and its dev server is running at http://localhost:3000.'}], timestamp: asked + 90_000, stopReason: 'stop'},
  ]});
  const startedAt = Date.parse(SWARM_SUMMARY.createdAt);
  const coordinator = await standInChat({session: {id: COORDINATOR_ID, title: SWARM_SUMMARY.title, status: 'running', model: {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high', fastMode: false}}, messages: [
    {role: 'user', content: '/swarm Build a small CLI, `trains`, that reads the CP timetable CSV and answers "next train from A to B". With tests.', timestamp: startedAt},
    {role: 'assistant', content: [{type: 'text', text: 'I split it three ways: parsing, route search, and tests. Each worker has its own branch; I will merge when the suite passes.'}], timestamp: startedAt + 60_000, stopReason: 'stop'},
  ], replies: hasSwarms ? {
    'swarm.forSession': {swarmId: SWARM_ID, member: 'coordinator', coordinatorId: COORDINATOR_ID},
    'swarm.get': SWARM_DETAIL,
    // The board in its side panel reads the feed as the board's page does.
    'swarm.board': swarmAnswer('swarm.board', {swarmId: SWARM_ID, limit: 200}, 'some')!.answer,
    'models.listAvailable': COMPARE_MODELS,
  } : {}});
  const compared = new Map<string, Chat>(await Promise.all(COMPARED.map(async ({id, model, status, branch: _branch, answer, cost}) => {
    const asked = Date.now() - 95_000;
    const made = await standInChat({session: {id, title: 'Fix the timetable parser', status: options.compareFailed && id === 'g2' ? 'errored' : status, model, trigger: {type: 'user', compare: {id: 'cmp1', index: 0}},
      // Waiting on an approval as the daemon records one: the command, and the folder it runs in.
      ...(status === 'suspended' ? {suspension: {toolCallId: 'w1', id: 's1', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'npm test -- timetable', working_dir: 'aux-worktrees/g3'}}}}} : {})}, messages: [
      {role: 'user', content: 'The 9:02 train is parsed as 21:02. Fix the timetable parser and add a test.', timestamp: asked},
      ...(options.compareFailed && id === 'g2' ? [{role: 'assistant' as const, content: [{type: 'text' as const, text: 'Looking at `parseTime`.'}], timestamp: asked + 40_000, stopReason: 'error' as const, errorMessage: 'The provider returned an error: overloaded.'}] : []),
      ...(answer && !(options.compareFailed && id === 'g2') ? [{role: 'assistant' as const, content: [{type: 'text' as const, text: answer}], timestamp: asked + (status === 'idle' ? 72_000 : 40_000), stopReason: 'stop' as const, ...(cost ? {usage: {cost: {total: cost}}, auxCostKind: 'api-reported' as const} : {})}] : []),
    ], replies: {'models.listAvailable': COMPARE_MODELS}});
    return [id, made.chat] as const;
  })));
  const env: AppEnv = {
    accountId: '4',
    daemon,
    toaster: createToaster(),
    bridge: options.bridge,
    isMac: true,
    href: path => `#${path}`,
    navigate: (...to) => void went.push(['navigate', ...to]),
    openChat: chatId => void went.push(['openChat', chatId]),
    open: address => void went.push(['open', address]),
    async workspaceBrowser(id, action, destination) {
      went.push(['workspaceBrowser', id, action, destination]);
      if (options.workspaceBrowser) return options.workspaceBrowser(id, action, destination);
      if (action === 'close' || action === 'discard') browserUrls.delete(id);
      if (destination && (action !== 'open' || !browserUrls.has(id))) {
        const url = 'url' in destination ? destination.url : `https://example.com/search?q=${encodeURIComponent(destination.query)}`;
        browserUrls.set(id, url);
      }
      return {guestId: id, url: browserUrls.get(id) ?? '', title: '', back: false, forward: false, loading: false, crashed: false, fullscreen: false, closing: false};
    },
    copy: async text => void went.push(['copy', text]),
    newChat: () => draft.chat,
    newSideChat: (_parentId, _projectId, onCreated) => ((sideCreated = onCreated), side.chat),
    readFile: async (_chatId, path) => {
      went.push(['readFile', path]);
      if (path.endsWith('.png')) return new Response(PICTURE, {headers: {'content-type': 'image/svg+xml'}});
      if (path.endsWith('.html')) return new Response('<!doctype html><title>Weekly report</title><article class="aux-card"><h2>Weekly report</h2><ol><li>Trains booked<data>3</data></li><li>Hotels booked<data>1</data></li></ol></article>', {headers: {'content-type': 'text/plain'}});
      if (path.endsWith('.py')) return new Response(SCHEDULE_SCRIPT, {headers: {'content-type': 'text/plain'}});
      return new Response('# Three days in Lisbon', {headers: {'content-type': 'text/markdown'}});
    },
    openedChat: chatId => compared.get(chatId) ?? (chatId === 'c3' ? routine.chat : chatId === 'c8' ? site.chat : chatId === COORDINATOR_ID ? coordinator.chat : opened.chat),
  };
  return {env, calls, went};
}
