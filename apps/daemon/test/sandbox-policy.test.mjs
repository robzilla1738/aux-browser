// The text of a chat's sandbox policy (src/tools/sandbox.ts), held to two things it cannot break without a packaged
// coding chat breaking:
// - the grammar the native launcher accepts before it applies the text as the one sandbox (native/owner/node-members/
//   AuxExecSpawnEnvelope.h `ChatPolicyAllowed`; a policy it refuses fails the spawn closed). `accepted` below is that
//   check, rule for rule; native/owner/test/envelope.test.mjs runs the native one where libuv's header is present.
// - a denial names every file operation the policy allows by name, since a rule on a named operation decides before a
//   later rule on its wildcard: a denied path is not read, written, stat'ed or listed.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {dedupeRoots, sandboxProfile, sandboxedCommand} = await import(new URL('../src/tools/sandbox.ts', import.meta.url).href);
const {createPermissions, gitFoldersOf} = await import(new URL('../src/engine/permissions.ts', import.meta.url).href);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-sandbox-policy-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0'), project = path.join(home, 'project'), skills = path.join(account, 'skills'), granted = path.join(skills, 'user/trip'), tmpDir = path.join(home, 'tmp');
for (const folder of [granted, project, tmpDir, path.join(home, 'control')]) mkdirSync(folder, {recursive: true});
const permissions = createPermissions({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), userHome: home});

const FILTERS = ['subpath', 'literal', 'regex', 'param', 'target', 'global-name'];
const isWord = char => /[a-z0-9*-]/.test(char);
/** AuxExecSpawnEnvelope.h `ChatPolicyAllowed`: `(version 1)` once and first, then `allow` and `deny` forms whose members
 * are operation names and the six filters over strings, regex strings, names and each other, three forms deep at most. No
 * comment, quote, escape, definition or other call. */
function accepted(text) {
  let depth = 0, rules = 0, head = false, version = false;
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === ' ' || char === '\n') { i++; continue; }
    if (char === '(') {
      if (head || depth === 3 || (depth === 1 && rules === 0)) return false;
      depth++; head = true; i++; continue;
    }
    if (char === ')') {
      if (head || depth === 0 || (depth === 1 && rules === 0 && !version)) return false;
      if (--depth === 0) rules++;
      i++; continue;
    }
    if (char === '"' || (char === '#' && text[i + 1] === '"')) {
      if (head || depth < 2) return false;
      for (i += char === '#' ? 2 : 1; i < text.length && text[i] !== '"'; i++) if (text[i] < ' ' || text[i] > '~' || text[i] === '\\') return false;
      if (i === text.length) return false;
      i++; continue;
    }
    let end = i;
    while (end < text.length && isWord(text[end])) end++;
    if (end === i || depth === 0 || (end < text.length && !' \n()'.includes(text[end]))) return false;
    const word = text.slice(i, end);
    if (head) {
      if (!(depth === 1 ? (rules === 0 ? word === 'version' : word === 'allow' || word === 'deny') : FILTERS.includes(word))) return false;
      head = false;
    } else if (rules === 0) {
      if (version || word !== '1') return false;
      version = true;
    }
    i = end;
  }
  return depth === 0 && rules > 0;
}

/** The policy a chat's command gets (engine/toolset.ts `prepare`), from the permission its mode resolves to. */
const policyOf = (mode, cwd, extra = {}) => {
  const permission = permissions.resolvePermission({accountRoot: account, permissionMode: mode, sessionPermission: permissions.permissionForMode(mode, cwd, path.join(account, 'sessions/c'), account)});
  return {writable: [...permission.files.writableRoots, ...extra.writable ?? []], readable: permission.files.readableRoots, denied: permission.deniedPaths, guarded: permission.guardedPaths, network: true, tmpDir};
};
const MODES = {
  'Read only': policyOf('read-only', account),
  'Auto in the account\'s folder (the skills folder guarded)': policyOf('guard', account),
  'Auto with a skill\'s folder granted': policyOf('guard', account, {writable: [granted]}),
  'Auto in a Project': policyOf('guard', project),
  'nothing guarded (Full access\'s permission; its commands have no sandbox)': policyOf('full-access', account),
  'no network, nothing denied': {writable: [project], tmpDir},
};

test('the check is the native one: what the launcher refuses, it refuses', () => {
  const {profile} = sandboxProfile(MODES['Read only']);
  for (const [why, text] of Object.entries({
    'no version': '(allow default)', 'a second version': `${profile}(version 1)`, 'a form left open': `${profile}(allow default`, 'a string left open': `${profile}(allow file-read* (literal "/a))`,
    'an escape in a string': `${profile}(allow file-read* (literal "/a\\"b"))`, 'a comment': `${profile}; (`, 'a definition': `${profile}(define (deny . rules) #t)`,
    'a call inside a rule': `${profile}(allow default (set! deny allow))`, 'another filter': `${profile}(allow file-read* (require-not (subpath "/a")))`,
    'path-ancestors, the launcher\'s own': `${profile}(deny file-write-unlink (path-ancestors (param "A")))`, 'a filter four forms deep': `${profile}(allow file-read* (subpath (param (literal "A"))))`,
  })) assert.equal(accepted(text), false, why);
});

test('every mode\'s policy is inside the grammar the native launcher accepts, and every denial names the operations the policy allows by name', () => {
  assert.deepEqual([MODES['Auto in the account\'s folder (the skills folder guarded)'].guarded, MODES['nothing guarded (Full access\'s permission; its commands have no sandbox)'].guarded, MODES['Read only'].denied.length > 0], [[skills], [], true]);
  for (const [mode, policy] of Object.entries(MODES)) {
    const {profile, params} = sandboxProfile(policy);
    assert.ok(accepted(profile), `${mode}: the launcher would refuse this policy, and every command of the chat with it`);
    assert.ok(profile.length < 65536 && Object.entries(params).every(([key, value]) => /^[A-Z0-9_]+$/.test(key) && `${key}=${value}`.length < 1024), `${mode}: over the launcher's size limits`);
    // Each file operation an allow names, other than the two wildcards, is in every denial of a path.
    const rules = profile.split('\n').filter(line => line.startsWith('('));
    const named = [...new Set(rules.filter(rule => rule.startsWith('(allow ')).flatMap(rule => rule.match(/(?<=[( ])file-[a-z-]+(?=[ )])/g) ?? []))];
    assert.deepEqual(named.sort(), ['file-ioctl', 'file-map-executable', 'file-read-metadata', 'file-write-data']);
    const denials = rules.filter(rule => rule.includes('(param "DENY_'));
    assert.equal(denials.length, dedupeRoots(policy.denied ?? []).length, mode);
    for (const rule of denials) for (const operation of ['file-read*', 'file-write*', ...named]) assert.ok(rule.startsWith('(deny ') && rule.includes(` ${operation} `), `${mode}: ${operation} is not denied in ${rule}`);
    for (const rule of rules.filter(rule => rule.includes('(param "GUARD_'))) assert.match(rule, /^\(deny file-write\* file-write-data \(subpath /, mode);
  }
});

test('a denied path under a writable root gives nothing away: no read, no listing, no stat, no write', () => {
  const secret = path.join(project, 'secret');
  mkdirSync(secret, {recursive: true});
  writeFileSync(path.join(secret, 'token'), 'secret');
  const run = script => {
    const {file, args} = sandboxedCommand('/bin/sh', ['-c', script], {writable: [project], denied: [secret], tmpDir});
    return spawnSync(file, args, {cwd: project, encoding: 'utf8'}).status;
  };
  assert.deepEqual([run('echo ok > made'), run('cat secret/token'), run('ls secret'), run('stat secret/token'), run('stat secret'), run('test -e secret/token'), run('echo x > secret/new')], [0, 1, 1, 1, 1, 1, 1]);
});

test('Auto reads the whole Mac but the person\'s secrets, and writes the toolchains\' caches (un-nerf, 2026-11-27)', () => {
  const secretFolder = path.join(home, 'dot-ssh'), elsewhere = path.join(home, 'elsewhere'), cache = path.join(home, 'npm-cache');
  for (const folder of [secretFolder, elsewhere, cache]) mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(secretFolder, 'id_ed25519'), 'private');
  writeFileSync(path.join(elsewhere, 'notes.txt'), 'readable');
  const policy = {...policyOf('guard', project), secrets: [secretFolder], caches: [cache]};
  const {profile} = sandboxProfile(policy);
  assert.ok(accepted(profile), 'the launcher accepts it');
  const run = script => {
    const {file, args} = sandboxedCommand('/bin/sh', ['-c', script], policy);
    return spawnSync(file, args, {cwd: project, encoding: 'utf8'}).status;
  };
  assert.deepEqual([run(`cat ${elsewhere}/notes.txt`), run(`cat ${secretFolder}/id_ed25519`), run(`echo x > ${cache}/made`), run(`echo x > ${elsewhere}/new`), run('echo ok > in-project')],
    [0, 1, 0, 1, 0]);
  // A root the person granted inside a secret, or one that covers it (a chat working in the home folder), keeps it open.
  for (const extra of [[secretFolder], [home]]) {
    const {file, args} = sandboxedCommand('/bin/sh', ['-c', `cat ${secretFolder}/id_ed25519`], {...policy, readable: [...policy.readable, ...extra]});
    assert.equal(spawnSync(file, args, {cwd: project, encoding: 'utf8'}).status, 0, `open under ${extra}`);
  }
  // Without the whole-Mac read (a caller that asks for its roots alone) nothing outside them is read.
  const narrow = sandboxedCommand('/bin/sh', ['-c', `cat ${elsewhere}/notes.txt`], {...policy, wholeMac: false});
  assert.equal(spawnSync(narrow.file, narrow.args, {cwd: project, encoding: 'utf8'}).status, 1);
});

test('a command the sandbox refused runs again outside it on the person\'s yes, and only then (un-nerf, 2026-11-27)', async () => {
  const {createBashTool, commandProgram, sandboxRefused, sandboxRefusal} = await import(new URL('../src/tools/shell.ts', import.meta.url).href);
  const secretFolder = path.join(home, 'dot-ssh-2');
  mkdirSync(secretFolder, {recursive: true});
  writeFileSync(path.join(secretFolder, 'config'), 'Host mac');
  const policy = {...policyOf('guard', project), secrets: [secretFolder], caches: []}, asked = [];
  const prepare = (command, options) => options?.outside ? {...command, env: process.env} : {...sandboxedCommand(command.file, command.args, policy), env: process.env};
  const bash = (answer) => createBashTool({shell: {cwd: project}, prepare, escalate: async request => (asked.push(request), answer)});
  const command = `cat ${secretFolder}/config`;
  const refused = await bash(false).execute('c', {title: 'read', command});
  assert.ok(refused.isError && /Operation not permitted/.test(refused.content[0].text), 'the sandbox closed it');
  assert.deepEqual(asked.map(request => [request.command, request.program, request.refusal]), [[command, 'cat', `cat: ${secretFolder}/config: Operation not permitted`]]);
  const allowed = await bash(true).execute('c', {title: 'read', command});
  assert.deepEqual([allowed.isError, allowed.content[0].text, allowed.details.outsideSandbox], [undefined, 'Host mac', true]);
  // An ordinary failure is not offered a run outside.
  asked.length = 0;
  await bash(true).execute('c', {title: 'fail', command: 'exit 3'});
  assert.deepEqual(asked, []);
  assert.deepEqual([commandProgram('FOO=1 /usr/bin/git push origin main'), commandProgram('xcrun simctl list'), sandboxRefused('cat: x: Operation not permitted'), sandboxRefused('no such file')], ['git', 'xcrun', true, false]);
  assert.equal(sandboxRefusal('[stderr]\ntouch: /Users/a/Desktop/x.txt: Operation not permitted\n\n[exit code 1]'), 'touch: /Users/a/Desktop/x.txt: Operation not permitted', 'the refusal, never the exit-code line under it');
});

test('one program runs as bash runs a command: a helper the sandbox closed (Apple Events, Shortcuts) is offered the same run outside it (mac_script, 2026-12-02)', {skip: process.platform !== 'darwin'}, async () => {
  const {runProgram, sandboxRefused} = await import(new URL('../src/tools/shell.ts', import.meta.url).href);
  const policy = {...policyOf('guard', project), caches: []}, asked = [];
  const prepare = (command, options) => options?.outside ? {...command, env: process.env} : {...sandboxedCommand(command.file, command.args, policy), env: process.env};
  const run = answer => runProgram({prepare, escalate: async request => (asked.push(request), answer)}, {file: '/usr/bin/shortcuts', args: ['list'], cwd: project, toolCallId: 'c'});
  const refused = await run(false);
  assert.ok(refused.exitCode !== 0, `the sandbox closed the Shortcuts helper: ${refused.stderr}`);
  assert.deepEqual(asked.map(request => [request.command, request.program]), [['/usr/bin/shortcuts list', 'shortcuts']]);
  const allowed = await run(true);
  assert.deepEqual([allowed.exitCode, allowed.outside], [0, true]);
  assert.equal(sandboxRefused('Error: Couldn’t communicate with a helper application.'), false,
    'an unrelated shell process reporting an unavailable helper must not raise a new approval');
  asked.length = 0;
  const plain = await runProgram({prepare, escalate: async request => (asked.push(request), true)}, {file: '/usr/bin/osascript', args: ['-e', 'error "no" number 7'], cwd: project, toolCallId: 'd'});
  assert.deepEqual([plain.exitCode, asked.length, plain.outside], [1, 0, false]);
});

test('a chat in a New branch worktree commits in the sandbox: its checkout brings the git folders it keeps in the repository (swarm, 2026-12-10)', () => {
  const repo = path.join(home, 'repo'), worktree = path.join(repo, '.git', 'aux-worktrees', 'w1');
  mkdirSync(repo, {recursive: true});
  const git = (cwd, ...args) => spawnSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {encoding: 'utf8'});
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  assert.equal(git(repo, 'worktree', 'add', '-q', '-b', 'aux/w1', worktree).status, 0);
  const effective = mode => permissions.resolvePermission({accountRoot: account, permissionMode: mode, sessionPermission: permissions.permissionForMode(mode, worktree, path.join(account, 'sessions/w1'), account)});
  const auto = effective('guard');
  for (const folder of [path.join(repo, '.git'), path.join(repo, '.git', 'worktrees', 'w1')]) assert.ok(auto.files.writableRoots.includes(folder), `${folder} is writable`);
  assert.equal(effective('read-only').files.writableRoots.some(root => root.startsWith(repo)), false, 'Read only writes nothing of it');
  const {file, args} = sandboxedCommand('/bin/sh', ['-c', 'echo b > b.txt && /usr/bin/git -c user.name=t -c user.email=t@t add b.txt && /usr/bin/git -c user.name=t -c user.email=t@t commit -qm b'],
    {writable: auto.files.writableRoots, readable: auto.files.readableRoots, denied: auto.deniedPaths, tmpDir});
  const done = spawnSync(file, args, {cwd: worktree, encoding: 'utf8'});
  assert.equal(done.status, 0, done.stderr);
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'aux/w1').stdout.trim(), 'b');
  // A plain checkout keeps its git folder inside itself, and a folder outside a repository has none: nothing more is added.
  assert.deepEqual([gitFoldersOf(repo), gitFoldersOf(project)], [[], []]);
});
