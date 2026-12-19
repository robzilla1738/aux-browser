/* See THIRD_PARTY.md for applicable source credits. */
import {createReadStream} from 'node:fs';
import {mkdtemp, open, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import {createGzip} from 'node:zlib';
import type {CdpEvent} from './network.ts';

export interface ProfiledPage {targetId: string; sessionId: string; closed?: boolean; ensureAttached?(): Promise<void>; send(method: string, params?: Record<string, unknown>): Promise<unknown>}
export type TraceEvent = {name?: string; ph?: string; pid?: number; tid?: number; ts?: number; dur?: number; args?: Record<string, any>};
type CpuProfile = {startTime: number; endTime: number; nodes: {id: number; callFrame: {functionName: string; url: string; lineNumber: number}}[]; samples?: number[]; timeDeltas?: number[]};
export type HeapTable = {nodes: number; bytes: number; classes: Map<string, {count: number; bytes: number}>};

export const PROFILER_TEXT = Object.freeze({
  noPage: 'No page is attached. Use attachBrowserTab(targetId) or openTab(url).',
  closed: 'This tab is closed. Use one in `tabs`, or openTab(url).',
  tracing: 'A trace is already recording in this tab. Call profiler.stopTrace(page) first.',
  tracingElsewhere: 'Another tab is being traced, and only one trace records at a time. Wait for it to finish.',
  noTrace: 'No trace is recording in this tab. Call profiler.startTrace(page), do what you want to measure, then profiler.stopTrace(page).',
  profiling: 'A CPU profile is already recording in this tab. Call profiler.stopCpu(page) first.',
  noCpu: 'No CPU profile is recording in this tab. Call profiler.startCpu(page), do what you want to measure, then profiler.stopCpu(page).',
  heapBusy: 'A heap snapshot of this tab is being taken. Await it before taking another.',
  flush: "The browser didn't finish the trace within 10 s, so it wasn't saved. Start a new one.",
  noStream: 'The browser ended the trace without its data, so nothing was saved.',
  drain: "The browser stopped handing over the trace for 30 s, so it wasn't saved. Start a new one.",
  traceTooBig: 'The trace passed 4 GiB and was not saved. Record a shorter interaction.',
  unowned: "The trace couldn't be tied to this tab's own process, so it wasn't saved: a trace also holds other tabs.",
  heapTimeout: "The heap snapshot didn't finish within 10 minutes. Try it on a smaller page.",
  heapTooBig: 'The heap snapshot passed 4 GiB and was not saved.',
  notHeap: 'That is not a V8 heap snapshot. Pass what profiler.heapSnapshot returned, or its path.',
  noSave: 'Here the profiler cannot save files.',
  noLoad: 'Here compareHeaps compares only snapshots taken in this session: pass what profiler.heapSnapshot returned.',
});

/** DRAIN_MS: the longest the browser may go without handing over the next piece of a trace. The 4 GiB caps guard the disk. */
const FLUSH_MS = 10_000, DRAIN_MS = 30_000, HEAP_MS = 600_000, MAX_TRACE = 4 * 1024 ** 3, MAX_HEAP = 4 * 1024 ** 3, LONG_TASK_US = 50_000, LIMIT = 10, PIECE = 1 << 20;
const TRACE = {transferMode: 'ReturnAsStream', streamFormat: 'json', traceConfig: {recordMode: 'recordUntilFull', traceBufferSizeInKb: 32_768, excludedCategories: ['*'],
  // DevTools' timeline categories; `toplevel` carries the tasks and `loading` the layout shifts.
  includedCategories: ['toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
    'disabled-by-default-devtools.timeline.stack', 'v8.execute', 'blink.user_timing', 'loading', 'disabled-by-default-v8.cpu_profiler']}};
/** Main-thread work by DevTools' categories, first match; the rest (a task's own overhead) is `other`. */
const CATEGORIES: [string, RegExp][] = [
  ['scripting', /^(FunctionCall|EvaluateScript|v8\.|V8\.|TimerFire|EventDispatch|FireAnimationFrame|FireIdleCallback|RunMicrotasks|XHR|MajorGC|MinorGC|BlinkGC|CppGC|GCEvent|CompileScript|CompileCode|ModuleEvaluation)/],
  ['rendering', /^(Layout|UpdateLayoutTree|RecalculateStyles|ScheduleStyleRecalculation|InvalidateLayout|HitTest|PrePaint|Layerize|UpdateLayer|IntersectionObserver)/],
  ['painting', /^(Paint|Rasterize|RasterTask|CompositeLayers|Commit|DecodeImage|Decode Image|ImageDecodeTask|Draw)/],
  ['loading', /^(ParseHTML|ParseAuthorStyleSheet|Resource)/],
];

const ms = (us: number) => Math.round(us / 100) / 10;
const cut = (text: unknown, length: number) => String(text ?? '').slice(0, length);
const stamp = () => new Date().toISOString().slice(0, 23).replace(/[:.]/g, '-');
/** A promise that rejects with `message` after `limit`. */
const within = <T>(work: Promise<T>, limit: number, message: string) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), limit); })]).finally(() => clearTimeout(timer));
};

/** The page's own renderer process(es), from the trace's events seen one at a time: the process each of its main-frame
 * documents committed in. `pids()` throws when none is known. */
function processesOf(targetId: string) {
  const pids = new Set<number>(), pending = new Set<unknown>(), ready = new Map<unknown, number>();
  return {
    see(event: TraceEvent) {
      const data = event.args?.data, frames = event.name === 'TracingStartedInBrowser' ? data?.frames ?? [] : event.name === 'FrameCommittedInBrowser' ? [data] : [];
      for (const frame of frames) if (frame?.frame === targetId) {
        if (typeof frame.processId === 'number') pids.add(frame.processId);
        else if (frame.processPseudoId !== undefined) pending.add(frame.processPseudoId);
      }
      if (event.name === 'ProcessReadyInBrowser' && typeof data?.processId === 'number') ready.set(data.processPseudoId, data.processId);
    },
    pids() {
      for (const pseudo of pending) if (ready.has(pseudo)) pids.add(ready.get(pseudo)!);
      if (!pids.size) throw new Error(PROFILER_TEXT.unowned);
      return pids;
    },
  };
}

/** The events of the page's own renderer process(es). */
export function pageEvents(events: readonly TraceEvent[], targetId: string): TraceEvent[] {
  const processes = processesOf(targetId);
  for (const event of events) processes.see(event);
  const pids = processes.pids();
  return events.filter(event => event.pid !== undefined && pids.has(event.pid));
}

/** The objects of a JSON array read a piece at a time: the top-level array itself, or the array under `key` of a
 * top-level object. Only one object's text is held at once; strings are followed so a bracket inside one doesn't count. */
export async function* arrayObjects(pieces: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>, key: string): AsyncGenerator<any> {
  const decoder = new StringDecoder('utf8'), stack: string[] = [];
  let inString = false, escaped = false, name = '', lastName = '', level = -1, held: string[] = [];
  for await (const piece of pieces) {
    const text = typeof piece === 'string' ? piece : decoder.write(Buffer.from(piece));
    let start = held.length ? 0 : -1;
    for (let at = 0; at < text.length; at++) {
      const character = text[at]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
        else if (stack.length === 1) name += character;
        if (!inString && stack.length === 1) lastName = name;
        continue;
      }
      if (character === '"') { inString = true; name = ''; continue; }
      if (character === '{' || character === '[') {
        if (character === '[' && level < 0 && (stack.length === 0 || (stack.length === 1 && stack[0] === '{' && lastName === key))) level = stack.length + 1;
        else if (character === '{' && stack.length === level) start = at;
        stack.push(character);
      } else if (character === '}' || character === ']') {
        stack.pop();
        if (character === '}' && stack.length === level && start >= 0) {
          held.push(text.slice(start, at + 1));
          const object = JSON.parse(held.join(''));
          held = [];
          start = -1;
          yield object;
        } else if (character === ']' && stack.length === level - 1) level = -2;
      }
    }
    if (start >= 0) held.push(text.slice(start));
  }
}

/** The trace in brief: its long tasks (over 50 ms on the main thread, the time past 50 ms as blocking), the main thread's
 * self time by category, and the layout shifts not caused by input, CLS being the largest session window (gaps under 1 s,
 * 5 s at most). */
export function summarizeTrace(events: readonly TraceEvent[], limit = LIMIT) {
  const main = new Set(events.filter(event => event.ph === 'M' && event.name === 'thread_name' && event.args?.name === 'CrRendererMain').map(event => `${event.pid}:${event.tid}`));
  const slices = events.filter(event => event.ph === 'X' && typeof event.ts === 'number' && typeof event.dur === 'number' && main.has(`${event.pid}:${event.tid}`))
    .sort((a, b) => a.ts! - b.ts! || b.dur! - a.dur!);
  const own = new Map<TraceEvent, number>(), longest = new Map<TraceEvent, TraceEvent>(), stacks = new Map<string, TraceEvent[]>();
  for (const slice of slices) {
    const thread = `${slice.pid}:${slice.tid}`, stack = stacks.get(thread) ?? stacks.set(thread, []).get(thread)!;
    while (stack.length && stack.at(-1)!.ts! + stack.at(-1)!.dur! <= slice.ts!) stack.pop();
    const parent = stack.at(-1);
    if (parent) {
      own.set(parent, own.get(parent)! - Math.min(slice.dur!, parent.ts! + parent.dur! - slice.ts!));
      if ((longest.get(parent)?.dur ?? -1) < slice.dur!) longest.set(parent, slice);
    }
    own.set(slice, slice.dur!);
    stack.push(slice);
  }
  const mainThread: Record<string, number> = {scripting: 0, rendering: 0, painting: 0, loading: 0, other: 0};
  for (const [slice, us] of own) mainThread[CATEGORIES.find(([, pattern]) => pattern.test(slice.name ?? ''))?.[0] ?? 'other']! += us;
  const times = events.flatMap(event => typeof event.ts === 'number' && event.ph !== 'M' ? [event.ts] : []);
  const start = times.reduce((a, b) => Math.min(a, b), Infinity), end = events.reduce((a, b) => Math.max(a, (b.ts ?? 0) + (b.dur ?? 0)), start);
  const work = (task: TraceEvent) => {
    const child = longest.get(task), data = child?.args?.data;
    return child ? [cut(child.name, 100), cut(data?.url || data?.functionName, 300)].filter(Boolean).join(' ') : undefined;
  };
  const tasks = slices.filter(slice => /^(RunTask|ThreadControllerImpl::RunTask)$/.test(slice.name ?? '') && slice.dur! > LONG_TASK_US);
  const shifts = events.filter(event => event.name === 'LayoutShift' && event.args?.data && !event.args.data.had_recent_input && typeof event.ts === 'number')
    .map(event => ({ts: event.ts!, score: Number(event.args!.data.weighted_score_delta ?? event.args!.data.score) || 0})).sort((a, b) => a.ts - b.ts);
  let cls = 0, window = 0, first = 0, last = 0;
  for (const shift of shifts) {
    if (window && (shift.ts - last > 1e6 || shift.ts - first > 5e6)) window = 0;
    if (!window) first = shift.ts;
    window += shift.score;
    last = shift.ts;
    cls = Math.max(cls, window);
  }
  const round = (score: number) => Math.round(score * 1e4) / 1e4;
  return {
    seconds: Number.isFinite(start) ? Math.round((end - start) / 1e5) / 10 : 0,
    longTasks: {count: tasks.length, blockingMs: ms(tasks.reduce((sum, task) => sum + task.dur! - LONG_TASK_US, 0)),
      longest: [...tasks].sort((a, b) => b.dur! - a.dur!).slice(0, limit).map(task => ({atMs: ms(task.ts! - start), ms: ms(task.dur!), ...work(task) ? {work: work(task)} : {}}))},
    mainThreadMs: Object.fromEntries(Object.entries(mainThread).map(([name, us]) => [name, ms(us)])),
    layoutShifts: {count: shifts.length, cls: round(cls), largest: [...shifts].sort((a, b) => b.score - a.score).slice(0, limit).map(shift => ({atMs: ms(shift.ts - start), score: round(shift.score)}))},
  };
}

/** The functions that ran longest themselves (self time), one entry per function however it was reached; idle time apart. */
export function summarizeCpu(profile: CpuProfile, limit = LIMIT) {
  const nodes = new Map(profile.nodes.map(node => [node.id, node.callFrame])), self = new Map<number, number>();
  profile.samples?.forEach((id, index) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas?.[index] ?? 0)));
  const functions = new Map<string, {name: string; url: string; line: number; us: number}>();
  let idle = 0, busy = 0;
  for (const [id, us] of self) {
    const frame = nodes.get(id);
    if (!frame) continue;
    if (frame.functionName === '(idle)') {
      idle += us;
      continue;
    }
    busy += us;
    const key = `${frame.functionName}\n${frame.url}\n${frame.lineNumber}`;
    const entry = functions.get(key) ?? functions.set(key, {name: cut(frame.functionName || '(anonymous)', 200), url: cut(frame.url, 500), line: frame.lineNumber + 1, us: 0}).get(key)!;
    entry.us += us;
  }
  return {seconds: Math.round((profile.endTime - profile.startTime) / 1e5) / 10, busyMs: ms(busy), idleMs: ms(idle),
    functions: [...functions.values()].sort((a, b) => b.us - a.us).slice(0, limit).map(({us, ...entry}) => ({...entry, selfMs: ms(us), percent: busy ? Math.round(us / busy * 1000) / 10 : 0}))};
}

/** Where a snapshot's node fields are: the type, name and self size columns, the kinds, and the row width. */
function heapLayout(meta: any) {
  const fields: string[] = Array.isArray(meta?.node_fields) ? meta.node_fields : [];
  const [type, name, size] = ['type', 'name', 'self_size'].map(field => fields.indexOf(field)) as [number, number, number], types = meta?.node_types?.[type];
  if (!Array.isArray(types) || name < 0 || size < 0 || !fields.length) throw new Error(PROFILER_TEXT.notHeap);
  return {type, name, size, types: types as string[], width: fields.length};
}
/** Objects and natives are named by their constructor; anything else by its kind. */
const named = (kind: string) => kind === 'object' || kind === 'native';
function tableOfRows(count: number, kindAt: (row: number) => string, nameAt: (row: number) => string | undefined, sizeAt: (row: number) => number): HeapTable {
  const classes: HeapTable['classes'] = new Map();
  let bytes = 0;
  for (let row = 0; row < count; row++) {
    const kind = kindAt(row), own = sizeAt(row) || 0;
    const key = named(kind) ? cut(nameAt(row) || '(anonymous)', 200) : `(${kind})`;
    const entry = classes.get(key) ?? classes.set(key, {count: 0, bytes: 0}).get(key)!;
    entry.count++;
    entry.bytes += own;
    bytes += own;
  }
  return {nodes: count, bytes, classes};
}

/** A heap snapshot's objects by constructor (an object's or native's name, else its kind: `(string)`, `(closure)`…), with
 * their self size. A string's text is never a name here. */
export function heapTable(snapshot: any): HeapTable {
  const {nodes, strings} = snapshot ?? {}, layout = heapLayout(snapshot?.snapshot?.meta);
  if (!Array.isArray(nodes) || !Array.isArray(strings) || nodes.length % layout.width) throw new Error(PROFILER_TEXT.notHeap);
  return tableOfRows(nodes.length / layout.width, row => layout.types[nodes[row * layout.width + layout.type]]!, row => strings[nodes[row * layout.width + layout.name]],
    row => Number(nodes[row * layout.width + layout.size]));
}

/** The same table from a snapshot read a piece at a time: its `snapshot` header parsed, its `nodes` read number by number
 * into three columns, and of its `strings` only those that name an object or native kept. Nothing else is held. */
export async function heapTableOf(pieces: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>): Promise<HeapTable> {
  const decoder = new StringDecoder('utf8');
  let depth = 0, inString = false, escaped = false, key = '', text = '', capturing: 'header' | 'nodes' | 'strings' | null = null, header: string[] = [];
  let layout: ReturnType<typeof heapLayout> | undefined, column = 0, number = '', rows = 0, strings = 0;
  let kinds = new Uint8Array(1 << 16), names = new Uint32Array(1 << 16), sizes = new Float64Array(1 << 16);
  const wanted = new Map<number, string | undefined>();
  const grow = () => {
    const more = <T extends Uint8Array | Uint32Array | Float64Array>(old: T, make: (length: number) => T) => { const next = make(old.length * 2); next.set(old as never); return next; };
    kinds = more(kinds, length => new Uint8Array(length)); names = more(names, length => new Uint32Array(length)); sizes = more(sizes, length => new Float64Array(length));
  };
  const value = (digits: string) => {
    const at = column++ % layout!.width, figure = Number(digits);
    if (at === 0 && rows === kinds.length) grow();
    if (at === layout!.type) kinds[rows] = figure;
    else if (at === layout!.name) names[rows] = figure;
    else if (at === layout!.size) sizes[rows] = figure;
    if (at === layout!.width - 1) {
      if (named(layout!.types[kinds[rows]!] ?? '')) wanted.set(names[rows]!, undefined);
      rows++;
    }
  };
  for await (const piece of pieces) {
    const chunk = typeof piece === 'string' ? piece : decoder.write(Buffer.from(piece));
    let from = capturing === 'header' ? 0 : -1;
    for (let at = 0; at < chunk.length; at++) {
      const character = chunk[at]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') {
          inString = false;
          if (capturing === 'strings' && depth === 2) {
            if (wanted.has(strings)) wanted.set(strings, JSON.parse(`"${text}"`));
            strings++;
          }
        }
        if (inString && (depth === 1 || (capturing === 'strings' && depth === 2 && wanted.has(strings)))) text += character;
        else if (!inString && depth === 1) key = text;
        continue;
      }
      if (character === '"') { inString = true; text = ''; continue; }
      if (capturing === 'nodes' && depth === 2) {
        if (character >= '0' && character <= '9') { number += character; continue; }
        if (number) { value(number); number = ''; }
      }
      if (character === '{' || character === '[') {
        if (depth === 1 && key === 'snapshot' && character === '{') { capturing = 'header'; from = at; }
        if (depth === 1 && character === '[' && (key === 'nodes' || key === 'strings')) {
          if (!layout) throw new Error(PROFILER_TEXT.notHeap);
          capturing = key;
        }
        depth++;
      } else if (character === '}' || character === ']') {
        depth--;
        if (depth === 1 && capturing === 'header') {
          header.push(chunk.slice(from, at + 1));
          layout = heapLayout(JSON.parse(header.join('')).meta);
          header = [];
          from = -1;
        }
        if (depth === 1) capturing = null;
      }
    }
    if (capturing === 'header' && from >= 0) header.push(chunk.slice(from));
  }
  if (!layout || column % layout.width || !strings) throw new Error(PROFILER_TEXT.notHeap);
  return tableOfRows(rows, row => layout!.types[kinds[row]!] ?? '', row => wanted.get(names[row]!), row => sizes[row]!);
}
export const heapSummary = (table: HeapTable, limit = LIMIT) => ({nodes: table.nodes, selfBytes: table.bytes,
  constructors: [...table.classes].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, limit).map(([name, entry]) => ({name, ...entry}))});
/** What grew (or shrank) between two snapshots, by constructor, the largest change in bytes first. */
export function compareHeapTables(before: HeapTable, after: HeapTable, limit = LIMIT) {
  const growth = [...new Set([...before.classes.keys(), ...after.classes.keys()])].map(name => ({name,
    countDelta: (after.classes.get(name)?.count ?? 0) - (before.classes.get(name)?.count ?? 0), bytesDelta: (after.classes.get(name)?.bytes ?? 0) - (before.classes.get(name)?.bytes ?? 0)}));
  return {nodesDelta: after.nodes - before.nodes, bytesDelta: after.bytes - before.bytes,
    growth: growth.filter(item => item.countDelta || item.bytesDelta).sort((a, b) => Math.abs(b.bytesDelta) - Math.abs(a.bytesDelta)).slice(0, limit)};
}

/** Work with a private temporary file, removed after. */
async function withSpool<T>(work: (file: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(tmpdir(), 'aux-profile-'));
  try {
    return await work(path.join(folder, 'capture'));
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
}
const pieces = (file: string) => createReadStream(file, {highWaterMark: PIECE}) as AsyncIterable<Buffer>;
/** A slim copy of a trace event, as much as the summary reads: the summary holds every main-thread slice of the page. */
const slim = ({name, ph, pid, tid, ts, dur, args}: TraceEvent): TraceEvent => {
  const data = args?.data, kept = name === 'thread_name' ? {name: args?.name} : name === 'LayoutShift' ? {data: {weighted_score_delta: data?.weighted_score_delta, score: data?.score, had_recent_input: data?.had_recent_input}}
    : data?.url || data?.functionName ? {data: {url: data.url, functionName: data.functionName}} : undefined;
  return Object.fromEntries(Object.entries({name, ph, pid, tid, ts, dur, args: kept}).filter(([, value]) => value !== undefined)) as TraceEvent;
};
/** A CPU profile as JSON text a piece at a time: a profile of a long session can be larger than one string may be. */
async function* profileJson(profile: CpuProfile) {
  const {nodes = [], samples = [], timeDeltas = [], ...rest} = profile as CpuProfile & Record<string, unknown>;
  yield `${JSON.stringify(rest).slice(0, -1)}${Object.keys(rest).length ? ',' : ''}"nodes":[`;
  for (let at = 0; at < nodes.length; at += 10_000) yield `${at ? ',' : ''}${nodes.slice(at, at + 10_000).map(node => JSON.stringify(node)).join(',')}`;
  yield `],"samples":[`;
  for (let at = 0; at < samples.length; at += 100_000) yield `${at ? ',' : ''}${samples.slice(at, at + 100_000).join(',')}`;
  yield `],"timeDeltas":[`;
  for (let at = 0; at < timeDeltas.length; at += 100_000) yield `${at ? ',' : ''}${timeDeltas.slice(at, at + 100_000).join(',')}`;
  yield ']}';
}
const encoded = async function* (texts: AsyncIterable<string> | Iterable<string>) { for await (const text of texts) yield Buffer.from(text); };

const profilerActive = new WeakMap<object, (page: ProfiledPage) => boolean>();
/** Host-only check for whether any trace, CPU profile or heap snapshot is active on `page`. */
export const isProfilerActive = (profiler: object, page: ProfiledPage): boolean => profilerActive.get(profiler)?.(page) ?? false;

/** The REPL's `profiler` global over the client's events, saving through the REPL's own save: a piece at a time with
 * `saveStream`, else whole. */
export function createProfiler({currentPage, subscribe, save, saveStream, load}: {currentPage(): ProfiledPage | null; subscribe(listener: (event: CdpEvent) => void): () => void;
  save?: (path: string, bytes: Uint8Array) => Promise<unknown>; saveStream?: (path: string, pieces: AsyncIterable<Uint8Array>) => Promise<unknown>; load?: (path: string) => Promise<Uint8Array>}) {
  const store = async (file: string, from: AsyncIterable<Uint8Array>) => {
    if (saveStream) return saveStream(file, from);
    const held: Buffer[] = [];
    for await (const piece of from) held.push(Buffer.from(piece));
    return save!(file, Buffer.concat(held));
  };
  // What each page is capturing; a page attached again is a new page and starts clear.
  const busy = new WeakMap<ProfiledPage, Set<'trace' | 'cpu' | 'heap'>>(), heaps = new Map<string, HeapTable>();
  // The page recording the trace: a trace is the browser's, one at a time, so a stop without a page finds it from any tab.
  let tracing: ProfiledPage | undefined;
  const pageOf = (page?: ProfiledPage | null) => {
    const found = page ?? currentPage();
    if (!found) throw new Error(PROFILER_TEXT.noPage);
    if (found.closed) throw new Error(PROFILER_TEXT.closed);
    return {page: found, busy: busy.get(found) ?? busy.set(found, new Set()).get(found)!};
  };
  /** `(page?, path?)` or `(path)`: where the capture is saved, under `artifacts/` by default, with its kind's extension
   * when the path has none. */
  const target = (page: ProfiledPage | string | undefined, file: string | undefined, kind: string, extension: string) => {
    if (!save) throw new Error(PROFILER_TEXT.noSave);
    const [given, asked = `artifacts/${kind}-${stamp()}`] = typeof page === 'string' ? [undefined, page] : [page, file];
    return {...pageOf(given), path: path.extname(asked) ? asked : `${asked}${extension}`};
  };
  /** The page's next `method` event, listened for before `send` so it can't be missed. */
  const next = async (page: ProfiledPage, method: string, send: () => Promise<unknown>, limit: number, message: string) => {
    let off = () => {};
    const event = new Promise<any>(resolve => { off = subscribe(item => void (item.sessionId === page.sessionId && item.method === method && resolve(item.params))); });
    try {
      await send();
      return await within(event, limit, message);
    } finally {
      off();
    }
  };
  /** The browser's trace stream, spooled to `file` a piece at a time. */
  async function readStream(page: ProfiledPage, handle: string, file: string) {
    const out = await open(file, 'w');
    let bytes = 0;
    try {
      for (;;) {
        const part = await within(page.send('IO.read', {handle, size: PIECE}), DRAIN_MS, PROFILER_TEXT.drain) as {data: string; base64Encoded?: boolean; eof?: boolean};
        const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
        if ((bytes += chunk.length) > MAX_TRACE) throw new Error(PROFILER_TEXT.traceTooBig);
        await out.write(chunk);
        if (part.eof) return;
      }
    } finally {
      await out.close();
      await page.send('IO.close', {handle}).catch(() => undefined);
    }
  }
  const claim = async (state: Set<string>, kind: 'trace' | 'cpu', refusal: string, work: () => Promise<unknown>) => {
    if (state.has(kind)) throw new Error(refusal);
    state.add(kind);
    try {
      await work();
    } catch (error) {
      state.delete(kind);
      throw error;
    }
  };
  const tableOf = async (snapshot: unknown) => {
    const file = typeof snapshot === 'string' ? snapshot : (snapshot as {path?: unknown} | null)?.path;
    if (typeof file !== 'string') throw new Error(PROFILER_TEXT.notHeap);
    const known = heaps.get(file);
    if (known) return known;
    if (!load) throw new Error(PROFILER_TEXT.noLoad);
    const bytes = await load(file);
    let table;
    try {
      table = await heapTableOf([bytes]);
    } catch {
      throw new Error(PROFILER_TEXT.notHeap);
    }
    return heaps.set(file, table).get(file)!;
  };
  const api = {
    async startTrace(page?: ProfiledPage) {
      const {page: found, busy: state} = pageOf(page);
      await found.ensureAttached?.();
      await claim(state, 'trace', PROFILER_TEXT.tracing, () => found.send('Tracing.start', TRACE).catch(error => {
        throw /already/i.test((error as Error).message) ? new Error(PROFILER_TEXT.tracingElsewhere) : error;
      }));
      tracing = found;
      return {tracing: true};
    },
    async stopTrace(page?: ProfiledPage | string, file?: string) {
      const [given, asked] = typeof page === 'string' ? [undefined, page] : [page, file];
      const {page: found, busy: state, path: saved} = target(given ?? (tracing?.closed ? undefined : tracing), asked, 'trace', '.json.gz');
      if (!state.delete('trace')) throw new Error(PROFILER_TEXT.noTrace);
      if (found === tracing) tracing = undefined;
      const ended = await next(found, 'Tracing.tracingComplete', () => found.send('Tracing.end'), FLUSH_MS, PROFILER_TEXT.flush) as {stream?: string; dataLossOccurred?: boolean};
      if (!ended.stream) throw new Error(PROFILER_TEXT.noStream);
      const summary = await withSpool(async spool => {
        await readStream(found, ended.stream!, spool);
        // Two passes over the spooled trace: which processes are the page's, then its events, saved and summarised.
        const processes = processesOf(found.targetId);
        for await (const event of arrayObjects(pieces(spool), 'traceEvents')) processes.see(event);
        const pids = processes.pids(), kept: TraceEvent[] = [];
        const json = async function* () {
          yield '{"traceEvents":[';
          let first = true;
          for await (const event of arrayObjects(pieces(spool), 'traceEvents') as AsyncIterable<TraceEvent>) {
            if (event.pid === undefined || !pids.has(event.pid)) continue;
            kept.push(slim(event));
            yield `${first ? '' : ','}${JSON.stringify(event)}`;
            first = false;
          }
          yield `],"metadata":${JSON.stringify({source: 'Aux', scope: 'renderer-process'})}}`;
        };
        const text = Readable.from(encoded(json()));
        const written = await store(saved, (saved.endsWith('.gz') ? text.pipe(createGzip()) : text) as AsyncIterable<Buffer>);
        return {path: typeof written === 'string' && written ? written : saved, summary: summarizeTrace(kept)};
      });
      return {path: summary.path, ...summary.summary, ...ended.dataLossOccurred ? {incomplete: true} : {}};
    },
    async startCpu(page?: ProfiledPage) {
      const {page: found, busy: state} = pageOf(page);
      await found.ensureAttached?.();
      await claim(state, 'cpu', PROFILER_TEXT.profiling, async () => {
        await found.send('Profiler.enable');
        await found.send('Profiler.start');
      });
      return {profiling: true};
    },
    async stopCpu(page?: ProfiledPage | string, file?: string) {
      const {page: found, busy: state, path: saved} = target(page, file, 'cpu', '.cpuprofile');
      if (!state.delete('cpu')) throw new Error(PROFILER_TEXT.noCpu);
      const {profile} = await found.send('Profiler.stop') as {profile: CpuProfile};
      const written = await store(saved, encoded(profileJson(profile)));
      return {path: typeof written === 'string' && written ? written : saved, ...summarizeCpu(profile)};
    },
    async heapSnapshot(page?: ProfiledPage | string, file?: string) {
      const {page: found, busy: state, path: saved} = target(page, file, 'heap', '.heapsnapshot');
      await found.ensureAttached?.();
      if (state.has('heap')) throw new Error(PROFILER_TEXT.heapBusy);
      state.add('heap');
      try {
        const table = await withSpool(async spool => {
          // The snapshot's pieces are appended to the spool in the order they come.
          const out = await open(spool, 'w');
          let bytes = 0, writing: Promise<unknown> = Promise.resolve();
          const off = subscribe(({method, params, sessionId}) => {
            if (sessionId !== found.sessionId || method !== 'HeapProfiler.addHeapSnapshotChunk') return;
            const {chunk} = params as {chunk: string};
            if ((bytes += Buffer.byteLength(chunk)) <= MAX_HEAP) writing = writing.then(() => out.write(chunk));
          });
          try {
            await found.send('HeapProfiler.enable');
            await within(found.send('HeapProfiler.takeHeapSnapshot', {reportProgress: false}), HEAP_MS, PROFILER_TEXT.heapTimeout);
          } finally {
            off();
            await writing.finally(() => out.close());
          }
          if (bytes > MAX_HEAP) throw new Error(PROFILER_TEXT.heapTooBig);
          const table = await heapTableOf(pieces(spool));
          const written = await store(saved, pieces(spool));
          return {table, path: typeof written === 'string' && written ? written : saved};
        });
        heaps.set(saved, table.table);
        if (table.path !== saved) heaps.set(table.path, table.table);
        return {path: table.path, ...heapSummary(table.table)};
      } finally {
        state.delete('heap');
      }
    },
    async compareHeaps(before: unknown, after: unknown, {limit = LIMIT}: {limit?: number} = {}) {
      return compareHeapTables(await tableOf(before), await tableOf(after), Math.max(1, Math.min(100, Number(limit) || LIMIT)));
    },
  };
  profilerActive.set(api, page => (busy.get(page)?.size ?? 0) > 0 || tracing === page);
  return api;
}
