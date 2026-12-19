// What the native owner admits to the Computer Use actuation role (src/AuxComputerUseActuation.h, compiled here as it
// ships): every protocol 5 line it took before still passes, every protocol 6 command and field passes, and a line
// outside the protocol (an unknown command or field, a wrong type, a nested batch) is refused before the helper sees it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {snapshotFields, tableCommand} from '../../../../../vendor/aux-daemon/computer/mac-protocol6.mjs';

const here = import.meta.dirname;
const out = mkdtempSync(path.join(tmpdir(), 'aux-cu-actuation-')), harness = path.join(out, 'harness');
after(() => rmSync(out, {recursive: true, force: true}));
execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'Foundation', '-I', path.join(here, '../src'),
  path.join(here, 'computer-use-actuation-harness.mm'), '-o', harness]);
const check = lines => execFileSync(harness, {input: lines.map(line => JSON.stringify(line)).join('\n') + '\n', encoding: 'utf8'}).trim().split('\n');
const admitted = (...lines) => assert.deepEqual(check(lines), lines.map(() => 'ok'), JSON.stringify(lines));
const refused = (...lines) => check(lines).forEach((answer, index) => assert.notEqual(answer, 'ok', JSON.stringify(lines[index])));

const scope = JSON.stringify([1, 'chat']), window = {windowId: 41, pid: 900, bundleId: 'com.apple.Notes'};

test('every protocol 5 line is still admitted', () => {
  admitted({command: 'health'}, {command: 'act.windows', id: 'act-1', bundleId: 'com.apple.Notes'},
    {command: 'act.snapshot', id: 'act-2', ...window, scope: 'menu', sessionScope: scope},
    {command: 'act.snapshot', id: 'act-3', ...window, find: 'send', resumeSnapshot: 's3'},
    {command: 'act.perform', id: 'act-4', snapshot: 's1', ref: 'e2', action: 'replaceText', bundleId: 'x', value: 'hi', credential: true, cursor: false},
    {command: 'act.pointer', id: 'act-5', snapshot: 's1', bundleId: 'x', kind: 'drag', points: [[1, 2], [3, 4]], frameId: '1b4e28ba-2fa1-11d2-883f-0016d3cca427'},
    {command: 'act.keys', id: 'act-6', snapshot: 's1', bundleId: 'x', keys: ['cmd+s']},
    {command: 'act.readText', id: 'act-7', snapshot: 's1', ref: 'e1', bundleId: 'x', offset: 0, length: 10, sessionScope: scope},
    {command: 'act.capture', id: 'act-8', ...window, fresh: true, region: [0, 0, 10, 10], marks: [['e1', 1, 1, 4, 4]], maxEdge: 1600},
    {command: 'act.cancel', id: 'act-9', target: 'act-4'}, {command: 'act.release', id: 'act-10', sessionScope: scope});
});

test('protocol 6 commands and fields are admitted', () => {
  admitted(
    {command: 'act.snapshot', id: 'act-1', ...window, since: 's4', values: 'hash', valueInline: 200},
    {command: 'act.snapshot', id: 'act-1', ...window, scope: 'menu', appleMenu: true}, {command: 'act.snapshot', id: 'act-1', ...window, scope: 'extras'},
    {command: 'act.perform', id: 'act-2', snapshot: 's1', elementId: 'u12', action: 'click', bundleId: 'x'},
    {command: 'act.do', id: 'act-3', bundleId: 'x', windowId: 41, pid: 900, name: 'Send', role: 'AXButton', nth: 2, within: 'Toolbar', action: 'press', fallback: 'pointer', readBack: true},
    {command: 'act.pointer', id: 'act-4', snapshot: 's1', bundleId: 'x', kind: 'tripleClick', points: [[1, 2]], modifiers: ['cmd', 'shift'], holdMs: 900, verdict: true},
    {command: 'act.pointer', id: 'act-4', snapshot: 's1', bundleId: 'x', kind: 'drag', points: [[-1200, 40], [300, 900]], screen: true},
    {command: 'act.pointer', id: 'act-4', snapshot: 's1', bundleId: 'x', kind: 'scroll', points: [[1, 2]], dy: -400, phase: true},
    {command: 'act.pointer', id: 'act-4', snapshot: 's1', bundleId: 'x', kind: 'magnify', amount: 0.5},
    {command: 'act.pointer', id: 'act-4', snapshot: 's1', bundleId: 'x', kind: 'click', target: 't3'},
    {command: 'act.keys', id: 'act-5', snapshot: 's1', bundleId: 'x', keys: Array(5000).fill('f13'), global: true, holdMs: 60000},
    {command: 'act.keys', id: 'act-5', snapshot: 's1', bundleId: 'x', text: 'hi', ref: 'e3'},
    {command: 'act.keys', id: 'act-5', snapshot: 's1', bundleId: 'com.apple.finder', keys: ['return'], foreground: true},
    {command: 'act.batch', id: 'act-6', bundleId: 'x', steps: [{command: 'act.do', name: 'Send', action: 'press', windowId: 41, pid: 900},
      {command: 'act.pointer', snapshot: 's1', kind: 'drag', points: [[1, 1], [2, 2]]}, {command: 'act.keys', snapshot: 's1', keys: ['return']},
      {command: 'act.wait', windowId: 41, pid: 900, until: 'present', name: 'Done'}]},
    // A step with no snapshot uses the batch's newest one.
    {command: 'act.batch', id: 'act-6', bundleId: 'x', steps: [{command: 'act.perform', elementId: 'u4', action: 'press'}, {command: 'act.keys', elementId: 'u2', keys: ['cmd+a']}]},
    {command: 'act.wait', id: 'act-7', bundleId: 'x', snapshot: 's1', until: 'value', ref: 'e2', value: '42'},
    {command: 'act.wait', id: 'act-7', bundleId: 'x', windowId: 41, pid: 900, until: 'stable', quietMs: 300},
    {command: 'act.text', id: 'act-8', snapshot: 's1', bundleId: 'x', ref: 'e1', op: 'select', location: 3, length: 0},
    {command: 'act.text', id: 'act-8', snapshot: 's1', bundleId: 'x', elementId: 'u1', op: 'append', text: ' more'},
    {command: 'act.window', id: 'act-9', ...window, op: 'resize', width: 800, height: 600},
    {command: 'act.table', id: 'act-10', snapshot: 's1', bundleId: 'x', ref: 'e9', offset: 0, limit: 5000},
    {command: 'act.clipboard', id: 'act-11', op: 'write', text: 'hello', files: ['/Users/me/a.txt']},
    {command: 'act.open', id: 'act-12', op: 'open', bundleId: 'com.apple.TextEdit', documents: ['/tmp/a.txt'], arguments: ['-x'], activate: false},
    {command: 'act.open', id: 'act-12b', op: 'open', bundleId: 'com.apple.TextEdit', applicationPath: '/System/Applications/TextEdit.app', activate: false},
    {command: 'act.open', id: 'act-12c', op: 'open', bundleId: 'com.apple.TextEdit', applicationPath: '/System/Applications/TextEdit.app', documents: ['/tmp/a.txt'], activate: false},
    {command: 'act.open', id: 'act-12d', op: 'open', bundleId: 'com.apple.Safari', applicationPath: '/Applications/Safari.app', url: 'https://example.org', activate: false},
    {command: 'act.open', id: 'act-12', op: 'forceQuit', pid: 77},
    {command: 'act.displays', id: 'act-13'}, {command: 'act.screen', id: 'act-14', display: 1, grid: 100, marks: Array.from({length: 300}, (_, i) => [`u${i}`, 1, 1, 2, 2])},
    {command: 'act.screen', id: 'act-14b', display: 2, marks: [['e1', -1440, -120, 40, 20]]},
    {command: 'act.do', id: 'act-3b', bundleId: 'x', snapshot: 's1', elementId: 'u2', action: 'press', afterDelta: true, since: 's1', values: 'hash', valueInline: 200},
    {command: 'act.batch', id: 'act-6b', bundleId: 'x', afterDelta: true, since: 's1', values: 'hash', valueInline: 200, steps: [{command: 'act.do', elementId: 'u2', action: 'press'}]},
    {command: 'act.capture', id: 'act-15', ...window, fresh: true, grid: 50, maxEdge: 6000},
    {command: 'act.recognize', id: 'act-16', ...window, region: [0, 0, 100, 40], find: 'Total'},
    {command: 'act.recognize', id: 'act-16', ...window, level: 'accurate'},
    {command: 'act.system', id: 'act-17', target: 'controlCenter', sessionScope: scope});
});

test('a fresh AX walk can return a delta through the native owner', () => {
  const snapshot = {command: 'act.snapshot', id: 'act-refresh', ...window};
  admitted({...snapshot, ...snapshotFields({since: 's4', fresh: true, values: 'hash'})});
  refused({...snapshot, fresh: 1}, {...snapshot, fresh: 'true'});
});

test('the daemon can project or count exact table matches over the native owner channel', () => {
  const table = fields => ({command: 'act.table', id: 'act-table', sessionScope: scope,
    ...tableCommand({snapshot: 's1', bundleId: 'x', elementId: 'u7', ...fields})});
  const where = [{column: 2, equals: '🍐'}, {column: 3, equals: ''}];
  admitted(table({columns: [], where}), table({columns: [4, 1, 4], where}), table({where}));
  refused(table({columns: 2}), table({columns: [0]}), table({columns: [true]}), table({where: {}}),
    table({where: [{column: 1, equals: 1}]}), table({where: [{column: 1.5, equals: 'A'}]}),
    table({where: [{column: 1, equals: 'A', extra: true}]}));
});

test('the native owner admits only the exact foreground requests Slipstream sends', () => {
  const lookup = {command: 'act.windows', id: 'act-lookup', lookupApplication: 'Calculator'};
  const base = {command: 'act.open', id: 'act-front', bundleId: 'com.apple.calculator', verifyForeground: true};
  const launch = {...base, op: 'open', applicationPath: '/System/Applications/Calculator.app', activate: true};
  const running = {...base, op: 'activate', pid: 777};
  admitted(lookup, launch, running);
  refused({...lookup, lookupApplication: []}, {...lookup, bundleId: 'x'}, {...lookup, lookupApplication: ''},
    {...running, pid: undefined}, {...running, op: 'quit'}, {...running, bundleId: undefined},
    {...launch, applicationPath: 'relative.app'}, {...launch, verifyForeground: 1},
    {...launch, arguments: ['--help']}, {...launch, url: 'https://example.org'}, {...launch, activate: false});
});

test('lines outside the protocol are refused', () => {
  refused({command: 'act.script', id: 'act-1'}, {command: 'act.do', id: 'act-1', bundleId: 'x', action: 'explode'},
    {command: 'act.perform', id: 'act-1', snapshot: 's1', ref: 'e1', elementId: 'u1', action: 'press', bundleId: 'x'},
    {command: 'act.perform', id: 'act-1', snapshot: 's1', action: 'press', bundleId: 'x'},
    {command: 'act.batch', id: 'act-1', bundleId: 'x', steps: [{command: 'act.batch', steps: []}]},
    {command: 'act.batch', id: 'act-1', bundleId: 'x', steps: [{command: 'act.open', op: 'open'}]},
    {command: 'act.batch', id: 'act-1', bundleId: 'x', steps: [{command: 'act.keys', id: 'act-2', snapshot: 's1', keys: ['a']}]},
    {command: 'act.pointer', id: 'act-1', snapshot: 's1', bundleId: 'x', kind: 'drag', points: [[-5, 1]]},
    {command: 'act.pointer', id: 'act-1', snapshot: 's1', bundleId: 'x', kind: 'click', modifiers: 'cmd', points: [[1, 1]]},
    {command: 'act.window', id: 'act-1', ...window, op: 'explode'}, {command: 'act.system', id: 'act-1', target: 'loginwindow'},
    {command: 'act.capture', id: 'act-1', ...window, grid: 50}, {command: 'act.snapshot', id: 'act-1', ...window, values: 'some'},
    {command: 'act.keys', id: 'act-1', snapshot: 's1', bundleId: 'x', text: 'a', holdMs: 600},
    {command: 'act.wait', id: 'act-1', bundleId: 'x', until: 'forever'}, {command: 'act.keys', id: 'act-1', snapshot: 's1', bundleId: 'x', keys: ['a'], text: 'a'},
    {command: 'act.keys', id: 'act-1', snapshot: 's1', bundleId: 'x', keys: ['a'], foreground: 'yes'},
    {command: 'act.snapshot', id: 'act-1', ...window, extra: true}, {command: 'act.clipboard', id: 'act-1', op: 'write', files: [7]},
    {command: 'act.do', id: 'act-1', bundleId: 'x', snapshot: 's1', elementId: 'u1', action: 'press', afterDelta: 'yes'},
    {command: 'act.batch', id: 'act-1', bundleId: 'x', afterDelta: 1, steps: [{command: 'act.do', elementId: 'u1', action: 'press'}]},
    {command: 'act.open', id: 'act-1', op: 'open', bundleId: 'com.apple.TextEdit', applicationPath: 'relative/TextEdit.app', activate: false},
    {command: 'act.open', id: 'act-1', op: 'open', bundleId: 'com.apple.TextEdit', applicationPath: '/System/Applications/TextEdit', activate: false},
    {command: 'act.open', id: 'act-1', op: 'open', applicationPath: '/System/Applications/TextEdit.app', activate: false},
    {command: 'act.open', id: 'act-1', op: 'quit', bundleId: 'com.apple.TextEdit', applicationPath: '/System/Applications/TextEdit.app'},
    {command: 'act.open', id: 'act-1', op: 'open', bundleId: 'com.apple.TextEdit', pid: 77, applicationPath: '/System/Applications/TextEdit.app', activate: false},
    {command: 'act.recognize', id: 'act-1', ...window, level: 'best'});
});
