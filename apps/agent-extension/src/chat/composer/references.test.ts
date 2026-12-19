import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatItems, modelItems, pastedReference, pullRequestItems, referenceOf} from './references.ts';
import type {AvailableModel} from './models.ts';

const available: AvailableModel[] = [
  {provider: 'claude-code', id: 'opus', name: 'Claude Opus 5.5'},
  {provider: 'openai-codex', id: 'gpt-6-sol', name: 'GPT-6 Sol'},
  {provider: 'openai-codex', id: 'gpt-6-luna', name: 'GPT-6 Luna'},
  {provider: 'anthropic', id: 'claude-sonnet-5', name: 'Claude Sonnet 5'},
];

test('@ names models only from two letters, each word starting a word of the model, hidden ones left out', () => {
  assert.deepEqual(modelItems(available, '', {hidden: []}), []);
  assert.deepEqual(modelItems(available, 'g', {hidden: []}), []);
  assert.deepEqual(modelItems(available, 'gpt-sol', {hidden: []}).map(item => item.name), ['GPT-6 Sol']);
  assert.deepEqual(modelItems(available, 'claude', {hidden: ['anthropic:claude-sonnet-5']}).map(item => item.name), ['Claude Opus 5.5']);
  // "pus" starts no word, so Opus is not found by it.
  assert.deepEqual(modelItems(available, 'pus', {hidden: []}), []);
  const [sol] = modelItems(available, 'sol', {hidden: []});
  assert.deepEqual(sol?.reference, {id: 'model:openai-codex:gpt-6-sol', type: 'model', provider: 'openai-codex', modelId: 'gpt-6-sol', name: 'GPT-6 Sol'});
  assert.equal(sol?.detail, 'ChatGPT');
});

test('a chat row carries its reference, and a reference is told from other attachments', () => {
  const [row] = chatItems([{id: 'c1', title: ''}]);
  assert.equal(row?.name, 'Untitled chat');
  assert.deepEqual(referenceOf(row!.reference!), {id: 'chat:c1', type: 'chat', chatId: 'c1', name: 'Untitled chat'});
  assert.equal(referenceOf({id: 't', type: 'tab'}), undefined);
});

const ROW = {number: 42, title: 'Fix the parser', url: 'https://github.com/owner/repo/pull/42', state: 'open' as const, head: 'fix-parser', base: 'main', repository: 'owner/repo', linked: true};

test('# rows: linked first under Linked, matched by number, each a pull request reference written #number', () => {
  const [linked, other] = pullRequestItems([ROW, {...ROW, number: 7, title: 'Old', linked: false}]);
  assert.deepEqual([linked!.group, other!.group, linked!.keywords, linked!.detail], ['Linked', 'Pull requests', '#42', 'fix-parser']);
  assert.deepEqual(linked!.reference, {id: 'pr:owner/repo#42', type: 'pull-request', name: '42', number: 42, title: 'Fix the parser', url: ROW.url, repository: 'owner/repo', head: 'fix-parser', base: 'main', state: 'open'});
  assert.equal(referenceOf(linked!.reference!), linked!.reference);
});

test('a pasted reference is rebuilt from its own fields: a chat, a model, a pull request on GitHub; nothing else', () => {
  assert.deepEqual(pastedReference({type: 'chat', chatId: 'c1', name: 'Trip', extra: 'x'}), {id: 'chat:c1', type: 'chat', chatId: 'c1', name: 'Trip'});
  assert.equal((pastedReference({...pullRequestItems([ROW])[0]!.reference, title: 'Fix'}) as {title?: string} | undefined)?.title, 'Fix');
  assert.equal(pastedReference({type: 'pull-request', number: 1, url: 'https://evil.example/pull/1'}), undefined);
  assert.equal(pastedReference({type: 'file', path: '/etc/passwd', name: 'passwd'}), undefined);
  assert.equal(pastedReference(null), undefined);
});
