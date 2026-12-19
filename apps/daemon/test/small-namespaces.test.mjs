// The small namespaces (analytics, uiAttention, fullDiskAccess, agentRuntime, tabs) and the chat routes the
// browser reads, on a test daemon. Analytics answers here and sends nothing anywhere.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

// Chat routes can start idle provider discovery. Host CLIs may write their configuration into a test HOME.
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [], loginShellPath: false, providers: []})}});
after(() => server.close());
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const {daemon} = server.running;
const a = {accountId: 0};
const refused = async (call, code, message) => assert.deepEqual(await call().then(() => 'answered', error => [error.code, error.message]), [code, message]);

test('analytics answers locally: events are kept nowhere, an exception is logged, no flag is on', async () => {
  const sent = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => (sent.push(args), new Response('{}'));
  try {
    assert.equal(await caller.analytics.capture({accountId: 0, event: 'chat.started', properties: {model: 'x'}}), undefined);
    assert.equal(await caller.analytics.identify({accountId: 0, appVersion: '1.0.0'}), undefined);
    assert.equal(await caller.analytics.captureException({accountId: 0, name: 'TypeError', message: 'boom on the page'}), undefined);
    assert.equal(await caller.analytics.isFeatureEnabled({accountId: 0, key: 'anything'}), false);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent, [], 'nothing leaves the Mac');
  assert.ok(server.lines.some(line => line.lvl === 'error' && JSON.stringify(line).includes('boom on the page')));
});

test('analytics.isExperimentalEligible: no account is, with no canary build or experimental flag', async () => {
  assert.equal(await caller.analytics.isExperimentalEligible(a), false);
  await refused(() => caller.analytics.isExperimentalEligible({accountId: 7}), 'NOT_FOUND', 'Account not found');
});

test('uiAttention takes each surface\'s reports for a known account', async () => {
  assert.deepEqual(await caller.uiAttention.reportAgentManagerSessionAttention({accountId: 0, surfaceId: 'panel-1', focused: true, visible: true, sessionId: 's1', sequence: 1}), {ok: true});
  assert.deepEqual(await caller.uiAttention.reportAgentManagerSessionAttention({accountId: 0, surfaceId: 'panel-1', focused: false, visible: true, sequence: 2}), {ok: true});
  await assert.rejects(caller.uiAttention.reportAgentManagerSessionAttention({accountId: 0, surfaceId: '', focused: true, visible: true}), {code: 'BAD_REQUEST'});
  await refused(() => caller.uiAttention.reportAgentManagerSessionAttention({accountId: 7, surfaceId: 'panel-1', focused: true, visible: true}), 'NOT_FOUND', 'Account not found');
});

test('fullDiskAccess: no helper reads Messages, so the check is unknown and a request is refused', async () => {
  assert.deepEqual(await caller.fullDiskAccess.check(), {status: 'unknown'});
  await refused(() => caller.fullDiskAccess.request(), 'PRECONDITION_FAILED', 'Messages access isn’t available in this version of Aux yet.');
});

test('agentRuntime: nothing installed in a new home, and no job running', async () => {
  assert.deepEqual(await caller.agentRuntime.status(), {installed: false, version: null});
  assert.deepEqual(await caller.agentRuntime.job(), {state: 'idle'});
});

test("tabs.list asks each connected profile's extension for its tabs and resolves real Space metadata", async () => {
  // The CLI binding keeps the bridge's profile list it was made with, so the stand-ins go in before the first call.
  const {bridge} = daemon, real = {list: bridge.listConnectedProfiles, run: bridge.runCommand}, asked = [];
  let connected = [];
  bridge.listConnectedProfiles = () => connected;
  const folders = [{id: 'outer', title: 'Reading'}, {id: 'inner', title: 'Later', parentId: 'outer'}];
  bridge.runCommand = async (command, route) => {
    asked.push([command, route]);
    if (command.method === 'Aux.listTabs') {
      return {folders, items: [
        {id: 't1', targetId: 'x', url: 'https://example.com/', title: 'Example', faviconUrl: 'data:image/png;base64,AAA', active: true, windowId: 3, folderId: 'inner'},
        {id: 't2', targetId: 'y'},
      ]};
    }
    throw new Error(`Unsupported command: ${command.method}`);
  };
  try {
    await assert.rejects(caller.tabs.list(a), {code: 'PRECONDITION_FAILED'}, 'a reconnect must not erase the phone cache');
    connected = [{accountId: 0, connectionId: 'c1', profileId: 'Default', browserMode: 'default'}];
    const {profiles, spaces} = await caller.tabs.list(a);
    assert.equal(spaces, undefined, 'legacy browser fallback omits spaces array');
    assert.deepEqual(asked.filter(([command]) => command.method === 'Aux.listTabs'), [
      [{method: 'Aux.listTabs', params: {accountId: 0, includeFolders: true}}, {accountId: 0, profileId: 'Default', browserMode: 'default'}],
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(profiles[0].folders)), folders);
    assert.deepEqual(JSON.parse(JSON.stringify(profiles.flatMap(profile => profile.tabs ?? []))), [
      {id: 't1', url: 'https://example.com/', title: 'Example', faviconUrl: '', active: true, windowId: 3, folderId: 'inner'},
      {id: 't2', url: '', title: '', faviconUrl: '', active: false},
    ]);

    // Enriched Space sync: two isolated profiles + multi-Space profile split, sorted in Mac sidebar order.
    connected = [
      {accountId: 0, connectionId: 'c1', profileId: 'Profile 1', browserMode: 'default'},
      {accountId: 0, connectionId: 'c2', profileId: 'Default', browserMode: 'default'},
    ];
    bridge.runCommand = async (command, route) => {
      if (command.method === 'Aux.getOrganizationSyncState') {
        return {
          exportRevision: 9,
          groups: [
            {groupKey: 'default', isolated: false, contentLoaded: true},
            {groupKey: 'g-work', isolated: true, contentLoaded: true},
            {groupKey: 'g-finance', isolated: true, contentLoaded: false},
          ],
          spaces: [
            {
              spaceId: 'sp-work', groupKey: 'g-work', afterSpaceId: 'sp-main', name: 'Work', icon: 'glyph:work',
              theme: {version: 1, tint: '#1F62FF', tintStrength: 1},
            },
            {
              spaceId: 'sp-main', groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: 'glyph:home',
              theme: {version: 1, tint: '#0C0C0C', tintStrength: 1, colors: ['#0C0C0C', '#8BA8DE']},
              entries: [
                {entryId: 'f-home', kind: 'folder', pinned: false, parentId: null, afterId: null, title: 'Reading', titleMode: 'manual', keepInSpace: false},
                {entryId: 'e-home-tab', kind: 'tab', pinned: false, parentId: null, afterId: 'f-home', title: 'News', titleMode: 'automatic', launchUrl: 'https://news.ycombinator.com/', keepInSpace: false},
              ],
            },
            {
              spaceId: 'sp-research', groupKey: 'default', afterSpaceId: 'sp-work', name: 'Research', icon: '🔬',
              theme: {version: 1, tint: '#16C23C', tintStrength: 0.8},
              entries: [
                {entryId: 'f-res', kind: 'folder', pinned: false, parentId: null, afterId: null, title: 'Papers', titleMode: 'manual', keepInSpace: false},
                {entryId: 'e-res-tab', kind: 'tab', pinned: false, parentId: null, afterId: 'f-res', title: 'Arxiv', titleMode: 'automatic', launchUrl: 'https://arxiv.org/abs/1', keepInSpace: false},
              ],
            },
            {
              spaceId: 'sp-finance', groupKey: 'g-finance', afterSpaceId: 'sp-research', name: 'Finance', icon: 'glyph:finance',
              theme: {version: 1, tint: '#FF9200', tintStrength: 1},
            },
          ],
        };
      }
      if (command.method === 'Aux.routeBrowserLink') {
        if (route.profileId === 'Profile 1') {
          return {ok: true, profile: {id: 'Profile 1', name: 'Profile 1', spacesReady: true, spaces: [{id: 'sp-work', name: 'Work'}]}};
        }
        return {ok: true, profile: {id: 'Default', name: 'Default', spacesReady: true, spaces: [{id: 'sp-research', name: 'Research'}, {id: 'sp-main', name: 'Personal'}]}};
      }
      if (command.method === 'Aux.memorySpace') return {spaceId: 'sp-main', how: 'window', name: 'Personal'};
      if (command.method === 'Aux.listTabs') {
        if (route.profileId === 'Profile 1') {
          return {items: [{id: 'tw1', targetId: 'tw1', url: 'https://linear.app/', title: 'Linear', faviconUrl: 'https://linear.app/favicon.ico', active: true, windowId: 10}]};
        }
        return {
          folders: [{id: 'f-home', title: 'Reading'}, {id: 'f-res', title: 'Papers'}],
          items: [
            {id: 'tp1', targetId: 'tp1', url: 'https://example.com/a', title: 'Article', active: true, windowId: 1, folderId: 'f-home'},
            {id: 'tr1', targetId: 'tr1', url: 'https://arxiv.org/abs/1#top', title: 'Paper', active: false, windowId: 1},
            {id: 'tp2', targetId: 'tp2', url: 'https://unmatched.example/', title: 'Loose', faviconUrl: 'data:image/svg+xml,<svg/>', active: false, windowId: 1},
          ],
        };
      }
      throw new Error(`Unexpected command: ${command.method}`);
    };
    const enriched = await caller.tabs.list(a);
    // Older iOS sees unique profileIds with real Space names in sidebar order.
    assert.deepEqual(enriched.profiles.map(profile => ({profileId: profile.profileId, spaceId: profile.spaceId, label: profile.label, color: profile.color, order: profile.order})), [
      {profileId: 'Default', spaceId: 'sp-main', label: 'Personal · Research', color: undefined, order: 0},
      {profileId: 'Profile 1', spaceId: 'sp-work', label: 'Work', color: '#1f62ff', order: 1},
    ]);
    // Updated iOS gets individual Spaces in exact Mac sidebar order with icon/color, unloaded status, and split tabs/folders.
    assert.deepEqual(enriched.spaces.map(space => ({
      spaceId: space.spaceId,
      profileId: space.profileId,
      label: space.label,
      icon: space.icon,
      color: space.color,
      order: space.order,
      loaded: space.loaded,
      tabIds: space.tabs.map(tab => tab.id),
      folderIds: (space.folders ?? []).map(folder => folder.id),
    })), [
      {spaceId: 'sp-main', profileId: 'Default', label: 'Personal', icon: 'glyph:home', color: undefined, order: 0, loaded: true, tabIds: ['tp1', 'tp2'], folderIds: ['f-home']},
      {spaceId: 'sp-work', profileId: 'Profile 1', label: 'Work', icon: 'glyph:work', color: '#1f62ff', order: 1, loaded: true, tabIds: ['tw1'], folderIds: []},
      {spaceId: 'sp-research', profileId: 'Default', label: 'Research', icon: '🔬', color: '#16c23c', order: 2, loaded: true, tabIds: ['tr1'], folderIds: ['f-res']},
      {spaceId: 'sp-finance', profileId: 'sp-finance', label: 'Finance', icon: 'glyph:finance', color: '#ff9200', order: 3, loaded: false, tabIds: [], folderIds: []},
    ]);
    assert.equal(enriched.spaces[0].tabs[1].faviconUrl, '', 'data: favicons are stripped from spaces too');
    assert.equal(enriched.spaces[1].tabs[0].faviconUrl, 'https://linear.app/favicon.ico');

    const current = bridge.runCommand;
    connected.unshift(...['Old', 'Duplicate', 'Unknown'].map(profileId => ({accountId: 0, connectionId: profileId, profileId, browserMode: 'default'})));
    bridge.runCommand = async (command, route) => {
      if (command.method === 'Aux.routeBrowserLink') {
        if (route.profileId === 'Old') return {ok: true, profile: {spaces: [{id: 'orphan', name: 'Main'}]}};
        if (route.profileId === 'Duplicate') return {ok: true, profile: {spaces: [{id: 'sp-main', name: 'Main'}]}};
        if (route.profileId === 'Unknown') throw new Error('route unavailable');
      }
      return current(command, route);
    };
    const filtered = await caller.tabs.list(a);
    assert.deepEqual(filtered.spaces, enriched.spaces, 'hidden profiles and duplicate IDs do not change the sidebar');
    assert.equal(filtered.profiles.length, 5, 'tabs outside the sidebar remain reachable');

    const withOrphans = bridge.runCommand;
    for (const directory of [new Error('timed out'), new Error('ACCOUNT_CHANGED'), null, {}, {spaces: []},
      {spaces: [{spaceId: 'sp-main'}, null]}, {spaces: [{spaceId: 'sp-main'}, {spaceId: 'sp-main'}]}]) {
      bridge.runCommand = async (command, route) => {
        if (command.method !== 'Aux.getOrganizationSyncState') return withOrphans(command, route);
        if (directory instanceof Error) throw directory;
        return directory;
      };
      await assert.rejects(caller.tabs.list(a), {code: 'PRECONDITION_FAILED'}, 'incomplete membership must not become a profile list');
    }
    bridge.runCommand = withOrphans;
    assert.deepEqual((await caller.tabs.list(a)).spaces, enriched.spaces, 'normal refresh recovers after the directory is ready');
    bridge.runCommand = async command => {
      if (command.method === 'Aux.getOrganizationSyncState') return {spaces: []};
      if (command.method === 'Aux.listTabs') return {items: []};
      return {ok: true, profile: {spaces: [{id: 'removed', name: 'Main'}]}};
    };
    assert.deepEqual(await caller.tabs.list(a), {profiles: []}, 'an empty sidebar with no tabs is authoritative');

    bridge.runCommand = async (command, route) => {
      if (command.method === 'Aux.getOrganizationSyncState') throw new Error('This browser has no auxBrowserPreferences.getOrganizationSyncState.');
      if (command.method === 'Aux.routeBrowserLink') {
        return {ok: true, profile: {spaces: [{id: 'one', name: 'Main'}, {id: 'two', name: 'Main'}, {id: 'one', name: 'Main'}]}};
      }
      return current(command, route);
    };
    assert.deepEqual((await caller.tabs.list(a)).spaces.map(row => row.spaceId), ['one', 'two'], 'deduplicate IDs, never names');
  } finally {
    Object.assign(bridge, {listConnectedProfiles: real.list, runCommand: real.run});
  }
});

test('the chat routes: rows, search, state and the row actions', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Garden notes'});
  const get = target => server.authorized('GET', target), post = (target, body) => server.authorized('POST', target, {body});

  const recents = (await get('/session/for-chrome/recents?accountId=0')).body;
  assert.equal(recents.find(row => row.id === chat.id)?.title, 'Garden notes');
  assert.deepEqual((await get('/session/for-chrome/search?accountId=0&q=garden')).body.map(row => row.title), ['Garden notes']);
  assert.deepEqual((await get('/session/for-chrome/search?accountId=0')).body, {error: {code: 'BAD_REQUEST', message: 'q is required'}});
  assert.ok((await get('/session/recents?accountId=0')).body.some(item => item.id === chat.id));
  assert.equal((await get('/session/search?accountId=0&q=garden')).body[0]?.id, chat.id);
  assert.deepEqual((await get(`/sessions/${chat.id}/files?accountId=0`)).body, []);
  assert.deepEqual((await get('/sessions/missing/files?accountId=0')).body, {error: {code: 'NOT_FOUND', message: 'Session not found'}});

  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/rename?accountId=0`, {title: 'Seeds'})).body, {ok: true});
  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/rename?accountId=0`, {})).body, {error: {code: 'BAD_REQUEST', message: 'title is required'}});
  for (const action of ['pin', 'unpin', 'archive', 'unarchive']) assert.deepEqual((await post(`/session/for-chrome/${chat.id}/${action}?accountId=0`)).body, {ok: true}, action);
  // Full-text search reads the chats' messages, and this one has none.
  assert.deepEqual((await get('/session/for-chrome/search-chats?accountId=0&q=seeds')).body, {chats: []});
  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/move-to-project?accountId=0`, {projectId: 7})).body, {error: {code: 'BAD_REQUEST', message: 'projectId must be a string or null'}});
  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/mark-read?accountId=0`)).body, {ok: true});
  assert.deepEqual((await post('/session/for-chrome/mark-all-read?accountId=0')).body.count, 0);
  assert.deepEqual((await post('/session/for-chrome/missing/pin?accountId=0')).body, {error: {code: 'NOT_FOUND', message: 'Session not found'}});

  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/delete?accountId=0`)).body, {ok: true});
  assert.deepEqual((await get(`/session/for-chrome/${chat.id}/state?accountId=0`)).body, {state: 'deleted'});
});

test('a row action shows in the lists at once, and a chat moves out of its Project with projectId null', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Feed check'});
  const get = target => server.authorized('GET', target), post = (target, body) => server.authorized('POST', target, {body});
  // The chats feed lists a pinned chat under `pinned`, the rest under `recents`.
  const listed = async () => {
    const {pinned, recents} = (await get('/session/for-chrome/chats?accountId=0')).body;
    return [...pinned, ...recents].filter(item => item.id === chat.id).map(item => [item.title, item.pinned, pinned.includes(item)]);
  };
  await post(`/session/for-chrome/${chat.id}/rename?accountId=0`, {title: 'Renamed'});
  await post(`/session/for-chrome/${chat.id}/pin?accountId=0`);
  assert.deepEqual(await listed(), [['Renamed', true, true]]);
  await post(`/session/for-chrome/${chat.id}/archive?accountId=0`);
  assert.deepEqual(await listed(), [], 'archived chats leave the lists');
  assert.deepEqual((await post(`/session/for-chrome/${chat.id}/move-to-project?accountId=0`, {projectId: null})).body, {ok: true});
});

test('the help pages are public and served from the guides; the agent has no avatar yet', async () => {
  const guide = await server.ask('GET', '/help/channels-slack.md');
  assert.equal(guide.status, 200);
  assert.equal(guide.type, 'text/plain');
  assert.ok(String(guide.body).length > 0);
  assert.equal((await server.authorized('GET', '/help/no-such-file')).status, 404);
  assert.deepEqual((await server.authorized('GET', '/agent/for-chrome/avatar?accountId=0')).body, {error: {code: 'NOT_FOUND', message: 'The agent has no custom avatar.'}});
});

test('meta: callers on this Mac only, and a path never leaves what the chat may read (its folder and readable roots) or the account\'s folders', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Files'});
  const task = path.join(server.home, 'task', 'u', '0'), folder = path.join(task, 'sessions', chat.id);
  mkdirSync(path.join(folder, 'artifacts'), {recursive: true});
  writeFileSync(path.join(folder, 'artifacts', 'notes.md'), '# notes');
  const outside = mkdtempSync(path.join(os.tmpdir(), 'aux-meta-outside-'));
  writeFileSync(path.join(outside, 'secret.txt'), 'x');
  symlinkSync(path.join(outside, 'secret.txt'), path.join(folder, 'link.txt'));
  after(() => rmSync(outside, {recursive: true, force: true}));
  const resolve = async input => {
    const reply = await server.authorized('GET', `/trpc/meta.resolvePath?input=${encodeURIComponent(JSON.stringify(input))}`);
    return reply.body.result?.data ?? [reply.body.error?.data?.code, reply.body.error?.message];
  };
  assert.deepEqual(await resolve({accountId: 0, path: 'artifacts/notes.md', session: {id: chat.id}}), {absolutePath: path.join(await import('node:fs/promises').then(fs => fs.realpath(folder)), 'artifacts', 'notes.md')});
  // The chat's permission reads the account's task folder, so its memory is within what the chat may read (meta.ts).
  assert.deepEqual(await resolve({accountId: 0, path: '../../memory', session: {id: chat.id}}), {absolutePath: path.join(await import('node:fs/promises').then(fs => fs.realpath(task)), 'memory')});
  assert.deepEqual(await resolve({accountId: 0, path: path.join(outside, 'secret.txt')}), ['FORBIDDEN', 'Path is outside the allowed folders.']);
  assert.deepEqual(await resolve({accountId: 0, path: 'link.txt', session: {id: chat.id}}), ['FORBIDDEN', 'Path is outside the allowed folders.'], 'a link out is followed, then refused');
  assert.deepEqual(await resolve({accountId: 0, path: 'nothing.md', session: {id: chat.id}}), ['NOT_FOUND', 'File not found']);
  assert.deepEqual(await resolve({accountId: 0, path: 'a.md', session: {id: 'no-such-chat'}}), ['NOT_FOUND', 'Session not found']);
  assert.deepEqual(await resolve({accountId: 7, path: 'a.md'}), ['NOT_FOUND', 'Account not found']);
  const apps = await server.authorized('GET', `/trpc/meta.listOpenApps?input=${encodeURIComponent(JSON.stringify({accountId: 0, path: 'artifacts/notes.md', session: {id: chat.id}}))}`);
  assert.deepEqual(apps.body.result?.data, {apps: []}, 'no macOS utilities outside Aux');
  const outsideApps = await server.authorized('GET', `/trpc/meta.listOpenApps?input=${encodeURIComponent(JSON.stringify({accountId: 0, path: path.join(outside, 'secret.txt'), session: {id: chat.id}}))}`);
  assert.deepEqual([outsideApps.body.error?.data?.code, outsideApps.body.error?.message], ['FORBIDDEN', 'Path is outside the allowed folders.']);
  await refused(() => caller.meta.resolvePath({accountId: 0, path: 'artifacts/notes.md', session: {id: chat.id}}), 'FORBIDDEN', 'Forbidden');
});

function developerHome(t, prefix) {
  const {home, remove} = tempHome(prefix), shell = path.join(home, 'login-shell');
  const env = {HOME: home, SHELL: shell, CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', XDG_CONFIG_HOME: ''};
  const saved = Object.keys(env).map(key => [key, process.env[key]]);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    remove();
  });
  return {home, shell};
}

test('developers: a tool that is not installed is refused; general writes the shared folder and says so; a folder set in the user\'s shell is found', async t => {
  const {home, shell} = developerHome(t, 'aux-dev-home-');
  // Only the user's shell sets a custom CLAUDE_CONFIG_DIR.
  const claude = path.join(home, 'dotfiles', 'claude');
  // It runs the script it is given (`-ic <script>`) without an interactive shell's job control: under the test runner, which
  // may hold a terminal, an interactive /bin/sh in the background can be stopped by the terminal and the probe time out.
  writeFileSync(shell, `#!/bin/sh\nCLAUDE_CONFIG_DIR='${claude}'\nexport CLAUDE_CONFIG_DIR\nshift\nexec /bin/sh -c "$1"\n`, {mode: 0o755});
  await refused(() => caller.developers.installAuxBrowserSkill({id: 'cursor'}), 'NOT_FOUND', 'Agent is not installed');
  const shared = await caller.developers.installAuxBrowserSkill({id: 'general'});
  assert.deepEqual([shared.paths, shared.version, shared.toast.title], [[path.join(home, '.agents/skills/aux-browser/SKILL.md')], 3, 'Skill installed to the shared skills folder.']);
  mkdirSync(path.join(home, '.cursor'));
  mkdirSync(claude, {recursive: true});
  const found = await caller.developers.checkAgentInstallations();
  assert.deepEqual(found.agents.filter(agent => agent.installed).map(agent => [agent.id, agent.dir.config]), [['claude-code', claude], ['cursor', path.join(home, '.cursor')]]);
  const all = await caller.developers.installAuxBrowserSkill({id: 'general'});
  assert.deepEqual(all.paths, [path.join(claude, 'skills/aux-browser/SKILL.md'), path.join(home, '.cursor/skills/aux-browser/SKILL.md'), path.join(home, '.agents/skills/aux-browser/SKILL.md')]);
  assert.equal(all.toast.title, 'Skill installed to Claude Code and Cursor.');
  if (process.platform === 'darwin' && process.arch === 'arm64') await refused(() => caller.developers.installCli(), 'PRECONDITION_FAILED', 'This Aux app is missing its bundled CLI.');
});

test('developers: a login shell that takes longer than 5 s (a busy Mac, a heavy setup) still gives its folders', async t => {
  const {home, shell} = developerHome(t, 'aux-dev-slow-');
  const claude = path.join(home, 'dotfiles', 'claude');
  writeFileSync(shell, `#!/bin/sh\n/bin/sleep 5.5\nCLAUDE_CONFIG_DIR='${claude}'\nexport CLAUDE_CONFIG_DIR\nshift\nexec /bin/sh -c "$1"\n`, {mode: 0o755});
  mkdirSync(claude, {recursive: true});
  const found = await caller.developers.checkAgentInstallations();
  assert.deepEqual(found.agents.filter(agent => agent.installed).map(agent => [agent.id, agent.dir.config]), [['claude-code', claude]]);
});

test('onboarding: browsers and their profiles, password managers by extension, and the sites Aux\'s history shows', async () => {
  const detect = await import(new URL('../src/onboarding/detect.ts', import.meta.url).href);
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-onboarding-'));
  after(() => rmSync(root, {recursive: true, force: true}));
  // Local State's order first, then the others it knows; a folder that is gone is left out.
  mkdirSync(path.join(root, 'Default')), mkdirSync(path.join(root, 'Profile 2'));
  // A profile's signed-in account is its email; a name that is not an address is not offered as one.
  writeFileSync(path.join(root, 'Local State'), JSON.stringify({profile: {profiles_order: ['Profile 2'], info_cache: {Default: {name: 'Me', user_name: ' me@example.com '}, 'Profile 2': {name: 'Work', user_name: 'not an address'}, 'Profile 9': {name: 'Gone'}}}}));
  assert.deepEqual(detect.chromiumProfiles(root).map(profile => [profile.id, profile.name, profile.email]), [['Profile 2', 'Work', undefined], ['Default', 'Me', 'me@example.com']]);
  assert.deepEqual(detect.newestEmails([{email: 'old@example.com', activeTime: 1}, {}, {email: 'new@example.com', activeTime: 9}, {email: 'OLD@example.com', activeTime: 5}]), ['new@example.com', 'OLD@example.com'], 'newest first, each once');
  mkdirSync(path.join(root, 'Default', 'Extensions', 'nngceckbapebfimnlniiiahkandclblb'), {recursive: true});
  writeFileSync(path.join(root, 'Profile 2', 'Secure Preferences'), JSON.stringify({extensions: {settings: {aeblfdkhhhdcdjpifhhbdiojplfjncoa: {}}}}));
  assert.deepEqual([detect.hasExtension(path.join(root, 'Default'), 'nngceckbapebfimnlniiiahkandclblb'), detect.hasExtension(path.join(root, 'Profile 2'), 'aeblfdkhhhdcdjpifhhbdiojplfjncoa'), detect.hasExtension(path.join(root, 'Default'), 'aeblfdkhhhdcdjpifhhbdiojplfjncoa')], [true, true, false]);

  // A History: github.com on six days, a shortener, a host seen once, and a local page.
  const profile = path.join(root, 'aux-profile'), now = Date.UTC(2026, 10, 13, 12), webkit = ms => (ms + 11_644_473_600_000) * 1000;
  mkdirSync(profile);
  const database = new DatabaseSync(path.join(profile, 'History'));
  database.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, hidden INTEGER DEFAULT 0); CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, visit_duration INTEGER, transition INTEGER); CREATE TABLE keyword_search_terms (keyword_id INTEGER, url_id INTEGER, term TEXT);');
  const add = (url, day, transition = 0) => {
    const {lastInsertRowid} = database.prepare('INSERT INTO urls (url) VALUES (?)').run(url);
    database.prepare('INSERT INTO visits (url, visit_time, visit_duration, transition) VALUES (?, ?, ?, ?)').run(lastInsertRowid, webkit(now - day * 86_400_000), 5_000_000, transition);
  };
  for (let day = 0; day < 6; day++) for (const page of ['/aux/pulls', '/aux/issues']) add(`https://github.com${page}`, day, day === 0 ? 1 : 0);
  for (let day = 0; day < 6; day++) add('https://bit.ly/x', day);
  add('https://example.com/', 1);
  add('http://localhost:3000/', 1);
  database.close();
  const found = detect.analyzeUserApps({days: 30, limit: 10}, {profiles: [profile], now});
  assert.deepEqual(found.apps.map(app => [app.host, app.visits, app.activeDays, app.typedVisits, app.score]), [['github.com', 12, 6, 2, Math.round(6 * Math.log(13) * 10) / 10]]);
  assert.deepEqual([found.scannedVisits, found.totalVisits, found.droppedHosts, found.window.days], [20, 19, 2, 30]);
  assert.deepEqual(found.apps[0].topPaths, [{path: '/aux', visits: 12}]);
});

test('the previews check their query, their Project or chat, and where the file is', async () => {
  const get = target => server.authorized('GET', target).then(reply => [reply.status, reply.body]);
  assert.deepEqual(await get('/project/p1/file-preview?accountId=0&kind=thumbnail'), [400, {error: {code: 'BAD_REQUEST', message: 'Invalid Project file preview request'}}]);
  assert.deepEqual(await get('/project/p1/file-preview?accountId=0&kind=large&path=a.png'), [400, {error: {code: 'BAD_REQUEST', message: 'Invalid Project file preview request'}}]);
  assert.deepEqual(await get('/project/p1/file-preview?accountId=0&kind=icon&path=a.png'), [404, {error: {code: 'NOT_FOUND', message: 'Project file not found'}}]);
  const chat = await caller.sessions.create({accountId: 0, title: 'Previews'});
  for (const asked of ['notes.md', '../x', '/etc/hosts', 'artifacts/../../x']) {
    assert.deepEqual(await get(`/session/${chat.id}/artifact-preview?accountId=0&kind=icon&path=${encodeURIComponent(asked)}`), [404, {error: {code: 'NOT_FOUND', message: 'Artifact preview not found'}}], asked);
  }
});

test('the MCP sign-in callback needs its state; the access token needs a signed-in account', async () => {
  const callback = await server.ask('GET', '/mcp/oauth/callback?state=nothing-started&code=x');
  assert.equal(callback.status, 400);
  assert.match(String(callback.body), /<title>Aux MCP connection failed<\/title>.*Authorization failed\. Return to Aux and try again\./s);
  const token = target => server.authorized('GET', target).then(reply => [reply.status, reply.body]);
  assert.deepEqual(await token('/auth/access-token?accountId=0'), [401, {error: 'Sign in to continue.'}]);
  assert.deepEqual(await token('/auth/access-token?accountId=abc'), [400, {error: 'accountId must be a non-negative integer'}]);
  // Signed out is an answer, logged where it is decided; a malformed request is still an error.
  const logged = server.lines.filter(line => /^GET \/auth\/access-token – HTTP /.test(line.msg)).map(line => [line.lvl, line.msg.match(/HTTP (\d+)/)[1]]);
  assert.deepEqual(logged, [['error', '400']]);
  assert.ok(server.lines.some(line => line.msg === 'access token unavailable' && line.lvl === 'info'));
  assert.deepEqual(await token('/auth/access-token?accountId=7'), [404, {error: 'Account not found'}]);
});

test('the Library: open a chat\'s folder, stop all, archive all, and a popover\'s button', async () => {
  const post = (target, body) => server.authorized('POST', target, body === undefined ? {} : {body}).then(reply => [reply.status, reply.body]);
  const chat = await caller.sessions.create({accountId: 0, title: 'Library'}), folder = path.join(server.home, 'task', 'u', '0', 'sessions', chat.id);
  mkdirSync(path.join(folder, 'artifacts'), {recursive: true});
  writeFileSync(path.join(folder, 'notes.md'), 'x');
  const open = body => post(`/session/for-chrome/${chat.id}/open-folder?accountId=0`, body);
  assert.deepEqual(await post('/session/for-chrome/missing/open-folder?accountId=0'), [404, {error: {code: 'NOT_FOUND', message: 'Session not found'}}]);
  assert.deepEqual(await open({path: '  '}), [400, {error: {code: 'BAD_REQUEST', message: 'Invalid session open-folder request'}}]);
  assert.deepEqual(await open({path: '../..'}), [403, {error: {code: 'FORBIDDEN', message: 'Folder is outside the session directory'}}]);
  assert.deepEqual(await open({path: 'nothing'}), [404, {error: {code: 'NOT_FOUND', message: 'Folder not found'}}]);
  assert.deepEqual(await open({path: 'notes.md'}), [400, {error: {code: 'BAD_REQUEST', message: 'Path is not a folder'}}]);
  // CORE-4: a chat file through the route, read by the real path that was checked: one range, and a HEAD with no body.
  writeFileSync(path.join(folder, 'artifacts', 'clip.txt'), 'abcdefghij');
  const content = `/sessions/${chat.id}/files/content?accountId=0&path=artifacts/clip.txt`;
  const part = await server.authorized('GET', content, {headers: {range: 'bytes=2-4'}});
  assert.deepEqual([part.status, part.text, part.headers['content-range']], [206, 'cde', 'bytes 2-4/10']);
  const head = await server.authorized('HEAD', content);
  assert.deepEqual([head.status, head.headers['content-length'], head.text], [200, '10', '']);

  assert.deepEqual(await post('/session/for-chrome/stop-all?accountId=0'), [200, {stopped: 0}], 'no chat runs or waits');
  const before = (await post('/session/for-chrome/archive-all-chats?accountId=0'))[1];
  assert.ok(before.count >= 1 && before.sessions.some(session => session.id === chat.id && typeof session.archivedAt === 'string'));
  assert.equal(new Set(before.sessions.map(session => session.archivedAt)).size, 1, 'one archive time');
  assert.deepEqual(await post('/session/for-chrome/archive-all-chats?accountId=0'), [200, {count: 0, sessions: []}]);

  const press = (body, query = '?accountId=0') => post(`/session/for-chrome/resolve-popover-action${query}`, body);
  assert.deepEqual(await press({sessionId: chat.id, popoverId: ''}), [400, {error: {code: 'BAD_REQUEST', message: 'Invalid popover action request'}}]);
  assert.deepEqual(await press({sessionId: chat.id, popoverId: 'call-1', actionId: 'review'}, ''), [400, {error: {code: 'BAD_REQUEST', message: 'accountId is required'}}]);
  assert.deepEqual(await press({sessionId: chat.id, popoverId: 'call-1', actionId: 'review', accountId: 7}, ''), [404, {error: {code: 'NOT_FOUND', message: 'Account not found'}}]);
  assert.deepEqual(await press({sessionId: 'missing', popoverId: 'call-1', actionId: 'review'}), [404, {error: {code: 'NOT_FOUND', message: 'Session not found'}}]);
  assert.deepEqual(await press({sessionId: chat.id, popoverId: 'call-1', actionId: 'answer'}), [200, {clientAction: 'open-url', granted: false, url: `chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm/main.html#/u/0/tasks/${chat.id}`}]);
  assert.deepEqual(await press({sessionId: chat.id, popoverId: 'call-1', actionId: 'approve'}), [404, {error: {code: 'NOT_FOUND', message: 'Popover not found'}}], 'not waiting on anything');
});

test('capture: PNGs decode and encode, tiles cover the page once, and a capture always detaches', async () => {
  const {decodePng, encodePng} = await import(new URL('../src/capture/png.ts', import.meta.url).href);
  const {joinTiles, tileTops, viewport, onTarget} = await import(new URL('../src/capture/capture.ts', import.meta.url).href);
  const image = (width, height, fill) => ({width, height, pixels: Buffer.alloc(width * height * 4, fill)});
  const round = decodePng(encodePng({width: 3, height: 2, pixels: Buffer.from([...Array(24).keys()])}));
  assert.deepEqual([round.width, round.height, [...round.pixels]], [3, 2, [...Array(24).keys()]]);

  assert.deepEqual(tileTops(1000, 400, 201), [0, 199, 398, 597, 600]);
  assert.deepEqual(tileTops(300, 400, 201), [0]);
  // A view no taller than the overlap, or none, would never move down the page: refused instead of looping for ever.
  for (const view of [150, 202, 0, Number.NaN]) assert.throws(() => tileTops(1000, view, 202), {code: 'BAD_REQUEST', message: /too short to capture the whole page/});
  assert.deepEqual(tileTops(206, 203, 202), [0, 1, 2, 3]);
  assert.deepEqual(tileTops(100, 150, 202), [0], 'a page that fits a short window is one tile');
  // Two tiles at a 2× ratio: the second only fills what the first left.
  const joined = joinTiles([image(4, 8, 1), image(4, 8, 2)], [0, 2], 2, 6);
  assert.deepEqual([joined.width, joined.height], [4, 12]);
  assert.deepEqual([joined.pixels[0], joined.pixels[(7 * 4) * 4], joined.pixels[(8 * 4) * 4], joined.pixels[(11 * 4) * 4]], [1, 1, 2, 2]);

  const sent = [], png = encodePng(image(2, 2, 9)).toString('base64');
  const cdp = {send: async (method, params, sessionId) => {
    sent.push([method, sessionId]);
    if (method === 'Target.attachToTarget') return {sessionId: 's1'};
    if (method === 'Page.captureScreenshot') return {data: png};
    return {result: {value: true}};
  }};
  const {dataUrl} = await viewport(cdp, {targetId: 't1', documentCapability: '7c9e6679-7425-40de-944b-e07fc1f0b4a1'});
  assert.equal(dataUrl, `data:image/png;base64,${png}`);
  assert.deepEqual(sent.map(([method]) => method), ['Target.attachToTarget', 'Page.enable', 'Runtime.enable', 'Runtime.evaluate', 'Page.captureScreenshot', 'Runtime.evaluate', 'Target.detachFromTarget']);
  assert.ok(sent.slice(1, -1).every(([, sessionId]) => sessionId === 's1'));

  const closed = {send: async method => {
    if (method === 'Target.attachToTarget') throw new Error('Target closed.');
    return {};
  }};
  await assert.rejects(onTarget(closed, {targetId: 'gone', documentCapability: 'x'}, async () => {}), {code: 'NOT_FOUND', message: 'Target closed.'});
  sent.length = 0;
  const refusing = {...cdp, send: async (method, params, sessionId) => (method === 'Page.enable' ? Promise.reject(new Error('stale capability')) : cdp.send(method, params, sessionId))};
  await assert.rejects(viewport(refusing, {targetId: 't1', documentCapability: 'x'}), /stale capability/);
  assert.equal(sent.at(-1)[0], 'Target.detachFromTarget', 'detached after a refusal');
});

test('the Library\'s decided differences: Stop all and Archive all take chats waiting on the person too', async () => {
  const post = target => server.authorized('POST', target).then(reply => reply.body);
  const make = async (title, status) => {
    const chat = await caller.sessions.create({accountId: 0, title});
    if (status) await caller.sessions.update({accountId: 0, sessionId: chat.id, status});
    return chat.id;
  };
  await post('/session/for-chrome/archive-all-chats?accountId=0');
  const ids = [await make('Running', 'running'), await make('Waiting', 'suspended'), await make('Idle')];
  assert.deepEqual(await post('/session/for-chrome/stop-all?accountId=0'), {stopped: 2}, 'running and waiting, not idle');
  const heard = [], off = server.running.daemon.bus.on('session:updated', ({data}) => heard.push(data.sessionId));
  const archived = await post('/session/for-chrome/archive-all-chats?accountId=0');
  off();
  assert.deepEqual(archived.sessions.map(session => session.id).sort(), [...ids].sort());
  assert.deepEqual(heard.sort(), [...ids].sort(), 'CORE-6: each chat is announced once');
});

test('the popover\'s Approve on an Ask Aux chat through a local agent CLI grants read-only requests only (kept as today)', async () => {
  const store = server.running.daemon.lifecycle.sessions;
  /** A chat waiting on an approval for `scope`, made the way the engine leaves one. */
  const waiting = async (scope, fields) => {
    const chat = await caller.sessions.create({accountId: 0, title: 'Ask Aux', ...fields});
    store.update(0, chat.id, {status: 'suspended', suspension: {id: 'card-1', kind: 'approval', toolCallId: 'call-1', request: {scope}, beforeExecution: true, createdAt: new Date().toISOString()}});
    return chat.id;
  };
  const press = (sessionId, body) => server.authorized('POST', '/session/for-chrome/resolve-popover-action?accountId=0', {body: {sessionId, popoverId: 'call-1', actionId: 'approve', ...body}}).then(reply => [reply.status, reply.body]);
  const cli = {ephemeral: true, model: {provider: 'claude-code', modelId: 'default', thinkingLevel: 'off', fastMode: false}};
  const change = await waiting({type: 'tool', tool: 'bash', args: {command: 'make'}}, cli);
  assert.deepEqual(await press(change, {actionId: 'answer'}), [200, {clientAction: 'open-url', granted: false, url: `chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm/main.html#/u/0/tasks/${change}`}]);
  assert.deepEqual(await press(change, {popoverId: 'call-2'}), [404, {error: {code: 'NOT_FOUND', message: 'Popover not found'}}]);
  assert.deepEqual(await press(change, {actionId: 'dance'}), [400, {error: {code: 'BAD_REQUEST', message: 'Invalid popover action'}}]);
  assert.equal((await press(change))[1].granted, false, 'a change is denied; it is approved in the chat itself');
  assert.deepEqual(store.get(0, change).suspension?.response, {verdict: 'deny'}, 'the answer is kept on the request until the chat continues');
  assert.equal((await press(await waiting({type: 'file', path: '/tmp/notes.md', mode: 'read'}, cli)))[1].granted, true, 'a read-only request is granted');
  assert.equal((await press(await waiting({type: 'tool', tool: 'bash', args: {command: 'make'}}, {})))[1].granted, true, 'any other chat\'s Approve allows');
  const denied = await waiting({type: 'tool', tool: 'bash', args: {command: 'make'}}, {});
  assert.equal((await press(denied, {actionId: 'deny'}))[1].granted, false);
});

test('a chat\'s socket: its record on open, each change after, and an error for a chat that is not there', async () => {
  const token = await server.token(), chat = await caller.sessions.create({accountId: 0, title: 'Live'});
  const open = id => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws/sessions/${id}?accountId=0`, `aux.daemon.auth.${token}`), got = [];
    let closed;
    const done = new Promise(resolve => (closed = resolve));
    socket.onmessage = event => got.push(JSON.parse(String(event.data)));
    socket.onclose = event => closed(event.code);
    const next = async count => {
      for (let tries = 0; got.length < count && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 10));
      return got.slice(0, count);
    };
    return {socket, got, next, done};
  };
  const live = open(chat.id);
  const [snapshot] = await live.next(1);
  assert.deepEqual([snapshot.op, snapshot.session.id, 'systemPrompt' in snapshot.session], ['snapshot', chat.id, false]);
  await caller.sessions.update({accountId: 0, sessionId: chat.id, title: 'One'});
  await caller.sessions.update({accountId: 0, sessionId: chat.id, title: 'Two'});
  const [, update] = await live.next(2);
  assert.deepEqual([update.op, update.session.title], ['update', 'Two']);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(live.got.length, 2, 'two changes within 16 ms are one update');
  await caller.sessions.delete({accountId: 0, sessionId: chat.id});
  assert.equal((await live.next(3))[2].code, 'NOT_FOUND');
  assert.equal(await live.done, 1008);

  const missing = open('no-such-chat');
  assert.deepEqual(await missing.next(1), [{op: 'error', message: 'Session not found: no-such-chat'}]);
  assert.equal(await missing.done, 1008);
});

test('a procedure answering NOT_FOUND (a chat deleted elsewhere) is logged as an answer; a refused request is still an error', async () => {
  const logged = procedure => server.lines.filter(line => line.msg.startsWith(`tRPC ${procedure} – `)).map(line => [line.lvl, line.msg.split(' – ')[1]]);
  await assert.rejects(caller.sessions.get({...a, sessionId: 'deleted-elsewhere'}), error => error.code === 'NOT_FOUND');
  await assert.rejects(caller.sessions.messages({...a}), error => error.code === 'BAD_REQUEST');
  assert.deepEqual([logged('sessions.get').at(-1), logged('sessions.messages').at(-1)], [['info', 'NOT_FOUND'], ['error', 'BAD_REQUEST']]);
  // A service's 404, mapped to NOT_FOUND, is still an error, logged with the failure it came from.
  const {createCore} = await import(new URL('../src/trpc/core.ts', import.meta.url).href);
  const lines = [], log = level => (message, fields) => void lines.push([level, message, fields?.error]);
  const core = createCore({logger: {debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error')}});
  const upstream = Object.assign(new Error('No such share'), {status: 404});
  const failing = core.createCallerFactory(core.router({gone: core.publicProcedure.query(() => { throw upstream; })}))({});
  await assert.rejects(failing.gone(), error => error.code === 'NOT_FOUND');
  assert.deepEqual(lines, [['error', lines[0]?.[1], upstream]]);
  assert.match(lines[0][1], /^tRPC gone – NOT_FOUND – /);
  // The daemon's own refusals are answers, at info with their words; a failure of its own is an error with its stack.
  const {DaemonError} = await import(new URL('../src/errors.ts', import.meta.url).href);
  const {TRPCError} = await import('@trpc/server');
  const bug = new TypeError('x is undefined');
  const throwing = core.createCallerFactory(core.router({
    small: core.publicProcedure.mutation(() => { throw new DaemonError('PRECONDITION_FAILED', 'Nothing to compact', {appCode: 'NOTHING_TO_COMPACT'}); }),
    busy: core.publicProcedure.mutation(() => { throw new TRPCError({code: 'CONFLICT', message: 'Already running.'}); }),
    broken: core.publicProcedure.mutation(() => { throw bug; }),
    unconfirmed: core.publicProcedure.mutation(() => { throw new TRPCError({code: 'TIMEOUT', message: 'GitHub did not confirm the issue.'}); }),
    unparsed: core.publicProcedure.mutation(() => { throw new TRPCError({code: 'PARSE_ERROR', message: 'Bad JSON.'}); }),
  }))({});
  lines.length = 0;
  for (const call of [throwing.small, throwing.busy, throwing.broken, throwing.unconfirmed, throwing.unparsed]) await assert.rejects(call());
  assert.deepEqual(lines.map(([level, message, error]) => [level, message.split(' – ')[1], typeof error === 'string' ? error : error?.message]),
    [['info', 'PRECONDITION_FAILED', 'Nothing to compact'], ['info', 'CONFLICT', 'Already running.'], ['error', 'INTERNAL_SERVER_ERROR', bug.message],
      ['error', 'TIMEOUT', 'GitHub did not confirm the issue.'], ['error', 'PARSE_ERROR', 'Bad JSON.']]);
  assert.equal(lines[2][2], bug);
});

test('the feedback route is not offered: an unknown path\'s answer, and nothing is sent anywhere', async () => {
  const sent = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => (sent.push(args), new Response('{}'));
  try {
    const reply = await server.authorized('POST', '/voc/feedback?accountId=0', {body: {message: 'hi'}});
    assert.deepEqual([reply.status, reply.body], [404, {error: {code: 'NOT_FOUND', message: 'API not found'}}]);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent, []);
});
