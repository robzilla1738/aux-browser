import assert from 'node:assert/strict';
import http from 'node:http';
import {after, test} from 'node:test';
import {sidebar} from './collection-sidebar.mjs';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
after(() => server.close());

test('no live folders: nothing marked, nothing to check', async () => {
  assert.deepEqual(await caller.liveFolders.marks({accountId: 0}), {folders: [], unread: []});
  assert.deepEqual(await caller.liveFolders.refresh({accountId: 0, stale: true}), {checked: 0});
  await caller.liveFolders.markRead({accountId: 0, entryIds: []});
});

test('the Live folders switch is served: off, nothing to mark or check; on again, as before', async () => {
  await caller.liveFolders.setSwitchedOn({accountId: 0, on: false});
  assert.deepEqual(await caller.liveFolders.marks({accountId: 0}), {folders: [], unread: []});
  assert.deepEqual(await caller.liveFolders.refresh({accountId: 0, stale: true}), {checked: 0});
  await caller.liveFolders.setSwitchedOn({accountId: 0, on: true});
  await assert.rejects(caller.liveFolders.setSwitchedOn({accountId: 0}), error => error.code === 'BAD_REQUEST');
});

test('a source that can’t be one is refused before anything is fetched', async () => {
  await assert.rejects(caller.liveFolders.preview({accountId: 0, source: {kind: 'feed', url: 'javascript:alert(1)'}}),
    error => error.code === 'UNPROCESSABLE_CONTENT' && /web address/.test(error.message));
  await assert.rejects(caller.liveFolders.preview({accountId: 0, source: {kind: 'github', filter: 'search'}}), error => error.code === 'UNPROCESSABLE_CONTENT');
  await assert.rejects(caller.liveFolders.create({accountId: 0, spaceId: 'not-a-space', source: {kind: 'feed', url: 'https://a.example/'}}), error => error.code === 'BAD_REQUEST');
  await assert.rejects(caller.liveFolders.update({accountId: 0, id: '00000000-0000-4000-8000-000000000001', source: {kind: 'feed', url: 'https://a.example/'}}), error => error.code === 'NOT_FOUND');
});

test('GitHub: a list read again reports what is held, never asking 1Password or gh; opening the page and Save ask afresh', async () => {
  const {githubAccess} = await import('../src/namespaces/live-folders.ts');
  const asked = [];
  let saved = 'op://Private/GitHub/token', held;
  const github = githubAccess({
    saved: () => saved,
    store: async (_accountId, token) => { saved = token ?? undefined; },
    references: {resolveValue: async value => value.startsWith('op://') ? (asked.push(['1password', value]), held = 'ghp_from_1password') : value,
      peek: value => value.startsWith('op://') ? held : value, forget: value => asked.push(['forget', value])},
    cli: {token: async () => (asked.push(['gh']), 'gho_cli'), held: () => undefined, forget: () => asked.push(['gh forget'])},
    loginOf: async token => token === 'ghp_from_1password' ? 'octo' : token === 'ghp_plain' ? 'plain' : null,
  });
  assert.deepEqual(await github.connection(0), {via: 'token', tokenSaved: true}, '1Password not read yet: saved, nothing asked');
  assert.deepEqual(asked, []);
  assert.deepEqual(await github.connection(0, true), {via: 'token', login: 'octo', tokenSaved: true});
  assert.deepEqual(await github.connection(0), {via: 'token', login: 'octo', tokenSaved: true}, 'what 1Password gave, held');
  assert.deepEqual(asked, [['1password', 'op://Private/GitHub/token']]);
  // A new token in its place: the old reference's value is let go.
  assert.deepEqual(await github.save(0, 'ghp_plain'), {via: 'token', login: 'plain', tokenSaved: true});
  assert.deepEqual(asked.at(-1), ['forget', 'op://Private/GitHub/token']);
});

test('signed-out local account: create, refresh, update, archive+undo and remove send scope: local; cloud account keeps strict sync scope', async () => {
  const SPACE = '00000000-0000-4000-8000-000000000001';
  const rss = (title, items) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${title}</title>${
    items.map(({guid, title: itemTitle, link}) => `<item><guid>${guid}</guid><title>${itemTitle}</title><link>${link}</link></item>`).join('')
  }</channel></rss>`;
  let feedItems = [{guid: 'g1', title: 'First Post', link: 'http://127.0.0.1/post-1'}];
  const feedServer = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    if (req.url === '/feed.xml') res.end(rss('Aux Sample Feed', feedItems));
    else if (req.url === '/feed2.xml') res.end(rss('Second Feed', [{guid: 's1', title: 'Second Post', link: 'http://127.0.0.1/second-1'}]));
    else { res.statusCode = 404; res.end('missing'); }
  });
  await new Promise(resolve => feedServer.listen(0, '127.0.0.1', resolve));
  const {port} = feedServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const view = sidebar([{spaceId: SPACE, name: 'Main', tabs: ['Tab A']}]);
  const closed = new Set();
  const applyScopes = [];
  const bridge = await server.running.daemon.bridge.instance();

  async function connectProfile(accountId, profileId) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`);
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.method === 'ping') return socket.send(JSON.stringify({method: 'pong'}));
      if (message.method !== 'runCommand') return;
      const {method, params} = message.command;
      try {
        if (method === 'Aux.getOrganizationSyncState') {
          const state = view.state();
          socket.send(JSON.stringify({id: message.id, result: {...state, spaces: state.spaces.map(space => ({...space, archivedFolders: [...closed]}))}}));
        } else if (method === 'Aux.applyRemoteOrganization') {
          applyScopes.push({accountId, scope: params.scope});
          socket.send(JSON.stringify({id: message.id, result: view.call(params)}));
        } else {
          socket.send(JSON.stringify({id: message.id, result: null}));
        }
      } catch (error) {
        socket.send(JSON.stringify({id: message.id, result: null, error: error.message}));
      }
    };
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('bridge socket failed')); });
    socket.send(JSON.stringify({method: 'register', connectionId: `c-${accountId}`, route: {accountId, profileId, browserMode: 'default'}}));
    for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(accountId).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    return socket;
  }

  const localSocket = await connectProfile(0, 'Default');
  let cloudSocket;
  try {
    // Signed-out local account (accountId 0, mode === 'local').
    assert.equal(server.running.daemon.data.accounts.getAccount(0).mode, 'local');
    const preview = await caller.liveFolders.preview({accountId: 0, source: {kind: 'feed', url: `${baseUrl}/feed.xml`}});
    assert.equal(preview.title, 'Aux Sample Feed');

    const created = await caller.liveFolders.create({accountId: 0, spaceId: SPACE, source: {kind: 'feed', url: `${baseUrl}/feed.xml`}});
    assert.equal(created.waiting, false);
    // Wait for background initial refresh to fill items.
    await caller.liveFolders.refresh({accountId: 0, id: created.id});
    assert.deepEqual(view.view(SPACE).pinned, [['Aux Sample Feed', 'First Post']]);
    assert.ok(applyScopes.length >= 2 && applyScopes.every(({scope}) => scope === 'local'), 'every local write carries scope: local');

    // Refresh picks up a new item as unread, then markRead clears it.
    feedItems = [{guid: 'g2', title: 'Second Arrival', link: 'http://127.0.0.1/post-2'}, ...feedItems];
    await caller.liveFolders.refresh({accountId: 0, id: created.id});
    assert.equal((await caller.liveFolders.marks({accountId: 0})).folders[0].unread, 1);
    await caller.liveFolders.markRead({accountId: 0, id: created.id});
    assert.equal((await caller.liveFolders.marks({accountId: 0})).folders[0].unread, 0);

    // Update switches source and replaces items.
    await caller.liveFolders.update({accountId: 0, id: created.id, source: {kind: 'feed', url: `${baseUrl}/feed2.xml`}});
    assert.deepEqual(view.view(SPACE).pinned, [['Aux Sample Feed', 'Second Post']]);

    // Archive pauses the folder; Undo restores it live.
    const held = view.state().spaces[0].entries.filter(entry => entry.pinned);
    view.apply([{op: 'removeEntry', entryId: created.entryId, action: 'archive'}]);
    closed.add(created.entryId);
    let listed = await caller.liveFolders.list({accountId: 0});
    assert.deepEqual([listed.folders[0].present, listed.folders[0].archived], [false, true]);
    closed.delete(created.entryId);
    view.apply(held.map(entry => ({op: 'upsertEntry', spaceId: SPACE, ...entry})));
    await caller.liveFolders.refresh({accountId: 0, id: created.id});
    listed = await caller.liveFolders.list({accountId: 0});
    assert.deepEqual([listed.folders[0].present, listed.folders[0].state], [true, 'ready']);

    // Stop Updating removes live-folder tracking while keeping the folder and items.
    await caller.liveFolders.remove({accountId: 0, id: created.id});
    assert.deepEqual((await caller.liveFolders.marks({accountId: 0})).folders, []);
    assert.deepEqual(view.view(SPACE).pinned, [['Aux Sample Feed', 'Second Post']]);

    // Cloud account: Aux.applyRemoteOrganization MUST omit scope: 'local' so signedInRoute enforces exact account session.
    const cloudAccount = server.running.daemon.data.accounts.addAccount({name: 'Cloud User', mode: 'cloud', userId: 'u-cloud', email: 'cloud@example.com', provider: 'email'});
    cloudSocket = await connectProfile(cloudAccount.id, 'CloudProfile');
    const beforeCloud = applyScopes.length;
    const cloudCreated = await caller.liveFolders.create({accountId: cloudAccount.id, spaceId: SPACE, source: {kind: 'feed', url: `${baseUrl}/feed.xml`}});
    await caller.liveFolders.refresh({accountId: cloudAccount.id, id: cloudCreated.id});
    const cloudCalls = applyScopes.slice(beforeCloud);
    assert.ok(cloudCalls.length >= 1 && cloudCalls.every(({accountId, scope}) => accountId === cloudAccount.id && scope === undefined),
      'cloud account writes never downgrade to scope: local');
    await caller.liveFolders.remove({accountId: cloudAccount.id, id: cloudCreated.id});
  } finally {
    localSocket.close();
    cloudSocket?.close();
    await new Promise(resolve => feedServer.close(resolve));
  }
});
