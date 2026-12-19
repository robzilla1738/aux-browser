// The per-Space sync choices made on this Mac (src/sync/space-sync-choices.ts) and how organization sync's Spaces scope
// reads them with each export (src/sync/organization.ts).
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, mkdirSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createSpaceSyncChoices, SPACE_SYNC_FILE} = await import(new URL('../src/sync/space-sync-choices.ts', import.meta.url).href);
const {createOrganizationRuntime} = await import(new URL('../src/sync/organization.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-space-choices-'));
after(() => rmSync(root, {recursive: true, force: true}));
const WORK = '00000000-0000-4000-8000-000000000002', HOME = '00000000-0000-4000-8000-000000000001';

test('choices are kept per account, each with when it was made, in a file only the owner reads; concurrent changes all land', async () => {
  let time = 100, writes = 0;
  const controlRoot = accountId => path.join(root, 'a', `u/${accountId}`);
  const choices = createSpaceSyncChoices({controlRoot, write: action => (writes++, action()), now: () => time++});
  assert.deepEqual(await choices.read(0), {});
  await Promise.all([choices.set(0, {[WORK]: false}), choices.set(0, {[HOME]: true})]);
  assert.deepEqual(await choices.read(0), {[WORK]: {sync: false, setAt: 100}, [HOME]: {sync: true, setAt: 101}});
  assert.equal(statSync(path.join(controlRoot(0), SPACE_SYNC_FILE)).mode & 0o777, 0o600);
  assert.equal(writes, 2, 'each write goes through the host\'s write boundary');
  assert.deepEqual(await choices.read(1), {});
});

test('choices sync is done with leave the file only as they were read; one made since stays', async () => {
  let time = 500;
  const controlRoot = () => path.join(root, 'e');
  const choices = createSpaceSyncChoices({controlRoot, write: action => action(), now: () => time++});
  await choices.set(0, {[WORK]: false, [HOME]: false});
  const read = await choices.read(0);
  await choices.set(0, {[HOME]: true});
  await choices.forget(0, read);
  assert.deepEqual(await choices.read(0), {[HOME]: {sync: true, setAt: 501}});
});

test('a choices file that can\'t be read is an error, never "sync everything"', async () => {
  const controlRoot = () => path.join(root, 'b');
  mkdirSync(controlRoot(), {recursive: true});
  writeFileSync(path.join(controlRoot(), SPACE_SYNC_FILE), '{"version":1,"spaces":{"x":{"sync":"no"}}}');
  const choices = createSpaceSyncChoices({controlRoot, write: action => action()});
  await assert.rejects(choices.read(0), {code: 'SPACE_CHOICES_INVALID'});
  await assert.rejects(choices.set(0, {[WORK]: true}), {code: 'SPACE_CHOICES_INVALID'});
});

test('the Spaces scope exports the choices with the browser\'s state; the settings scope does not, and the browser answers Settings without sync', async () => {
  const commands = [];
  const runtime = createOrganizationRuntime({
    drive: {head: async () => null, download: async () => { throw Error('unexpected'); }, upload: async () => true, remove: async () => true},
    identity: () => ({userId: 'u', createdAt: 'x', generation: 1, enabled: false}),
    profiles: () => [{profileId: 'p', browserMode: 'default'}], profilePath: () => '/x/Default',
    command: async (method, params) => (commands.push([method, params]), {exportRevision: 1, groups: [], spaces: []}),
    controlRoot: () => path.join(root, 'c'), spaceChoices: async () => ({[WORK]: {sync: false, setAt: 1}}), forgetSpaceChoices: async () => {},
    onSettled: () => {}, log: () => {},
  });
  assert.equal(runtime.syncsSpaces(0), false);
  assert.deepEqual(await runtime.browser(0).export(), {exportRevision: 1, groups: [], spaces: []});
  assert.deepEqual(commands, [['Aux.getOrganizationSyncState', {}]]);
  assert.equal(await runtime.settled(0), null, 'no pass has settled');
});

test('a Space kept by the choices made here is never uploaded by the Spaces scope; the one beside it is', async () => {
  const uploads = [];
  const space = (spaceId, afterSpaceId) => ({spaceId, groupKey: 'default', afterSpaceId, name: spaceId, icon: '', theme: null, mode: 'system', entries: [], bookmarks: []});
  const runtime = createOrganizationRuntime({
    drive: {head: async () => null, download: async () => { throw Error('unexpected'); }, upload: async (_accountId, file) => (uploads.push(file), true), remove: async () => true},
    identity: (_accountId, scope) => ({userId: 'u', createdAt: 'x', generation: 1, enabled: scope === 'spaces'}),
    profiles: () => [{profileId: 'p', browserMode: 'default'}], profilePath: () => '/x/Default',
    command: async () => ({exportRevision: 1, groups: [{groupKey: 'default', isolated: false, contentLoaded: true}], spaces: [space(HOME, null), space(WORK, HOME)],
      deletedSpaces: [], windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}}),
    controlRoot: () => path.join(root, 'd'), spaceChoices: async () => ({[WORK]: {sync: false, setAt: 1}}), forgetSpaceChoices: async () => {},
    onSettled: () => {}, log: () => {},
  });
  await runtime.trigger(0);
  assert.ok(uploads.includes(`browser/organization/v1/spaces/${HOME}.json.gz`));
  assert.ok(!uploads.some(file => file.includes(WORK)));
  const settled = await runtime.settled(0);
  assert.deepEqual([settled.registers[WORK].v, settled.exported[WORK]], [false, {sync: false, setAt: 1}]);
  runtime.stop(0);
});
