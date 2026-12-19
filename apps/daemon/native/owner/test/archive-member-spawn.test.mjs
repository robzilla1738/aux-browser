// A spawn as the daemon links it: the envelope's Prepare compiled into libnode_base.a's process_wrap.o (the consumer,
// built by archives/build.py from its node-members/), given roots in the layout the daemon's own side writes (the
// producer, from src/). If the two disagree on a shared structure, process_wrap.o reads every root at the wrong offset
// and refuses every spawn (EPERM). Runs where AUX_NATIVE_LIBRARIES names that build's output.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {UNCONFINED, WATCHDOG} from '../../../src/provider-cli/process.mjs';
import {sandboxedCommand} from '../../../src/tools/sandbox.ts';

const here = import.meta.dirname;
const libraries = process.env.AUX_NATIVE_LIBRARIES && path.resolve(process.env.AUX_NATIVE_LIBRARIES);
const archive = libraries && path.join(libraries, 'archives/libnode_base.a');
const members = libraries && path.join(libraries, 'node-members');
const uv = libraries && path.join(libraries, 'node-v26.5.0/deps/uv/include');
const options = !libraries ? {skip: 'set AUX_NATIVE_LIBRARIES to the output of archives/build.py'}
  : [archive, members, path.join(uv, 'uv.h')].every(existsSync) ? {} : {skip: 'AUX_NATIVE_LIBRARIES is not an archives/build.py output'};
const out = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-member-spawn-'))), harness = path.join(out, 'harness');
after(() => rmSync(out, {recursive: true, force: true}));
const [control, tasks] = [path.join(out, 'Control'), path.join(out, 'Tasks')], own = path.join(tasks, 'u', '0');

if (!options.skip) {
  execFileSync('ar', ['x', archive, 'process_wrap.o'], {cwd: out});
  execFileSync('xcrun', ['clang++', '-std=c++20', '-DAUX_MEMBER_PREPARE', '-I', members, '-I', uv, '-c', path.join(here, 'envelope-harness.cc'), '-o', path.join(out, 'harness.o')]);
  // The member first: its Prepare is the only one (the harness calls it by name and compiles none of its own).
  execFileSync('xcrun', ['clang++', path.join(out, 'process_wrap.o'), path.join(out, 'harness.o'), '-o', harness, '-Wl,-dead_strip', '-Wl,-undefined,dynamic_lookup', `-Wl,-map,${path.join(out, 'map.txt')}`], {stdio: 'ignore'});
  mkdirSync(own, {recursive: true});
  mkdirSync(control);
  writeFileSync(path.join(control, 'key'), 'secret\n');
}
const run = (command, cwd) => spawnSync(harness, ['run', control, `chat:${tasks}`, '--', ...command], {cwd, encoding: 'utf8', timeout: 60_000});

test('the linked process_wrap.o spawns: a chat command in the Tasks root, a plain one in /tmp; Control stays closed', options, () => {
  assert.match(readFileSync(path.join(out, 'map.txt'), 'utf8'), /\[ {2}1\] __ZN20AuxExecSpawnEnvelope7Prepare/, "the member's Prepare is the one linked");
  const {file, args} = sandboxedCommand('/bin/bash', ['-c', `pwd; echo made > made; cat made; cat '${control}/key' 2>/dev/null || echo closed`], {writable: [own], network: true, tmpDir: own});
  const chat = run([file, ...args], own);
  assert.deepEqual([chat.status, chat.stdout], [0, `${own}\nmade\nclosed\n`], chat.stderr);
  const tmp = realpathSync('/tmp'), plain = run(['/bin/sh', '-c', `pwd; cat '${control}/key' 2>/dev/null || echo closed`], tmp);
  assert.deepEqual([plain.status, plain.stdout], [0, `${tmp}\nclosed\n`], plain.stderr);
  // Any child but a chat command is still refused a working folder in Tasks (status 3: the envelope refused).
  assert.equal(run(['/bin/sh', '-c', 'true'], own).status, 3);
});

test('the linked process_wrap.o starts a Full access command as given: no profile, so its own sandbox starts', options, () => {
  const nested = `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/cat '${control}/key'`;
  const free = run(['/bin/sh', '-c', WATCHDOG, UNCONFINED, '/bin/bash', '-c', nested], own);
  assert.deepEqual([free.status, free.stdout], [0, 'secret\n'], free.stderr);
});
