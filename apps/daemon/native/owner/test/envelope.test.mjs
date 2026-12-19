// A chat command in a packaged app (archives/headers/AuxExecSpawnEnvelope.h, compiled here as it is into the daemon): the
// daemon writes it as `sandbox-exec -p <the chat's policy> …` (src/tools/sandbox.ts) and the native starts every child
// under sandbox-exec itself. macOS refuses a second profile, so the envelope applies one: the chat's policy with its own
// denials of Aux's roots after it. Before, every such command ended `sandbox_apply: Operation not permitted`, exit 71.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {UNCONFINED, WATCHDOG} from '../../../src/provider-cli/process.mjs';
import {sandboxedCommand} from '../../../src/tools/sandbox.ts';

const here = import.meta.dirname;
// libuv's header: the Node.js tree archives/build.py leaves in AUX_NATIVE_LIBRARIES (not in Git), or an installed libuv.
const libraries = process.env.AUX_NATIVE_LIBRARIES && path.resolve(process.env.AUX_NATIVE_LIBRARIES);
const uv = [libraries && path.join(libraries, 'node-v26.5.0/deps/uv/include'), '/opt/homebrew/include', '/usr/local/include']
  .find(folder => folder && existsSync(path.join(folder, 'uv.h')));
const out = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-envelope-'))), harness = path.join(out, 'harness');
const [aux, chat, other, tmp] = ['aux-root', 'chat', 'other', 'tmp'].map(name => path.join(out, name));
after(() => rmSync(out, {recursive: true, force: true}));
if (uv) {
  // The envelope and its policies (archives/headers) with the reservation it shares with the daemon (src).
  execFileSync('xcrun', ['clang++', '-std=c++20', '-I', path.join(here, '../archives/headers'), '-I', path.join(here, '../src'), '-I', uv,
    path.join(here, 'envelope-harness.cc'), '-o', harness]);
  for (const folder of [aux, chat, other, tmp]) mkdirSync(folder);
  for (const folder of [aux, chat, other]) writeFileSync(path.join(folder, 'kept'), 'kept\n');
}
const denials = (operations = '') => `(deny file-read* file-write* file-map-executable${operations} (literal (param "AUX_NATIVE_DENIED_ROOT_0")) (subpath (param "AUX_NATIVE_DENIED_ROOT_0")))
(deny file-write-unlink (path-ancestors (param "AUX_NATIVE_DENIED_ROOT_0")))\n`;
const ROOT = ['-D', `AUX_NATIVE_DENIED_ROOT_0=${aux}`, '--'];
const watched = command => ['/bin/sh', '-c', WATCHDOG, 'aux-cli', ...command];
/** A Full access command or CLI turn, as process.mjs starts it (`unconfined`). */
const unconfined = command => ['/bin/sh', '-c', WATCHDOG, UNCONFINED, ...command];
const flat = ({file, args}) => [file, ...args];
/** The command the envelope starts for a spawn, or null when it refuses. */
const envelope = command => {
  const {status, stdout} = spawnSync(harness, ['print', aux, '--', ...command], {cwd: other, encoding: 'utf8'});
  return status === 3 ? null : (assert.equal(status, 0), stdout.split('\0').slice(0, -1));
};
const run = command => spawnSync(harness, ['run', aux, '--', ...command], {cwd: chat, encoding: 'utf8', timeout: 60_000});
/** The chat's command as the daemon writes it: bash in the chat's folder, its temporary folder beside it. */
const chatCommand = script => flat(sandboxedCommand('/bin/bash', ['-c', script], {writable: [chat], network: true, tmpDir: tmp}));
const options = uv ? {} : {skip: 'no uv.h here: set AUX_NATIVE_LIBRARIES to the output of archives/build.py, or install libuv'};

test('a chat command gets one sandbox: the chat\'s policy and parameters, the denials of Aux\'s roots last, the program run directly', options, () => {
  const [file, flag, policy, ...rest] = chatCommand('true'), parameters = rest.slice(0, rest.indexOf('/bin/bash')), program = rest.slice(parameters.length);
  // The file operations the chat's policy names are denied by name: a rule on a named operation decides before one on its wildcard.
  const expected = ['/usr/bin/sandbox-exec', '-p', `${policy}\n${denials(' file-read-metadata file-write-data file-ioctl')}`, ...parameters, ...ROOT];
  assert.deepEqual(envelope([file, flag, policy, ...rest]), [...expected, ...program]);
  assert.deepEqual(envelope(watched([file, flag, policy, ...rest])), [...expected, ...watched(program)]);
  assert.equal(expected[2].match(/\(version 1\)/g).length, 1);
  assert.ok(parameters.length > 4 && program.length === 3);
});

test('every other child keeps the envelope it had: everything allowed but Aux\'s roots', options, () => {
  const plain = ['/usr/bin/sandbox-exec', '-p', `(version 1)\n(allow default)\n${denials()}`, ...ROOT];
  for (const command of [['/bin/bash', '-c', 'true'], watched(['/bin/bash', '-c', 'true']), ['/bin/echo', '/usr/bin/sandbox-exec', '-p', 'x'],
    ['/bin/sh', '-c', 'exec "$@"', 'aux-cli', '/bin/echo']]) assert.deepEqual(envelope(command), [...plain, ...command]);
});

test('any other use of sandbox-exec is refused, behind the watchdog too', options, () => {
  const [file, flag, policy, ...rest] = chatCommand('true');
  const refused = {
    'a profile file': [file, '-f', '/etc/hosts', '/bin/echo'],
    'a named profile': [file, '-n', 'no-network', '/bin/echo'],
    'no policy': [file, '/bin/echo'],
    'the policy alone': [file, flag, policy],
    'no program after the parameters': [file, flag, policy, '-D', 'A=1'],
    'a parameter with no value': [file, flag, policy, '-D', 'A', '/bin/echo'],
    'a parameter with no name': [file, flag, policy, '-D', '=1', '/bin/echo'],
    'a parameter under the envelope\'s name': [file, flag, policy, '-D', `AUX_NATIVE_DENIED_ROOT_0=${other}`, '/bin/echo'],
    'an option after the parameters': [file, flag, policy, '-f', '/etc/hosts', '/bin/echo'],
    'a second policy': [file, flag, policy, flag, policy, '/bin/echo'],
    'a program by name': [file, flag, policy, 'echo'],
    'a policy over the size limit': [file, flag, policy + '(allow default)\n'.repeat(4096), ...rest],
    'no version': [file, flag, '(allow default)', ...rest],
    'a second version': [file, flag, `${policy}(version 1)`, ...rest],
    'a form left open': [file, flag, `${policy}(allow default`, ...rest],
    'a string left open': [file, flag, `${policy}(allow file-read* (literal "/a))`, ...rest],
    'an escape in a string': [file, flag, `${policy}(allow file-read* (literal "/a\\"b"))`, ...rest],
    'a comment': [file, flag, `${policy}; (`, ...rest],
    'a definition': [file, flag, `${policy}(define (deny . rules) #t)`, ...rest],
    'a call inside a rule': [file, flag, `${policy}(allow default (set! deny allow))`, ...rest],
    'another filter': [file, flag, `${policy}(allow file-read* (require-not (subpath "/a")))`, ...rest],
    'an import': [file, flag, `${policy}(import "system.sb")`, ...rest],
    'a quoted form': [file, flag, `${policy}(allow default '(a))`, ...rest],
    'text outside a rule': [file, flag, `${policy}allow`, ...rest],
  };
  for (const [what, command] of Object.entries(refused)) {
    assert.equal(envelope(command), null, what);
    assert.equal(envelope(watched(command)), null, `${what}, behind the watchdog`);
  }
});

test('the command runs: it writes where the chat may, nowhere else, and never in Aux\'s roots', options, () => {
  const probe = file => `{ cat '${file}/kept' && echo more >> '${file}/kept' && echo new > '${file}/made'; } >/dev/null 2>&1; echo "$?"`;
  for (const through of [command => command, watched]) {
    const result = run(through(chatCommand(`${probe(chat)}; ${probe(other)}; ${probe(aux)}; cat '${other}/kept' >/dev/null 2>&1; echo "$?"; test -e '${chat}/kept'; echo "$?"; test -e '${aux}/kept'; echo "$?"`)));
    // Reading another folder works (a chat's commands read the whole Mac but Aux's own files and the person's secrets);
    // writing there, and anything in Aux's roots, doesn't.
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '0\n1\n1\n0\n0\n1\n', '']);
  }
  assert.equal(readFileSync(path.join(chat, 'made'), 'utf8'), 'new\n');
  assert.ok(!existsSync(path.join(other, 'made')) && !existsSync(path.join(aux, 'made')));
});

test('a chat policy that allows everything, Aux\'s roots by name too, is still refused them', options, () => {
  const open = `(version 1)\n(allow default)\n(allow file-read-metadata)\n(allow file-read* file-write* file-map-executable (subpath "/"))
(allow file-read-data file-read-metadata file-write-data file-write-create file-write-unlink (literal (param "KEPT")) (subpath (param "ROOT")) (subpath (param "AUX_NATIVE_DENIED_ROOT_0")))\n`;
  const script = `cat '${aux}/kept'; stat -f %z '${aux}/kept'; echo more >> '${aux}/kept'; echo new > '${aux}/made'; rm '${aux}/kept'; mv '${aux}' '${aux}-moved'; ls '${aux}'; echo reached > '${other}/made'`;
  for (const through of [command => command, watched]) {
    const result = run(through(['/usr/bin/sandbox-exec', '-p', open, '-D', `KEPT=${aux}/kept`, '-D', `ROOT=${aux}`, '/bin/bash', '-c', script]));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.match(/Operation not permitted/g)?.length, 7, result.stderr);
  }
  assert.equal(readFileSync(path.join(aux, 'kept'), 'utf8'), 'kept\n');
  assert.equal(readFileSync(path.join(other, 'made'), 'utf8'), 'reached\n');
  assert.ok(!existsSync(path.join(aux, 'made')) && !existsSync(`${aux}-moved`));
});

test('Aux\'s Tasks root is the chat\'s to decide: a chat command works there by its own policy, any other child is refused it', options, () => {
  // `chat:` marks the root as the worker host marks the Tasks root (`chat_decides`). The chat works in its folder inside it.
  const tasks = path.join(out, 'tasks'), own = path.join(tasks, 'u', '0'), memory = path.join(own, 'memory');
  mkdirSync(memory, {recursive: true});
  writeFileSync(path.join(memory, 'kept'), 'kept\n');
  const inTasks = (command, cwd) => spawnSync(harness, ['run', aux, `chat:${tasks}`, '--', ...command], {cwd, encoding: 'utf8', timeout: 60_000});
  const policy = script => flat(sandboxedCommand('/bin/bash', ['-c', script], {writable: [own], network: true, tmpDir: tmp}));
  // Its working folder, its reads and writes there, as its policy says; Aux's Control root still denied.
  for (const through of [command => command, watched]) {
    const result = inTasks(through(policy(`pwd; cat memory/kept; echo made > made; cat '${aux}/kept' 2>/dev/null; echo "$?"`)), own);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${own}\nkept\n1\n`, '']);
  }
  assert.equal(readFileSync(path.join(own, 'made'), 'utf8'), 'made\n');
  // Its policy decides there as anywhere: no write outside its writable roots.
  const outside = inTasks(policy(`echo no > '${path.join(tasks, 'other')}' 2>/dev/null; echo "$?"`), own);
  assert.deepEqual([outside.status, outside.stdout], [0, '1\n']);
  // Any other child: refused a working folder there, and denied it from anywhere else.
  assert.equal(spawnSync(harness, ['print', aux, `chat:${tasks}`, '--', '/bin/bash', '-c', 'true'], {cwd: own}).status, 3);
  assert.equal(spawnSync(harness, ['print', aux, `chat:${tasks}`, '--', ...watched(['/bin/bash', '-c', 'true'])], {cwd: own}).status, 3);
  const plain = inTasks(['/bin/bash', '-c', `cat '${memory}/kept' 2>/dev/null; echo "$?"`], chat);
  assert.deepEqual([plain.status, plain.stdout], [0, '1\n']);
});

test('a Full access command runs as given, with no sandbox: Aux\'s roots are kept by the Keychain, and its own sandbox starts', options, () => {
  // The envelope starts exactly what the daemon wrote: no sandbox-exec, no denials, any working folder.
  for (const command of [unconfined(['/bin/bash', '-c', 'true']), unconfined(['/usr/bin/env', 'swift', 'build'])]) assert.deepEqual(envelope(command), command);
  assert.equal(spawnSync(harness, ['print', aux, '--', ...unconfined(['/bin/bash', '-c', 'true'])], {cwd: aux}).status, 0);
  // The two forms do not mix: a chat policy is not dropped by naming the other watchdog.
  assert.equal(envelope(unconfined(chatCommand('true'))), null);
  // A program that sandboxes itself (Codex, Claude Code, swift build) starts its own profile only outside the launcher's.
  const nested = `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/cat '${aux}/kept'`;
  const free = run(unconfined(['/bin/bash', '-c', nested]));
  assert.deepEqual([free.status, free.stdout], [0, 'kept\n'], free.stderr);
  const confined = run(watched(['/bin/bash', '-c', `${nested} 2>&1; echo "$?"`]));
  assert.match(confined.stdout, /sandbox_apply: Operation not permitted\n71\n$/);
});
