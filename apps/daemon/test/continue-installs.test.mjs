// "Continue in Aux" (`/aux`) in the other agent tools (skills/continue-installs.ts), in a made-up home: what each tool gets,
// that the person's own settings and files are kept, and what the helper runs.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {continueStatus, helperPath, installContinue, MARK, removeContinue} = await import(new URL('../src/skills/continue-installs.ts', import.meta.url).href);

const root = mkdtempSync(path.join(tmpdir(), 'aux-continue-'));
after(() => rmSync(root, {recursive: true, force: true}));
let n = 0;
const home = () => {
  const HOME = path.join(root, `home-${++n}`);
  mkdirSync(HOME);
  return {HOME};
};
const read = file => readFileSync(file, 'utf8');
const stateOf = async (env, id) => (await continueStatus(env, null)).find(tool => tool.id === id);

test('Claude Code: the command and a SessionStart hook beside the person’s own; again is unchanged; removing takes only Aux’s', async () => {
  const env = home(), settings = path.join(env.HOME, '.claude', 'settings.json');
  mkdirSync(path.dirname(settings));
  const theirs = {model: 'opus', hooks: {SessionStart: [{matcher: 'startup', hooks: [{type: 'command', command: 'echo hi'}]}], Stop: [{hooks: [{type: 'command', command: 'say done'}]}]}};
  writeFileSync(settings, JSON.stringify(theirs));
  assert.equal((await stateOf(env, 'claude-code')).found, true);
  assert.equal((await stateOf(env, 'claude-code')).state, 'missing');

  assert.deepEqual(await installContinue(env, 'claude-code', null), {id: 'claude-code', name: 'Claude Code', outcome: 'installed', backups: []});
  const command = read(path.join(env.HOME, '.claude', 'commands', 'aux.md'));
  assert.match(command, /^---\ndescription: ".+"\nallowed-tools: "Bash\(\\".+aux-continue\\" \*\)"\n---\n/);
  assert.ok(command.includes(`"${helperPath(env)}" claude "\${CLAUDE_SESSION_ID}"`), command);
  const after1 = JSON.parse(read(settings));
  assert.equal(after1.model, 'opus');
  assert.deepEqual(after1.hooks.Stop, theirs.hooks.Stop);
  assert.deepEqual(after1.hooks.SessionStart, [...theirs.hooks.SessionStart, {hooks: [{type: 'command', command: `"${helperPath(env)}" --hook claude`}]}]);
  assert.ok(statSync(helperPath(env)).mode & 0o100, 'the helper runs');
  assert.equal((await stateOf(env, 'claude-code')).state, 'installed');

  assert.equal((await installContinue(env, 'claude-code', null)).outcome, 'unchanged');
  assert.equal(JSON.parse(read(settings)).hooks.SessionStart.length, 2, 'one entry of Aux’s, however often');

  await removeContinue(env, 'claude-code', null);
  assert.deepEqual(JSON.parse(read(settings)), theirs);
  assert.equal(existsSync(path.join(env.HOME, '.claude', 'commands', 'aux.md')), false);
  assert.equal(existsSync(helperPath(env)), false, 'no tool uses the helper now');
});

test('Cursor: a new hooks.json is version 1 with Aux’s sessionStart; the helper stays while another tool uses it', async () => {
  const env = home();
  await installContinue(env, 'cursor', null);
  await installContinue(env, 'droid', null);
  assert.deepEqual(JSON.parse(read(path.join(env.HOME, '.cursor', 'hooks.json'))), {version: 1, hooks: {sessionStart: [{command: `"${helperPath(env)}" --hook cursor`}]}});
  const droid = path.join(env.HOME, '.factory', 'commands', 'aux.sh');
  assert.equal(read(droid).split('\n')[0], '#!/bin/sh');
  assert.ok(statSync(droid).mode & 0o100);
  await removeContinue(env, 'cursor', null);
  assert.deepEqual(JSON.parse(read(path.join(env.HOME, '.cursor', 'hooks.json'))), {version: 1, hooks: {}});
  assert.ok(existsSync(helperPath(env)), 'Droid still runs it');
});

test('every tool’s /aux names its tool and runs the helper; CODEX_HOME, XDG_CONFIG_HOME and GROK_HOME move them', async () => {
  const env = {...home(), CODEX_HOME: path.join(root, 'codex-home'), XDG_CONFIG_HOME: path.join(root, 'xdg'), GROK_HOME: path.join(root, 'grok-home')};
  for (const id of ['codex', 'opencode', 'grok']) assert.equal((await installContinue(env, id, null)).outcome, 'installed');
  assert.ok(read(path.join(env.CODEX_HOME, 'skills', 'aux', 'SKILL.md')).includes(`"${helperPath(env)}" codex`));
  assert.ok(read(path.join(env.XDG_CONFIG_HOME, 'opencode', 'commands', 'aux.md')).includes(`"${helperPath(env)}" opencode`));
  assert.ok(read(path.join(env.GROK_HOME, 'skills', 'aux', 'SKILL.md')).includes(`"${helperPath(env)}" grok "\${SESSION_ID}"`));
  assert.equal((await stateOf(env, 'grok')).found, true);
});

test('a file of the person’s in the way is saved beside it; settings that aren’t JSON are left alone and the reason shown', async () => {
  const env = home(), command = path.join(env.HOME, '.claude', 'commands', 'aux.md');
  mkdirSync(path.dirname(command), {recursive: true});
  writeFileSync(command, 'my own /aux');
  writeFileSync(path.join(env.HOME, '.claude', 'settings.json'), '{"model": ');
  const failed = await installContinue(env, 'claude-code', null);
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.error, /settings\.json isn’t valid JSON\. Aux left it unchanged$/);
  assert.equal(read(path.join(env.HOME, '.claude', 'settings.json')), '{"model": ');
  assert.equal(read(`${command}.backup`), 'my own /aux');
  assert.match((await stateOf(env, 'claude-code')).error, /isn’t valid JSON/);
  writeFileSync(path.join(env.HOME, '.claude', 'settings.json'), '{}');
  assert.equal((await installContinue(env, 'claude-code', null)).outcome, 'installed');
  assert.equal((await stateOf(env, 'claude-code')).error, undefined, 'a later success clears it');
  assert.ok(read(command).includes(MARK));
});

test('the helper: hooks keep the session id; /aux continues the CLI it runs under, with that CLI’s id', async () => {
  const env = home();
  await installContinue(env, 'codex', null);
  const helper = helperPath(env), bin = path.join(env.HOME, 'bin');
  mkdirSync(bin);
  // A stand-in `aux` that prints what it was asked.
  writeFileSync(path.join(bin, 'aux'), '#!/bin/sh\necho "$@"\n');
  chmodSync(path.join(bin, 'aux'), 0o755);
  const base = {HOME: env.HOME, PATH: `${bin}:/usr/bin:/bin`};

  // The test runner may itself be a child of Codex or Claude. End the fixture's
  // process tree at this runner, preserving real ps output for its children,
  // including the detached and terminal CLI processes below.
  const ps = path.join(bin, 'ps');
  writeFileSync(ps, `#!/bin/sh
if [ "$*" = "-o ppid= -p ${process.pid}" ]; then
  echo 1
else
  exec /bin/ps "$@"
fi
`, {mode: 0o755});

  const envFile = path.join(env.HOME, 'claude-env');
  execFileSync(helper, ['--hook', 'claude'], {input: '{"session_id": "0b7c-11ef", "cwd": "/x", "hook_event_name": "SessionStart"}', env: {...base, CLAUDE_ENV_FILE: envFile}});
  assert.equal(read(envFile), 'export AUX_CLAUDE_SESSION_ID=0b7c-11ef\n');
  assert.equal(execFileSync(helper, ['--hook', 'cursor'], {input: '{\n "conversation_id": "c-42"\n}', env: base, encoding: 'utf8'}), '{"env":{"AUX_CURSOR_CONVERSATION_ID":"c-42"}}\n');

  // Under no agent CLI: the tool named, the id it gave.
  assert.equal(execFileSync(helper, ['claude', 'abc-123'], {env: base, encoding: 'utf8'}).trim(), 'continue claude abc-123');
  // Under a process named codex (bash by that name): Codex's session, whatever the command said. Started in a session of
  // its own, it has no terminal (whatever the test runs in), so nothing quits.
  const codex = path.join(bin, 'codex'), codexEnv = {...base, CODEX_THREAD_ID: 'th-9'};
  symlinkSync('/bin/bash', codex);
  const detached = spawn(codex, ['-c', `"${helper}" claude from-claude; :`], {env: codexEnv, detached: true, stdio: ['ignore', 'pipe', 'inherit']});
  let ran = '';
  detached.stdout.on('data', chunk => { ran += chunk; });
  await new Promise((resolve, reject) => { detached.once('error', reject); detached.once('close', resolve); });
  assert.equal(ran.trim(), 'continue codex th-9');
  // In a terminal (script(1) gives it one) the CLI is asked to quit: --release names that codex.
  const inTerminal = execFileSync('/usr/bin/script', ['-q', '/dev/null', codex, '-c', `echo "codex=$$"; "${helper}" claude from-claude; :`],
    {env: codexEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
  assert.equal(/continue codex th-9 --release (\d+)/.exec(inTerminal)?.[1], /codex=(\d+)/.exec(inTerminal)?.[1], inTerminal);
  // An id that isn't one is not passed on.
  assert.equal(execFileSync(helper, ['claude', '$(rm -rf ~)'], {env: base, encoding: 'utf8'}).trim(), 'continue claude');
});
