import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AUX_CODE_TAB, CANVAS_TAB, CHANGES_TAB, fileTab, fileTree, panelWidth, reconcileSplit, secondaryTabOf, setSecondaryTab, sideChatTab, SUBAGENTS_TAB, subagentGroups, swapSplitPanes, TERMINAL_TAB, toggleSplitPane, withAuxCode, withoutTab, withPrimary, withTab, type PanelTab} from './aside.ts';

type Split = {tabs: readonly PanelTab[]; active: string | undefined; secondary?: string | undefined};

test('the file tree puts folders first and keeps an app bundle whole', () => {
  const tree = fileTree(['b.txt', 'docs/z.md', 'docs/a.md', 'Tool.app/Contents/MacOS/Tool', 'Tool.app/Contents/Info.plist', 'a.txt']);
  assert.deepEqual(tree.map(node => [node.name, node.children?.map(child => child.name)]), [['docs', ['a.md', 'z.md']], ['a.txt', undefined], ['b.txt', undefined], ['Tool.app', undefined]]);
});

test('sub-agents group as Active, Complete and Failed, newest first, leaving out an empty group', () => {
  const groups = subagentGroups([{id: '1', status: 'idle', updatedAt: 1}, {id: '2', status: 'idle', updatedAt: 5}, {id: '3', status: 'suspended', updatedAt: 2}]);
  assert.deepEqual(groups.map(group => [group.title, group.chats.map(chat => chat.id)]), [['Active', ['3']], ['Complete', ['2', '1']]]);
});

test('the side panel is at least 320 and leaves the chat 360', () => {
  assert.deepEqual([panelWidth(480, 1440), panelWidth(2000, 1440), panelWidth(100, 1440), panelWidth(480, 600)], [480, 1080, 320, 320]);
});

test('a file opens once; closing the active tab shows the one before it, else the next', () => {
  const opened = withTab(withTab([], fileTab('a.md')).tabs, SUBAGENTS_TAB);
  assert.deepEqual(withTab(opened.tabs, fileTab('a.md')), {tabs: opened.tabs, active: 'file:a.md'});
  assert.deepEqual(withoutTab(opened.tabs, 'subagents', 'subagents').active, 'file:a.md');
  assert.deepEqual(withoutTab(opened.tabs, 'file:a.md', 'file:a.md').active, 'subagents');
  assert.deepEqual(withoutTab(opened.tabs, 'file:a.md', 'subagents').active, 'subagents');
});

test('the Aux Code tab comes after the sub-agents and before the side chats, active when nothing is, and goes with its agents', () => {
  const side = sideChatTab('s');
  const added = withAuxCode({tabs: [SUBAGENTS_TAB, side], active: undefined}, true);
  assert.deepEqual([added.tabs.map(tab => tab.key), added.active], [['subagents', 'aux-code', 'side-chat:s'], 'aux-code']);
  assert.equal(withAuxCode({tabs: [side], active: side.key}, true).active, side.key);
  assert.deepEqual(withAuxCode({tabs: [side], active: undefined}, true).tabs.map(tab => tab.key), ['aux-code', 'side-chat:s']);
  const gone = withAuxCode({tabs: [AUX_CODE_TAB, side], active: AUX_CODE_TAB.key}, false);
  assert.deepEqual([gone.tabs.map(tab => tab.key), gone.active], [['side-chat:s'], undefined]);
});

test('the split puts the tab beside the active one in the second pane, swaps, follows a pick, and goes back to one pane', () => {
  const tabs = [TERMINAL_TAB, CHANGES_TAB, fileTab('a.md')];
  const split = toggleSplitPane<Split>({tabs, active: 'changes'});
  assert.equal(split.secondary, 'file:a.md');
  assert.equal(toggleSplitPane<Split>({tabs, active: 'file:a.md'}).secondary, 'changes', 'the last tab splits with the one before it');
  assert.equal(secondaryTabOf(split)?.key, 'file:a.md');
  assert.deepEqual(swapSplitPanes(split), {tabs, active: 'file:a.md', secondary: 'changes'});
  assert.equal(setSecondaryTab(split, 'terminal').secondary, 'terminal');
  assert.deepEqual(setSecondaryTab(split, 'changes'), {tabs, active: 'file:a.md', secondary: 'changes'}, 'picking the active tab trades places');
  assert.equal(setSecondaryTab(split, 'missing'), split);
  assert.equal(toggleSplitPane(split).secondary, undefined);
  assert.equal(toggleSplitPane<Split>({tabs: [TERMINAL_TAB], active: 'terminal'}).secondary, undefined, 'one tab has nothing to split with');
});

test('making the second pane’s tab primary trades places, and closing tabs keeps the split valid or drops it', () => {
  const tabs = [TERMINAL_TAB, CHANGES_TAB, fileTab('a.md')];
  const split = {tabs, active: 'changes', secondary: 'file:a.md'};
  assert.deepEqual(withPrimary(split, 'file:a.md'), {tabs, active: 'file:a.md', secondary: 'changes'});
  assert.deepEqual(withPrimary(split, 'terminal'), {tabs, active: 'terminal', secondary: 'file:a.md'});
  const closedPrimary = reconcileSplit({...split, ...withoutTab(tabs, 'changes', 'changes')});
  assert.deepEqual([closedPrimary.active, closedPrimary.secondary], ['terminal', 'file:a.md']);
  const closedSecondary = reconcileSplit({...split, ...withoutTab(tabs, 'file:a.md', 'changes')});
  assert.deepEqual([closedSecondary.active, closedSecondary.secondary], ['changes', undefined]);
  const two = {tabs: [TERMINAL_TAB, CHANGES_TAB], active: 'changes', secondary: 'terminal'};
  const lastLeft = reconcileSplit({...two, ...withoutTab(two.tabs, 'changes', 'changes')});
  assert.deepEqual([lastLeft.tabs.length, lastLeft.active, lastLeft.secondary], [1, 'terminal', undefined]);
  assert.equal(secondaryTabOf({tabs, active: 'changes', secondary: 'changes'}), undefined);
  assert.equal(reconcileSplit(split), split, 'a valid split is kept as it is');
});

test('the Canvas tab opens once, takes the artifact it is opened for, and splits beside Changes or the terminal', () => {
  const opened = withTab([TERMINAL_TAB], {...CANVAS_TAB, artifactId: 'a1'});
  assert.deepEqual([opened.tabs.map(tab => tab.key), opened.active], [['terminal', 'canvas'], 'canvas']);
  const again = withTab(opened.tabs, {...CANVAS_TAB, artifactId: 'a2'});
  assert.deepEqual([again.tabs.length, again.tabs[1], again.active], [2, {...CANVAS_TAB, artifactId: 'a2'}, 'canvas']);
  assert.equal(withTab(again.tabs, CANVAS_TAB).tabs[1], again.tabs[1], 'opened without an artifact, it keeps the one it shows');
  const split = toggleSplitPane<Split>({tabs: [CHANGES_TAB, CANVAS_TAB], active: 'canvas'});
  assert.deepEqual([split.active, split.secondary], ['canvas', 'changes']);
  assert.deepEqual(swapSplitPanes(split), {tabs: [CHANGES_TAB, CANVAS_TAB], active: 'changes', secondary: 'canvas'});
});
