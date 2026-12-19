import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addPath, collectionToAdd} from './collections.ts';
import {EXTENSION_ID, settle} from './testing/fakes.ts';
import {OWN_PAGE, world} from './testing/world.ts';

const ID = 'AbCdEfGhIjKlMnOpQrStUv_-';
const page = (url: string, fields: object = {}) => ({tab: {id: 9, windowId: 1, url}, frameId: 0, url, origin: new URL(url).origin, ...fields});

test('a share page may ask for its own collection’s Add dialog, and nothing else', () => {
  const sender = page(`https://share.withaux.com/c/${ID}`);
  assert.equal(collectionToAdd({type: 'aux.collection.add', id: ID}, sender), ID);
  assert.equal(collectionToAdd({type: 'aux.collection.add', id: ID}, page(`https://share.withaux.com/c/${ID}?add=1#x`)), ID);
  const refused: [unknown, object][] = [
    [{type: 'aux.collection.add', id: 'AAAAAAAAAAAAAAAAAAAAAAAA'}, sender],
    [{type: 'aux.collection.add', id: ID, more: true}, sender],
    [{type: 'aux.collection.add', id: 'short'}, page('https://share.withaux.com/c/short')],
    [{type: 'aux.inboxNotification', id: ID}, sender],
    [{type: 'aux.collection.add', id: ID}, page(`https://share.withaux.com/s/${ID}`)],
    [{type: 'aux.collection.add', id: ID}, page(`http://share.withaux.com/c/${ID}`)],
    [{type: 'aux.collection.add', id: ID}, {...sender, frameId: 3}],
    [{type: 'aux.collection.add', id: ID}, {...sender, id: 'another-extension'}],
    [null, sender],
  ];
  for (const [message, from] of refused) assert.equal(collectionToAdd(message, from), undefined, JSON.stringify(message));
  assert.equal(addPath(7, ID), `/u/7/settings/shared?add=${ID}`);
});

test('the share page’s ask opens Settings › Shared on the collection, in its window', async () => {
  const {browser, boot} = world();
  const life = boot();
  const external = (message: unknown, sender: object) => new Promise<unknown>(resolve => {
    if (!life.events.onMessageExternal.fire(message, sender, resolve).includes(true)) resolve('unanswered');
  });
  assert.deepEqual(await external({type: 'aux.collection.add', id: ID}, page(`https://share.withaux.com/c/${ID}`)), {success: true});
  const opened = [...browser.tabs.values()].find(tab => tab.url?.includes('aux-settings.html'));
  assert.equal(opened?.url, `chrome-extension://${EXTENSION_ID}/aux-settings.html#/u/7/settings/shared?add=${ID}`);
  assert.equal(await external({type: 'aux.notificationPermissionChanged', origin: 'https://x.example', permission: 'allow'}, page(`https://share.withaux.com/c/${ID}`)), 'unanswered',
    'a page may send nothing else');
});

test('a window coming forward checks followed collections, at most every two minutes', async () => {
  const {server, boot} = world();
  const life = boot();
  await life.worker.started;
  const asked = () => server.mutations.filter(call => call.path === 'collections.refresh');
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.deepEqual(asked(), [{path: 'collections.refresh', input: {accountId: 7}}]);
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.equal(asked().length, 1);
  await life.clock.advance(2 * 60_000);
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.equal(asked().length, 2);
});

test('a window coming forward asks for the live folders not checked lately, at most every two minutes', async () => {
  const {server, boot} = world();
  const life = boot();
  await life.worker.started;
  const asked = () => server.mutations.filter(call => call.path === 'liveFolders.refresh');
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.deepEqual(asked(), [{path: 'liveFolders.refresh', input: {accountId: 7, stale: true}}]);
  life.events.onFocusChanged.fire(2);
  await settle();
  assert.equal(asked().length, 1);
  await life.clock.advance(2 * 60_000);
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.equal(asked().length, 2);
});

test('Live folders switched off in Settings › Experiments: a window coming forward asks for none, from the moment a page says so', async () => {
  const {browser, server, boot} = world();
  const life = boot();
  await life.worker.started;
  browser.experiments.liveFolders = false;
  assert.deepEqual(await life.send({type: 'experiments:changed'}, OWN_PAGE), {ok: true});
  life.events.onFocusChanged.fire(1);
  await settle();
  assert.deepEqual(server.mutations.filter(call => call.path === 'liveFolders.refresh'), []);
});

test('the daemon is told the Live folders switch once connected, and again each time it changes', async () => {
  const {browser, server, boot} = world();
  const life = boot();
  await life.worker.started;
  await settle();
  const told = () => server.mutations.filter(call => call.path === 'liveFolders.setSwitchedOn').map(call => call.input);
  assert.deepEqual(told(), [{accountId: 7, on: true}]);
  browser.experiments.liveFolders = false;
  assert.deepEqual(await life.send({type: 'experiments:changed'}, OWN_PAGE), {ok: true});
  await settle();
  assert.deepEqual(told(), [{accountId: 7, on: true}, {accountId: 7, on: false}]);
  // Another switch changing tells the daemon nothing new.
  browser.experiments.sinceLastVisit = false;
  await life.send({type: 'experiments:changed'}, OWN_PAGE);
  await settle();
  assert.equal(told().length, 2);
});
