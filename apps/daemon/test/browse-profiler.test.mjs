import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {test} from 'node:test';
import {arrayObjects, compareHeapTables, createProfiler, heapSummary, heapTable, heapTableOf, pageEvents, PROFILER_TEXT, summarizeCpu, summarizeTrace} from '../src/browse/profiler.ts';

const PAGE = 'T1', PID = 7, MAIN = 1;
const slice = (name, ts, dur, extra = {}) => ({ph: 'X', pid: PID, tid: MAIN, name, ts, dur, ...extra});
const shift = (ts, score, hadRecentInput = false) => ({ph: 'I', pid: PID, tid: MAIN, name: 'LayoutShift', ts, args: {data: {weighted_score_delta: score, had_recent_input: hadRecentInput}}});
const TRACE = [
  {ph: 'I', pid: 1, tid: 1, name: 'TracingStartedInBrowser', ts: 0, args: {data: {frames: [{frame: PAGE, processId: PID}, {frame: 'OTHER', processId: 9}]}}},
  {ph: 'M', pid: PID, tid: MAIN, name: 'thread_name', args: {name: 'CrRendererMain'}},
  // An 80 ms task: 60 ms of script (10 ms of it layout), 20 ms of the task's own.
  slice('RunTask', 1_000_000, 80_000),
  slice('FunctionCall', 1_000_000, 60_000, {args: {data: {url: 'https://app.test/main.js'}}}),
  slice('Layout', 1_010_000, 10_000),
  slice('RunTask', 1_200_000, 30_000),
  slice('Paint', 1_200_000, 5_000),
  shift(1_300_000, 0.1), shift(1_500_000, 0.05), shift(1_600_000, 0.5, true), shift(4_000_000, 0.12),
  // Another tab's process is never kept.
  {ph: 'X', pid: 9, tid: 1, name: 'RunTask', ts: 1_000_000, dur: 500_000},
];

test('a trace keeps only the page\'s own process, and one it can\'t tie to the page is refused', () => {
  const kept = pageEvents(TRACE, PAGE);
  assert.ok(kept.length && kept.every(event => event.pid === PID));
  const pending = [{name: 'TracingStartedInBrowser', pid: 1, args: {data: {frames: [{frame: PAGE, processPseudoId: '0x1'}]}}},
    {name: 'ProcessReadyInBrowser', pid: 1, args: {data: {processPseudoId: '0x1', processId: 11}}}, {pid: 11, name: 'RunTask'}, {pid: 12, name: 'RunTask'}];
  assert.deepEqual(pageEvents(pending, PAGE).map(event => event.pid), [11], 'a process the browser named later');
  assert.throws(() => pageEvents(TRACE, 'NOT-THIS-TAB'), {message: PROFILER_TEXT.unowned});
});

test('the trace summary: long tasks and their blocking time, main-thread self time by category, CLS by session window', () => {
  const summary = summarizeTrace(pageEvents(TRACE, PAGE));
  assert.deepEqual(summary.longTasks, {count: 1, blockingMs: 30, longest: [{atMs: 0, ms: 80, work: 'FunctionCall https://app.test/main.js'}]});
  assert.deepEqual(summary.mainThreadMs, {scripting: 50, rendering: 10, painting: 5, loading: 0, other: 45});
  // 0.1 + 0.05 in one window; the input-caused shift left out; 0.12 alone, over a second later.
  assert.deepEqual(summary.layoutShifts, {count: 3, cls: 0.15, largest: [{atMs: 3000, score: 0.12}, {atMs: 300, score: 0.1}, {atMs: 500, score: 0.05}]});
});

test('CPU self time per function, however it was reached, idle apart', () => {
  const frame = (functionName, url = 'https://app.test/a.js', lineNumber = 4) => ({functionName, url, lineNumber});
  const profile = {startTime: 0, endTime: 2_000_000, nodes: [{id: 1, callFrame: frame('(idle)', '', -1)}, {id: 2, callFrame: frame('render')}, {id: 3, callFrame: frame('render')},
    {id: 4, callFrame: frame('', 'https://app.test/b.js', 0)}], samples: [1, 2, 3, 4, 2], timeDeltas: [1_000_000, 300_000, 300_000, 400_000, 0]};
  assert.deepEqual(summarizeCpu(profile), {seconds: 2, busyMs: 1000, idleMs: 1000, functions: [
    {name: 'render', url: 'https://app.test/a.js', line: 5, selfMs: 600, percent: 60}, {name: '(anonymous)', url: 'https://app.test/b.js', line: 1, selfMs: 400, percent: 40}]});
});

const heap = objects => {
  const strings = ['', 'Leak', 'secret text', 'Object'], types = ['hidden', 'object', 'string'];
  return {snapshot: {meta: {node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'], node_types: [types]}},
    nodes: objects.flatMap(([type, name, size], id) => [types.indexOf(type), strings.indexOf(name), id, size, 0]), edges: [], strings};
};

test('a heap by constructor, never naming a string by its text, and two compared by growth', () => {
  const before = heapTable(heap([['object', 'Leak', 100], ['object', 'Object', 50], ['string', 'secret text', 30]]));
  const after = heapTable(heap([['object', 'Leak', 100], ['object', 'Leak', 100], ['object', 'Object', 50], ['string', 'secret text', 30], ['string', 'secret text', 30]]));
  assert.deepEqual(heapSummary(before), {nodes: 3, selfBytes: 180, constructors: [{name: 'Leak', count: 1, bytes: 100}, {name: 'Object', count: 1, bytes: 50}, {name: '(string)', count: 1, bytes: 30}]});
  assert.deepEqual(compareHeapTables(before, after), {nodesDelta: 2, bytesDelta: 130, growth: [{name: 'Leak', countDelta: 1, bytesDelta: 100}, {name: '(string)', countDelta: 1, bytesDelta: 30}]});
  assert.throws(() => heapTable({traceEvents: []}), {message: PROFILER_TEXT.notHeap});
});

test('a trace and a heap read a piece at a time, however the pieces split them, give what a whole read gives', async () => {
  const split = text => text.match(/[\s\S]{1,3}/g);
  const trace = {traceEvents: [...TRACE, {ph: 'I', pid: PID, name: 'odd "]}[{" name', ts: 1}], metadata: {list: [{not: 'an event'}]}};
  const events = [];
  for await (const event of arrayObjects(split(JSON.stringify(trace)), 'traceEvents')) events.push(event);
  assert.deepEqual(events, trace.traceEvents);
  const snapshot = heap([['object', 'Leak', 100], ['object', 'Object', 50], ['string', 'secret text', 30]]);
  snapshot.strings[3] = 'Obj\\ect "quoted"';
  assert.deepEqual(await heapTableOf(split(JSON.stringify(snapshot))), heapTable(snapshot));
  await assert.rejects(heapTableOf(['{"traceEvents":[]}']), {message: PROFILER_TEXT.notHeap});
});

function setup() {
  const listeners = new Set(), sent = [], saved = new Map();
  const emit = (method, params) => listeners.forEach(listener => listener({sessionId: 'S1', method, params}));
  const page = {targetId: PAGE, sessionId: 'S1', async send(method, params) {
    sent.push(method);
    if (method === 'Tracing.end') setImmediate(() => emit('Tracing.tracingComplete', {stream: 'h1', dataLossOccurred: false}));
    if (method === 'IO.read') return {data: JSON.stringify({traceEvents: TRACE}), eof: true};
    if (method === 'HeapProfiler.takeHeapSnapshot') for (const part of JSON.stringify(heap([['object', 'Leak', 100]])).match(/.{1,40}/g)) emit('HeapProfiler.addHeapSnapshotChunk', {chunk: part});
    if (method === 'Profiler.stop') return {profile: {startTime: 0, endTime: 1, nodes: [], samples: [], timeDeltas: []}};
    return {};
  }};
  const profiler = createProfiler({currentPage: () => page, subscribe: listener => (listeners.add(listener), () => listeners.delete(listener)), save: async (file, bytes) => void saved.set(file, Buffer.from(bytes))});
  return {page, profiler, sent, saved, listeners};
}

test('one capture of each kind per page; a stop needs its start; captures save through the given save', async () => {
  const {profiler, sent, saved, listeners} = setup();
  await assert.rejects(profiler.stopTrace(), {message: PROFILER_TEXT.noTrace});
  await assert.rejects(profiler.stopCpu(), {message: PROFILER_TEXT.noCpu});
  assert.deepEqual(await profiler.startTrace(), {tracing: true});
  await assert.rejects(profiler.startTrace(), {message: PROFILER_TEXT.tracing});
  const trace = await profiler.stopTrace('run.json.gz');
  assert.equal(trace.path, 'run.json.gz');
  assert.equal(trace.longTasks.count, 1);
  const file = JSON.parse(gunzipSync(saved.get('run.json.gz')).toString());
  assert.ok(file.traceEvents.every(event => event.pid === PID), 'the saved trace holds only this tab');
  assert.ok(sent.includes('IO.close') && listeners.size === 0, 'the stream closed and nothing left listening');

  await profiler.startCpu();
  await assert.rejects(profiler.startCpu(), {message: PROFILER_TEXT.profiling});
  assert.match((await profiler.stopCpu()).path, /^artifacts\/cpu-.+\.cpuprofile$/);

  const first = await profiler.heapSnapshot('before'), second = await profiler.heapSnapshot('after.heapsnapshot');
  assert.equal(first.path, 'before.heapsnapshot');
  assert.deepEqual(first.constructors, [{name: 'Leak', count: 1, bytes: 100}]);
  assert.deepEqual((await profiler.compareHeaps(first, second.path)).growth, [], 'snapshots from this session, by result or by path');
  await assert.rejects(profiler.compareHeaps('elsewhere.heapsnapshot', first), {message: PROFILER_TEXT.noLoad});
});

test('a trace is the browser\'s: a stop without a page finds the recording tab after a switch', async () => {
  const {page, sent, saved, listeners} = setup();
  let current = page;
  const profiler = createProfiler({currentPage: () => current, subscribe: listener => (listeners.add(listener), () => listeners.delete(listener)), save: async (file, bytes) => void saved.set(file, Buffer.from(bytes))});
  await profiler.startTrace();
  current = {targetId: 'OTHER', sessionId: 'S2', send: async method => void sent.push(`other:${method}`)};
  assert.equal((await profiler.stopTrace('switched.json.gz')).path, 'switched.json.gz');
  assert.ok(!sent.some(method => method.startsWith('other:')), 'nothing went to the tab switched to');
  await assert.rejects(profiler.stopTrace(), {message: PROFILER_TEXT.noTrace});
});

test('a closed page and a REPL that cannot save are refused before anything is sent', async () => {
  const {page, profiler, sent} = setup();
  page.closed = true;
  await assert.rejects(profiler.startTrace(), {message: PROFILER_TEXT.closed});
  const unsaved = createProfiler({currentPage: () => ({...page, closed: false}), subscribe: () => () => {}});
  await assert.rejects(unsaved.heapSnapshot(), {message: PROFILER_TEXT.noSave});
  assert.deepEqual(sent, []);
});
