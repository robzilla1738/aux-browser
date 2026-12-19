import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {createBackgroundProcesses} = await import(new URL('../src/tools/processes.ts', import.meta.url).href);
const {createAutomations} = await import(new URL('../src/engine/automations.ts', import.meta.url).href);
const home = mkdtempSync(path.join(os.tmpdir(), 'aux-shell-'));
after(() => rmSync(home, {recursive: true, force: true}));

const automations = createAutomations({read: () => undefined, save() {}, deliver: async () => {}});
const host = (chatId = 'c', prepared = []) => ({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState() {},
  background: createBackgroundProcesses({taskDir: path.join(home, chatId), deliver: async () => {}}), automations: automations.tools(0, chatId),
  workflows: {start: async () => '', settle: async () => ({}), answered: async () => true, stop: async () => {}, notify: async () => {}, track: () => true, remember() {}, structured: () => undefined},
  coder: {start: async () => ({})},
  // The launcher is the product's: here it records what each command would start, and starts nothing.
  launcher: (file, args, {unconfined = false} = {}) => {
    prepared.push(Object.assign([file, ...args], {unconfined}));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}, pid: 1};
  }});

test('an ordinary chat, a sub-agent and a routine run have the shell; start_coder is for a chat of the person\'s own that may change things', () => {
  const chats = {
    ordinary: {id: 'o', cwd: home, permissionMode: 'guard'},
    subagent: {id: 's', cwd: home, parentId: 'o', permissionMode: 'full-access', trigger: {type: 'subagent'}},
    routine: {id: 'r', cwd: home, routineId: 'rt-1', permissionMode: 'full-access', trigger: {type: 'routine'}},
    readOnly: {id: 'ro', cwd: home, permissionMode: 'read-only'},
  };
  const names = Object.fromEntries(Object.entries(chats).map(([kind, chat]) => [kind, chatToolset(chat, host(chat.id)).names]));
  for (const [kind, list] of Object.entries(names)) assert.ok(list.includes('bash') && list.includes('bash_interact'), kind);
  assert.deepEqual(Object.entries(names).filter(([, list]) => list.includes('start_coder')).map(([kind]) => kind), ['ordinary']);
  assert.ok(chatToolset({id: 'k', cwd: home, harnessId: 'coder', permissionMode: 'full-access'}, host('k')).names.includes('bash'), 'a coding chat has its shell');
  assert.ok(!names.ordinary.includes('request_action_confirmation') && !chatToolset({...chats.ordinary, runtimeConfig: {finalConfirm: true}}, host('o')).names.includes('request_action_confirmation'),
    'Ask before acting asks at the action itself, with no preview tool');
});

test('each mode\'s sandbox: Full access has none at all; Auto and Read only deny by default', async () => {
  const policies = {};
  const ran = async (mode, extra = {}) => {
    const prepared = [], made = chatToolset({id: mode, cwd: home, permissionMode: mode}, {...host(mode, prepared), ...extra});
    await made.tools.find(tool => tool.name === 'bash').execute('call', {title: 'list', command: 'ls'});
    return prepared[0];
  };
  for (const mode of ['guard', 'read-only']) {
    const [file, , profile, ...rest] = await ran(mode);
    assert.equal(file, '/usr/bin/sandbox-exec', mode);
    assert.equal(rest.unconfined, undefined);
    policies[mode] = profile;
  }
  const full = await ran('full-access');
  assert.deepEqual([full[0], full[1], full[2].split('\n')[0], full.unconfined], ['/bin/bash', '-c', 'ls', true]);
  assert.match(policies.guard, /\(deny default\)/);
  assert.match(policies.guard, /\(allow network\*\)/);
  assert.match(policies['read-only'], /\(deny default\)/);
  assert.doesNotMatch(policies['read-only'], /\(allow network\*\)/);
  // The sandbox turned off runs as Full access does: no profile, in Aux's Tasks root too.
  const off = await ran('guard', {accountPermission: {sandbox: {enabled: false}}});
  assert.deepEqual([off[0], off.unconfined], ['/bin/bash', true]);
});

test('Auto sandbox refusal escalation is shared by yielded bash calls (yield_ms)', async () => {
  const cards = [], runs = [];
  let attempt = 0;
  const launcher = (file, args, options = {}) => {
    attempt++;
    runs.push({file, unconfined: !!options.unconfined});
    if (attempt === 1) {
      queueMicrotask(() => options.onStderr?.('Operation not permitted\n'));
      return {done: Promise.resolve({exitCode: 1, signal: null}), kill() {}, pid: 101};
    }
    queueMicrotask(() => options.onStdout?.('escalated-ok\n'));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}, pid: 102};
  };
  const made = chatToolset({id: 'yield-esc', cwd: home, permissionMode: 'guard'}, {...host('yield-esc'), launcher});
  made.bind({suspend: async (kind, toolCallId, request) => (cards.push({kind, toolCallId, request}), {verdict: 'allow'})});
  const result = await made.tools.find(tool => tool.name === 'bash').execute('call-y1', {title: 'yielded', command: 'echo hi', yield_ms: 500});
  assert.equal(cards.length, 1, 'yielded call prompted to run outside sandbox');
  assert.deepEqual(runs.map(r => r.unconfined), [false, true]);
  assert.match(result.content[0].text, /escalated-ok/);
});

test('askFile offers lasting file/folder grants (no once: true) and persists writableRoots on always', async () => {
  const {realpathSync, writeFileSync} = await import('node:fs');
  const outsideDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-askfile-')));
  const outsideFile = path.join(outsideDir, 'note.txt');
  writeFileSync(outsideFile, 'hello\n');
  const cards = [], savedPermissions = [];
  try {
    const made = chatToolset({id: 'file-grant', cwd: home, permissionMode: 'guard'}, {
      ...host('file-grant'),
      savePermission: next => savedPermissions.push(next),
    });
    made.bind({suspend: async (kind, toolCallId, request) => {
      cards.push({kind, toolCallId, request});
      return {verdict: 'allow', always: true, grant: 'folder'};
    }});
    const readTool = made.tools.find(tool => tool.name === 'read_file');
    const signal = new AbortController().signal;
    await readTool.execute('call-f1', {path: outsideFile}, signal);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].request.once, undefined, 'askFile must not set once: true');
    assert.ok(savedPermissions.at(-1)?.files?.readableRoots?.includes(path.dirname(outsideFile)));
    // Second read in the same folder skips prompting because folder grant persisted.
    const sibling = path.join(outsideDir, 'other.txt');
    writeFileSync(sibling, 'world\n');
    await readTool.execute('call-f2', {path: sibling}, signal);
    assert.equal(cards.length, 1, 'folder grant persisted across subsequent reads');
  } finally {
    rmSync(outsideDir, {recursive: true, force: true});
  }
});

test('an Auto chat\'s command has the chat\'s tmp as its TMPDIR, the one temporary folder its sandbox opens', async () => {
  const {directLauncher} = await import(new URL('../src/direct-launcher.ts', import.meta.url).href);
  const project = path.join(home, 'tmp-project');
  (await import('node:fs')).mkdirSync(project, {recursive: true});
  const made = chatToolset({id: 'tmpdir', cwd: project, permissionMode: 'guard'}, {...host('tmpdir'), launcher: directLauncher});
  const result = await made.tools.find(tool => tool.name === 'bash').execute('call', {title: 'temp file', command: 'f=$(mktemp) && echo "made $f"'});
  const output = result.content.map(part => part.text ?? '').join('');
  const tmp = path.join(home, 'task/u/0/sessions/tmpdir/tmp');
  assert.match(output, new RegExp(`made ${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tmp\\.`), output);
});

test('a command runs on the login shell’s PATH, where node and npm from nvm or volta are, in every mode (QA 792)', async () => {
  const {usePrograms} = await import(new URL('../src/launch.ts', import.meta.url).href);
  const login = '/Users/me/.nvm/versions/node/v24/bin:/opt/homebrew/bin:/usr/bin:/bin';
  // The daemon's launcher: its login shell answers with that PATH, as zsh with nvm in .zshrc does.
  usePrograms((file, args, {onStdout}) => {
    if (args[0] === '-ilc') onStdout(Buffer.from(`__AUX_PATH_START__\n${login}\n__AUX_PATH_END__\n`));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}, pid: 1};
  });
  try {
    for (const mode of ['guard', 'full-access']) {
      const envs = [], made = chatToolset({id: `path-${mode}`, cwd: home, permissionMode: mode},
        {...host(`path-${mode}`), launcher: (file, args, {env}) => (envs.push(env), {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}, pid: 1})});
      await made.tools.find(tool => tool.name === 'bash').execute('call', {title: 'node', command: 'node --version'});
      assert.equal(envs[0].PATH, login, mode);
    }
  } finally {
    usePrograms(undefined);
  }
});
