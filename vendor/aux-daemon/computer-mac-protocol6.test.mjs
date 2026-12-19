// Protocol 6's command builders and reply readers (computer/mac-protocol6.mjs): each builder's fields are what the native
// owner admits, and each reader gives a tool what it shows. Pure; no helper is started.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {applyDelta, batchCommand, batchSteps, clipboardCommand, COMMANDS, doCommand, GLOBAL_SYMBOLIC_HOTKEYS, isGlobalSymbolicHotkey, isSymbolicHotkey, keysFields, openCommand, pointerFields, recognizeCommand, renewsOnProgress,
  secureInputOf, snapshotFields, speaks6, SYMBOLIC_HOTKEYS, systemCommand, tableCommand, tableRows, textCommand, textTargets, verdictOf, waitCommand, windowCommand} from './computer/mac-protocol6.mjs';

test('protocol 6 is spoken from version 6 and names its new commands', () => {
  assert.equal(speaks6(5), false);
  assert.equal(speaks6(6), true);
  assert.ok(COMMANDS.includes('act.do') && COMMANDS.includes('act.system') && COMMANDS.length === 12);
  for (const command of ['act.pointer', 'act.wait', 'act.batch', 'act.snapshot']) assert.ok(renewsOnProgress(command), command);
  assert.equal(renewsOnProgress('act.windows'), false);
});

test('act.do finds a control by name or by id and acts on it', () => {
  assert.deepEqual(doCommand({bundleId: 'com.example', action: 'press', windowId: 7, pid: 9, name: 'Save', role: 'button', nth: 2}),
    {bundleId: 'com.example', action: 'press', windowId: 7, pid: 9, name: 'Save', role: 'button', nth: 2});
  assert.deepEqual(doCommand({bundleId: 'com.example', action: 'setValue', snapshot: 's3', elementId: 'u12', value: 'x'}),
    {bundleId: 'com.example', action: 'setValue', snapshot: 's3', elementId: 'u12', value: 'x'});
  assert.throws(() => doCommand({bundleId: 'b', action: 'press', snapshot: 's1'}), /ref, elementId, name or role/);
  assert.throws(() => doCommand({bundleId: 'b', action: 'setValue', snapshot: 's1', ref: 'e1'}), /needs value/);
  assert.throws(() => doCommand({bundleId: 'b', action: 'press', name: 'Save'}), /snapshot, or by windowId and pid/);
  assert.throws(() => doCommand({bundleId: 'b', action: 'press', snapshot: 's1', ref: 'e1', elementId: 'u1'}), /not both/);
  assert.throws(() => doCommand({bundleId: 'b', action: 'explode', snapshot: 's1', ref: 'e1'}), /action must be one of/);
  assert.deepEqual(recognizeCommand({bundleId: 'b', windowId: 7, pid: 9, level: 'accurate'}), {bundleId: 'b', windowId: 7, pid: 9, level: 'accurate'});
  assert.throws(() => recognizeCommand({bundleId: 'b', windowId: 7, pid: 9, level: 'best'}), /level must be one of/);
});

test('a batch holds steps without their own id or app', () => {
  const batch = batchCommand({bundleId: 'com.example', steps: [{command: 'act.do', bundleId: 'x', action: 'press', name: 'New'}, {command: 'act.keys', text: 'hi'}]});
  assert.deepEqual(batch.steps, [{command: 'act.do', action: 'press', name: 'New'}, {command: 'act.keys', text: 'hi'}]);
  assert.throws(() => batchCommand({bundleId: 'b', steps: [{command: 'act.batch', steps: []}]}), /step's command/);
  assert.throws(() => batchCommand({bundleId: 'b', steps: [{command: 'act.keys', id: 'act-1'}]}), /no id/);
  assert.throws(() => batchCommand({bundleId: 'b', steps: []}), /one or more/);
});

test('waits, pointer and key fields follow the owner\'s rules', () => {
  assert.deepEqual(waitCommand({bundleId: 'b', until: 'present', pid: 4, windowId: 5, name: 'Done'}), {bundleId: 'b', until: 'present', windowId: 5, pid: 4, name: 'Done'});
  assert.deepEqual(waitCommand({bundleId: 'b', until: 'settled', snapshot: 's2', quietMs: 300}), {bundleId: 'b', until: 'settled', snapshot: 's2', quietMs: 300});
  assert.throws(() => waitCommand({bundleId: 'b', until: 'gone', pid: 4}), /needs a control/);
  assert.throws(() => waitCommand({bundleId: 'b', until: 'soon', pid: 4}), /until must be/);
  assert.deepEqual(pointerFields({kind: 'magnify', amount: 0.5}), {kind: 'magnify', amount: 0.5});
  assert.deepEqual(pointerFields({kind: 'click', target: 't3', modifiers: ['cmd'], verdict: true}), {kind: 'click', target: 't3', modifiers: ['cmd'], verdict: true});
  assert.throws(() => pointerFields({kind: 'click'}), /points, ref, elementId or target/);
  assert.throws(() => pointerFields({kind: 'click', points: [[1, 1]], modifiers: ['hyper']}), /a modifier/);
  assert.throws(() => pointerFields({kind: 'click', target: 'e3'}), /recognised text/);
  assert.deepEqual(keysFields({keys: ['f13'], global: true}), {keys: ['f13'], global: true});
  assert.throws(() => keysFields({}), /text or keys/);
  assert.deepEqual(snapshotFields({since: 's4', values: 'hash', valueInline: 32}), {since: 's4', values: 'hash', valueInline: 32});
  assert.deepEqual(snapshotFields({since: 's4', fresh: true}), {since: 's4', fresh: true});
  assert.throws(() => snapshotFields({fresh: 'yes'}), /fresh/);
  assert.throws(() => snapshotFields({scope: 'desktop'}), /scope/);
});

test('text, window, table, clipboard, open and system commands', () => {
  assert.deepEqual(textCommand({bundleId: 'b', snapshot: 's1', op: 'append', ref: 'e2', text: '!'}), {bundleId: 'b', snapshot: 's1', op: 'append', ref: 'e2', text: '!'});
  assert.throws(() => textCommand({bundleId: 'b', snapshot: 's1', op: 'insert', ref: 'e2'}), /needs text/);
  assert.throws(() => windowCommand({bundleId: 'b', windowId: 1, pid: 2, op: 'move', x: 3}), /x and y/);
  assert.deepEqual(tableCommand({bundleId: 'b', snapshot: 's1', ref: 'e9', limit: 50}), {bundleId: 'b', snapshot: 's1', ref: 'e9', limit: 50});
  assert.throws(() => clipboardCommand({op: 'write'}), /text, urls or files/);
  assert.deepEqual(openCommand({op: 'open', url: 'https://example.com'}), {op: 'open', url: 'https://example.com'});
  assert.throws(() => openCommand({op: 'quit'}), /bundleId or pid/);
  assert.throws(() => systemCommand({target: 'desktop'}), /target must be/);
});

test('a delta read rebuilds the whole list the agent saw', () => {
  const previous = [{ref: 'e1', id: 'u1', title: 'A'}, {ref: 'e2', id: 'u2', title: 'B'}, {ref: 'e3', id: 'u3', title: 'C'}];
  const reply = {delta: true, changed: [{ref: 'e1', id: 'u9', title: 'New'}, {ref: 'e3', id: 'u2', title: 'B2'}], removed: ['u3'], moved: [['u1', 'e2']], unchanged: 1};
  assert.deepEqual(applyDelta(previous, reply), [{ref: 'e1', id: 'u9', title: 'New'}, {ref: 'e2', id: 'u1', title: 'A'}, {ref: 'e3', id: 'u2', title: 'B2'}]);
  assert.deepEqual(applyDelta(previous, {elements: [{ref: 'e1'}]}), [{ref: 'e1'}]);
});

test('tables, text targets, batches and verdicts read as a tool shows them', () => {
  assert.deepEqual(tableRows({headers: ['Order', null], rows: [['ORD-1', '450'], ['ORD-2', null]]}),
    [{Order: 'ORD-1', 'column 2': '450'}, {Order: 'ORD-2', 'column 2': null}]);
  assert.deepEqual(textTargets({targets: [{target: 't1', text: 'Stamp', confidence: 1, frame: [10, 20, 40, 10]}]}),
    [{target: 't1', text: 'Stamp', confidence: 1, frame: {x: 10, y: 20, width: 40, height: 10}, centre: [30, 25]}]);
  assert.deepEqual(batchSteps({steps: [{ok: true}, {ok: false}], completed: 1, failed: true}), {steps: [{ok: true}, {ok: false}], completed: 1, failedAt: 1, snapshot: undefined});
  assert.deepEqual(verdictOf({verdict: {changed: true, changedFraction: 0.1, box: [0, 0, 0.5, 0.5]}}), {changed: true, fraction: 0.1, box: [0, 0, 0.5, 0.5]});
  assert.equal(verdictOf({verdict: {unknown: true}}), null);
});

test('symbolic hotkeys and Secure Input diagnostic readers match the helper contract', () => {
  assert.equal(SYMBOLIC_HOTKEYS.length, 19);
  for (const name of ['spotlight', 'mission_control', 'application_windows', 'show_desktop', 'space_left', 'space_right',
    'focus_menu_bar', 'focus_dock', 'focus_toolbar', 'focus_next_window', 'focus_next_control', 'next_input_source',
    'previous_input_source', 'focus_floating_window', 'focus_status_items', 'focus_application_window',
    'toggle_dock_autohide', 'look_up_word', 'screenshot']) {
    assert.equal(isSymbolicHotkey(name), true, name);
    assert.equal(isSymbolicHotkey(name.toUpperCase()), true, `${name} case-insensitive`);
  }
  assert.equal(isSymbolicHotkey('cmd+space'), false);
  assert.equal(isGlobalSymbolicHotkey('spotlight'), true);
  assert.equal(isGlobalSymbolicHotkey('mission_control'), true);
  assert.equal(isGlobalSymbolicHotkey('focus_toolbar'), false);
  assert.ok(GLOBAL_SYMBOLIC_HOTKEYS.every(isSymbolicHotkey));
  assert.equal(secureInputOf({}), null);
  assert.equal(secureInputOf({secureInput: false}), null);
  assert.deepEqual(secureInputOf({secureInput: true, secureInputPid: 412, secureInputApp: '1Password', secureInputBundleId: 'com.1password.1password'}),
    {secureInput: true, pid: 412, app: '1Password', bundleId: 'com.1password.1password'});
  assert.deepEqual(secureInputOf({secureInput: true}), {secureInput: true});
});
