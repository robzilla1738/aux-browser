/* See THIRD_PARTY.md for applicable source credits. */
import {t} from '../../strings/t.ts';

// ---- The daemon's `code` namespace (vendor/aux-daemon/namespaces/code.mjs), as the card reads it

/** The most a commit message, pull request or issue body, review or comment may hold: GitHub's own limit for a body, which
 * the daemon takes too. */
export const COMMENT_CHARS = 65_536;

export type Script = {name: string; command: string; runOnWorktreeCreate?: boolean};
/** A run on the card; `outputLength` is how much output it has written, which `code.runOutput` reads. */
export type Run = {id: string; name: string; running: boolean; exitCode: number | null; outputLength: number; root?: string};
export type Server = {url: string; port: number; command?: string};
export type DevServer = {id: string; command: string; ports: number[]; startedAt?: number};
/** What the dev preview's page logged as an error (`code.previewErrors`): a console error, an assertion, an uncaught
 * exception or a browser log entry, with where it came from when known. */
export type PreviewConsoleError = {id: string; type: string; source: string; text: string; time: number; url?: string; line?: number; column?: number; stack?: string};
/** A request of the preview's page that failed or answered 400 or more. */
export type PreviewFailedRequest = {requestId: string; method: string; url: string; status: number; failed?: string; type?: string; ms?: number};
/** `latestSeq` grows with every error the daemon takes in; `available` is false where it watches no preview. */
export type PreviewErrorsReply = {available: boolean; targetId?: string | null; url?: string | null; consoleErrors: PreviewConsoleError[]; failedRequests: PreviewFailedRequest[]; totalCount: number; latestSeq: number};

/** How many errors the chat's message lists before the full report goes as a file. */
const PREVIEW_ERRORS_LISTED = 10;
/** Where a console error came from: its file, line and column, as far as known. */
export const previewErrorPlace = (error: PreviewConsoleError) => (error.url ? [error.url, error.line, error.line !== undefined ? error.column : undefined].filter(part => part !== undefined).join(':') : '');
export const previewErrorLine = (error: PreviewConsoleError) => `- ${error.type}: ${error.text}${previewErrorPlace(error) ? ` (${previewErrorPlace(error)})` : ''}`;
export const previewRequestLine = (request: PreviewFailedRequest) => `- ${request.method} ${request.status || request.failed || 'failed'} ${request.url}`;

/** The preview's errors for the chat: `full` lists each with its stack, `summary` the first ten; `isLong` when the
 * message should carry the summary and the full report go as a file. */
export function previewErrorsReport({consoleErrors, failedRequests}: Pick<PreviewErrorsReply, 'consoleErrors' | 'failedRequests'>, address?: string | null) {
  const count = consoleErrors.length + failedRequests.length;
  const heading = address ? t('Errors in the preview at {1} ({2}):', address, count) : t('Errors in the preview ({1}):', count);
  const lines = [...consoleErrors.map(previewErrorLine), ...failedRequests.map(previewRequestLine)];
  const full = [heading, ...consoleErrors.map(error => previewErrorLine(error) + (error.stack ? `\n\n  \`\`\`text\n${error.stack.replace(/^/gm, '  ')}\n  \`\`\`` : '')), ...failedRequests.map(previewRequestLine)].join('\n');
  const isLong = count > PREVIEW_ERRORS_LISTED || full.length > 4_000;
  const more = lines.length - PREVIEW_ERRORS_LISTED;
  const summary = [heading, ...lines.slice(0, PREVIEW_ERRORS_LISTED), ...(more > 0 ? [t('…and {1} more.', more)] : [])].join('\n');
  return {full, summary, isLong};
}
export type Stage = {id: 'fetch' | 'checkout' | 'submodules' | 'setup-script' | 'agent'; status: 'pending' | 'running' | 'done' | 'failed' | 'warning' | 'skipped'; detail?: string};
export type Setup = {phase: 'running' | 'done' | 'failed' | 'cancelled'; stages: Stage[]; error?: string; runId?: string; sequence?: number};
export type PullRequest = {
  number: number;
  title?: string;
  url: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  checks?: 'passing' | 'failing' | 'pending' | null;
  review?: 'approved' | 'changes-requested' | 'review-required' | null;
  unresolvedComments?: number;
};
export type ThreadSubject =
  | {
      kind: 'pull';
      number: number;
      title: string;
      url: string;
      state: string;
      checks?: 'passing' | 'failing' | 'pending' | null;
      review?: 'approved' | 'changes-requested' | 'review-required' | null;
      unresolvedComments?: number;
    }
  | {
      kind: 'issue';
      number: number;
      title: string;
      url: string;
      state: string;
    };
export type BranchStackLayer = {
  branch: string;
  base: string;
  headSha: string | null;
  ahead: number;
  behind: number;
  isCurrent: boolean;
  worktreePath: string | null;
  pr: {
    number: number;
    url: string;
    state: string;
    checks?: 'passing' | 'failing' | 'pending' | null;
    review?: 'approved' | 'changes-requested' | 'review-required' | null;
    unresolvedComments?: number;
  } | null;
};
export type BranchStack = {
  stacked: boolean;
  rootBase: string | null;
  currentBranch: string | null;
  layers: BranchStackLayer[];
};
export type MissingWorktreeRecovery = {
  cwd: string;
  checkout: string | null;
  reason: 'folder-missing' | 'worktree-pruned' | 'branch-deleted';
  originalBranch: string | null;
  branchExists: boolean;
  remoteBranchExists: boolean;
  baseBranch: string | null;
  prunable: boolean;
};
/** An issue linked to the chat (by the agent or on the card), as it was when linked. */
export type LinkedIssue = {number: number; title: string; url: string};
export type Issue = LinkedIssue & {linked: boolean; state?: 'OPEN' | 'CLOSED'};
export type CodeStatus = {
  repo: boolean;
  missing?: {cwd: string; checkout?: string | null};
  missingRecovery?: MissingWorktreeRecovery;
  runs?: Run[];
  terminal?: boolean;
  preview?: {id: string; url: string} | null;
  setup?: Setup | null;
  root?: string;
  cwd?: string;
  branch?: string;
  worktree?: boolean;
  base?: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  dirty?: number;
  fingerprint?: string;
  remote?: string | null;
  github?: boolean;
  githubAccount?: {login: string | null};
  worktrees?: number;
  aheadOfBase?: number;
  checkpoint?: {at: number; messageId?: string} | null;
  scripts?: Script[];
  setupScript?: string | null;
  servers?: Server[];
  devServers?: DevServer[];
  gh?: boolean;
  pr?: PullRequest | null;
  prWatch?: boolean;
  issues?: LinkedIssue[];
  subject?: ThreadSubject | null;
  stack?: BranchStack;
  canWrite?: boolean;
  watching?: boolean;
  staged?: {messageId: string} | null;
  /** SSH Projects: the chat's host, for a chat whose Project is on one; its state until the card can read it. */
  host?: SshHost;
  /** SSH Projects: the chat's coding agent on its host when it can't run there yet, and the one thing to do. */
  agent?: HostAgent & {projectId: string; host: string};
};
// ── SSH Projects: begin ──
/** How a chat's SSH host stands: reached, being reached, or why not, with ssh's own words (`message`). */
export type SshHostState = 'connecting' | 'connected' | 'unreachable' | 'auth' | 'hostKey' | 'folder' | 'failed' | 'disconnected';
export type SshHost = {state: SshHostState; name: string; path: string; message?: string};
/** A coding agent's CLI on an SSH host (daemon ssh/host-agents.ts): `missing` from its login PATH, `signed-out` with no
 * sign-in there and no key of the person's sent there; `key`, the provider whose key Aux sends it. `action`: the command
 * that fixes it, run in Aux's terminal on the host, or the page that says how when there is none. */
export type HostAgent = {id: string; product: string; state: 'ready' | 'missing' | 'signed-out' | 'unknown'; key?: string;
  action?: {kind: 'install' | 'sign-in'; command: string} | {kind: 'install'; url: string}};
// ── SSH Projects: end ──
export type ChangedFileEntry = {path: string; from?: string; status?: 'added' | 'modified' | 'deleted' | 'renamed'; added: number | null; removed: number | null};
export type StagedFileEntry = {path: string; status: string; staged: boolean; unstaged: boolean};
export type StagedFilesReply = {files: StagedFileEntry[]; stagedFiles: string[]};
export type StageHunkReply = {ok: true; path: string; action: 'stage' | 'unstage'; staged: boolean; stagedFiles: string[]};
export type Changes = {since?: 'turn' | 'commit'; files: ChangedFileEntry[]};
/** What a diff is measured against: the turn's checkpoint (the last commit without one), the last commit (what isn't
 * committed), or the branch's base. */
export type DiffAgainst = 'turn' | 'head' | 'base';
export type Compare = {base: string | null; files: ChangedFileEntry[]; commits: {hash: string; subject: string; author: string}[]};
export type FileDiff = {diff: string; before: string | null; after: string | null; binary?: boolean; beforeRevision?: string; afterRevision?: string};
export type RepoFile = {text?: string | null; missing?: boolean; tooLarge?: boolean};
export type ConflictFile = {path: string; status: string; conflictMarkers: number; preview: string};
export type ConflictsReply = {
  hasConflicts: boolean;
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'worktree-merge' | null;
  branch: string | null;
  base: string | null;
  files: ConflictFile[];
  prompt: string;
};

/** Also works after Git has aborted a worktree merge or a stacked rebase. */
export function buildConflictResolutionPrompt({operation, branch, base, files, worktree}: {
  operation: ConflictsReply['operation']; branch: string | null; base: string | null; files: readonly string[]; worktree?: string;
}) {
  const context = [
    operation && t('Operation: {1}', operation),
    branch && t('Branch: {1}', branch),
    base && t('Base: {1}', base),
    worktree && t('Worktree: {1}', worktree),
    ...files.map(path => `- ${path}`),
  ].filter(Boolean);
  return [t('Resolve these Git conflicts. Inspect both sides, preserve the intended changes, and verify the result.'), ...context].join('\n');
}
export type Worktree = {path: string; branch?: string | null; title?: string; current?: boolean; running?: boolean; dirty?: boolean; locked?: boolean; merged?: boolean; archived?: boolean; deleted?: boolean; missing?: boolean; removable?: boolean};
export type OpenTarget = {id: string; label: string; kind: 'editor' | 'finder' | 'terminal'};
export type TerminalRead = {open: boolean; terminal: number | null; running: boolean; exitCode: number | null; data: string; offset: number; reset?: boolean; command?: Chip | null; last?: (Chip & {exitCode?: number | null; at?: number}) | null};
export type Chip = {label: string};

// ---- Sizes and timings

export {CODE_POLL_MS, codePollDelay} from './poll.ts';
export const DIFF_PAGE_LINES = 400;
/* See THIRD_PARTY.md for applicable source credits. */
export const DIFF_GUARD_LINES = 500;
/* See THIRD_PARTY.md for applicable source credits. */
export const DIFF_MOUNT_MARGIN = 300;
export const TERMINAL_WRITE_MAX = 32_768;
export const DEFAULT_BRANCH_NAMES: readonly string[] = ['main', 'master', 'trunk', 'develop'];

// ---- Words

export const CODE_WORDS = {
  thisTurn: t('This turn'),
  uncommitted: t('Uncommitted'),
  restore: t('Restore'),
  remove: t('Remove'),
  commit: t('Commit'),
  commitPush: t('Commit & push'),
  commitPushPr: t('Commit, push & PR'),
  push: t('Push'),
  pushPr: t('Push & create PR'),
  createPr: t('Create PR'),
  pull: t('Pull'),
  committing: t('Committing…'),
  pushing: t('Pushing…'),
  pulling: t('Pulling…'),
  upToDateState: t('Up to date'),
  divergedState: t('Diverged'),
  detachedState: t('Detached'),
  nothingToPushState: t('Nothing to push'),
  noRemote: t('No remote'),
  noRemoteHint: t('This repository has no remote to push to.'),
  needsGh: t('Install GitHub CLI to open pull requests.'),
  diverged: t('Branch has diverged from upstream. Rebase or merge first.'),
  nothingToPush: t('No local commits to push.'),
  upToDate: t('Branch is up to date.'),
  detached: t('Check out a branch to commit and push.'),
  open: t('Open'),
  draft: t('Draft'),
  merged: t('Merged'),
  closed: t('Closed'),
  checksPassing: t('Checks passing'),
  checksFailing: t('Checks failing'),
  checksPending: t('Checks running'),
  fetch: t('Fetch base branch'),
  checkout: t('Check out files'),
  submodules: t('Init submodules'),
  setupScript: t('Run setup script'),
  agent: t('Start agent'),
  setupRunning: t('Setting up worktree…'),
  setupDone: t('Worktree ready'),
  setupScriptFailed: t('Worktree ready, setup script failed'),
  setupFailed: t('Worktree setup failed'),
  setupCancelled: t('Worktree setup cancelled'),
  thisChat: t('This chat'),
  working: t('Working'),
  hasChanges: t('Has changes'),
  locked: t('Locked'),
  archivedChat: t('Archived chat'),
  deletedChat: t('Deleted chat'),
  folderMissing: t('Folder missing'),
} as const;
export const PR_WORDS: Record<PullRequest['state'], string> = {open: CODE_WORDS.open, draft: CODE_WORDS.draft, merged: CODE_WORDS.merged, closed: CODE_WORDS.closed};
export const CHECK_WORDS: Record<NonNullable<PullRequest['checks']>, string> = {passing: CODE_WORDS.checksPassing, failing: CODE_WORDS.checksFailing, pending: CODE_WORDS.checksPending};
export const STAGE_WORDS: Record<Stage['id'], string> = {fetch: CODE_WORDS.fetch, checkout: CODE_WORDS.checkout, submodules: CODE_WORDS.submodules, 'setup-script': CODE_WORDS.setupScript, agent: CODE_WORDS.agent};

// ---- The one git action that fits

export type GitActionId = 'commit' | 'commit_push' | 'commit_push_pr' | 'push' | 'create_pr' | 'pull';
export type GitAction = {kind: 'run'; action: GitActionId; label: string} | {kind: 'hint'; label: string; hint: string};
export type GitChoice = {action: GitActionId; label: string};

/** What the branch can do now, read once for the primary action and the menu beside it. */
function gitState(status: CodeStatus) {
  const isOnDefault = DEFAULT_BRANCH_NAMES.includes(status.branch ?? '');
  const hasOpenPr = status.pr?.state === 'open' || status.pr?.state === 'draft';
  return {
    hasChanges: (status.dirty ?? 0) > 0, isOnDefault, hasOpenPr, isAhead: (status.ahead ?? 0) > 0, isBehind: (status.behind ?? 0) > 0,
    // A pull request can be drafted where GitHub and its CLI are and none is open for a branch that isn't the default.
    canPr: !!(status.github && status.gh) && !hasOpenPr && !isOnDefault,
  };
}

/* See THIRD_PARTY.md for applicable source credits. */
export function resolveGitAction(status: CodeStatus | undefined): GitAction | null {
  const run = (action: GitActionId, label: string): GitAction => ({kind: 'run', action, label});
  const hint = (label: string, why: string): GitAction => ({kind: 'hint', label, hint: why});
  if (!status?.repo) return null;
  const {hasChanges, hasOpenPr, isAhead, isBehind, canPr} = gitState(status);
  if (status.branch === 'HEAD') return hint(CODE_WORDS.detachedState, CODE_WORDS.detached);
  if (hasChanges) {
    if (isBehind || (!status.upstream && !status.remote)) return run('commit', CODE_WORDS.commit);
    return canPr ? run('commit_push_pr', CODE_WORDS.commitPushPr) : run('commit_push', CODE_WORDS.commitPush);
  }
  if (!status.upstream) {
    if (!status.remote) return null;
    if (!isAhead) return hasOpenPr ? hint(CODE_WORDS.upToDateState, CODE_WORDS.upToDate) : hint(CODE_WORDS.nothingToPushState, CODE_WORDS.nothingToPush);
    return canPr ? run('create_pr', CODE_WORDS.pushPr) : run('push', CODE_WORDS.push);
  }
  if (isAhead && isBehind) return hint(CODE_WORDS.divergedState, CODE_WORDS.diverged);
  if (isBehind) return run('pull', CODE_WORDS.pull);
  if (isAhead) return canPr ? run('create_pr', CODE_WORDS.pushPr) : run('push', CODE_WORDS.push);
  if ((status.aheadOfBase ?? 0) > 0 && canPr) return run('create_pr', CODE_WORDS.createPr);
  return hint(CODE_WORDS.upToDateState, CODE_WORDS.upToDate);
}

/* See THIRD_PARTY.md for applicable source credits. */
export function gitChoices(status: CodeStatus | undefined): GitChoice[] {
  if (!status?.repo || status.branch === 'HEAD') return [];
  const {hasChanges, isAhead, isBehind, canPr} = gitState(status);
  const canPush = !!(status.upstream || status.remote) && !isBehind;
  const hasPushable = status.upstream ? isAhead : !!status.remote && (isAhead || (status.aheadOfBase ?? 0) > 0);
  const choices: GitChoice[] = [];
  if (hasChanges) {
    choices.push({action: 'commit', label: CODE_WORDS.commit});
    if (canPush) choices.push({action: 'commit_push', label: CODE_WORDS.commitPush});
    if (canPush && canPr) choices.push({action: 'commit_push_pr', label: CODE_WORDS.commitPushPr});
  }
  if (canPush && hasPushable) choices.push({action: 'push', label: CODE_WORDS.push});
  if (canPush && canPr && (hasPushable || (status.aheadOfBase ?? 0) > 0))
    choices.push({action: 'create_pr', label: hasPushable ? CODE_WORDS.pushPr : CODE_WORDS.createPr});
  if (status.upstream && isBehind && !isAhead) choices.push({action: 'pull', label: CODE_WORDS.pull});
  return choices;
}

/** A commit step first opens the commit panel, to choose its files and message; the others run at once. */
export const isCommitStep = (action: GitActionId): boolean => action.startsWith('commit');

/* See THIRD_PARTY.md for applicable source credits. */
export const reviewBody = ({open, changedLines, forced, near}: {open: boolean; changedLines: number; forced: boolean; near: boolean}): 'collapsed' | 'too-large' | 'placeholder' | 'mounted' =>
  !open ? 'collapsed' : !forced && changedLines > DIFF_GUARD_LINES ? 'too-large' : near ? 'mounted' : 'placeholder';

// ---- The daemon's refusals, in the reader's language

/** The daemon's words are English: each known one goes through the catalog; one with a name in it is a whole template. Anything else (git's own words) shows as it is. */
const KNOWN_ERRORS = [
  'This chat has no model to write with.',
  'The model couldn’t write it.',
  'This chat’s model can’t write it here.',
  'Writing it took too long.',
  'The model’s answer couldn’t be read.',
  'Nothing to commit.',
  'Push failed.',
  'Pull failed.',
  'Aux couldn’t open a pull request for this branch.',
  'New branch was cancelled.',
  'The fetch failed.',
  'Submodules didn’t update.',
  'This message has no checkpoint.',
  'This branch has no base to compare with.',
  'Stop the agent before restoring.',
  'There is no checkpoint for this chat yet.',
  'Another chat is working in this folder. Restore when it’s done.',
  'Another chat changed files in this folder after this turn started, so Restore could undo its work.',
  'Stop the agent before rewinding.',
  'This message has no checkpoint to rewind to.',
  'There is no rewind to undo.',
  'Stop the agent before undoing the rewind.',
  'This chat is already moving to a branch.',
  'Stop the agent before moving this chat to a branch.',
  'That isn’t one of this repository’s worktrees.',
  'This chat works in that worktree.',
  'Its chat is working. Stop it first.',
  'That worktree is locked.',
  'That worktree has changes that aren’t committed.',
  'Git didn’t remove the worktree.',
  'Stop the agent before moving this chat.',
  'That folder doesn’t exist.',
  'Stop the agent before committing.',
  'The checkout changed. Review the files and try again.',
  'Choose files to commit, or choose Commit all.',
  'Some selected files are no longer available to commit.',
  'Git is already updating this checkout. Try again when it finishes.',
  'Finish the Git operation before committing from Aux.',
  'Resolve and stage Git conflicts before committing.',
  'This branch has no open pull request to watch.',
  'gh couldn’t read the pull request.',
  'The diff cannot fit in this model’s context. Choose a model with a larger context window.',
  'That app isn’t installed.',
  'That file isn’t in this chat’s folder.',
  'The terminal isn’t running.',
  'This chat’s folder is not a git repository.',
  'Chat not found',
  'A side chat changed files in this folder after this turn started, so Restore could undo its work.',
  'That file isn’t in this chat’s repository.',
  'Shell mode runs one line.',
  'A command is running in the terminal. Wait for it to finish, or stop it there.',
  'This branch is not part of a stack.',
  'Stop the agent before restacking branches.',
  'Stop the agent before merging stacked branches.',
  'Stop the agent before recovering this worktree.',
];
const ERROR_PATTERNS: [RegExp, (name: string) => string][] = [
  [/^“(.+)” isn’t a valid branch name\.$/, name => t('“{1}” isn’t a valid branch name.', name)],
  [/^There is no branch named “(.+)”\.$/, name => t('There is no branch named “{1}”.', name)],
  [/^(.+) isn’t installed on this Mac\.$/, tool => t('{1} isn’t installed on this Mac.', tool)],
  [/^No script named (.+)\.$/, name => t('No script named {1}.', name)],
  [/^(.+) didn’t open\.$/, app => t('{1} didn’t open.', app)],
  [/^(.+) is running in the terminal\. Wait for it to finish, or stop it there\.$/, name => t('{1} is running in the terminal. Wait for it to finish, or stop it there.', name)],
];

// The GitHub CLI's own words when it has no login ("To get started with GitHub CLI, please run: gh auth login", "You are not
// logged into any GitHub hosts…"): said as the one step that fixes it.
const GH_SIGNED_OUT = /\b(?:To get started with GitHub CLI|You are not logged into any GitHub hosts)\b[\s\S]*\bgh auth login\b/;

export function codeError(error: unknown): string {
  const text = error instanceof Error || typeof (error as {message?: unknown} | null)?.message === 'string' ? (error as {message: string}).message : String(error ?? '');
  if (KNOWN_ERRORS.includes(text)) return t(text);
  if (GH_SIGNED_OUT.test(text)) return t('Sign in to GitHub CLI to push and open pull requests (gh auth login).');
  for (const [pattern, words] of ERROR_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return words(match[1]!);
  }
  return text;
}

// ---- A machine's refused move

const refused = new Set<string>();
/** A machine's illegal move: it throws in tests (`strict`) and is logged once, holding the state, otherwise. */
function refuseMove<State extends {phase: string}>(machine: string, state: State, event: {type: string}, strict: boolean): {state: State; effects: never[]} {
  const what = `${machine}: no move for ${event.type} from ${state.phase}`;
  if (strict) throw new Error(what);
  if (!refused.has(what)) refused.add(what), console.warn(what);
  return {state, effects: []};
}

// ---- The terminal drawer (SM-12, the drawer's half)

export const TERMINAL_VIEW_PHASES = ['loading', 'attaching', 'live', 'disconnected', 'ended'] as const;
export type TerminalPhase = (typeof TERMINAL_VIEW_PHASES)[number];
export type TerminalView = {phase: TerminalPhase; terminal: number | null; failures: number; exitCode: number | null; error: string | null};
export type TerminalEvent =
  | {type: 'loaded'}
  | {type: 'attached'; terminal: number; started?: boolean}
  | {type: 'read'; terminal: number | null; reset?: boolean; data: string}
  | {type: 'lost'}
  | {type: 'exited'; exitCode?: number | null; reset?: boolean; data: string}
  | {type: 'failed'; error: string};
export type TerminalEffect = {type: 'open'} | {type: 'flush'} | {type: 'read'; replay: boolean} | {type: 'reset'} | {type: 'write'; data: string} | {type: 'wait'; ms: number; next: 'open' | 'read'};

export const TERMINAL_VIEW_MOVES: Readonly<Record<TerminalPhase, Readonly<Partial<Record<TerminalEvent['type'], TerminalPhase>>>>> = {
  loading: {loaded: 'attaching', failed: 'ended'},
  attaching: {attached: 'live', lost: 'disconnected', failed: 'ended'},
  live: {read: 'live', lost: 'disconnected', exited: 'ended', failed: 'ended'},
  disconnected: {read: 'live', attached: 'live', lost: 'disconnected', exited: 'ended', failed: 'ended'},
  ended: {},
};
export const TERMINAL_VIEW_INITIAL: TerminalView = Object.freeze({phase: 'loading', terminal: null, failures: 0, exitCode: null, error: null});

/* See THIRD_PARTY.md for applicable source credits. */
export function terminalViewNext(state: TerminalView, event: TerminalEvent, {strict = false} = {}): {state: TerminalView; effects: TerminalEffect[]} {
  const phase = TERMINAL_VIEW_MOVES[state.phase][event.type];
  if (!phase) return refuseMove('terminal drawer', state, event, strict);
  const effects: TerminalEffect[] = [];
  if (event.type === 'read') {
    // Ghostty consumes every chunk. The drawer changes only when the shell or connection changes.
    if (event.reset || event.terminal !== state.terminal) effects.push({type: 'reset'});
    effects.push({type: 'write', data: event.data});
    if (state.phase === 'disconnected') effects.push({type: 'flush'});
    effects.push({type: 'read', replay: false});
    if (phase === state.phase && event.terminal === state.terminal && state.failures === 0) return {state, effects};
    return {state: Object.freeze({...state, phase, terminal: event.terminal, failures: 0}), effects};
  }
  const next: TerminalView = {...state, phase};
  switch (event.type) {
    case 'loaded':
      effects.push({type: 'open'});
      break;
    case 'attached':
      Object.assign(next, {terminal: event.terminal, failures: 0});
      // A shell that was already running: what's read first is old output.
      effects.push({type: 'flush'}, {type: 'read', replay: !event.started});
      break;
    case 'lost':
      next.failures = state.failures + 1;
      effects.push({type: 'wait', ms: Math.min(15_000, 500 * 2 ** state.failures), next: state.terminal === null ? 'open' : 'read'});
      break;
    case 'exited':
      next.exitCode = event.exitCode ?? null;
      if (event.reset) effects.push({type: 'reset'});
      effects.push({type: 'write', data: event.data});
      break;
    case 'failed':
      next.error = event.error;
      break;
  }
  return {state: Object.freeze(next), effects};
}

// ---- The Code card (SM-14)

export const CODE_CARD_PHASES = ['idle', 'branching', 'creating', 'acting'] as const;
export type CardPhase = (typeof CODE_CARD_PHASES)[number];
export type CardTab = 'changes' | 'scripts' | 'preview';
export type CardAction = 'restore' | 'gitAction' | 'branch' | 'removeWorktree' | 'cleanupWorktrees' | 'relocate' | 'recoverWorktree' | 'watchPullRequest' | 'commit' | 'pullRequest' | 'linkIssue' | 'stackRebase' | 'stackMerge';
/** What the chat's actions (chat-actions.ts) ask of the card, kept until the card is on screen to answer. */
export type CodeAsk = 'commit' | 'push' | 'pr' | 'review' | 'worktree';
export type Card = {
  phase: CardPhase; attempt: number; action: CardAction | null; tab: CardTab; view: 'turn' | 'uncommitted' | 'branch'; shownRun: string | null;
  /** The dialog open, or the panel at the top of Changes: `commit` with the commit step it runs, `pull-request` with its draft. */
  dialog: 'worktrees' | 'issues' | 'commit' | 'pull-request' | 'github-account' | 'review' | null;
  commitAction: GitActionId | null; prDraft: PullRequestDraft | null;
  /** What the open dialog's or panel's own action said went wrong, shown in it. */ failure: string | null;
  starting: readonly string[]; finder: boolean; ask: CodeAsk | null;
};
export type DraftWriter = {provider: string; modelId: string; name?: string};
export type PullRequestDraft = {title: string; body: string; branch: string; base: string; head: string; login?: string | null; repository?: string; headRepository?: string; writer?: DraftWriter};
export type CardResult = {commit?: unknown; url?: string; pr?: {url?: string}; prDraft?: PullRequestDraft; runsLeft?: string[]};
export type CardEvent =
  | {type: 'tab'; tab: CardTab}
  | {type: 'finder'; open: boolean}
  | {type: 'view'; view: Card['view']}
  | {type: 'showRun'; id: string | null}
  | {type: 'dialog'; dialog: Card['dialog']}
  | {type: 'compose'; action: GitActionId}
  | {type: 'ask'; ask: CodeAsk | null}
  | {type: 'script'; name: string}
  | {type: 'scriptStarted'; name: string; id: string}
  | {type: 'scriptFailed'; name: string; error: string}
  | {type: 'openBranch'}
  | {type: 'closeBranch'}
  | {type: 'act'; action: CardAction; input?: Record<string, unknown>}
  | {type: 'create'; input?: Record<string, unknown>}
  | {type: 'done'; attempt: number; result?: CardResult}
  | {type: 'failed'; attempt: number; error: string};
export type CardEffect =
  | {type: 'run'; action: CardAction; input: Record<string, unknown>; attempt: number}
  | {type: 'runScript'; name: string}
  | {type: 'refresh'}
  | {type: 'toast'; text: string}
  | {type: 'open'; url: string}
  | {type: 'runsLeft'; names: string[]};

/** Events that only change what the card shows, legal in every phase. */
const CARD_FIELDS = ['tab', 'view', 'showRun', 'dialog', 'compose', 'ask', 'script', 'scriptStarted', 'scriptFailed', 'finder'] as const;
const withFields = (phase: CardPhase, moves: Partial<Record<CardEvent['type'], CardPhase>>) => Object.freeze({...Object.fromEntries(CARD_FIELDS.map(event => [event, phase])), ...moves}) as Readonly<Partial<Record<CardEvent['type'], CardPhase>>>;
export const CODE_CARD_MOVES: Readonly<Record<CardPhase, Readonly<Partial<Record<CardEvent['type'], CardPhase>>>>> = {
  idle: withFields('idle', {openBranch: 'branching', act: 'acting'}),
  branching: withFields('branching', {closeBranch: 'idle', create: 'creating'}),
  creating: withFields('creating', {done: 'idle', failed: 'branching'}),
  acting: withFields('acting', {done: 'idle', failed: 'idle'}),
};
export const CODE_CARD_INITIAL: Card = Object.freeze({phase: 'idle', attempt: 0, action: null, tab: 'changes', view: 'turn', shownRun: null, dialog: null, commitAction: null, prDraft: null, failure: null, starting: Object.freeze([]), finder: false, ask: null});

/**
 * The Code card, one per chat: idle; branching while the New branch dialog is open; creating while it makes the
 * branch; acting while another git action runs. With the phase it keeps the tab and view it shows,
 * the run whose output shows, the scripts starting, the dialog open, what its action last failed with, and
 * whether quick open is up, so nothing crosses from one chat to another (E-8). Each action has an attempt
 * number, and an outcome for an older attempt changes nothing.
 */
export function codeCardNext(state: Card, event: CardEvent, {strict = false} = {}): {state: Card; effects: CardEffect[]} {
  // An outcome for an attempt that isn't the current one changes nothing, whatever the card does now.
  if ((event.type === 'done' || event.type === 'failed') && event.attempt !== state.attempt) return {state, effects: []};
  const phase = CODE_CARD_MOVES[state.phase][event.type];
  if (!phase) return refuseMove('Code card', state, event, strict);
  const next: Card = {...state, phase};
  const effects: CardEffect[] = [];
  switch (event.type) {
    case 'tab':
      next.tab = event.tab;
      break;
    case 'finder':
      next.finder = !!event.open;
      break;
    case 'view':
      next.view = event.view;
      break;
    case 'showRun':
      next.shownRun = event.id;
      break;
    case 'dialog':
      Object.assign(next, {dialog: event.dialog ?? null, failure: null, commitAction: event.dialog === 'commit' ? state.commitAction : null,
        prDraft: event.dialog === 'pull-request' ? state.prDraft : null});
      break;
    case 'compose':
      Object.assign(next, {dialog: 'commit', commitAction: event.action, prDraft: null, failure: null, tab: 'changes'});
      break;
    case 'ask':
      next.ask = event.ask;
      if (event.ask) next.tab = 'changes';
      break;
    case 'openBranch':
    case 'closeBranch':
      next.failure = null;
      break;
    case 'script':
      // A second press while a script starts starts nothing (E-6).
      if (state.starting.includes(event.name)) return {state, effects: []};
      next.starting = Object.freeze([...state.starting, event.name]);
      effects.push({type: 'runScript', name: event.name});
      break;
    case 'scriptStarted':
    case 'scriptFailed':
      next.starting = Object.freeze(state.starting.filter(name => name !== event.name));
      if (event.type === 'scriptStarted') next.shownRun = event.id, effects.push({type: 'refresh'});
      else effects.push({type: 'toast', text: event.error});
      break;
    case 'act':
    case 'create':
      Object.assign(next, {attempt: state.attempt + 1, action: event.type === 'create' ? 'branch' : event.action, failure: null});
      effects.push({type: 'run', action: next.action!, input: event.input ?? {}, attempt: next.attempt});
      break;
    case 'done': {
      const result = event.result ?? {};
      next.action = null;
      // A commit closes its panel; a pushed branch's pull request draft opens the panel to review it before it opens.
      if (state.action === 'gitAction' && (state.dialog === 'commit' || result.prDraft))
        Object.assign(next, result.prDraft ? {dialog: 'pull-request', prDraft: result.prDraft, tab: 'changes'} : {dialog: null}, {commitAction: null});
      if (state.action === 'pullRequest' && state.dialog === 'pull-request') Object.assign(next, {dialog: null, prDraft: null});
      effects.push({type: 'refresh'});
      const url = state.action === 'pullRequest' ? result.url : result.pr?.url;
      if (url) effects.push({type: 'open', url: result.url ?? result.pr!.url!});
      if (state.action === 'branch' && (result.runsLeft?.length ?? 0) > 0) effects.push({type: 'runsLeft', names: result.runsLeft!});
      break;
    }
    case 'failed':
      next.action = null;
      // A dialog still open says its own action's failure itself: New branch after a failed create, Worktrees after a
      // failed removal, Issues after a failed link. Anything else is a toast.
      if (state.phase === 'creating' || (state.action === 'removeWorktree' && state.dialog === 'worktrees') || (state.action === 'linkIssue' && state.dialog === 'issues') ||
          (state.action === 'gitAction' && state.dialog === 'commit') || (state.action === 'pullRequest' && state.dialog === 'pull-request')) next.failure = event.error;
      else effects.push({type: 'toast', text: event.error});
      break;
  }
  return {state: Object.freeze(next), effects};
}

/** Each chat's card, kept for the page's life, so nothing crosses from one chat to another (E-8). */
export const codeCards = new Map<string, Card>();
const cardListeners = new Set<() => void>();
export const codeCardOf = (sessionId: string): Card => codeCards.get(sessionId) ?? CODE_CARD_INITIAL;
export const subscribeCodeCards = (listener: () => void): (() => void) => (cardListeners.add(listener), () => void cardListeners.delete(listener));

/** Applies an event to a chat's card; returns the effects for the card to run. */
export function dispatchCodeCard(sessionId: string, event: CardEvent): CardEffect[] {
  const before = codeCardOf(sessionId);
  const {state, effects} = codeCardNext(before, event);
  if (state !== before) codeCards.set(sessionId, state), cardListeners.forEach(listener => listener());
  return effects;
}

// ---- Quick open (OC-20)

/* See THIRD_PARTY.md for applicable source credits. */
export function fuzzyScore(path: string, query: string): number | null {
  const wanted = query.toLowerCase().replace(/\s+/g, '');
  if (!wanted) return 0;
  const lower = path.toLowerCase();
  const name = lower.lastIndexOf('/') + 1;
  let score = 0;
  let at = -1;
  let run = 0;
  for (const character of wanted) {
    const next = lower.indexOf(character, at + 1);
    if (next < 0) return null;
    const isStart = next === 0 || '/-_. '.includes(lower[next - 1]!) || (path[next] !== lower[next] && path[next - 1] === lower[next - 1]);
    run = next === at + 1 ? run + 1 : 0;
    score += 1 + run * 2 + (isStart ? 3 : 0) + (next >= name ? 2 : 0) - Math.min(3, (next - at - 1) * 0.05);
    at = next;
  }
  return score + (lower.slice(name).startsWith(wanted) ? 6 : 0) - path.length * 0.01;
}

/** The best `limit` of `files` for `query`, best first; with nothing typed, the first of them. */
export function fuzzyFiles(files: readonly string[], query: string, limit = 50): string[] {
  if (!query.trim()) return files.slice(0, limit);
  return files
    .flatMap(file => {
      const score = fuzzyScore(file, query);
      return score === null ? [] : [{file, score}];
    })
    .sort((a, b) => b.score - a.score || a.file.length - b.file.length)
    .slice(0, limit)
    .map(entry => entry.file);
}

// ---- Diffs

/** A patch's lines worth drawing: its headers left out. */
export const patchLines = (patch: string): string[] =>
  patch
    .replace(/\n$/, '')
    .split('\n')
    .filter(line => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(line));

/** The first line a patch changes, for opening the file there. */
export const firstChangedLine = (patch: string | undefined): number | undefined => Number(/^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(patch ?? '')?.[1]) || undefined;

// ---- The terminal's colours

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
const TERMINAL_ANSI_KEYS = [...ANSI_NAMES, ...ANSI_NAMES.map(name => `bright${name[0]!.toUpperCase()}${name.slice(1)}`)];
const ANSI_ON_DARK = ['#3f3f46', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#c084fc', '#22d3ee', '#d4d4d8', '#71717a', '#fca5a5', '#86efac', '#fde047', '#93c5fd', '#d8b4fe', '#67e8f9', '#fafafa'];
const ANSI_ON_LIGHT = ['#18181b', '#dc2626', '#15803d', '#a16207', '#1d4ed8', '#9333ea', '#0e7490', '#a1a1aa', '#52525b', '#ef4444', '#16a34a', '#ca8a04', '#2563eb', '#a855f7', '#0891b2', '#71717a'];

/** sRGB relative luminance of a `#rrggbb` colour (WCAG 2.x). */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(at => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
/** The WCAG contrast ratio of two `#rrggbb` colours. */
export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}
const mixed = (hex: string, toward: string, amount: number) =>
  '#' + [1, 3, 5].map(at => Math.round(parseInt(hex.slice(at, at + 2), 16) * (1 - amount) + parseInt(toward.slice(at, at + 2), 16) * amount).toString(16).padStart(2, '0')).join('');
/** `color` as it first reads at `ratio` on `surface`: moved toward white on a dark surface, black on a light one, in 5% steps. */
export function legibleOn(color: string, surface: string, ratio: number, isDark: boolean): string {
  const end = isDark ? '#ffffff' : '#000000';
  for (let step = 0; step < 20; step++) {
    const next = step ? mixed(color, end, step / 20) : color;
    if (contrastRatio(next, surface) >= ratio) return next;
  }
  return end;
}

/** The workspace's ink and surface, with an ANSI palette that reads on that surface whatever the Space's colour: each
 * colour at least 4.5:1 (WCAG AA), the dim one (bright black on dark, bright white on light: suggestions, comments) at
 * least 3:1, and the one meant to sit near the ground (black on dark, white on light) as it is. */
export function terminalTheme(ink: string, surface: string, scheme: 'light' | 'dark'): Record<string, string> {
  const isDark = scheme === 'dark';
  const ansi = isDark ? ANSI_ON_DARK : ANSI_ON_LIGHT;
  const [ground, dim] = isDark ? ['black', 'brightBlack'] : ['white', 'brightWhite'];
  const palette = Object.fromEntries(TERMINAL_ANSI_KEYS.map((name, index) => [name, name === ground ? ansi[index]! : legibleOn(ansi[index]!, surface, name === dim ? 3 : 4.5, isDark)]));
  return {
    ...palette,
    background: surface,
    foreground: ink,
    cursor: ink,
    cursorAccent: surface,
    selectionBackground: isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.12)',
    selectionForeground: ink,
    ...(isDark ? {brightWhite: ink} : {black: ink}),
  };
}

// ---- What the page keeps

export const terminalKey = (sessionId: string): string => `aux.terminal.${sessionId}`;
/** Split or unified diffs, for every chat. */
export const DIFF_STYLE_KEY = 'aux.code.diffStyle';
/** The editor Open in… used last. */
export const OPEN_IN_KEY = 'aux.code.openIn';
