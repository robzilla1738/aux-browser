import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const load = file => import(new URL(`../src/${file}`, import.meta.url).href);
const [{chatToolset, variantsFor}, {createPermissions}] = await Promise.all([load('engine/toolset.ts'), load('engine/permissions.ts')]);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-powers-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0'), places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});
let chats = 0;
const chatIn = (mode, extra = {}) => ({id: `p${++chats}`, cwd: account, permissionMode: mode, permission: permissions.permissionForMode(mode, account, path.join(account, 'sessions/c'), account), ...extra});
const names = chat => variantsFor(chat).map(variant => variant.name);

test('a routine run can notify the person, and every chat with a shell has the background tools', () => {
  assert.ok(names(chatIn('guard', {routineId: 'r1', trigger: {type: 'routine'}})).includes('notification'));
  assert.ok(names(chatIn('guard', {routineId: 'r1', parentId: 'p', trigger: {type: 'routine'}})).includes('notification'));
  for (const chat of [chatIn('guard'), chatIn('full-access'), chatIn('read-only'), chatIn('guard', {parentId: 'p'})]) {
    const offered = names(chat);
    assert.ok(offered.includes('bash'), chat.permissionMode);
    for (const tool of ['bg_start', 'bg_monitor', 'bg_status', 'bg_list', 'bg_kill']) assert.ok(offered.includes(tool), `${chat.permissionMode} ${tool}`);
  }
});

test('an MCP card answered "always" grants that tool in the chat, and a headless run is passed as headless', async () => {
  let given;
  const host = {...places, accountRoot: account, saveToolState() {}, savePermission() {}, mcpTools: context => (given = context, [])};
  const chat = chatIn('guard', {runtimeConfig: {finalConfirm: true}});
  const toolset = chatToolset(chat, host);
  const cards = [];
  toolset.bind({suspend: async (kind, id, request) => (cards.push(request), {verdict: 'allow', always: true})});
  const request = {scope: {type: 'tool', tool: 'linear__create_issue', args: {title: 'x'}}};
  assert.equal((await given.suspend('approval', 'c1', request)).verdict, 'allow');
  assert.equal(cards[0].once, undefined, 'the card offers "always"');
  assert.equal((await given.suspend('approval', 'c2', request)).verdict, 'allow');
  assert.equal(cards.length, 1, 'a granted tool asks no more in this chat');
  assert.equal(given.allowed('linear__create_issue', {}), true);
  assert.equal(given.headless, false);
  chatToolset(chatIn('guard', {routineId: 'r1', trigger: {type: 'routine'}, runtimeConfig: {finalConfirm: true}}), host);
  assert.equal(given.headless, true, 'a routine has nobody to answer a card');
});

test('the built tool list of an ordinary chat, a read-only one and a sub-agent carries the background tools, as the agent server now gives every chat its registry (un-nerf, 2026-11-27)', async () => {
  const {createBackgroundProcesses} = await load('tools/processes.ts');
  for (const chat of [chatIn('guard'), chatIn('read-only'), chatIn('full-access', {parentId: 'p'})]) {
    const background = createBackgroundProcesses({taskDir: path.join(account, 'sessions', chat.id), write: work => work(), deliver: async () => {}});
    const built = chatToolset(chat, {...places, accountRoot: account, saveToolState() {}, background}).tools.map(tool => tool.name);
    for (const tool of ['bash', 'bg_start', 'bg_status', 'bg_list', 'bg_kill']) assert.ok(built.includes(tool), `${chat.permissionMode}${chat.parentId ? ' sub-agent' : ''}: ${tool}`);
    await background.close?.();
  }
});

test('in Auto a command the sandbox refused offers a run outside it, once per program with "always"; Read only and a headless chat do not (un-nerf, 2026-11-27)', async () => {
  (await import('node:fs')).mkdirSync(account, {recursive: true});
  const run = async (chat, answer) => {
    const cards = [], toolset = chatToolset(chat, {...places, accountRoot: account, saveToolState() {}});
    toolset.bind({suspend: async (kind, id, request) => (cards.push(request), answer)});
    const bash = toolset.tools.find(tool => tool.name === 'bash');
    const result = await bash.execute('c1', {title: 'write', command: `echo x > ${path.join(home, 'outside-the-chat.txt')}`});
    return {cards, result};
  };
  const refused = await run(chatIn('guard'), {verdict: 'deny'});
  assert.equal(refused.cards.length, 1, 'Auto offers the run');
  assert.deepEqual([refused.cards[0].scope.args.outsideSandbox, refused.result.isError], [true, true]);
  // The card names the sandbox's own refusal, not the result's last line (`[exit code 1]`, the 712 guest card).
  assert.match(refused.cards[0].reason, /^The sandbox refused part of this command \(.*outside-the-chat\.txt: Operation not permitted\)\. Run it outside the sandbox/);
  const allowed = await run(chatIn('guard'), {verdict: 'allow'});
  assert.deepEqual([allowed.result.isError, allowed.result.details.outsideSandbox], [undefined, true], 'run outside, it writes');
  for (const chat of [chatIn('read-only'), chatIn('guard', {trigger: {type: 'user', headless: true}})]) assert.equal((await run(chat, {verdict: 'allow'})).cards.length, 0, chat.permissionMode);
});

test('a local agent CLI\'s chat keeps bash among Aux\'s tools, so a CLI whose own shell Aux denies (Cursor in Auto) runs commands through it (un-nerf, 2026-11-27)', async () => {
  const {toolsForModel} = await load('engine/model-tools.ts');
  for (const chat of [chatIn('guard'), chatIn('full-access'), chatIn('read-only')]) {
    const built = chatToolset(chat, {...places, accountRoot: account, saveToolState() {}}).tools;
    const offered = toolsForModel(built, {id: 'cursor', provider: 'cursor-cli', api: 'aux-provider-cli'}).map(tool => tool.name);
    for (const tool of ['bash', 'write_file', 'edit_file', 'read_file']) assert.ok(offered.includes(tool) || (chat.permissionMode === 'read-only' && tool !== 'bash' && tool !== 'read_file'), `${chat.permissionMode}: ${tool}`);
  }
});
