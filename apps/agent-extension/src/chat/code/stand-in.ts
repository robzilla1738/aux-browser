// A coding chat's `code` answers for the previews: a feature branch with two changed files, a script, a server, and a
// shell that echoes what is typed. Nothing reaches a daemon. `git` changes where the branch stands; a git action fails
// with `gitFailure`, or runs until the page closes with `gitHangs`.
import {sha256} from '../../strings/t.ts';
import {editorStandIn} from './editor-stand-in.ts';
import type {SshHostState} from './code.ts';

const COMMIT = {hash: '4f2a9c1a764a733b49fd252ef3cc92a23ea1c23b', parent: '98a024354fd535acaca3c08ddb77cb8be9ebf676', subject: 'Header takes a subtitle', author: 'Someone'};
const FOLDED = Array.from({length: 60}, (_, index) => index === 31 ? '// Preserve the renderSubtitle fallback in compact layouts.' : `// Header layout fixture ${index + 1}`).join('\n') + '\n';
const BEFORE = 'export function header() {\n  return <h1>Atlas</h1>;\n}\n\nexport const title = "Atlas";\n';
const AFTER = 'export function header({subtitle}: {subtitle?: string}) {\n  return (\n    <h1>\n      Atlas {subtitle ? <small>{subtitle}</small> : null}\n    </h1>\n  );\n}\n\nexport const title = "Atlas rewrite";\n';

const DEV_OUTPUT = '  VITE v8.3.8  ready in 212 ms\n\n  ➜  Local:   http://localhost:5173/\n';

/** `git`, `gitFailure`, `gitHangs`: where the branch stands and how its git actions answer. `codeHost`: the repository is on
 * GitLab or Bitbucket with a request open, or on GitHub with a pull request; `merge`: the chat works in its own worktree, and
 * merging it into main goes as that state says. */
export type CodeStandInOptions = {changedFileCount?: number | undefined; git?: Record<string, unknown> | undefined; gitFailure?: string | undefined; gitHangs?: boolean | undefined;
  codeHost?: 'github' | 'gitlab' | 'bitbucket' | undefined; merge?: 'ready' | 'pending' | 'conflict' | 'blocked' | 'uncommitted' | 'done' | undefined;
  /** SSH Projects: the chat's Project is on a host, which stands as this says. */ ssh?: SshHostState | undefined;
  /** SSH Projects: the chat's CLI on that host is missing or signed out there. */ hostAgent?: 'missing' | 'signed-out' | undefined};

/** SSH Projects: Claude Code on the host, missing there or signed out (daemon ssh/host-agents.ts). */
export const hostAgentStandIn = (state: 'missing' | 'signed-out') => ({id: 'claude', product: 'Claude Code', state,
  action: state === 'missing' ? {kind: 'install' as const, command: 'curl -fsSL https://claude.ai/install.sh | bash'} : {kind: 'sign-in' as const, command: 'claude auth login'}});

export function codeStandIn({changedFileCount = 2, git = {}, gitFailure, gitHangs = false, codeHost, merge, ssh, hostAgent}: CodeStandInOptions = {}) {
  const cwd = '/Users/someone/atlas';
  let nextId = 1;
  const shells = new Map([[null as string | null, {id: 1, number: 1, cwd, screen: 'Last login: today on ttys001\r\n~/atlas (aux/header) $ ', label: '', waiting: new Set<() => void>()}]]);
  const requestedSlot = (input: Record<string, unknown>) => typeof input.slot === 'string' ? input.slot : null;
  const status = {
    repo: true, root: '/Users/someone/atlas', cwd: '/Users/someone/atlas', branch: 'aux/header', worktree: false, base: 'main', upstream: 'origin/aux/header', ahead: 1, behind: 0, dirty: 2,
    fingerprint: 'f1', remote: 'git@github.com:someone/atlas.git', github: true, gh: true, worktrees: 0, aheadOfBase: 1, checkpoint: {at: 5},
    scripts: [{name: 'dev', command: 'vite'}, {name: 'test', command: 'node --test'}], runs: [{id: 'r1', name: 'dev', running: true, exitCode: null, outputLength: DEV_OUTPUT.length}],
    servers: [{url: 'http://localhost:5173/', port: 5173, command: 'vite'}], pr: null, prWatch: false, canWrite: true, terminal: false, preview: null,
    ...git,
  };
  // Another code host, and a chat in its own worktree.
  const hosted = codeHost && codeHost !== 'github' ? {
    gitlab: {remote: 'git@gitlab.com:someone/atlas.git', host: {kind: 'gitlab', host: 'gitlab.com', path: 'someone/atlas', url: 'https://gitlab.com/someone/atlas'},
      pr: {number: 42, title: 'Header takes a subtitle', state: 'open', url: 'https://gitlab.com/someone/atlas/-/merge_requests/42', checks: 'pending', unresolvedComments: 1}},
    bitbucket: {remote: 'git@bitbucket.org:someone/atlas.git', host: {kind: 'bitbucket', host: 'bitbucket.org', path: 'someone/atlas', url: 'https://bitbucket.org/someone/atlas'},
      pr: {number: 7, title: 'Header takes a subtitle', state: 'draft', url: 'https://bitbucket.org/someone/atlas/pull-requests/7', checks: 'passing'}},
  }[codeHost] : null;
  if (hosted) Object.assign(status, {remote: hosted.remote, github: false});
  if (codeHost === 'github') Object.assign(status, {pr: {number: 128, title: 'Header takes a subtitle', state: 'open', url: 'https://github.com/someone/atlas/pull/128', checks: 'failing'}});
  const worktree = `${cwd}/.git/aux-worktrees/c4`;
  if (merge) Object.assign(status, {worktree: true, cwd: worktree, root: worktree, worktrees: 3, dirty: merge === 'uncommitted' ? 2 : 0});
  const plan = {worktree, branch: 'aux/header', base: 'main', main: cwd, checkout: cwd, own: true, ahead: 3, behind: 1, changes: merge === 'uncommitted' ? 2 : 0, locked: false, removeAfter: true,
    blocked: merge === 'blocked' ? {reason: 'dirty', checkout: cwd, count: 2, files: ['src/main.tsx', 'package.json']} : null};
  const merged = (input: Record<string, unknown>) => merge === 'pending' ? new Promise(() => {})
    : merge === 'conflict' ? {status: 'conflict', files: ['src/header.tsx', 'src/styles/header.css']}
    : {status: 'merged', strategy: input.strategy, base: 'main', branch: 'aux/header', removed: input.remove === true, moved: input.remove === true ? cwd : null, undo: 'u1'};
  const changedFiles = [
    {path: 'src/header.tsx', status: 'modified', added: 6, removed: 2},
    {path: 'docs/notes.md', status: 'added', added: 3, removed: 0},
    ...Array.from({length: Math.max(0, changedFileCount - 2)}, (_, index) => ({
      path: `packages/ui/src/components/example-with-a-long-file-name-${index + 3}.tsx`,
      status: 'modified', added: 2, removed: 1,
    })),
  ];
  const answers: Record<string, (input: Record<string, unknown>) => unknown> = {
    status: () => status,
    runOutput: input => (input.id === 'r1' ? {from: Number(input.from), to: DEV_OUTPUT.length, text: DEV_OUTPUT.slice(Number(input.from))} : null),
    changes: () => ({since: 'turn', files: changedFiles}),
    commitPreview: () => ({revision: 'preview-commit', files: changedFiles.map(({path, status}) => ({path, status: status === 'added' ? 'A' : 'M'}))}),
    suggestCommit: () => ({message: 'Add a subtitle to the header'}),
    gitAction: input => {
      if (gitHangs) return new Promise(() => {});
      if (gitFailure) throw new Error(gitFailure);
      return input.action === 'create_pr' || input.action === 'commit_push_pr'
        ? {pushed: true, prDraft: {title: 'Header takes a subtitle', body: '## Summary\n\n- The header takes an optional subtitle.\n\n## Testing\n\n- node --test — passed', branch: status.branch, base: 'main',
          head: COMMIT.hash, repository: 'someone/atlas', login: 'someone', writer: {provider: 'muse', modelId: 'ember', name: 'Ember'}}}
        : {pushed: true};
    },
    compare: () => ({base: 'main', commits: [{hash: '4f2a9c1', subject: 'Header takes a subtitle', author: 'Someone'}], files: [{path: 'src/header.tsx', status: 'modified', added: 6, removed: 2}]}),
    commitDiff: () => ({commit: COMMIT, files: [changedFiles[0]]}),
    searchDiff(input) {
      const text = (input.commit ? AFTER + FOLDED : AFTER).split('\n');
      const query = String(input.query).toLowerCase();
      const matches = text.flatMap((snippet, index) => snippet.toLowerCase().includes(query)
        ? [{path: 'src/header.tsx', line: index + 1, side: 'additions', snippet, digest: sha256(snippet)}] : []);
      return {matches, limited: false};
    },
    fileDiff: input => input.commit
      ? {diff: '@@ -1,3 +1,7 @@\n-export function header() {\n-  return <h1>Atlas</h1>;\n+export function header({subtitle}: {subtitle?: string}) {\n',
        before: BEFORE + FOLDED, after: AFTER + FOLDED, beforeRevision: COMMIT.parent, afterRevision: COMMIT.hash}
      :
      input.path === 'docs/notes.md'
        ? {diff: '@@ -0,0 +1,3 @@\n+# Notes\n+\n+The header now takes a subtitle.\n', before: null, after: '# Notes\n\nThe header now takes a subtitle.\n'}
        : {diff: '@@ -1,5 +1,9 @@\n-export function header() {\n-  return <h1>Atlas</h1>;\n+export function header({subtitle}: {subtitle?: string}) {\n', before: BEFORE, after: AFTER},
    openTargets: () => ({targets: [{id: 'vscode', label: 'VS Code', kind: 'editor'}, {id: 'finder', label: 'Finder', kind: 'finder'}]}),
    files: () => ({files: ['src/header.tsx', 'src/main.tsx', 'docs/notes.md', 'package.json', 'README.md']}),
    file: input => ({text: input.path === 'src/header.tsx' ? AFTER : `# ${String(input.path)}\n`}),
    branches: () => ({branches: ['aux/header', 'main', 'release']}),
    codeHost: () => (hosted ? {host: hosted.host, ready: true, pr: hosted.pr, watching: false} : {host: null, ready: true, pr: null, watching: false}),
    hostIssues: () => ({available: true, issues: [
      {number: 12, title: 'Header wraps on small screens', url: `${hosted?.host.url}/issues/12`, state: 'OPEN', linked: true},
      {number: 9, title: 'Subtitle for the header', url: `${hosted?.host.url}/issues/9`, state: 'OPEN', linked: false},
    ]}),
    mergeWorktreePlan: () => plan,
    mergeWorktreeMessage: () => ({message: 'Add a subtitle to the header\n\nThe header takes an optional subtitle under its title.'}),
    mergeWorktree: merged,
    undoMergeWorktree: () => ({undone: true}),
    worktrees: () => ({worktrees: [
      {path: worktree, branch: 'aux/header', title: 'Fix the build', current: true, removable: false},
      {path: `${cwd}/.git/aux-worktrees/c9`, branch: 'aux/footer-links', title: 'Footer links', removable: true},
      {path: `${cwd}/.git/aux-worktrees/c11`, branch: 'aux/old-nav', title: 'Old nav', merged: true, removable: true},
    ]}),
    terminalSlots: () => ({terminals: [
      ...(shells.has(null) ? [] : [{slot: null, number: 1, cwd, running: false, command: null}]),
      ...[...shells].map(([slot, term]) => ({
              slot, number: term.number, cwd: term.cwd, running: true, command: term.label ? {label: term.label} : null,
      })),
    ]}),
    terminalOpen(input) {
      const slot = requestedSlot(input), joined = shells.get(slot);
      if (joined) return {terminal: joined.id, started: false};
      const id = ++nextId;
      const existing = new Set([...shells.values()].map(term => term.number));
      let number = slot ? 2 : 1;
      while (existing.has(number)) number++;
      const label = slot ? 'vite' : '';
      const screen = slot ? 'Last login: today on ttys002\r\n~/atlas/apps/web $ vite\r\n  VITE v8.3.8 ready\r\n  Local: http://localhost:5173/\r\n' : '~/atlas (aux/header) $ ';
      shells.set(slot, {id, number, cwd: slot ? cwd + '/apps/web' : cwd, label, screen, waiting: new Set()});
      return {terminal: id, started: true};
    },
    terminalRead: async input => {
      const slot = requestedSlot(input), term = shells.get(slot), since = Number(input.since ?? 0);
      if (!term) return {open: false, terminal: null, running: false, exitCode: 0, data: '', offset: 0, reset: since > 0};
      if (since >= term.screen.length) await new Promise<void>(resolve => {
        const ready = () => { term.waiting.delete(ready); resolve(); };
        term.waiting.add(ready);
        setTimeout(ready, Number(input.wait ?? 0));
      });
      if (!shells.has(slot)) return {open: false, terminal: null, running: false, exitCode: 0, data: '', offset: 0, reset: since > 0};
      return {open: true, terminal: term.id, running: true, exitCode: null, data: term.screen.slice(since), offset: term.screen.length,
        command: term.label ? {label: term.label} : null, last: {label: 'ls', exitCode: 0, at: 1}};
    },
    terminalWrite(input) {
      const term = shells.get(requestedSlot(input));
      if (!term) return {ok: false};
      term.screen += String(input.data).replace(/\r/g, '\r\n~/atlas (aux/header) $ ');
      term.waiting.forEach(resolve => resolve());
      return {ok: true};
    },
    terminalClose(input) {
      const slot = requestedSlot(input), term = shells.get(slot);
      shells.delete(slot);
      term?.waiting.forEach(resolve => resolve());
      return {closed: !!term};
    },
  };
  // ── The Files editor and a turn's problems ──
  Object.assign(answers, editorStandIn(answers.file!, answers.files!));
  // ── SSH Projects: begin ── The Project on a host: its repository and an ssh shell there, or why it can't be reached.
  if (ssh) {
    const folder = '/home/dev/atlas', at = {name: 'devbox', path: folder};
    const message = {unreachable: 'ssh: connect to host devbox.local port 22: Operation timed out', auth: 'dev@devbox.local: Permission denied (publickey,password).',
      disconnected: 'client_loop: send disconnect: Broken pipe'}[ssh as string];
    const shell = shells.get(null)!;
    Object.assign(shell, {cwd: folder, screen: 'Last login: Tue Dec  9 09:12:04 2026 from 192.168.1.20\r\ndev@devbox:~/atlas$ '});
    Object.assign(answers, {
      status: () => ssh === 'connected'
        ? {...status, root: folder, cwd: folder, checkpoint: null, scripts: [], runs: [], servers: [], host: {state: ssh, ...at},
          ...hostAgent ? {agent: {...hostAgentStandIn(hostAgent), projectId: 'trainer', host: 'devbox'}} : {}}
        : {repo: false, runs: [], host: {state: ssh, ...at, ...message ? {message} : {}}},
      changes: () => ({since: 'commit', files: changedFiles}),
      openTargets: () => ({targets: []}),
      compare: () => ({base: null, files: [], commits: []}),
      sshChatReconnect: () => new Promise(() => {}),
    });
  }
  // ── SSH Projects: end ──
  return (procedure: string, input: Record<string, unknown>) => (answers[procedure] ? answers[procedure](input) : {ok: true});
}
