// "Do not ask again for <command> in <Project>": the command is kept as one exact text, matched
// exactly in Auto, in every chat of its Project (or in its chat when it has none), and the older "always" keeps granting
// what it granted.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {exactCommand, shellTokens} = await import(new URL('../../shared/shell-command.ts', import.meta.url).href);
const {exactCommandGranted, exactCommandOf, exactCommandRule, normaliseApprovalAnswer, withApproved} = await import(new URL('../src/agent/approvals.ts', import.meta.url).href);
const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {createPermissions} = await import(new URL('../src/engine/permissions.ts', import.meta.url).href);

test('a command normalizes only what the shell ignores: words, quotes, escapes and operators keep their meaning', () => {
  assert.equal(exactCommand('  git   push\torigin  main  '), 'git push origin main');
  assert.equal(exactCommand('git commit -m "two  spaces"'), 'git commit -m "two  spaces"', 'quoted spacing is the command’s own');
  assert.equal(exactCommand("echo 'a  b'   c\\ \\ d"), "echo 'a  b' c\\ \\ d", 'escaped spaces stay in their word');
  assert.equal(exactCommand('npm test&&git push||echo no'), 'npm test && git push || echo no');
  assert.equal(exactCommand('cat a|grep b ;  ls'), 'cat a | grep b; ls');
  assert.equal(exactCommand('make \\\n  build'), 'make build', 'a line continuation goes');
  assert.equal(exactCommand('npm ci\nnpm test\n'), 'npm ci; npm test', 'a line break between commands is a `;`');
  assert.equal(exactCommand('npm ci &&\n  npm test'), 'npm ci && npm test');
  assert.equal(exactCommand('NODE_ENV=production  npm   run build'), 'NODE_ENV=production npm run build', 'an environment prefix is part of the command');
  assert.equal(exactCommand('ls 2>&1 >out.txt'), 'ls 2>&1 >out.txt', 'redirections stay whole');
  assert.equal(exactCommand('sleep 5 &  echo hi'), 'sleep 5 & echo hi');
  assert.deepEqual(shellTokens('a "b \\" c" d'), ['a', '"b \\" c"', 'd']);
  // What the shell reads with its own spacing is kept as typed.
  for (const verbatim of ['echo $(date   +%s)', 'echo `whoami`', 'cat <<EOF\nx  y\nEOF', 'echo ${HOME}', 'ls # a  comment', 'echo "open'])
    assert.equal(exactCommand(` ${verbatim} `), verbatim);
  assert.notEqual(exactCommand('rm -rf "a b"'), exactCommand('rm -rf a b'), 'quoting changes the command');
});

test('an exact rule matches only that whole command, in its Project or its chat, and never as a prefix', () => {
  const project = exactCommandRule('git  push origin main', 'atlas'), chat = exactCommandRule('npm test');
  assert.deepEqual(project, {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: 'git push origin main'}, project: {$: 'eq', value: 'atlas'}}});
  assert.deepEqual(exactCommandOf(chat), {command: 'npm test', project: null, outside: false});
  assert.equal(exactCommandOf({type: 'tool', tool: 'bash'}), undefined, 'the older "always" for every command is not an exact one');
  assert.ok(exactCommandGranted([project], 'git push   origin main', 'atlas'));
  assert.ok(!exactCommandGranted([project], 'git push origin main', 'other'), 'another Project asks');
  assert.ok(!exactCommandGranted([project], 'git push origin main'), 'a chat in no Project asks');
  assert.ok(!exactCommandGranted([project], 'git push origin main --force', 'atlas'), 'a longer command asks');
  assert.ok(!exactCommandGranted([project], 'git push origin main && rm -rf /', 'atlas'), 'a compound command is its own whole');
  assert.ok(!exactCommandGranted([project], 'git push', 'atlas'));
  assert.ok(exactCommandGranted([chat], 'npm  test', 'atlas'), 'a chat’s own rule holds in that chat');
  const outside = exactCommandRule('swift build', 'atlas', true);
  assert.deepEqual(exactCommandOf(outside), {command: 'swift build', project: 'atlas', outside: true});
  assert.ok(exactCommandGranted([outside], 'swift build', 'atlas', true));
  assert.ok(!exactCommandGranted([outside], 'swift build', 'atlas'), 'outside the sandbox is its own grant');
  assert.ok(!exactCommandGranted([exactCommandRule('swift build', 'atlas')], 'swift build', 'atlas', true), 'and the sandboxed one does not leave it');
  const once = withApproved(undefined, project);
  assert.equal(withApproved(once, exactCommandRule('git push origin  main', 'atlas')), once, 'the same command is kept once');
  // The card's answer: the exact grant is carried, and it is never an "always" for the CLI lane.
  assert.deepEqual(normaliseApprovalAnswer({verdict: 'allow', decision: 'once', grant: 'command'}), {verdict: 'allow', decision: 'once', grant: 'command'});
});

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-exact-command-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0');
mkdirSync(account, {recursive: true});
const places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});
const chatIn = (mode, extra = {}) => ({id: extra.id ?? 'c', cwd: account, permissionMode: mode, permission: permissions.permissionForMode(mode, account, path.join(account, 'sessions/c'), account), ...extra});
const cli = text => ({tool: 'bash', args: {command: text, auxApproval: {source: 'cli', kind: 'command'}}});

test('an exact command\'s grant holds only where the chat works, not in a folder outside it (QA N1)', () => {
  const project = path.join(home, 'edge-lab'), elsewhere = path.join(home, 'aux-mcp-server'), approved = [];
  mkdirSync(path.join(project, 'web'), {recursive: true});
  mkdirSync(elsewhere, {recursive: true});
  const host = {...places, accountRoot: account, saveToolState() {}, savePermission() {},
    accountRules: {approved: () => approved, approve: rule => approved.push(rule), projectName: () => 'edge-lab'}};
  const inProject = extra => chatToolset(chatIn('guard', {projectId: 'edge', cwd: project, ...extra}), host);
  inProject().remember({tool: 'bash', args: {command: 'npm test'}, grant: 'command'});
  const at = cwd => ({tool: 'bash', args: {command: 'npm test', cwd, auxApproval: {source: 'cli', kind: 'command'}}});
  const chat = inProject({id: 'd'});
  assert.equal(chat.permit(at(project)).verdict, 'allow');
  assert.equal(chat.permit(at('web')).verdict, 'allow', 'a folder inside the Project, relative to it');
  assert.equal(chat.permit(cli('npm test')).verdict, 'allow', 'a CLI command naming no folder runs in the chat\'s');
  assert.equal(chat.permit(at(elsewhere)).verdict, 'ask', 'a folder outside the Project asks');
  assert.equal(chat.permit(at('../aux-mcp-server')).verdict, 'ask');
  assert.equal(chat.permit(at(`${project}-copy`)).verdict, 'ask', 'a sibling with the Project\'s name as its prefix asks');
});

test('in Auto a command approved exactly runs in every chat of its Project; the older option still grants the whole tool', () => {
  const approved = [], saved = [];
  const host = {...places, accountRoot: account, saveToolState() {}, savePermission: permission => saved.push(permission),
    accountRules: {approved: () => approved, approve: rule => approved.push(rule), projectName: id => ({atlas: 'Atlas'})[id]}};
  const first = chatToolset(chatIn('guard', {projectId: 'atlas'}), host);
  assert.deepEqual(first.permit(cli('git  push origin main')).exactCommand, {command: 'git push origin main', project: 'Atlas'}, 'the card offers the exact command in its Project');
  assert.equal(chatToolset(chatIn('full-access', {projectId: 'atlas'}), host).permit({tool: 'permissions (Codex)', args: {auxApproval: {source: 'cli', kind: 'tool'}}}).exactCommand, undefined);
  first.remember({tool: 'bash', args: {command: 'git push  origin main'}, grant: 'command'});
  assert.deepEqual(approved, [exactCommandRule('git push origin main', 'atlas')], 'kept for the Project, in the account’s rules');
  assert.equal(saved.length, 0, 'not as a rule of the chat');
  const second = chatToolset(chatIn('guard', {id: 'd', projectId: 'atlas'}), host);
  assert.equal(second.permit(cli('git push origin main')).verdict, 'allow', 'another chat of the Project runs it');
  assert.equal(second.permit(cli('git push origin main --force')).verdict, 'ask', 'anything else still asks');
  assert.equal(chatToolset(chatIn('guard', {id: 'e', projectId: 'other'}), host).permit(cli('git push origin main')).verdict, 'ask', 'another Project asks');
  approved.length = 0;
  assert.equal(second.permit(cli('git push origin main')).verdict, 'ask', 'one removed in Settings asks again at once');

  // No Project: the chat keeps it.
  const alone = chatToolset(chatIn('guard'), host);
  alone.remember({tool: 'bash', args: {command: 'npm   test'}, grant: 'command'});
  assert.deepEqual(saved.at(-1).rules.approved.at(-1), exactCommandRule('npm test'));
  assert.equal(alone.permit(cli('npm test')).verdict, 'allow');
  assert.deepEqual(alone.permit(cli('npm ci')).exactCommand, {command: 'npm ci', project: null}, 'no Project: the card says this chat');
  assert.equal(alone.permit(cli('npm test -- --watch')).verdict, 'ask');

  // The older "always" (no grant) keeps the whole tool for the chat, as it did.
  const broad = chatToolset(chatIn('guard', {id: 'g'}), host);
  broad.remember({tool: 'bash', args: {command: 'npm install'}});
  assert.deepEqual(saved.at(-1).rules.approved.at(-1), {type: 'tool', tool: 'bash'});
});
