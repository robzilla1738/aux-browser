import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Daemon} from '../platform/daemon.ts';
import {chatFileActions} from './chat-files.ts';

test('the file controls always name the chat: listOpenApps and openWith get {accountId, session: {id}, path}, openWith adds appPath', async () => {
  const sent: [string, unknown][] = [];
  const daemon = {
    query: async (procedure: string, input: unknown) => (sent.push([procedure, input]), procedure === 'meta.listOpenApps' ? {apps: [{appName: 'Preview', appPath: '/System/Applications/Preview.app', default: true}]} : {absolutePath: '/x/plan.md'}),
    mutate: async (procedure: string, input: unknown) => void sent.push([procedure, input]),
  };
  const files = chatFileActions({daemon: daemon as unknown as Daemon, accountId: async () => 4, copy: async () => {}, toast() {}, readFile: async () => new Response('')}, () => 'chat-7');
  assert.deepEqual(await files.apps('notes/plan.md'), [{appName: 'Preview', appPath: '/System/Applications/Preview.app', default: true}]);
  await files.apps('notes/plan.md');
  await files.openWith('notes/plan.md', '/System/Applications/Preview.app');
  await files.openOnMac('notes/plan.md');
  await files.reveal('notes/plan.md');
  await files.copyFile('notes/plan.md');
  const chat = {accountId: 4, session: {id: 'chat-7'}, path: 'notes/plan.md'};
  // The apps are read once a minute, so the second ask is answered from the first.
  assert.deepEqual(sent, [
    ['meta.listOpenApps', chat],
    ['meta.openWith', {...chat, appPath: '/System/Applications/Preview.app'}],
    ['meta.open', {...chat, mode: 'open'}],
    ['meta.open', {...chat, mode: 'reveal'}],
    ['meta.copyFile', chat],
  ]);
});

test('a file that runs code offers Open Anyway, which opens it with the person\'s yes', async () => {
  const sent: unknown[] = [], offers: {title: string; action: {label: string; run(): void}}[] = [];
  const daemon = {
    query: async () => ({}),
    mutate: async (_procedure: string, input: {confirmed?: boolean}) => {
      sent.push(input);
      if (!input.confirmed) throw Object.assign(new Error('This file runs code when opened.'), {appCode: 'RUNS_CODE'});
    },
  };
  const files = chatFileActions({daemon: daemon as unknown as Daemon, accountId: async () => 4, copy: async () => {}, toast() {}, readFile: async () => new Response(''),
    offer: (title, action) => void offers.push({title, action})}, () => 'chat-7');
  await files.openOnMac('deploy.sh');
  assert.deepEqual(offers.map(offer => [offer.title, offer.action.label]), [['This file runs code when opened.', 'Open Anyway']]);
  offers[0]!.action.run();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(sent, [{accountId: 4, session: {id: 'chat-7'}, path: 'deploy.sh', mode: 'open'}, {accountId: 4, session: {id: 'chat-7'}, path: 'deploy.sh', mode: 'open', confirmed: true}]);
  // Another refusal (not RUNS_CODE) is the caller's to show.
  const other = chatFileActions({daemon: {query: async () => ({}), mutate: async () => { throw new Error('Path is outside the allowed folders.'); }} as unknown as Daemon,
    accountId: async () => 4, copy: async () => {}, toast() {}, readFile: async () => new Response(''), offer: () => assert.fail('no offer')}, () => 'chat-7');
  await assert.rejects(other.openOnMac('x.sh'), /outside the allowed folders/);
});

test('when chatId is empty before hydration, file actions omit session instead of sending an invalid empty id', async () => {
  const sent: [string, unknown][] = [];
  const daemon = {
    query: async (procedure: string, input: unknown) => (sent.push([procedure, input]), {absolutePath: '/x/cat.png'}),
    mutate: async (procedure: string, input: unknown) => void sent.push([procedure, input]),
  };
  const files = chatFileActions(
    {daemon: daemon as unknown as Daemon, accountId: async () => 2, copy: async () => {}, toast() {}, readFile: async () => new Response('')},
    () => '',
  );
  await files.reveal('artifacts/cat.png');
  await files.copyPath('artifacts/cat.png');
  assert.deepEqual(sent, [
    ['meta.open', {accountId: 2, path: 'artifacts/cat.png', mode: 'reveal'}],
    ['meta.resolvePath', {accountId: 2, path: 'artifacts/cat.png'}],
  ]);
});
