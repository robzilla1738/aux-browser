import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {toolsForModel} = await import(new URL('../src/engine/model-tools.ts', import.meta.url).href);
const {devServerText} = await import(new URL('../src/tools/dev-server.ts', import.meta.url).href);

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-dev-server-tool-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0'), folder = path.join(home, 'Aux/Chats/site');
mkdirSync(folder, {recursive: true});
const started = [];
const host = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: account, saveToolState() {},
  code: {pullRequest: async () => ({text: ''}), issue: async () => ({text: ''}),
    devServer: async input => (started.push(input), {existing: false, running: true, exitCode: null, ports: [3000], cwd: folder, output: 'ready on :3000\n'})}};
const chat = extra => ({id: 'c', cwd: folder, permissionMode: 'guard', ...extra});
const offered = extra => chatToolset(chat(extra), host).names.includes('dev_server');

test('every chat of the person\'s with tools is offered it, a routine, a paired channel chat, a sub-agent and a side chat included; setup and an unpaired channel chat are not', () => {
  for (const extra of [{}, {trigger: {type: 'routine'}}, {trigger: {type: 'channel'}}, {parentId: 'p', trigger: {type: 'subagent'}}, {parentId: 'p', trigger: {type: 'sidechat'}}])
    assert.equal(offered(extra), true, JSON.stringify(extra));
  for (const trigger of [{type: 'onboarding'}, {type: 'channel', unpaired: true}]) assert.equal(offered({trigger}), false, JSON.stringify(trigger));
});

test('a local agent CLI’s turn and Aux’s own engine both get it: the packaged app gives both a shell (un-nerf, 2026-11-27)', () => {
  const tools = chatToolset(chat({}), host).tools;
  assert.equal(toolsForModel(tools, {id: 'opus', api: 'aux-provider-cli'}).some(tool => tool.name === 'dev_server'), true);
  assert.equal(toolsForModel(tools, {id: 'claude-sonnet', api: 'anthropic-messages'}).some(tool => tool.name === 'dev_server'), true);
});

test('Read only and plan mode refuse it; Ask before acting asks; acting without asking runs it', () => {
  const verdict = extra => chatToolset(chat(extra), host).permit({tool: 'dev_server', args: {command: 'npm run dev'}}).verdict;
  assert.equal(verdict({permissionMode: 'read-only'}), 'deny');
  assert.equal(verdict({toolState: {plan: true}, permissionMode: 'full-access'}), 'deny', 'plan mode reads only, whatever the chat’s own mode');
  assert.equal(verdict({permissionMode: 'guard'}), 'ask');
  assert.equal(verdict({permissionMode: 'full-access'}), 'allow');
});

test('the chat’s rules decide it as for any tool: a deny rule or the agent’s pattern refuses it in Full access too, and an "always" sticks', () => {
  const verdict = (extra, more = {}) => chatToolset(chat(extra), {...host, ...more}).permit({tool: 'dev_server', args: {command: 'npm run dev'}}).verdict;
  assert.equal(verdict({permissionMode: 'full-access', permission: {rules: {deny: [{type: 'tool', tool: 'dev_server'}]}}}), 'deny', 'a deny rule');
  assert.equal(verdict({permissionMode: 'full-access'}, {customAgents: {choices: [], rules: [{tools: ['dev_server'], pattern: '*', action: 'deny'}]}}), 'deny', 'the agent’s pattern');
  assert.equal(verdict({permissionMode: 'full-access', permission: {rules: {ask: [{type: 'tool', tool: 'dev_server'}]}}}), 'ask', 'an ask rule asks in Full access');
  const toolset = chatToolset(chat({permissionMode: 'guard'}), host);
  assert.equal(toolset.permit({tool: 'dev_server', args: {command: 'npm run dev'}}).verdict, 'ask');
  toolset.remember({tool: 'dev_server', args: {command: 'npm run dev'}, scope: {type: 'tool', tool: 'dev_server'}});
  assert.equal(toolset.permit({tool: 'dev_server', args: {command: 'npm run dev'}}).verdict, 'allow', '"always" is remembered and read');
  assert.equal(verdict({permissionMode: 'read-only', permission: {rules: {approved: [{type: 'tool', tool: 'dev_server'}]}}}), 'deny', 'Read only refuses whatever was approved');
});

test('it starts the command through the chat’s code host and tells the agent the address', async () => {
  const tool = chatToolset(chat({permissionMode: 'full-access'}), host).tools.find(each => each.name === 'dev_server');
  const result = await tool.execute('call-1', {command: '  npm run dev '});
  assert.equal(started.at(-1).command, 'npm run dev');
  assert.match(result.content[0].text, /^Started: `npm run dev` in .*\/Aux\/Chats\/site\. It listens on http:\/\/localhost:3000\./);
  assert.match(devServerText('npm test', {existing: false, running: false, exitCode: 1, ports: [], cwd: folder, output: ''}), /ended \(exit 1\).*It is not running\./);
});

test('an ordinary chat’s server, in the account’s task folder, runs as an approved command outside the sandbox does: with no profile (un-nerf fixf, statekey)', async () => {
  for (const permissionMode of ['guard', 'full-access']) {
    const tool = chatToolset(chat({cwd: account, permissionMode}), host).tools.find(each => each.name === 'dev_server');
    await tool.execute('call-2', {command: 'npm run dev'});
    assert.deepEqual(started.at(-1).sandboxed('/bin/sh', ['-c', 'npm run dev']), {file: '/bin/sh', args: ['-c', 'npm run dev'], unconfined: true}, permissionMode);
  }
});
