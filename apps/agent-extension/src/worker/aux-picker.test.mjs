import assert from 'node:assert/strict';
import test from 'node:test';
import {AUX_PICKER_MOVES, AUX_PICKER_PHASES, auxCreatePicker, auxPickerLocal, auxPickerNext, auxPickerNote} from './aux-picker.mjs';

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const kinds = moved => moved.effects.map(effect => effect.type);

// The picker machine as a table: every phase and event, the moves that exist and the ones that don't.
test('the picker moves only as its table says, and drops stale answers', () => {
  const EVENTS = ['start', 'armed', 'armFailed', 'picked', 'described', 'describeFailed', 'flashed', 'timeout', 'stop', 'navigated', 'detached', 'disposed'];
  assert.deepEqual(Object.keys(AUX_PICKER_MOVES), AUX_PICKER_PHASES);
  assert.equal(Object.values(AUX_PICKER_MOVES).filter(moves => !Object.keys(moves).length).length, 1, 'one terminal phase');
  const pick = {id: 'pick_1', backendNodeId: 42};
  for (const phase of AUX_PICKER_PHASES) for (const type of EVENTS) {
    const state = {phase, attempt: 3}, event = {type, attempt: 3, phase, backendNodeId: 42, pick};
    const to = AUX_PICKER_MOVES[phase][type];
    if (!to) { assert.throws(() => auxPickerNext(state, event), /no \w+ from/, `${phase} refuses ${type}`); continue; }
    assert.equal(auxPickerNext(state, event).state.phase, to, `${phase} --${type}--> ${to}`);
  }
  // A whole pick: arm, click, describe, flash, let go.
  let state = {phase: 'off', attempt: 0};
  const seen = [];
  for (const event of [{type: 'start'}, {type: 'armed'}, {type: 'picked', backendNodeId: 42}, {type: 'described', pick}, {type: 'flashed'}, {type: 'timeout', phase: 'flashing'}]) {
    const moved = auxPickerNext(state, {attempt: state.attempt, ...event});
    seen.push(kinds(moved));
    state = moved.state;
  }
  assert.deepEqual(seen, [['report', 'timer', 'arm'], ['report', 'timer'], ['disarm', 'report', 'timer', 'describe'], ['pick', 'report', 'flash'], ['timer'], ['hide', 'detach', 'report']]);
  assert.equal(state.phase, 'off');
  // An answer to an earlier attempt, or a timer for a phase already left, changes nothing.
  const armed = auxPickerNext({phase: 'arming', attempt: 1}, {type: 'armed', attempt: 1}).state;
  assert.deepEqual(auxPickerNext(armed, {type: 'armFailed', attempt: 1}).effects, []);
  assert.deepEqual(auxPickerNext(armed, {type: 'timeout', phase: 'arming', attempt: armed.attempt}).effects, []);
  // Armed a minute with no click (its chat page may be gone): it lets the tab go, with no error to show.
  const idle = auxPickerNext(armed, {type: 'timeout', phase: 'armed', attempt: armed.attempt});
  assert.deepEqual([idle.state.phase, kinds(idle), idle.effects.at(-1).error], ['off', ['disarm', 'hide', 'detach', 'report'], undefined]);
  // Escape (inspect mode cancelled) while armed: inspect mode goes, and the debugger with it.
  const escaped = auxPickerNext(armed, {type: 'stop'});
  assert.deepEqual([escaped.state.phase, kinds(escaped)], ['off', ['disarm', 'hide', 'detach', 'report']]);
  const failed = auxPickerNext({phase: 'arming', attempt: 1}, {type: 'timeout', phase: 'arming', attempt: 1});
  assert.match(failed.effects.at(-1).error, /couldn’t start/);
  assert.deepEqual(kinds(auxPickerNext({phase: 'armed', attempt: 2}, {type: 'detached'})), ['disarm', 'hide', 'report'], 'a debugger already gone is not detached again');
});

test('only local dev pages, and the note quotes what the page wrote', () => {
  for (const url of ['http://localhost:5173/', 'http://127.0.0.1:3000/a', 'https://app.test/', 'http://192.168.1.4:8080/', 'http://[::1]:4000/']) assert.ok(auxPickerLocal(url), url);
  for (const url of ['https://example.com/', 'http://8.8.8.8/', 'chrome://newtab/', 'file:///x.html', 'nope']) assert.ok(!auxPickerLocal(url), url);
  const note = auxPickerNote({id: 'pick_1', label: 'button#save', url: 'http://localhost:5173/', role: 'button', name: 'Save "now"', text: 'Save "now"', selector: '#app >>> button'});
  assert.equal(note, '[Picked element pick_1: the "button#save" element at http://localhost:5173/ (role button; accessible name "Save \\"now\\""; selector "#app >>> button" (">>>" enters a shadow root)). '
    + 'In the repl, await picked("pick_1") is a live locator for it until the page navigates or the element goes.]');
  assert.doesNotMatch(auxPickerNote({id: 'p', label: 'div', url: 'http://localhost/', selector: 'x'.repeat(400)}), /selector/, 'a selector too long to read is left out');
});

/** The debugger as the driver sees it: answers for one page with a Save button, and what was sent. */
function debuggee({url = 'http://localhost:5173/'} = {}) {
  const sent = [], saved = [], reports = [];
  const answers = {
    'Page.getFrameTree': () => ({frameTree: {frame: {id: 'F', loaderId: 'L1', url}, childFrames: []}}),
    'Page.createIsolatedWorld': () => ({executionContextId: 7}),
    'DOM.resolveNode': ({executionContextId}) => ({object: {objectId: executionContextId === 7 ? 'o1' : undefined}}),
    'Runtime.callFunctionOn': ({functionDeclaration}) => ({result: {value: functionDeclaration.includes('getRootNode') ? {label: 'button#save.primary', selector: '#save', text: 'Save'} : null}}),
    'DOM.getBoxModel': () => ({model: {border: [10, 20, 110, 20, 110, 60, 10, 60]}}),
    'Accessibility.getPartialAXTree': () => ({nodes: [{backendDOMNodeId: 42, role: {value: 'button'}, name: {value: 'Save'}}]}),
    'Page.getLayoutMetrics': () => ({cssVisualViewport: {pageX: 0, pageY: 100, clientWidth: 800, clientHeight: 600}}),
    'Page.captureScreenshot': () => ({data: 'PNG'}),
  };
  const deps = {attach: async tabId => sent.push(['attach', tabId]), detach: async tabId => sent.push(['detach', tabId]),
    send: async (tabId, method, params) => (sent.push([method, params]), answers[method]?.(params) ?? {}),
    target: async () => ({targetId: 'T', url}), refuse: () => null, save: pick => saved.push(pick), report: (tabId, state) => reports.push(state.phase), newId: () => 'pick_1', now: () => 1};
  return {sent, saved, reports, deps};
}

test('a pick: Chromium\'s inspect mode, a click, the element described in Aux\'s world and cropped, then let go', async () => {
  const page = debuggee(), picker = auxCreatePicker(page.deps);
  await picker.start(7, {owner: {accountId: '0', sessionId: 'chat-1'}});
  await tick();
  assert.equal(picker.phase(7), 'armed');
  assert.ok(picker.picking(7), 'an agent can\'t attach meanwhile');
  assert.deepEqual(page.sent.find(([method]) => method === 'Overlay.setInspectMode')[1].mode, 'searchForNode');
  picker.event(7, 'Overlay.inspectNodeRequested', {backendNodeId: 42});
  await tick(250);
  const [pick] = page.saved;
  assert.deepEqual({...pick, note: undefined}, {id: 'pick_1', tabId: 7, targetId: 'T', frameId: 'F', loaderId: 'L1', backendNodeId: 42, url: 'http://localhost:5173/', label: 'button#save.primary',
    selector: '#save', text: 'Save', role: 'button', name: 'Save', rect: {x: 10, y: 20, width: 100, height: 40}, cropPng: 'data:image/png;base64,PNG', comment: '',
    owner: {accountId: '0', sessionId: 'chat-1'}, pickedAt: 1, note: undefined});
  assert.match(pick.note, /^\[Picked element pick_1: the "button#save.primary" element/);
  assert.deepEqual(page.sent.find(([method]) => method === 'Page.captureScreenshot')[1].clip, {x: 2, y: 112, width: 116, height: 56, scale: 1}, 'the element and 8 px around it, in page coordinates');
  assert.ok(page.sent.some(([method, params]) => method === 'DOM.resolveNode' && params.executionContextId === 7), 'described in Aux\'s isolated world');
  assert.ok(!page.sent.some(([method, params]) => method === 'Runtime.evaluate' && !params.contextId), 'nothing runs in the page\'s own world');
  assert.deepEqual(page.reports, ['arming', 'armed', 'describing', 'picked']);
  picker.stop(7);
  assert.deepEqual(page.sent.at(-1), ['detach', 7]);
  assert.equal(picker.picking(7), false);
});

test('no picker on other sites or on a tab an agent drives; a navigation ends it', async () => {
  await assert.rejects(auxCreatePicker(debuggee({url: 'https://example.com/'}).deps).start(1), /local dev pages only/);
  const busy = debuggee();
  busy.deps.refuse = () => 'An agent is working in this tab, so the picker stays off it.';
  await assert.rejects(auxCreatePicker(busy.deps).start(1), /An agent is working/);
  assert.ok(!busy.sent.length, 'nothing attached');
  const page = debuggee(), picker = auxCreatePicker(page.deps);
  await picker.start(2);
  await tick();
  picker.event(2, 'Page.frameNavigated', {frame: {id: 'F'}});
  assert.equal(picker.phase(2), 'off');
  assert.deepEqual(page.reports.at(-1), 'off');
  assert.ok(page.sent.some(([method, params]) => method === 'Overlay.setInspectMode' && params.mode === 'none'));
});

test('stopping while attach is awaiting detaches immediately and OOPIF isolated-world failures do not abort frame scan', async () => {
  const page = debuggee();
  const attachGate = Promise.withResolvers();
  page.deps.attach = async tabId => {
    page.sent.push(['attach', tabId]);
    await attachGate.promise;
  };
  const picker = auxCreatePicker(page.deps);
  await picker.start(9);
  picker.stop(9);
  attachGate.resolve();
  await tick();
  assert.equal(picker.phase(9), 'off');
  assert.ok(page.sent.some(([method, tabId]) => method === 'detach' && tabId === 9), 'debugger detached after late attach');
  assert.ok(!page.sent.some(([method]) => method === 'DOM.enable'), 'no domains enabled after stop');

  // OOPIF frame fails Page.createIsolatedWorld; picker continues to the readable frame.
  const multi = debuggee();
  const origSend = multi.deps.send;
  multi.deps.send = async (tabId, method, params) => {
    if (method === 'Page.getFrameTree') {
      multi.sent.push([method, params]);
      return {frameTree: {frame: {id: 'F-oopif', loaderId: 'L0', url: 'http://localhost:5173/'}, childFrames: [{frame: {id: 'F-good', loaderId: 'L1', url: 'http://localhost:5173/inner'}}]}};
    }
    if (method === 'Page.createIsolatedWorld' && params.frameId === 'F-oopif') {
      multi.sent.push([method, params]);
      throw new Error('Frame is in another process');
    }
    return origSend(tabId, method, params);
  };
  const picker2 = auxCreatePicker(multi.deps);
  await picker2.start(10);
  await tick();
  picker2.event(10, 'Overlay.inspectNodeRequested', {backendNodeId: 42});
  await tick(250);
  assert.equal(multi.saved.length, 1);
  assert.equal(multi.saved[0].frameId, 'F-good');
});
