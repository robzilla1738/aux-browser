import assert from 'node:assert/strict';
import {test} from 'node:test';
import {panelTabKey, TASK_TABS_KEY} from '../../platform/panel-state.ts';
import {createDraftStore} from '../composer/draft-store.ts';
import {panelConversations, workflowChat} from './panel-conversations.ts';

const binding = {accountId: 4, browserProfile: {profileId: 'P1'}};
function environment() {
  const records: Record<string, unknown> = {};
  const session = {
    get: async (key: string) => ({[key]: structuredClone(records[key])}),
    set: async (items: Record<string, unknown>) => void Object.assign(records, structuredClone(items)),
    remove: async (key: string) => void delete records[key],
  };
  const panel = (incognito = false) => {
    const conversations = panelConversations(session, incognito);
    const drafts = createDraftStore({sessionFor: conversations.sessionFor,
      session: {getItem: () => null, setItem() {assert.fail('escaped the tab');}, removeItem() {}}, local: undefined},
      {later: () => 0, cancel() {}});
    return {...conversations, drafts};
  };
  const browser = {extension: {inIncognitoContext: false}, storage: {session, local: {} as never},
    debugger: {getTargets: async () => [{tabId: 18, type: 'page', id: 'target'}]}};
  return {records, panel, browser};
}

test('new composers survive panel teardown, scoped to the exact tab, account and profile', async () => {
  const {panel, records} = environment();
  const opened = panel(), first = (await opened.get(8, binding))!, second = (await opened.get(9, binding))!;
  assert.deepEqual(records, {}, 'opening the panel or a new tab creates nothing');
  first.select({sessionId: 'recording'});
  second.select({newChat: true});
  opened.drafts.write(second.saved.scope, 'not for the recording', [{id: 'file'}]);
  opened.drafts.flushAll();
  const restored = panel();
  const recording = (await restored.get(8, binding))!, manual = (await restored.get(9, binding))!;
  assert.deepEqual(recording.saved.chosen, {sessionId: 'recording'});
  assert.equal(restored.drafts.read(recording.saved.scope), undefined);
  assert.deepEqual(manual.saved.chosen, {newChat: true});
  assert.deepEqual(restored.drafts.read(manual.saved.scope), {text: 'not for the recording', attachments: [{id: 'file'}]});
  assert.equal((await restored.get(9, {...binding, accountId: 5}))?.saved.chosen, undefined);
  assert.equal((await restored.get(8, {accountId: 4, browserProfile: {profileId: 'P2'}}))?.saved.chosen, undefined);
  assert.equal(await restored.get(8, binding, () => false), undefined, 'late read cannot replace the new account');
});

test('closed tabs reject late completions, replacements keep their selection and private tabs never write it', async () => {
  const {panel, records} = environment();
  const opened = panel(), tab = (await opened.get(8, binding))!;
  opened.replace(10, 8);
  tab.select({groupId: 'compare'});
  assert.equal((await opened.get(10, binding)), tab);
  assert.ok(records[panelTabKey(10)]);
  opened.forget(10);
  delete records[panelTabKey(10)];
  tab.select({sessionId: 'late'});
  const hidden = panel(true), privateTab = (await hidden.get(10, binding))!;
  privateTab.select({sessionId: 'private'});
  hidden.drafts.write(privateTab.saved.scope, 'private', [], true);
  assert.deepEqual(records, {});
});

test('only agent-owned targets follow the workflow, including the active ancestor of a subagent', async () => {
  const {browser, records} = environment();
  const sessions = [{id: 'child', parentId: 'worker'}, {id: 'worker', parentId: 'root'}, {id: 'root'}];
  const owner = {sessionId: 'child', owned: true};
  const daemon = {query: async () => ({targets: {target: owner}, sessions})};
  assert.equal(await workflowChat(browser, daemon, 4, 18), 'root');
  assert.equal(await workflowChat(browser, daemon, 4, 18, 'worker'), 'worker');
  assert.equal(await workflowChat(browser, daemon, 4, 19), undefined);
  records[TASK_TABS_KEY] = {'4:child': {target: 18}};
  owner.owned = false;
  assert.equal(await workflowChat(browser, daemon, 4, 18), undefined, 'a borrowed tab stays independent');
  const opening = {query: async (name: string) => name === 'sessions.get' ? {id: 'child', parentId: 'root'} : null};
  assert.equal(await workflowChat(browser, opening, 4, 18), 'root');
  assert.equal(await workflowChat(browser, opening, 5, 18), undefined);
  records[TASK_TABS_KEY] = {'4:child': {other: 18}};
  assert.equal(await workflowChat(browser, opening, 4, 18), undefined);
});

test('a failed save retains the previous draft and retries the live copy independently per tab', async () => {
  const {browser, records, panel} = environment();
  const opened = panel(), first = (await opened.get(8, binding))!, second = (await opened.get(9, binding))!;
  const session = browser.storage.session, set = session.set;
  const write = (text: string) => opened.drafts.write(first.saved.scope, text, [], true);
  write('previous');
  const previous = structuredClone(records[panelTabKey(8)]);
  session.set = async () => {throw new Error('quota');};
  write('newer');
  await Promise.resolve();
  assert.deepEqual(records[panelTabKey(8)], previous);
  assert.equal(opened.hasUnsavedDraft(), true);
  assert.equal(opened.drafts.read(first.saved.scope)?.text, 'newer');
  session.set = set;
  opened.drafts.write(second.saved.scope, 'other', [], true);
  await Promise.resolve();
  assert.equal(opened.hasUnsavedDraft(), true);
  write('newer');
  await Promise.resolve();
  assert.equal(opened.hasUnsavedDraft(), false);
  const restored = panel();
  assert.equal(restored.drafts.read((await restored.get(8, binding))!.saved.scope)?.text, 'newer');
});

test('a tab moved between Spaces sharing sign-ins never restores a foreign selection or draft', async () => {
  const {panel} = environment();
  const chatSpace = {profileId: 'P1', spaceId: 'personal', firstSpaceId: 'personal', homeSpaceId: 'personal'};
  const first = panel();
  const conversation = (await first.get(8, {...binding, chatSpace}))!;
  conversation.select({sessionId: 'weekend'});
  first.drafts.write(conversation.saved.scope, 'private itinerary', []);
  first.drafts.flushAll();
  const second = panel();
  const moved = (await second.get(8, {...binding, chatSpace: {...chatSpace, spaceId: 'work'}}))!;
  assert.equal(moved.saved.chosen, undefined);
  assert.equal(second.drafts.read(moved.saved.scope), undefined);
  assert.equal((await second.get(8, {...binding, chatSpace}))?.saved.scope, conversation.saved.scope);
});
