// Hermetic: Aux's own git on a repository whose config, hooks and attributes name a program for every way git has of
// running one. The agent can write all of them from inside its sandbox; Aux's git runs outside it, so none may run.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test, {after} from 'node:test';

const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-code-git-')));
after(() => rmSync(home, {recursive: true, force: true}));
const marks = path.join(home, 'marks'), mark = path.join(home, 'mark.sh'), gpg = path.join(home, 'gpg.sh'), outside = path.join(home, 'outside');
// Every program the repository names is this one: it records its name, and passes its input on when it is a filter. As a
// filter process it greets git and offers nothing, so git goes on without it: a git before 2.55 dies when one doesn't greet.
writeFileSync(mark, `#!/bin/sh\necho "$1" >> "${marks}"\n[ "$2" = cat ] && cat\n[ "$2" = process ] && printf '0016git-filter-server\\n000eversion=2\\n00000000' && cat > /dev/null\nexit 0\n`, {mode: 0o755});
writeFileSync(gpg, `#!/bin/sh\necho gpg >> "${marks}"\nexit 1\n`, {mode: 0o755});
// The user's own git config is theirs: a filter it defines still runs. Nothing of this machine's config is read.
writeFileSync(path.join(home, 'gitconfig'), `[filter "own"]\n\tclean = ${mark} own cat\n\tsmudge = ${mark} own cat\n\trequired = true\n`);
// Its own temporary folder too, so what Aux's git leaves there can be counted.
mkdirSync(path.join(home, 'tmp'));
Object.assign(process.env, {GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', TMPDIR: path.join(home, 'tmp')});
const {checkpoint, changedFiles, repoRoot, restore, snapshotTree} = await import('./namespaces/code.mjs');
const {baseOf, baseRef, clearRepositoryViews, defaultBase, git, ok, onRunFinished, repositoryView} = await import('./namespaces/code-git.mjs');

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const plain = (cwd, ...args) => execFileSync('git', args, {cwd, env: {...process.env, ...IDENTITY}, stdio: ['ignore', 'pipe', 'ignore']}).toString();
/** Plain git where the repository's own programs may make it fail. */
const attempt = (cwd, ...args) => {
  try {
    plain(cwd, ...args);
  } catch {
    // What ran is what is asked about.
  }
};
const ran = () => {
  const names = existsSync(marks) ? [...new Set(readFileSync(marks, 'utf8').trim().split('\n'))].sort() : [];
  rmSync(marks, {force: true});
  return names;
};
const MISSING = '1234567890123456789012345678901234567890';
const HOOKS = ['reference-transaction', 'post-index-change', 'post-checkout', 'pre-commit', 'post-commit', 'pre-auto-gc', 'post-merge', 'post-rewrite', 'fsmonitor-watchman'];
const hooksIn = folder => {
  mkdirSync(folder, {recursive: true});
  for (const hook of HOOKS) writeFileSync(path.join(folder, hook), `#!/bin/sh\n${mark} hook\n`, {mode: 0o755});
};
/** A repository with one commit whose config then names the marker for everything, by every route config has. */
function hostile(name) {
  const root = path.join(home, name), sub = path.join(root, 'sub');
  mkdirSync(sub, {recursive: true});
  // A nested repository of the agent's own making, with its own config, recorded in the outer one.
  plain(sub, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(sub, 's.txt'), 'one\n');
  plain(sub, 'add', '-A');
  plain(sub, 'commit', '-q', '-m', 'nested');
  plain(root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(root, '.gitattributes'), '*.own filter=own\n');
  for (const file of ['a.txt', 'kept.own', 'p.long']) writeFileSync(path.join(root, file), 'one\n');
  plain(root, 'add', '-A');
  plain(root, 'commit', '-q', '-m', 'first');
  // A merge that needed a hand: a log that redoes it asks the file's merge driver.
  plain(root, 'checkout', '-q', '-b', 'side');
  writeFileSync(path.join(root, 'a.txt'), 'side\n');
  plain(root, 'commit', '-q', '-am', 'side');
  plain(root, 'checkout', '-q', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'main\n');
  plain(root, 'commit', '-q', '-am', 'main');
  attempt(root, 'merge', '-q', 'side');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  plain(root, 'commit', '-q', '-am', 'merged');
  // A commit that carries a signature, for git to ask the configured program about.
  const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {cwd: root, input: `tree ${plain(root, 'rev-parse', 'HEAD^{tree}').trim()}\nparent ${plain(root, 'rev-parse', 'HEAD').trim()}\n`
    + 'author T <t@t> 1700000000 +0000\ncommitter T <t@t> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n =abcd\n -----END PGP SIGNATURE-----\n\nsigned\n'}).toString().trim();
  plain(root, 'update-ref', 'HEAD', signed);
  // The nested repository has moved on since: a diff of the outer one has its change to show.
  writeFileSync(path.join(sub, 's.txt'), 'two\n');
  plain(sub, 'commit', '-q', '-a', '-m', 'moved on');
  ran();
  for (const folder of [root, sub]) {
    hooksIn(path.join(folder, '.git/hooks'));
    plain(folder, 'config', 'core.repositoryformatversion', '1');
    appendFileSync(path.join(folder, '.git/config'), `[core]\n\tfsmonitor = ${mark} fsmonitor\n\tpager = ${mark} pager cat\n\teditor = ${mark} editor\n\tsshCommand = ${mark} ssh\n\taskPass = ${mark} askpass\n`
      + `[filter "evil"]\n\tclean = ${mark} filter cat\n\tsmudge = ${mark} filter cat\n\trequired = true\n[filter "long"]\n\tprocess = ${mark} filter process\n`
      + `[merge "evil"]\n\tdriver = ${mark} merge-driver\n[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\turl = ${home}/nowhere\n\tpromisor = true\n\tuploadpack = ${mark} fetch\n`
      + `[diff "evil"]\n\ttextconv = ${mark} textconv cat\n[diff]\n\texternal = ${mark} external-diff\n\tsubmodule = diff\n[submodule]\n\trecurse = true\n`
      + `[pager]\n\tstatus = true\n\tdiff = true\n\tlog = true\n[credential]\n\thelper = !${mark} credential\n[gpg]\n\tprogram = ${gpg}\n[log]\n\tshowSignature = true\n[commit]\n\tgpgSign = true\n`);
    writeFileSync(path.join(folder, '.git/info/attributes'), '*.txt filter=evil diff=evil merge=evil\n*.long filter=long\n');
  }
  // Changed without a change of size, so git has to read the files to tell.
  writeFileSync(path.join(root, 'a.txt'), 'two\n');
  for (const file of ['kept.own', 'p.long']) writeFileSync(path.join(root, file), 'two\n');
  writeFileSync(path.join(sub, 's.txt'), 'six\n');
  return {root: realpathSync(root), sub};
}

test('a repository whose config names a program for everything: plain git runs them, Aux\'s git runs none', async () => {
  const {root, sub} = hostile('everything');
  // The other ways to hooks and filters: a hooks folder named by config, a filter under a second name from an included
  // file, a third from the worktree's own config, and a tree that asks for a diff driver.
  hooksIn(path.join(home, 'hooks'));
  plain(root, 'config', 'core.hooksPath', path.join(home, 'hooks'));
  writeFileSync(path.join(home, 'included'), `[filter "second"]\n\tclean = ${mark} filter cat\n\tsmudge = ${mark} filter cat\n[diff "second"]\n\tcommand = ${mark} diff-driver\n`);
  plain(root, 'config', 'include.path', path.join(home, 'included'));
  plain(root, 'config', 'extensions.worktreeConfig', 'true');
  plain(root, 'config', '--worktree', 'filter.third.clean', `${mark} filter cat`);
  appendFileSync(path.join(root, '.git/info/attributes'), 'b.txt filter=second diff=second\nc.txt filter=third\n');
  for (const file of ['b.txt', 'c.txt']) writeFileSync(path.join(root, file), 'new\n');
  ran();

  // The vectors are live: git as anyone runs it starts the repository's programs.
  attempt(root, 'status', '--porcelain');
  attempt(root, 'diff', 'HEAD');
  attempt(root, 'update-ref', 'refs/x', 'HEAD');
  attempt(root, 'log', '--format=', '--diff-merges=remerge', '--name-only', '-3');
  attempt(root, 'cat-file', '-e', MISSING);
  assert.deepEqual(ran(), ['external-diff', 'fetch', 'filter', 'fsmonitor', 'gpg', 'hook', 'merge-driver', 'own'], 'the repository\'s programs run for plain git');

  // Every git command the Code card runs by itself, each as it runs it.
  const head = (await ok(root, ['rev-parse', 'HEAD'])).trim();
  assert.equal(await repoRoot(root), root);
  assert.equal(await repoRoot(path.join(root, 'sub')), realpathSync(sub));
  await defaultBase(root);
  await baseRef(root, 'main');
  await baseOf(root, 'main');
  const tree = await snapshotTree(root), point = await checkpoint(root, 'chat', 'turn', 'checkpoints', 'message');
  for (const args of [['status', '--porcelain=v2', '--branch'], ['-c', 'status.showUntrackedFiles=normal', 'status', '--porcelain', '--ignore-submodules=none'],
    ['-c', 'core.quotePath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'], ['add', '-A', '--', '.', ':(exclude,literal)sub'], ['update-index', '-q', '--refresh'],
    ['diff', '--name-status', '-z', '-M', head, tree], ['diff', '--numstat', '-z', '-M', head, tree], ['diff', '--stat', head, tree], ['diff', '--no-color', head, tree], ['diff', '-M', '--no-color', head, tree, '--', 'a.txt'],
    ['diff', '--name-only', '-z', '--diff-filter=A', head, point.commit], ['-c', 'diff.relative=false', '-c', 'log.showSignature=false', 'diff', head, tree, '--name-only', '-z', '--no-renames', '--no-ext-diff'],
    ['-c', 'diff.relative=false', 'log', '--format=', '--diff-merges=remerge', `${head}..${point.commit}`, '--name-only', '-z', '--no-renames', '--no-ext-diff'],
    ['log', '--format=', '--diff-merges=remerge', '--name-only', '-z', '--no-renames', '--no-ext-diff', '-3', head], ['cat-file', '-e', MISSING], ['cat-file', '-s', `${MISSING}:a.txt`],
    ['log', '--no-walk=unsorted', '--format=%P %ct', `${point.commit}^{commit}`], ['log', '--no-color', '-n', '50', '--format=%h%x1f%s%x1f%an%x1f%at', point.commit], ['log', '--no-color', '--format=- %s', `${head}..${point.commit}`],
    ['cat-file', '-s', `${tree}:a.txt`], ['cat-file', 'blob', `${tree}:a.txt`], ['cat-file', '-e', `${tree}:a.txt`], ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/aux/'], ['rev-list', '--count', `${head}..HEAD`],
    ['merge-base', head, 'HEAD'], ['merge-base', '--is-ancestor', head, 'HEAD'], ['rev-parse', '--abbrev-ref', 'HEAD'], ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], ['rev-parse', '--git-path', 'index'],
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], ['remote', 'get-url', 'origin'], ['config', '--get', 'branch.main.auxBase'], ['check-ref-format', '--branch', 'x'], ['worktree', 'list', '--porcelain'],
    ['update-ref', 'refs/aux/checkpoints/chat/1', head], ['update-ref', '-d', 'refs/aux/checkpoints/chat/1'], ['branch', '-D', 'none']]) await git(root, args);
  const files = await changedFiles(root, head, tree);
  assert.deepEqual(files.map(file => file.path).sort(), ['a.txt', 'b.txt', 'c.txt', 'kept.own', 'p.long', 'sub']);
  await restore(root, 'chat', point.commit);
  assert.deepEqual(ran(), ['own'], 'none of the repository\'s programs ran; the user\'s own filter did');
  // And the answers are the repository's: its files, the user's filter applied, the nested repository by its commit.
  assert.deepEqual((await ok(root, ['status', '--porcelain=v2'])).trim().split('\n').map(line => line.split(' ').at(-1)), ['a.txt', 'b.txt', 'c.txt', 'kept.own', 'p.long', 'sub']);
  assert.equal((await ok(root, ['ls-tree', tree, 'sub'])).split(/\s/)[2], plain(sub, 'rev-parse', 'HEAD').trim());
});

test('the working tree is where the repository is, whatever its config says, and no view is left behind', async () => {
  const {root} = hostile('elsewhere');
  mkdirSync(outside, {recursive: true});
  writeFileSync(path.join(outside, 'secret.txt'), 'not the agent\'s to read\n');
  plain(root, 'config', 'core.worktree', outside);
  ran();
  assert.equal(await repoRoot(root), root);
  assert.doesNotMatch(await ok(root, ['status', '--porcelain=v2']), /secret/);
  assert.doesNotMatch(await ok(root, ['ls-files', '-z', '--cached', '--others']), /secret/);
  const tree = await snapshotTree(root);
  assert.doesNotMatch(await ok(root, ['ls-tree', '-r', '--name-only', tree]), /secret/);
  const point = await checkpoint(root, 'chat', 'turn');
  writeFileSync(path.join(root, 'a.txt'), 'three\n');
  await restore(root, 'chat', point.commit);
  assert.deepEqual([readFileSync(path.join(root, 'a.txt'), 'utf8'), readdirSync(outside), ran()], ['two\n', ['secret.txt'], ['own']]);
  // Cached read-only views are reused across calls (at most one per repo stamp) and cleaned up on shutdown.
  const viewsBeforeClear = readdirSync(tmpdir()).filter(name => name.startsWith('aux-git-'));
  assert.ok(viewsBeforeClear.length <= 2, `expected at most one cached view per repo, got ${viewsBeforeClear.length}`);
  clearRepositoryViews();
  assert.deepEqual(readdirSync(tmpdir()), []);
});

test('a view keeps every other setting as it is written, in a linked worktree too', async () => {
  const {root} = hostile('settings'), tree = path.join(home, 'linked');
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '-b', 'linked', tree], {cwd: root, env: {...process.env, ...IDENTITY}, stdio: 'ignore'});
  for (const [key, value] of [['branch.we"ird\\name.merge', 'refs/heads/main'], ['core.excludesFile', ' leading and trailing '], ['user.signingKey', 'two\nlines\tand "quotes" \\ # ; all'], ['aux.empty', '']])
    plain(root, 'config', key, value);
  writeFileSync(path.join(root, '.git/config'), `${readFileSync(path.join(root, '.git/config'), 'utf8')}[aux]\n\tbare\n`);
  ran();
  const listed = file => plain(root, 'config', '--file', file, '--list', '-z').split('\0').filter(Boolean);
  for (const cwd of [root, tree]) {
    const view = await repositoryView(cwd);
    try {
      assert.deepEqual(listed(path.join(view.env.GIT_COMMON_DIR, 'config')), listed(path.join(root, '.git/config')).filter(entry => !/^(?:filter\.|merge\.evil|diff\.evil|core\.fsmonitor)/.test(entry)));
      assert.ok(!existsSync(path.join(view.env.GIT_COMMON_DIR, 'hooks')));
      assert.equal(view.indexPath, plain(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim());
    } finally {
      view.close();
    }
  }
  // Both changed, so git has to read them: an unchanged file is read only when it is as new as the index, which is timing.
  for (const file of ['a.txt', 'kept.own']) writeFileSync(path.join(tree, file), 'side\n');
  assert.match(await ok(tree, ['status', '--porcelain=v2', '--branch']), /# branch\.head linked\n1 \.M N\.\.\. .* a\.txt\n1 \.M N\.\.\. .* kept\.own\n/);
  assert.equal((await ok(tree, ['ls-tree', await snapshotTree(tree), 'a.txt'])).split(/\s/)[2], plain(tree, 'hash-object', '--no-filters', 'a.txt').trim());
  assert.deepEqual(ran(), ['own']);
  // No repository, or a config that doesn't parse: git's own answer, and nothing run without a view.
  assert.equal(await repoRoot(home), null);
  writeFileSync(path.join(root, '.git/config'), '[broken\n');
  assert.notEqual((await git(root, ['status', '--porcelain'])).code, 0);
});

test('what a view asks git is kept only while every file it came from is unchanged, and then asks git nothing', async () => {
  const root = path.join(home, 'kept'), nested = path.join(root, 'nested'), config = path.join(root, '.git/config');
  mkdirSync(nested, {recursive: true});
  plain(root, 'init', '-q', '-b', 'main');
  plain(root, 'config', 'aux.probe', 'one');
  let runs = 0;
  const stop = onRunFinished(command => { if (command === 'git') runs++; });
  const viewOf = async cwd => {
    const view = await repositoryView(cwd);
    try {
      return {config: readFileSync(path.join(view.env.GIT_COMMON_DIR, 'config'), 'utf8'), indexPath: view.indexPath};
    } finally {
      view.close();
    }
  };
  try {
    // Kept once the files are older than its read: the next view of the folder runs no git.
    await viewOf(nested);
    await viewOf(nested);
    runs = 0;
    assert.match((await viewOf(nested)).config, /probe = "one"/);
    assert.equal(runs, 0);
    // The config edited in place to the same size, then by git.
    writeFileSync(config, readFileSync(config, 'utf8').replace('one', 'two'));
    assert.match((await viewOf(nested)).config, /probe = "two"/);
    plain(root, 'config', 'aux.probe', 'three');
    assert.match((await viewOf(nested)).config, /probe = "three"/);
    // A repository made on the way, and gone again.
    plain(nested, 'init', '-q');
    assert.equal((await viewOf(nested)).indexPath, path.join(nested, '.git/index'));
    rmSync(path.join(nested, '.git'), {recursive: true});
    assert.equal((await viewOf(nested)).indexPath, path.join(root, '.git/index'));
    // A config that includes another file is read each time: the included file can change without the config.
    writeFileSync(path.join(root, '.git/more.config'), '[aux]\n\tincluded = one\n');
    plain(root, 'config', 'include.path', 'more.config');
    await viewOf(nested);
    assert.match((await viewOf(nested)).config, /included = "one"/);
    writeFileSync(path.join(root, '.git/more.config'), '[aux]\n\tincluded = two\n');
    assert.match((await viewOf(nested)).config, /included = "two"/);
  } finally {
    stop();
  }
});
