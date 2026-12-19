import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import type {WidgetState} from '../../../shared/widgets.ts';
import type {Daemon} from '../platform/daemon.ts';
import {widgetClient} from './client.ts';
import {installWidgetStorage} from './install-storage.js';
import {widgetSession, type WidgetStorage} from './storage.ts';

test('an offline frame has synchronous Storage before author code and accepts external updates without echo', () => {
  const posted: unknown[] = [];
  const events: StorageEvent[] = [];
  const view = {dispatchEvent: (event: StorageEvent) => events.push(event)} as unknown as Window & {widgetStorage: Storage};
  let push!: (message: unknown) => void;
  runInNewContext('(' + installWidgetStorage.toString() + ')(initial, send, subscribe)', {
    window: view, initial: {text: 'hello'}, send: (message: unknown) => posted.push(message),
    subscribe: (cb: typeof push) => { push = cb; },
    StorageEvent: class { constructor(type: string, details: object) { Object.assign(this, details, {type}); } },
  });
  const storage = view.localStorage;
  assert.equal(view.widgetStorage, storage);
  assert.equal(storage.getItem('text'), 'hello');
  storage['__proto__'] = 'data';
  storage.count = 3;
  storage.setItem('count', '3');
  assert.equal(storage.length, 3);
  assert.equal(storage.key(1), '__proto__');
  assert.equal(storage.key(100), null);
  assert.equal(storage.getItem('count'), '3');
  assert.deepEqual(Object.keys(storage), ['text', '__proto__', 'count']);
  delete storage.text;
  storage.removeItem('count');
  assert.equal(posted.length, 4);
  push({type: 'aux-widget-storage-update-v1', values: {text: 'there'}});
  assert.equal(storage.text, 'there');
  assert.equal(events.length, 2);
  assert.equal(events.at(-1)?.storageArea, storage);
  assert.equal(posted.length, 4);
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(posted.length, 5);
});

function fixture(initial: WidgetState['values']) {
  let current: WidgetState = {version: 0, values: initial};
  let writes = 0;
  const client: WidgetStorage['client'] = {
    async state(id, account) {
      assert.deepEqual([id, account], ['fixture', 8]);
      return current;
    },
    async updateState(id, account, {values, version}) {
      assert.deepEqual([id, account], ['fixture', 8]);
      if (version !== current.version) throw Object.assign(new Error(), {code: 'CONFLICT'});
      writes++;
      return current = {version: current.version + 1, values};
    },
  };
  const session = widgetSession({client, id: 'fixture', account: 8});
  return {
    client, session, read: () => current, writes: () => writes,
    external(values: WidgetState['values']) { current = {version: current.version + 1, values}; },
    send: (values: WidgetState['values']) => session.receive({type: 'aux-widget-storage-v1', values, accountId: 99, id: 'elsewhere'}),
  };
}

test('a frame cannot choose its host, submit a non-string value or reorder writes across a rapid edit', async () => {
  const {client, session, writes, send, read} = fixture({});
  await session.refresh();
  await session.receive({type: 'widgets.remove', id: 'elsewhere'});
  for (const values of [{count: 3}, [], null, new Date(), new Map(), {text: ['bad']}]) {
    await session.receive({type: 'aux-widget-storage-v1', values});
  }
  assert.equal(writes(), 0);
  const hold = Promise.withResolvers<void>();
  const save = client.updateState;
  client.updateState = async (...args) => { await hold.promise; return save(...args); };
  const first = send({count: '1'});
  await send({count: '2'});
  await send({count: '3'});
  hold.resolve();
  await first;
  assert.equal(writes(), 2);
  assert.deepEqual(read(), {version: 2, values: {count: '3'}});
});

test('cross-window changes merge by key, including removal and literal object-property keys', async () => {
  const {session, send, external, read} = fixture({drop: 'k', common: 'v'});
  await session.refresh();
  external({drop: 'k', common: 'changed', ['__proto__']: 'other'});
  await send({common: 'v', local: 'new'});
  assert.deepEqual(read(), {version: 2, values: {common: 'changed', ['__proto__']: 'other', local: 'new'}});
  assert.deepEqual(session.read(), {values: read().values});
  external({common: 'external'});
  await session.refresh(3);
  assert.deepEqual(session.read(), {values: {common: 'external'}});
});

test('simultaneous edits of the same key offer a choice and preserve independent edits on either side', async () => {
  for (const mine of [true, false]) {
    const {session, send, external, read} = fixture({a: 'original'});
    await session.refresh();
    external({a: 'other', remote: 'synced'});
    await send({a: 'mine', local: 'my change'});
    assert.equal(session.read().issue, 'conflict');
    assert.equal(read().version, 1);
    await session.resolve(mine);
    assert.equal(session.read().issue, undefined);
    assert.deepEqual(read().values, {a: mine ? 'mine' : 'other', remote: 'synced', local: 'my change'});
  }
});

test('failed reads never open an empty writable card, failed saves keep the latest draft for retry', async () => {
  const {client, session, send, read} = fixture({note: 'saved'});
  const load = client.state, save = client.updateState;
  client.state = async () => { throw Error('offline'); };
  await session.refresh();
  assert.deepEqual(session.read(), {issue: 'offline'});
  client.state = load;
  await session.refresh();
  client.updateState = async () => { throw Error('offline'); };
  await send({note: 'draft'});
  assert.deepEqual(session.read(), {issue: 'offline', values: {note: 'draft'}});
  client.updateState = save;
  await session.refresh();
  assert.deepEqual(read().values, {note: 'draft'});
  assert.equal(session.read().issue, undefined);
});

test('a stale widget cannot read or write after switching the active account', async () => {
  const client = widgetClient({binding: async () => ({accountId: 10})} as unknown as Daemon);
  await assert.rejects(client.state('w', 9), /account changed/);
  await assert.rejects(client.updateState('w', 9, {version: 0, values: {}}), /account changed/);
});
