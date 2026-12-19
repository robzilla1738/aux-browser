import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeOrganizationFile, encodeOrganizationFile, mergeOrganization, organizationFiles,
  planOrganizationOps, register} from './stores/organizationSyncMerge.mjs';
import {stampOrganizationExport} from './stores/organizationSyncExport.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clock = {t: 10, d: 'device-a'};
const tab = n => ({entryId: id(n), kind: 'tab', pinned: true, parentId: null, afterId: null,
  title: 'Page', titleMode: 'automatic', launchUrl: 'https://example.org/', keepInSpace: false, hasLiveTab: true});
const exported = () => ({exportRevision: 1,
  groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
  spaces: [{spaceId: id(1), groupKey: 'default', afterSpaceId: null, name: 'Work', icon: '', theme: null,
    mode: 'system', bookmarkHome: true, entries: [tab(2)], bookmarks: []}], deletedSpaces: [],
  windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}});

test('both Capsule frames sync through a legacy-compatible register', () => {
  const standard = exported();
  const capsule = {...standard, windowStyle: 'standard-capsule'};
  const glass = {...capsule, windowStyle: 'glass-capsule'};
  const base = stampOrganizationExport(mergeOrganization(), null, capsule, clock);
  assert.deepEqual(base.account.windowStyle, {v: 'capsule', ...clock, capsuleFrame: 'standard'});
  const edit = stampOrganizationExport(base, capsule, glass, {t: 11, d: 'device-a'});
  const received = decodeOrganizationFile(encodeOrganizationFile(organizationFiles(edit).account));
  assert.equal(received.ok, true);
  assert.deepEqual(received.doc.windowStyle, {v: 'capsule', t: 11, d: 'device-a', capsuleFrame: 'glass'});
  const remote = mergeOrganization({accounts: [received.doc]});
  const plan = planOrganizationOps(remote, capsule).ops.filter(op => op.op === 'setWindowStyle');
  assert.deepEqual(plan, [{op: 'setWindowStyle', style: 'glass-capsule'}]);
  const legacy = {...capsule, windowStyle: 'capsule'};
  const migrated = stampOrganizationExport(remote, legacy, capsule, {t: 12, d: 'device-b'});
  assert.deepEqual(migrated.account.windowStyle, received.doc.windowStyle);
  const legacyOnly = stampOrganizationExport(mergeOrganization(), null, legacy, clock);
  assert.deepEqual(stampOrganizationExport(legacyOnly, legacy, capsule, {t: 12, d: 'device-b'}), legacyOnly);
  assert.equal(planOrganizationOps(legacyOnly, glass).ops.some(op => op.op === 'setWindowStyle'), false);
});

test('native export stamps actual edits without turning tab activity or page titles into edits', () => {
  const before = exported(), base = stampOrganizationExport(mergeOrganization(), null, before, clock);
  const current = structuredClone(before);
  current.exportRevision++;
  current.spaces[0].entries[0].title = 'Loaded page title';
  current.spaces[0].entries[0].hasLiveTab = false;
  assert.deepEqual(stampOrganizationExport(base, before, current, {t: 20, d: 'device-a'}), base);
  current.spaces[0].entries[0].titleMode = 'manual';
  const edited = stampOrganizationExport(base, before, current, {t: 21, d: 'device-a'});
  assert.deepEqual(edited.entries[id(2)].title, {v: {title: 'Loaded page title', mode: 'manual'}, t: 21, d: 'device-a'});
  assert.equal(edited.entries[id(2)].alive.t, 21);
  assert.equal(base.entries[id(2)].title.t, 10, 'input state stays immutable');
});

test('unloaded or omitted content is retained; loaded removal becomes a tombstone', () => {
  const before = exported(), base = stampOrganizationExport(mergeOrganization(), null, before, clock);
  const current = structuredClone(before);
  current.groups[0].contentLoaded = false;
  delete current.spaces[0].entries;
  assert.deepEqual(stampOrganizationExport(base, before, current, {t: 20, d: 'device-a'}), base);
  current.groups[0].contentLoaded = true;
  current.spaces[0].entries = [];
  const deleted = stampOrganizationExport(base, before, current, {t: 21, d: 'device-a'});
  assert.deepEqual(deleted.entries[id(2)].alive, {v: false, t: 21, d: 'device-a', deletedAtMs: 21});
});

test('a reordered pin gets a new key while its longest unchanged run keeps its clocks', () => {
  const before = exported();
  before.spaces[0].entries.push({...tab(3), afterId: id(2)}, {...tab(4), afterId: id(3)});
  const base = stampOrganizationExport(mergeOrganization(), null, before, clock);
  const current = structuredClone(before);
  const [a, b, c] = current.spaces[0].entries;
  current.spaces[0].entries = [{...c, afterId: null}, {...a, afterId: id(4)}, {...b, afterId: id(2)}];
  const moved = stampOrganizationExport(base, before, current, {t: 20, d: 'device-a'});
  assert.ok(moved.entries[id(4)].pos.v.key < moved.entries[id(2)].pos.v.key);
  assert.deepEqual(moved.entries[id(2)], base.entries[id(2)]);
  assert.deepEqual(moved.entries[id(3)], base.entries[id(3)]);
  assert.equal(moved.entries[id(4)].pos.t, 20);
});

test('first sign-in appends local Spaces after remote Spaces and records Space deletion successors', () => {
  const base = mergeOrganization();
  base.spaces[id(9)] = {groupKey: 'default', created: clock, order: register('a9', clock)};
  const current = exported(), stamped = stampOrganizationExport(base, null, current, clock);
  assert.ok(stamped.spaces[id(1)].order.v > 'a9');
  const after = {...current, spaces: [], deletedSpaces: [{spaceId: id(1), successorSpaceId: id(9)}]};
  const deleted = stampOrganizationExport(stamped, current, after, {t: 20, d: 'device-a'});
  assert.equal(deleted.account.spaces[id(1)].alive.successorSpaceId, id(9));
  assert.equal(deleted.account.spaces[id(1)].alive.v, false);
  assert.equal(deleted.entries[id(2)].alive.v, true, 'Space deletion is applied by native with live-tab preservation');
});

test('saved custom theme presets merge per-ID across Macs, round-trip through codec, and stay backward-compatible', () => {
  const p1 = {id: id(101), name: 'Midnight Sea', tokens: {version: 1, tint: '#0B1D3A', tintStrength: 0.7, colors: ['#0B1D3A', '#1E88E5']}};
  const p2 = {id: id(102), name: 'Warm Clay', tokens: {version: 1, tint: '#5C3A21', tintStrength: 0.6, effect: 'flat'}};
  const macA0 = {...exported(), themePresets: [p1]};
  const macB0 = {...exported(), themePresets: [p2]};
  const stateA = stampOrganizationExport(mergeOrganization(), null, macA0, {t: 10, d: 'mac-a'});
  const stateB = stampOrganizationExport(mergeOrganization(), null, macB0, {t: 11, d: 'mac-b'});
  const docA = decodeOrganizationFile(encodeOrganizationFile(organizationFiles(stateA).account));
  const docB = decodeOrganizationFile(encodeOrganizationFile(organizationFiles(stateB).account));
  assert.equal(docA.ok, true);
  assert.equal(docB.ok, true);
  const merged = mergeOrganization({accounts: [docA.doc, docB.doc]});
  // Mac A receives p2 while keeping p1 in its existing local order.
  const opsA = planOrganizationOps(merged, macA0).ops.filter(op => op.op === 'setThemePresets');
  assert.deepEqual(opsA, [{op: 'setThemePresets', presets: [p1, p2]}]);
  // Older browsers that omit themePresets never receive setThemePresets.
  assert.deepEqual(planOrganizationOps(merged, exported()).ops.filter(op => op.op === 'setThemePresets'), []);
  // Renaming p1 and deleting p2 on Mac A converges cleanly on Mac B.
  const p1Renamed = {...p1, name: 'Deep Sea'};
  const macA1 = {...macA0, themePresets: [p1, p2]};
  const macA2 = {...macA0, themePresets: [p1Renamed]};
  const updated = stampOrganizationExport(merged, macA1, macA2, {t: 20, d: 'mac-a'});
  assert.equal(updated.account.themePresets[p2.id].v, null);
  const opsB = planOrganizationOps(updated, macB0).ops.filter(op => op.op === 'setThemePresets');
  assert.deepEqual(opsB, [{op: 'setThemePresets', presets: [p1Renamed]}]);
  // Sanitizer drops malformed preset entries without failing decode.
  const dirty = organizationFiles(updated).account;
  dirty.themePresets['not-a-uuid'] = register({name: 'Bad', tokens: {version: 1}}, {t: 21, d: 'mac-a'});
  dirty.themePresets[id(103)] = register({name: '', tokens: {version: 1}}, {t: 21, d: 'mac-a'});
  const clean = decodeOrganizationFile(encodeOrganizationFile(dirty), {nowMs: 30});
  assert.equal(clean.ok, true);
  assert.equal(clean.doc.themePresets['not-a-uuid'], undefined);
  assert.equal(clean.doc.themePresets[id(103)], undefined);
  assert.equal(clean.doc.themePresets[p1.id].v.name, 'Deep Sea');
});
