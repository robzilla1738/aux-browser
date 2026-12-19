import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  CODE_CARD_INITIAL as idle,
  CODE_CARD_MOVES,
  CODE_CARD_PHASES,
  codeCardNext as next,
  gitChoices,
  codeCardOf,
  codeCards,
  codeError,
  codePollDelay,
  dispatchCodeCard,
  firstChangedLine,
  fuzzyFiles,
  patchLines,
  resolveGitAction,
  reviewBody,
  TERMINAL_VIEW_INITIAL as loading,
  TERMINAL_VIEW_MOVES,
  TERMINAL_VIEW_PHASES,
  contrastRatio,
  terminalTheme,
  terminalViewNext,
  type Card,
  type CardEvent,
  type CodeStatus,
  type TerminalView,
} from './code.ts';

/** Every move in a machine's table, every move it refuses, and the phases it can't leave. */
function assertTable<State extends {phase: string}>(step: (state: State, event: never, options: {strict: boolean}) => {state: State}, phases: readonly string[], moves: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>>, initial: State): string[] {
  const events = [...new Set(Object.values(moves).flatMap(Object.keys))];
  for (const phase of phases)
    for (const type of events) {
      const state = {...initial, phase};
      const to = moves[phase]![type];
      const event = {type, attempt: 0, name: 'x', tab: 'scripts', error: 'e', id: 'r', data: '', terminal: 1} as never;
      if (to) assert.equal(step(state, event, {strict: true}).state.phase, to, `${phase} + ${type}`);
      else assert.throws(() => step(state, event, {strict: true}), /no move/, `${phase} refuses ${type}`);
    }
  return phases.filter(phase => Object.values(moves[phase]!).every(to => to === phase));
}

test('the Code card machine: its moves, and the sequences that broke', () => {
  assert.deepEqual(assertTable(next as never, CODE_CARD_PHASES, CODE_CARD_MOVES, idle), [], 'no phase is a dead end');
  const run = (state: Card, ...events: CardEvent[]) =>
    events.reduce(({state: at, effects}, event) => {
      const step = next(at, event);
      return {state: step.state, effects: [...effects, ...step.effects]};
    }, {state, effects: [] as ReturnType<typeof next>['effects']});
  // One action at a time: a second while one runs is refused, and an outcome for an older attempt changes nothing.
  const acting = run(idle, {type: 'act', action: 'commit', input: {message: 'Fix it'}});
  assert.deepEqual(acting.effects, [{type: 'run', action: 'commit', input: {message: 'Fix it'}, attempt: 1}]);
  assert.throws(() => next(acting.state, {type: 'act', action: 'push' as never}, {strict: true}), /no move for act from acting/);
  assert.equal(next(acting.state, {type: 'done', attempt: 0}).state, acting.state);
  const committed = next(acting.state, {type: 'done', attempt: 1, result: {}});
  assert.deepEqual([committed.state.phase, committed.effects], ['idle', [{type: 'refresh'}]]);
  assert.deepEqual(next(next(idle, {type: 'act', action: 'pullRequest'}).state, {type: 'done', attempt: 1, result: {url: 'https://x/pull/1'}}).effects, [{type: 'refresh'}, {type: 'open', url: 'https://x/pull/1'}]);
  assert.deepEqual(next(next(idle, {type: 'act', action: 'gitAction'}).state, {type: 'done', attempt: 1, result: {commit: 'abc', pr: {url: 'https://x/pull/2'}}}).effects.at(-1), {type: 'open', url: 'https://x/pull/2'});
  // New branch: a failure leaves the dialog open; runs left in the checkout are named.
  const failed = run(idle, {type: 'openBranch'}, {type: 'create', input: {name: 'x'}}, {type: 'failed', attempt: 1, error: 'bad name'});
  // The open dialog says the failure itself: no toast, and the next try or closing it clears the line.
  assert.deepEqual([failed.state.phase, failed.state.failure, failed.effects.some(effect => effect.type === 'toast')], ['branching', 'bad name', false]);
  assert.equal(next(failed.state, {type: 'create', input: {}}).state.failure, null);
  assert.equal(next(failed.state, {type: 'closeBranch'}).state.failure, null);
  // Worktrees stays open while one is removed, so a failed removal is said in it; any other failed action is a toast.
  const removal = run(idle, {type: 'dialog', dialog: 'worktrees'}, {type: 'act', action: 'removeWorktree', input: {path: '/w'}}, {type: 'failed', attempt: 1, error: 'in use'});
  assert.deepEqual([removal.state.phase, removal.state.failure, removal.effects.some(effect => effect.type === 'toast')], ['idle', 'in use', false]);
  assert.equal(next(removal.state, {type: 'dialog', dialog: null}).state.failure, null);
  assert.deepEqual(run(idle, {type: 'act', action: 'commit'}, {type: 'failed', attempt: 1, error: 'nothing staged'}).effects.at(-1), {type: 'toast', text: 'nothing staged'});
  assert.deepEqual(run(failed.state, {type: 'create', input: {}}, {type: 'done', attempt: 2, result: {runsLeft: ['dev']}}).effects.slice(1), [{type: 'refresh'}, {type: 'runsLeft', names: ['dev']}]);
  // The commit panel holds its step on Changes; a pushed branch's draft opens the pull request panel, which a close forgets.
  const draft = {title: 'T', body: 'B', branch: 'aux/x', base: 'main', head: 'h'};
  const composing = run({...idle, tab: 'scripts'}, {type: 'compose', action: 'commit_push_pr'}, {type: 'act', action: 'gitAction'}, {type: 'done', attempt: 1, result: {prDraft: draft}});
  assert.deepEqual([composing.state.dialog, composing.state.prDraft, composing.state.commitAction, composing.state.tab], ['pull-request', draft, null, 'changes']);
  assert.deepEqual([next(composing.state, {type: 'dialog', dialog: null}).state.prDraft, run(idle, {type: 'compose', action: 'commit'}, {type: 'act', action: 'gitAction'}, {type: 'done', attempt: 1, result: {commit: 'abc'}}).state.dialog], [null, null]);
  // A chat action asked of the card waits for it on Changes.
  assert.deepEqual([next({...idle, tab: 'preview'}, {type: 'ask', ask: 'push'}).state.ask, next({...idle, tab: 'preview'}, {type: 'ask', ask: 'push'}).state.tab], ['push', 'changes']);
  // A double press starts a script once (E-6).
  const pressed = run(idle, {type: 'script', name: 'dev'}, {type: 'script', name: 'dev'});
  assert.deepEqual(pressed.effects, [{type: 'runScript', name: 'dev'}]);
  assert.equal(next(pressed.state, {type: 'scriptStarted', name: 'dev', id: 'r1'}).state.shownRun, 'r1');
  // Quick open belongs to the chat that opened it.
  codeCards.clear();
  dispatchCodeCard('chat-a', {type: 'finder', open: true});
  assert.equal(codeCardOf('chat-a').finder, true);
  assert.equal(codeCardOf('chat-b'), idle);
});

test('the terminal drawer machine: its moves, and the sequences that broke', () => {
  assert.deepEqual(assertTable(terminalViewNext as never, TERMINAL_VIEW_PHASES, TERMINAL_VIEW_MOVES, loading), ['ended'], 'one terminal phase');
  const step = (state: TerminalView, event: Parameters<typeof terminalViewNext>[1]) => terminalViewNext(state, event);
  const open = step(loading, {type: 'loaded'});
  assert.deepEqual(open.effects, [{type: 'open'}]);
  // Attaching to a shell that was running: keys typed meanwhile go first, and the first read is old output.
  const attached = step(open.state, {type: 'attached', terminal: 1, started: false});
  assert.deepEqual(attached.effects, [{type: 'flush'}, {type: 'read', replay: true}]);
  const live = step(attached.state, {type: 'read', terminal: 1, data: 'x', reset: false});
  assert.equal(live.state, attached.state, 'shell output does not change the drawer');
  assert.deepEqual(live.effects, [{type: 'write', data: 'x'}, {type: 'read', replay: false}]);
  // The chat moved to a branch: its shell started again, so the screen does too (E-5).
  assert.deepEqual(step(live.state, {type: 'read', terminal: 2, data: '$ ', reset: true}).effects[0], {type: 'reset'});
  // Reads that fail wait longer each time, up to a limit, instead of retrying every second forever (E-12).
  let lost = live;
  const waits: number[] = [];
  for (let at = 0; at < 7; at++) (lost = step(lost.state, {type: 'lost'})), waits.push((lost.effects[0] as {ms: number}).ms);
  assert.deepEqual(waits, [500, 1000, 2000, 4000, 8000, 15000, 15000]);
  assert.equal((lost.effects[0] as {next: string}).next, 'read');
  const back = step(lost.state, {type: 'read', terminal: 1, data: '', reset: false});
  assert.deepEqual([back.state.phase, back.state.failures, back.effects.some(effect => effect.type === 'flush')], ['live', 0, true]);
  assert.equal((step(step(open.state, {type: 'lost'}).state, {type: 'lost'}).effects[0] as {next: string}).next, 'open', 'never attached: it opens again');
  assert.equal(step(live.state, {type: 'exited', exitCode: 0, data: 'bye'}).state.phase, 'ended');
});

test('a diff body: collapsed, held when large, a placeholder until near, then mounted; a patch drawn without its headers', () => {
  const body = (open: boolean, changedLines: number, forced: boolean, near: boolean) => reviewBody({open, changedLines, forced, near});
  assert.deepEqual([body(false, 9, false, true), body(true, 501, false, true), body(true, 501, true, false), body(true, 20, false, true)], ['collapsed', 'too-large', 'placeholder', 'mounted']);
  const patch = 'diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -3,2 +4,3 @@\n-old\n+new\n same\n';
  assert.deepEqual([patchLines(patch), firstChangedLine(patch), firstChangedLine(undefined)], [['@@ -3,2 +4,3 @@', '-old', '+new', ' same'], 4, undefined]);
});

test('each repository state has one primary Git action', () => {
  const base: CodeStatus = {repo: true, branch: 'aux/x', dirty: 0, ahead: 0, behind: 0, upstream: 'origin/aux/x', remote: 'git@github.com:o/r.git', github: true, gh: true, pr: null, aheadOfBase: 0};
  const open = {number: 1, url: 'u', state: 'open' as const};
  const cases: [Partial<CodeStatus>, string | null][] = [
    [{dirty: 2}, 'run commit_push_pr Commit, push & PR'],
    [{dirty: 2, behind: 1}, 'run commit Commit'],
    [{dirty: 2, branch: 'main'}, 'run commit_push Commit & push'],
    [{dirty: 2, pr: open}, 'run commit_push Commit & push'],
    [{dirty: 2, gh: false}, 'run commit_push Commit & push'],
    [{upstream: null, ahead: 1}, 'run create_pr Push & create PR'],
    [{upstream: null}, 'hint Nothing to push No local commits to push.'],
    [{upstream: null, remote: null}, null],
    [{ahead: 1, behind: 2}, 'hint Diverged Branch has diverged from upstream. Rebase or merge first.'],
    [{behind: 1}, 'run pull Pull'],
    [{ahead: 1, pr: open}, 'run push Push'],
    [{aheadOfBase: 2}, 'run create_pr Create PR'],
    [{pr: open}, 'hint Up to date Branch is up to date.'],
    [{branch: 'HEAD', dirty: 1}, 'hint Detached Check out a branch to commit and push.'],
  ];
  for (const [change, expected] of cases) {
    const action = resolveGitAction({...base, ...change});
    assert.equal(action && [action.kind, action.kind === 'run' ? action.action : action.label, action.kind === 'run' ? action.label : action.hint].join(' '), expected, JSON.stringify(change));
  }
  assert.equal(resolveGitAction({repo: false}), null);
  // The split button's menu: every step that can run now, the primary among them.
  const menu = (change: Partial<CodeStatus>) => gitChoices({...base, ...change}).map(choice => choice.action).join(' ');
  assert.deepEqual([menu({dirty: 2}), menu({dirty: 2, behind: 1}), menu({ahead: 1}), menu({ahead: 1, pr: open}), menu({behind: 1}), menu({ahead: 1, behind: 1}),
    menu({upstream: null, remote: null, dirty: 1}), menu({dirty: 1, gh: false}), menu({aheadOfBase: 2}), menu({branch: 'HEAD', dirty: 1})],
  ['commit commit_push commit_push_pr', 'commit pull', 'push create_pr', 'push', 'pull', '', 'commit', 'commit commit_push', 'create_pr', '']);
});

test("the daemon's refusals go through the catalog, a named one through its template, anything else as it is", () => {
  assert.equal(codeError(new Error('Stop the agent before rewinding.')), 'Stop the agent before rewinding.');
  assert.equal(codeError({message: '“bad name” isn’t a valid branch name.'}), '“bad name” isn’t a valid branch name.');
  assert.equal(codeError('fatal: unable to access the remote'), 'fatal: unable to access the remote');
  assert.equal(codeError(undefined), '');
  assert.equal(codeError('gh: To get started with GitHub CLI, please run:  gh auth login'), 'Sign in to GitHub CLI to push and open pull requests (gh auth login).');
  assert.equal(codeError('You are not logged into any GitHub hosts. To log in, run: gh auth login'), 'Sign in to GitHub CLI to push and open pull requests (gh auth login).');
});

test('quick open: every typed letter in order (each taken at its first place), a file name ranked first; nothing typed lists the first', () => {
  const files = ['src/chat/code/code.ts', 'src/app/main.tsx', 'docs/codes.md', 'src/chat/composer/send.ts', 'README.md'];
  assert.deepEqual(fuzzyFiles(files, 'code'), ['docs/codes.md', 'src/chat/code/code.ts']);
  assert.deepEqual(fuzzyFiles(files, 'mts'), ['src/app/main.tsx', 'src/chat/composer/send.ts']);
  assert.deepEqual([fuzzyFiles(files, 'zzz'), fuzzyFiles(files, '  ', 2)], [[], ['src/chat/code/code.ts', 'src/app/main.tsx']]);
});

test('the status is read every 4 s while busy or fresh, then 10 s and 30 s as nothing changes; never for a plain folder', () => {
  const seen = {};
  const read = (data: CodeStatus | undefined, status: 'ok' | 'error' = 'ok') => ({status, data});
  const repo: CodeStatus = {repo: true, fingerprint: 'f', branch: 'b'};
  assert.equal(codePollDelay(read(undefined), seen, false, 0, 0), 4_000);
  assert.equal(codePollDelay(read(undefined, 'error'), seen, false, 0, 0), 30_000);
  assert.equal(codePollDelay(read({repo: false}), {}, false, 0, 0), false);
  assert.deepEqual([0, 59_000, 60_000, 299_000, 300_000].map(now => codePollDelay(read(repo), seen, false, 0, now)), [4_000, 4_000, 10_000, 10_000, 30_000]);
  assert.equal(codePollDelay(read({...repo, fingerprint: 'g'}), seen, false, 0, 400_000), 4_000, 'a change starts over');
  assert.equal(codePollDelay(read(repo), {}, true, 15_000, 0), 15_000, "the drawer's floor");
  assert.equal(codePollDelay(read({...repo, watching: true}), {}, false, 0, 0), 30_000);
  assert.equal(codePollDelay(read({repo: false, runs: [{id: 'r', name: 'dev', running: true, exitCode: null, outputLength: 0}]}), {}, false, 0, 0), 4_000);
});

test("the terminal's colours follow the drawer's ink: ANSI for a dark or light surface", () => {
  const dark = terminalTheme('#f0f0f0', '#141414', 'dark');
  const light = terminalTheme('#141414', '#fffafa', 'light');
  assert.deepEqual([dark.red, dark.brightWhite, dark.cursorAccent, light.red, light.selectionBackground, light.background, light.selectionForeground], ['#f87171', '#f0f0f0', '#141414', '#dc2626', 'rgba(0,0,0,0.12)', '#fffafa', '#141414']);
});

test("the terminal's palette reads on every Space's ground: each colour at 4.5:1, the dim one at 3:1, black or white as it is", () => {
  const colours = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan'];
  // Neutral, an Aura navy, a saturated violet, a mid-tone teal; a near-white, a warm cream and a tinted light blue.
  const grounds: [string, 'dark' | 'light'][] = [['#141414', 'dark'], ['#0b1024', 'dark'], ['#3b1d6e', 'dark'], ['#2f5f63', 'dark'], ['#fffafa', 'light'], ['#f3ead2', 'light'], ['#c9dcf5', 'light']];
  for (const [ground, scheme] of grounds) {
    const theme = terminalTheme(scheme === 'dark' ? '#f0f0f0' : '#141414', ground, scheme);
    for (const name of [...colours, scheme === 'dark' ? 'white' : 'brightBlack']) assert.ok(contrastRatio(theme[name]!, ground) >= 4.5, `${name} on ${ground}: ${theme[name]}`);
    assert.ok(contrastRatio(theme[scheme === 'dark' ? 'brightBlack' : 'brightWhite']!, ground) >= 3, `dim on ${ground}`);
    assert.equal(theme[scheme === 'dark' ? 'black' : 'white'], scheme === 'dark' ? '#3f3f46' : '#a1a1aa');
  }
  // A colour that already reads is kept exactly.
  assert.equal(terminalTheme('#f0f0f0', '#0b1024', 'dark').blue, '#60a5fa');
});
