import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {QuickJSContext, QuickJSDeferredPromise, QuickJSHandle, QuickJSSyncVariant, QuickJSWASMModule} from 'quickjs-emscripten-core';
import {parseInputBlocks} from './input-blocks.ts';
import {importsStatically, persistentBody} from './persist.ts';

const timedOutMessage = (timeoutMs: number) => `Timed out after ${timeoutMs}ms`;

export const STEP_TIMEOUT_MS = 120_000;
export const HEARTBEAT_MS = 250, BLOCKED_MS = 5000;
export const BLOCKED_MESSAGE = 'Script ran for over 5000ms without yielding and was stopped; split long synchronous work into smaller awaited steps';
/** After a step was stopped (its time, a block, an abort) this interpreter stays interrupted (5a): every later step says so.
 * A REPL session never shows it: it starts a fresh interpreter for the next step instead (repl/session.ts). */
export const INTERRUPTED_MESSAGE = 'This REPL was stopped by an earlier step and runs nothing more. Start a new one.';
/** How long a guest function the host calls back may take to settle (its synchronous part is the heartbeat's to stop). */
export const CALLBACK_SETTLE_MS = 5000;
export const CALLBACK_ENDED_MESSAGE = 'This function belongs to a step that has ended.';
export const MODULES_MESSAGE = 'Modules cannot be loaded here: the REPL has no require() or import.';
/** The interpreter has no `require` and no module loader, so nothing can be loaded; the source is never scanned for the
 * words (a string or comment holding `require(` runs). What QuickJS says when a step reaches for one is told as
 * `MODULES_MESSAGE`: `require` is undefined, `import()` finds no module, and an `import` statement can't be in a step. */
const MODULE_ERRORS = /^ReferenceError: 'require' is not defined$|^ReferenceError: could not load module /;
/** What the host gives the guest besides the REPL's own globals (5a, "Globals"): natives and platform objects, as handles. */
const HOST_GLOBALS = {TextEncoder, TextDecoder, atob, btoa, URL, URLSearchParams, Intl};
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_RANDOM_BYTES = 65_536;
const HOST_IMPLEMENTATION = new Set(['constructor', 'prototype', '__proto__', 'caller', 'callee', 'arguments',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
/** What any host function lends: its calling, and what it says of itself. */
const FUNCTION_MEMBERS = new Set(['call', 'apply', 'bind', 'name', 'length']);
/** The byte classes a host value may come as (what `TextEncoder` makes, a screenshot's bytes, their buffers). */
const BYTE_CLASSES = [ArrayBuffer, DataView, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array];
/** The members a REPL step may reach on objects of the host's own classes, by class: the names their API gives it. */
export type GuestApi = ReadonlyMap<abstract new (...args: never[]) => unknown, readonly string[]>;
/** A stack line as its frame and line (`f (repl.js:6`) and its column; the reads of nothing a step keeps, and the methods an error lists. */
const SITE = /^\s*at (.*):(\d+)\)$/, MISSED = 32, METHODS_SHOWN = 100;

declare const AUX_QUICKJS_WASM: string;

/** Reuse compiled code. Every sandbox instantiates its own WebAssembly memory and QuickJS allocator. */
let quickJSBytecode: Promise<WebAssembly.Module> | undefined;
const compileQuickJS = async (): Promise<WebAssembly.Module> => {
  const file = typeof AUX_QUICKJS_WASM === 'string'
    ? new URL(AUX_QUICKJS_WASM, import.meta.url)
    : new URL(import.meta.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'));
  return WebAssembly.compile(await readFile(file));
};

const loadQuickJS = async (): Promise<QuickJSWASMModule> => {
  quickJSBytecode ??= compileQuickJS().catch(error => {
    quickJSBytecode = undefined;
    throw error;
  });
  const [{newQuickJSWASMModuleFromVariant, newVariant}, {default: variant}, wasmModule] = await Promise.all([
    import('quickjs-emscripten-core'), import('@jitl/quickjs-wasmfile-release-sync'), quickJSBytecode,
  ]);
  // The package declares CommonJS types for its ESM default.
  return newQuickJSWASMModuleFromVariant(newVariant(variant as unknown as QuickJSSyncVariant, {
    emscriptenModule: {
      // Keep this synchronous so Emscripten's loader can reject an instantiation failure.
      instantiateWasm(imports, ready) {
        const instance = new WebAssembly.Instance(wasmModule, imports);
        ready(instance);
        return instance.exports;
      },
    },
  }));
};

/** An image a step passed to `display`, for the step's result. */
export interface DisplayedImage {
  data: string;
  mimeType: string;
}
export interface StepResult {
  /** What the step printed, one line per `console.log`. */
  output: string;
  value?: unknown;
  images: DisplayedImage[];
  /** The message of what the step threw, when it threw. */
  error?: string;
  /** The name of the error it threw (`PageMoved`, `TypeError`), when it threw one. */
  errorName?: string;
  elapsedMs: number;
  /** True when `promoteOnTimeout` promoted a long async step to background instead of killing the sandbox. */
  backgrounded?: boolean;
  /** Set when `backgrounded` is true: resolves once the promoted step finishes in the background. */
  continuation?: Promise<StepResult>;
}
export interface SandboxOptions {
  /** The globals the guest sees, by name; replaced or added with `setGlobal`. */
  globals?: Record<string, unknown>;
  timeoutMs?: number;
  /** How long a synchronous stretch may keep the host from beating. */
  blockedMs?: number;
  /** What a stopped stretch reads; the REPL's are today's words, whatever `blockedMs` is. */
  blockedMessage?: string;
  now?: () => number;
  /** Run before every host operation; it throws to refuse it (5a, "Admission"). */
  admit?: () => void;
  /** The host's own classes whose objects reach the guest, each with the members a step may reach. One of no listed
   * class lends nothing. */
  api?: GuestApi;
}

const isPlain = (value: object) => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
/** How a value is written by `console.log`: text as it is, everything else in JSON's layout (with NaN, Infinity, -0 and BigInt
 * as JavaScript writes them), a host object by its kind. */
const BRIDGE = ['__aux_get', '__aux_set', '__aux_has', '__aux_call', '__aux_new', '__aux_describe', '__aux_print', '__aux_display', '__aux_missed', '__aux_named', '__aux_timer_set', '__aux_timer_clear', '__aux_random_uuid', '__aux_random_hex'];
// A handle's `ref` is the host's reference to its object (a QuickJS HostRef): it keeps the object alive on the host while
// the guest still holds a wrapper of it, and lets it go when the guest drops the last one (repl/sandbox.ts, `wrapped`).
const PRELUDE = String.raw`
const __auxURLReceiver = (() => {
  const {${BRIDGE.join(', ')}} = globalThis;
  const urlHandles = new WeakSet();
  // A read that finds nothing on a host object stays undefined (a feature check must work), and where it was made is
  // noted: a call of it throws only "not a function", which the note turns into what was missing and what the object has.
  const read = (ref, prop, value) => {
    if (value === undefined && prop !== '__aux_handle') __aux_missed(ref, prop, new Error().stack);
    return value;
  };
  const wrap = (ref, kind, hasURL) => {
    const target = function () {};
    const proxy = new Proxy(target, {
      get(_, prop) {
        if (prop === '__aux_handle') return ref;
        if (prop === '__aux_kind') return kind;
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        return read(ref, prop, __aux_get(ref, prop));
      },
      set(_, prop, value) { const refs = []; __aux_set(ref, prop, out(value, refs), refs); return true; },
      has(_, prop) { return __aux_has(ref, prop); },
      apply(_, self, args) { const refs = []; return __aux_call(ref, out(args, refs), refs); },
      construct(_, args) { const refs = []; return __aux_new(ref, out(args, refs), refs); },
    });
    if (hasURL) urlHandles.add(proxy);
    return proxy;
  };
  // The step's functions handed to the host, by number, for a call back; forgotten when the next step starts.
  const callbacks = new Map();
  let nextCallback = 1;
  // The builtins as the prelude found them, so a step that replaces a global changes neither what console.log writes nor a
  // value's encoding.
  const {stringify} = JSON, {keys, getPrototypeOf, getOwnPropertyDescriptor, create, is} = Object, {isArray, from} = Array, isView = ArrayBuffer.isView;
  const ObjectPrototype = Object.prototype, StringClass = String, NumberClass = Number, isFiniteNumber = Number.isFinite, BooleanClass = Boolean, Uint8ArrayClass = Uint8Array;
  const MapClass = Map, SetClass = Set, DateClass = Date, RegExpClass = RegExp, ErrorClass = Error, ArrayBufferClass = ArrayBuffer;
  const handled = value => (typeof value === 'object' || typeof value === 'function') && value !== null && value.__aux_handle !== undefined;
  // A value as JSON for the host. Iterative with an ancestor cycle guard so deep or circular guest values never blow the stack.
  const out = (rootValue, refs) => {
    const leaf = value => {
      if (value === null || value === undefined) return {done: true, value: value ?? null};
      if ((typeof value === 'object' || typeof value === 'function') && value.__aux_handle !== undefined) return {done: true, value: {__aux_handle: refs.push(value.__aux_handle) - 1}};
      if (typeof value === 'function') {
        const id = nextCallback++;
        callbacks.set(id, value);
        return {done: true, value: {__aux_fn: StringClass(value), __aux_callback: id}};
      }
      // Bytes the step made (a Uint8Array, an ArrayBuffer): their own copy goes beside the value, and the host has them as
      // the same kind of bytes; copied key by key they would reach it as a plain object.
      if (value instanceof ArrayBufferClass) return {done: true, value: {__aux_bytes: refs.push(value.slice(0)) - 1, kind: 'ArrayBuffer'}};
      if (isView(value)) return {done: true, value: {__aux_bytes: refs.push(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)) - 1, kind: value.constructor.name}};
      // A RegExp has no own enumerable keys, so copied it would reach the host as {}: it crosses as its source and flags.
      if (value instanceof RegExpClass) return {done: true, value: {__aux_regex: value.source, flags: value.flags}};
      if (typeof value === 'bigint') return {done: true, value: StringClass(value)};
      if (typeof value !== 'object') return {done: true, value};
      return {done: false, value};
    };
    const first = leaf(rootValue);
    if (first.done) return first.value;
    const active = new SetClass([rootValue]);
    const list = isArray(rootValue);
    const result = list ? new Array(rootValue.length) : {};
    const stack = [{source: rootValue, target: result, list, keys: list ? null : keys(rootValue), index: 0}];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const length = frame.list ? frame.source.length : frame.keys.length;
      if (frame.index >= length) {
        active.delete(frame.source);
        stack.pop();
        continue;
      }
      const key = frame.list ? frame.index : frame.keys[frame.index];
      frame.index++;
      const next = leaf(frame.source[key]);
      if (next.done) {
        frame.target[key] = next.value;
        continue;
      }
      if (active.has(next.value)) throw new TypeError('Converting circular structure');
      const childList = isArray(next.value);
      const child = childList ? new Array(next.value.length) : {};
      frame.target[key] = child;
      active.add(next.value);
      stack.push({source: next.value, target: child, list: childList, keys: childList ? null : keys(next.value), index: 0});
    }
    return result;
  };
  // A number JSON has no word for (NaN, Infinity, -Infinity, -0), or a BigInt, which it can't write at all.
  const unlike = value => typeof value === 'bigint' || (typeof value === 'number' && (value !== value || value === Infinity || value === -Infinity || is(value, -0)));
  const literal = value => typeof value === 'bigint' ? value + 'n' : is(value, -0) ? '-0' : StringClass(value);
  // JSON.stringify(value, null, 2)'s layout, with a host object as its description and NaN, Infinity, -0 and BigInt
  // written as JavaScript writes them (JSON would write null, or throw). A cycle throws, as JSON's does.
  const written = rootValue => {
    const scalar = value => {
      if (handled(value)) return {done: true, text: stringify(__aux_describe(value.__aux_handle))};
      if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') value = value.toJSON();
      if (value instanceof StringClass || value instanceof NumberClass || value instanceof BooleanClass) value = value.valueOf();
      if (unlike(value)) return {done: true, text: literal(value)};
      if (value === null || typeof value !== 'object') return {done: true, text: stringify(value)};
      return {done: false, value};
    };
    const first = scalar(rootValue);
    if (first.done) return first.text;
    const active = new SetClass([first.value]);
    let rootResult;
    const makeFrame = (value, indent, assign) => {
      const list = isArray(value);
      return {source: value, list, keys: list ? null : keys(value), index: 0, indent, inner: indent + '  ', rows: [], assign};
    };
    const stack = [makeFrame(first.value, '', text => { rootResult = text; })];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const length = frame.list ? frame.source.length : frame.keys.length;
      if (frame.index >= length) {
        active.delete(frame.source);
        stack.pop();
        const text = frame.rows.length
          ? (frame.list ? '[' : '{') + '\n' + frame.inner + frame.rows.join(',\n' + frame.inner) + '\n' + frame.indent + (frame.list ? ']' : '}')
          : frame.list ? '[]' : '{}';
        frame.assign(text);
        continue;
      }
      const key = frame.list ? frame.index : frame.keys[frame.index];
      frame.index++;
      const next = scalar(frame.source[key]);
      if (next.done) {
        if (frame.list) frame.rows.push(next.text ?? 'null');
        else if (next.text !== undefined) frame.rows.push(stringify(key) + ': ' + next.text);
        continue;
      }
      if (active.has(next.value)) throw new TypeError('Converting circular structure');
      active.add(next.value);
      const assign = frame.list
        ? text => { frame.rows.push(text ?? 'null'); }
        : text => { if (text !== undefined) frame.rows.push(stringify(key) + ': ' + text); };
      stack.push(makeFrame(next.value, frame.inner, assign));
    }
    return rootResult;
  };
  const describe = value => {
    if (typeof value === 'string' || value instanceof StringClass) return StringClass(value);
    if (value === undefined) return 'undefined';
    if (handled(value)) return __aux_describe(value.__aux_handle);
    if (typeof value === 'function') return '[Function' + (value.name ? ': ' + value.name : '') + ']';
    // An error as its line (QuickJS's stack does not hold it), told as a step's own error is, then where it was thrown.
    if (value instanceof ErrorClass) return ((__aux_named(value.name, value.message, value.stack) ?? StringClass(value)) + '\n' + (value.stack ?? '')).trimEnd();
    try { return written(value) ?? StringClass(value); }
    catch { return StringClass(value); }
  };
  // A step's completion value in Aux's value encoding (skills-runtime.md 5b): itself where JSON holds it exactly, else an
  // object whose "$aux" says what it is. A plain object with a "$aux" key of its own is wrapped, so none reads as a tag.
  const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const base64 = bytes => {
    const parts = [];
    for (let at = 0; at < bytes.length; at += 3) {
      const word = bytes[at] << 16 | (at + 1 < bytes.length ? bytes[at + 1] << 8 : 0) | (at + 2 < bytes.length ? bytes[at + 2] : 0);
      parts.push(DIGITS[word >> 18 & 63] + DIGITS[word >> 12 & 63] + (at + 1 < bytes.length ? DIGITS[word >> 6 & 63] : '=') + (at + 2 < bytes.length ? DIGITS[word & 63] : '='));
    }
    return parts.join('');
  };
  const encoded = rootValue => {
    const active = new SetClass();
    const leaf = value => {
      if (value === undefined) return {done: true, value: {$aux: 'undefined'}};
      if (unlike(value)) return {done: true, value: typeof value === 'bigint' ? {$aux: 'bigint', value: StringClass(value)} : {$aux: 'number', value: literal(value)}};
      if (typeof value === 'symbol') return {done: true, value: value.description === undefined ? {$aux: 'symbol'} : {$aux: 'symbol', description: value.description}};
      if (value === null || typeof value !== 'object' && typeof value !== 'function') return {done: true, value};
      if (handled(value)) return {done: true, value: {$aux: 'host', text: __aux_describe(value.__aux_handle)}};
      if (typeof value === 'function') return {done: true, value: {$aux: 'function', name: value.name}};
      if (active.has(value)) return {done: true, value: {$aux: 'circular'}};
      if (value instanceof StringClass || value instanceof NumberClass || value instanceof BooleanClass) return leaf(value.valueOf());
      if (value instanceof DateClass) return {done: true, value: {$aux: 'date', value: value.getTime() === value.getTime() ? value.toISOString() : null}};
      if (value instanceof RegExpClass) return {done: true, value: {$aux: 'regexp', source: value.source, flags: value.flags}};
      if (value instanceof ErrorClass) return {done: true, value: {$aux: 'error', name: StringClass(value.name), message: StringClass(value.message), stack: StringClass(value.stack ?? '')}};
      if (value instanceof ArrayBufferClass) return {done: true, value: {$aux: 'bytes', kind: 'ArrayBuffer', base64: base64(new Uint8ArrayClass(value))}};
      if (isView(value)) return {done: true, value: {$aux: 'bytes', kind: value.constructor.name, base64: base64(new Uint8ArrayClass(value.buffer, value.byteOffset, value.byteLength))}};
      return {done: false, value};
    };
    let rootResult;
    const stack = [];
    const pushValue = (value, assign) => {
      const next = leaf(value);
      if (next.done) {
        assign(next.value);
        return;
      }
      const container = next.value;
      active.add(container);
      if (container instanceof MapClass) {
        const entries = [...container], outEntries = new Array(entries.length);
        const result = {$aux: 'map', entries: outEntries};
        assign(result);
        stack.push({kind: 'map', source: container, entries, outEntries, index: 0, slot: 0});
      } else if (container instanceof SetClass) {
        const values = [...container], outValues = new Array(values.length);
        const result = {$aux: 'set', values: outValues};
        assign(result);
        stack.push({kind: 'set', source: container, values, outValues, index: 0});
      } else if (isArray(container)) {
        const outList = new Array(container.length);
        assign(outList);
        stack.push({kind: 'array', source: container, outList, index: 0});
      } else {
        // Own keys onto no prototype, so a "__proto__" key is a key.
        const copy = create(null), names = keys(container), prototype = getPrototypeOf(container);
        const wrappedObj = prototype !== ObjectPrototype && prototype !== null
          ? {$aux: 'object', class: StringClass(container.constructor?.name ?? ''), value: copy}
          : names.includes('$aux') ? {$aux: 'object', value: copy} : copy;
        assign(wrappedObj);
        stack.push({kind: 'object', source: container, copy, names, index: 0});
      }
    };
    pushValue(rootValue, v => { rootResult = v; });
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.kind === 'map') {
        if (frame.index >= frame.entries.length) {
          active.delete(frame.source);
          stack.pop();
          continue;
        }
        const entryIndex = frame.index;
        if (frame.slot === 0) {
          frame.outEntries[entryIndex] = [undefined, undefined];
          frame.slot = 1;
          pushValue(frame.entries[entryIndex][0], v => { frame.outEntries[entryIndex][0] = v; });
        } else {
          frame.slot = 0;
          frame.index++;
          pushValue(frame.entries[entryIndex][1], v => { frame.outEntries[entryIndex][1] = v; });
        }
      } else if (frame.kind === 'set') {
        if (frame.index >= frame.values.length) {
          active.delete(frame.source);
          stack.pop();
          continue;
        }
        const at = frame.index++;
        pushValue(frame.values[at], v => { frame.outValues[at] = v; });
      } else if (frame.kind === 'array') {
        if (frame.index >= frame.source.length) {
          active.delete(frame.source);
          stack.pop();
          continue;
        }
        const at = frame.index++;
        pushValue(frame.source[at], v => { frame.outList[at] = v; });
      } else {
        if (frame.index >= frame.names.length) {
          active.delete(frame.source);
          stack.pop();
          continue;
        }
        const key = frame.names[frame.index++];
        pushValue(frame.source[key], v => { frame.copy[key] = v; });
      }
    }
    return rootResult;
  };
  globalThis.__aux_value = value => {
    try { return stringify(encoded(value)); }
    catch (error) { return stringify({$aux: 'unencodable', reason: StringClass(error?.message ?? error)}); }
  };
  const isSerializablePlain = rootValue => {
    const active = new SetClass();
    const visit = value => {
      if (value === null) return true;
      const type = typeof value;
      if (type === 'string' || type === 'boolean') return true;
      if (type === 'number') return isFiniteNumber(value);
      if (type !== 'object') return false;
      if (handled(value)) return false;
      if (active.has(value)) return false;
      if (isArray(value)) return true;
      const proto = getPrototypeOf(value);
      return proto === ObjectPrototype || proto === null;
    };
    if (!visit(rootValue)) return false;
    if (rootValue === null || typeof rootValue !== 'object') return true;
    const frames = [];
    const pushObj = obj => {
      active.add(obj);
      const list = isArray(obj);
      frames.push({obj, list, names: list ? null : keys(obj), index: 0});
    };
    pushObj(rootValue);
    while (frames.length) {
      const frame = frames[frames.length - 1];
      const len = frame.list ? frame.obj.length : frame.names.length;
      if (frame.index >= len) {
        active.delete(frame.obj);
        frames.pop();
        continue;
      }
      let next;
      if (frame.list) {
        const at = frame.index++;
        if (!(at in frame.obj)) continue;
        const desc = getOwnPropertyDescriptor(frame.obj, at);
        if (!desc || !('value' in desc)) return false;
        next = desc.value;
      } else {
        const key = frame.names[frame.index++];
        const desc = getOwnPropertyDescriptor(frame.obj, key);
        if (!desc || !('value' in desc)) return false;
        next = desc.value;
      }
      if (!visit(next)) return false;
      if (next !== null && typeof next === 'object') pushObj(next);
    }
    return true;
  };
  globalThis.__aux_snapshot_global = name => {
    try {
      const desc = getOwnPropertyDescriptor(globalThis, name);
      if (!desc || !('value' in desc)) return null;
      if (!isSerializablePlain(desc.value)) return null;
      const serialized = stringify(desc.value);
      return typeof serialized === 'string' ? serialized : null;
    } catch {
      return null;
    }
  };
  const print = (...args) => __aux_print(args.map(describe).join(' '));
  globalThis.__aux_wrap = wrap;
  // A plain host object with functions (network, page.console): the guest's copy, its reads of nothing noted too.
  globalThis.__aux_namespace = (ref, object) => new Proxy(object, {get: (target, prop, receiver) => typeof prop === 'symbol' || prop === 'then' ? Reflect.get(target, prop, receiver) : read(ref, prop, Reflect.get(target, prop, receiver))});
  // A text that carries facts about itself (a snapshot: its tree, with its diff and refs).
  globalThis.__aux_text = (text, facts) => Object.assign(new String(text), facts);
  globalThis.__aux_invoke = (id, args) => {
    const fn = callbacks.get(id);
    if (!fn) throw new Error('This function is no longer available.');
    return Promise.resolve(fn(...args)).then(value => { const refs = []; return [out(value, refs), refs]; });
  };
  globalThis.__aux_forget = () => callbacks.clear();
  // Timers live strictly inside the active step: host handles are cleared on clearTimeout/clearInterval, step end, abort,
  // timeout, and sandbox disposal. Numeric integer IDs match browsers without exposing Node Timeout objects.
  const timers = new Map();
  let nextTimer = 1;
  const scheduleTimer = (fn, delay, args, repeat) => {
    if (typeof fn !== 'function') throw new TypeError((repeat ? 'setInterval' : 'setTimeout') + ' requires a function callback');
    const id = nextTimer++;
    timers.set(id, {fn, args, repeat});
    try {
      __aux_timer_set(id, Number(delay), repeat);
    } catch (error) {
      timers.delete(id);
      throw error;
    }
    return id;
  };
  const clearTimer = id => {
    const num = Number(id);
    if (timers.delete(num)) __aux_timer_clear(num);
  };
  globalThis.__aux_timer_fire = id => {
    const entry = timers.get(id);
    if (!entry) return;
    if (!entry.repeat) timers.delete(id);
    entry.fn(...entry.args);
  };
  globalThis.__aux_timer_clear_all = () => timers.clear();
  globalThis.setTimeout = (fn, delay = 0, ...args) => scheduleTimer(fn, delay, args, false);
  globalThis.setInterval = (fn, delay = 0, ...args) => scheduleTimer(fn, delay, args, true);
  globalThis.clearTimeout = clearTimer;
  globalThis.clearInterval = clearTimer;
  globalThis.queueMicrotask = fn => {
    if (typeof fn !== 'function') throw new TypeError('queueMicrotask requires a function callback');
    Promise.resolve().then(fn);
  };
  class DOMException extends ErrorClass {
    constructor(message = '', name = 'Error') {
      super(StringClass(message));
      this.name = StringClass(name);
    }
  }
  const abortInternal = new WeakMap();
  class AbortSignal {
    constructor() {
      throw new TypeError('Illegal constructor');
    }
    get aborted() { return abortInternal.get(this).aborted; }
    get reason() { return abortInternal.get(this).reason; }
    throwIfAborted() { if (this.aborted) throw this.reason; }
    addEventListener(type, listener, options) {
      if (type !== 'abort' || typeof listener !== 'function') return;
      const state = abortInternal.get(this);
      if (state.aborted) return;
      const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
      state.listeners.push({listener, once});
    }
    removeEventListener(type, listener) {
      if (type !== 'abort' || typeof listener !== 'function') return;
      const state = abortInternal.get(this);
      const idx = state.listeners.findIndex(item => item.listener === listener);
      if (idx >= 0) state.listeners.splice(idx, 1);
    }
    static abort(reason) {
      const controller = new AbortController();
      controller.abort(reason);
      return controller.signal;
    }
    static timeout(ms) {
      const controller = new AbortController();
      scheduleTimer(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms, [], false);
      return controller.signal;
    }
    static any(signals) {
      const controller = new AbortController();
      const list = from(signals);
      for (const sig of list) {
        if (sig && sig.aborted) {
          controller.abort(sig.reason);
          return controller.signal;
        }
      }
      const onAbort = sig => () => controller.abort(sig.reason);
      for (const sig of list) sig?.addEventListener?.('abort', onAbort(sig), {once: true});
      return controller.signal;
    }
  }
  const makeSignal = () => {
    const signal = create(AbortSignal.prototype);
    signal.onabort = null;
    abortInternal.set(signal, {aborted: false, reason: undefined, listeners: []});
    return signal;
  };
  class AbortController {
    constructor() { this.signal = makeSignal(); }
    abort(reason) {
      const state = abortInternal.get(this.signal);
      if (state.aborted) return;
      state.aborted = true;
      state.reason = reason === undefined ? new DOMException('This operation was aborted.', 'AbortError') : reason;
      const event = {type: 'abort', target: this.signal};
      if (typeof this.signal.onabort === 'function') this.signal.onabort(event);
      for (const entry of state.listeners.splice(0)) entry.listener.call(this.signal, event);
    }
  }
  globalThis.DOMException = DOMException;
  globalThis.AbortSignal = AbortSignal;
  globalThis.AbortController = AbortController;
  const cloneValue = rootValue => {
    const seen = new WeakMap();
    const stack = [];
    let rootResult;
    const schedule = (value, assign) => {
      if (typeof value === 'function' || typeof value === 'symbol') throw new DOMException('Value cannot be cloned.', 'DataCloneError');
      if (value === null || typeof value !== 'object') { assign(value); return; }
      if (handled(value)) throw new DOMException('Host handles cannot be cloned.', 'DataCloneError');
      if (seen.has(value)) { assign(seen.get(value)); return; }
      if (value instanceof DateClass) { assign(new DateClass(value.getTime())); return; }
      if (value instanceof RegExpClass) { assign(new RegExpClass(value.source, value.flags)); return; }
      if (value instanceof ArrayBufferClass) { assign(value.slice(0)); return; }
      if (isView(value)) {
        const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        assign(value instanceof DataView ? new DataView(buf) : new value.constructor(buf));
        return;
      }
      if (value instanceof ErrorClass) {
        const copy = value instanceof DOMException ? new DOMException(value.message, value.name) : new value.constructor(value.message);
        if (value.name) copy.name = value.name;
        if (value.stack) copy.stack = value.stack;
        assign(copy);
        return;
      }
      if (value instanceof MapClass) {
        const copy = new MapClass();
        seen.set(value, copy);
        assign(copy);
        stack.push({kind: 'map', entries: [...value], copy, index: 0, slot: 0, key: undefined});
        return;
      }
      if (value instanceof SetClass) {
        const copy = new SetClass();
        seen.set(value, copy);
        assign(copy);
        stack.push({kind: 'set', values: [...value], copy, index: 0});
        return;
      }
      if (isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        assign(copy);
        stack.push({kind: 'array', source: value, copy, index: 0});
        return;
      }
      const copy = {};
      seen.set(value, copy);
      assign(copy);
      stack.push({kind: 'object', source: value, copy, names: keys(value), index: 0});
    };
    schedule(rootValue, v => { rootResult = v; });
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.kind === 'map') {
        if (frame.index >= frame.entries.length) { stack.pop(); continue; }
        const entry = frame.entries[frame.index];
        if (frame.slot === 0) {
          frame.slot = 1;
          schedule(entry[0], k => { frame.key = k; });
        } else {
          const clonedKey = frame.key;
          frame.slot = 0;
          frame.index++;
          schedule(entry[1], v => { frame.copy.set(clonedKey, v); });
        }
      } else if (frame.kind === 'set') {
        if (frame.index >= frame.values.length) { stack.pop(); continue; }
        const v = frame.values[frame.index++];
        schedule(v, cloned => { frame.copy.add(cloned); });
      } else if (frame.kind === 'array') {
        if (frame.index >= frame.source.length) { stack.pop(); continue; }
        const at = frame.index++;
        if (at in frame.source) schedule(frame.source[at], cloned => { frame.copy[at] = cloned; });
      } else {
        if (frame.index >= frame.names.length) { stack.pop(); continue; }
        const key = frame.names[frame.index++];
        schedule(frame.source[key], cloned => { frame.copy[key] = cloned; });
      }
    }
    return rootResult;
  };
  globalThis.structuredClone = value => cloneValue(value);
  globalThis.crypto = Object.freeze({
    randomUUID: () => __aux_random_uuid(),
    getRandomValues(view) {
      if (!isView(view) || view instanceof DataView || view instanceof Float32Array || view instanceof Float64Array)
        throw new TypeError('crypto.getRandomValues requires an integer TypedArray');
      if (view.byteLength > ${MAX_RANDOM_BYTES}) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      const hex = __aux_random_hex(view.byteLength);
      const outBytes = new Uint8ArrayClass(view.buffer, view.byteOffset, view.byteLength);
      for (let i = 0; i < outBytes.length; i++) outBytes[i] = NumberClass.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return view;
    },
  });
  globalThis.console = {
    log: print, info: print, warn: print, error: print, debug: print, dir: print,
    assert: (condition, ...args) => { if (!condition) print('Assertion failed:', ...(args.length ? args : ['console.assert'])); },
  };
  globalThis.display = image => { const refs = []; return __aux_display(out(image, refs), refs); };
  // Only a host handle with a lent url() gets a promise when explicitly
  // chained. A WeakSet checks identity without touching a guest's own proxy.
  const hasURL = urlHandles.has.bind(urlHandles);
  return value => hasURL(value) ? {url: async () => value.url()} : value;
})();
`;

export interface Sandbox {
  run(code: string, options?: {signal?: AbortSignal; timeoutMs?: number; start?: (cut: AbortSignal) => Promise<void>; completion?: boolean; promoteOnTimeout?: boolean}): Promise<StepResult>;
  hold<T>(work: () => Promise<T>): Promise<T>;
  /** How long the step running now has left, in ms: Infinity with no step running, or none with a deadline. */
  remaining(): number;
  setGlobal(name: string, value: unknown): void;
  restoreUserGlobal(name: string, value: unknown): void;
  deleteGlobal(name: string): void;
  snapshotUserGlobals(extraExclude?: ReadonlySet<string>): Map<string, {value: unknown; sizeBytes: number; fingerprint: string}>;
  /** A global's value as the host holds it (a host object for a handle), as the guest left it. */
  getGlobal(name: string): unknown;
  /** Waits for host calls already launched by the guest, including calls it did not await. */
  drain(timeoutMs?: number): Promise<void>;
  /** Whether a step was stopped (its deadline, a block, an abort), so this interpreter runs nothing more. */
  interrupted(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

export async function createSandbox({globals = {}, timeoutMs = STEP_TIMEOUT_MS, blockedMs = BLOCKED_MS, blockedMessage = BLOCKED_MESSAGE, now = Date.now, admit, api = new Map()}: SandboxOptions = {}): Promise<Sandbox> {
  const quickjs = await loadQuickJS(), runtime = quickjs.newRuntime();
  // QuickJS's own default stack size (256 KiB): quickjs-emscripten leaves it at 0, so deep guest recursion overflows
  // the host V8/WASM stack and corrupts the QuickJS GC list instead of throwing a catchable guest InternalError.
  runtime.setMaxStackSize(262_144);
  const vm: QuickJSContext = runtime.newContext();
  // Buffers belong to this interpreter. Neither unsafe allocation nor a backing slab may expose other daemon data.
  function SandboxBuffer(...args: unknown[]) {
    return typeof args[0] === 'number' ? Buffer.alloc(args[0]) : Reflect.apply(Buffer.from, Buffer, args);
  }
  Object.setPrototypeOf(SandboxBuffer, Buffer);
  Object.defineProperties(SandboxBuffer, {name: {value: 'Buffer'}, allocUnsafe: {value: Buffer.alloc}, allocUnsafeSlow: {value: Buffer.alloc}});
  const origin = performance.now();
  const hostGlobals = {...HOST_GLOBALS, Buffer: SandboxBuffer, performance: {now: () => performance.now() - origin, timeOrigin: performance.timeOrigin + origin}};
  const readonlyGlobals = new Set<object>(Object.values(hostGlobals));
  // The platform objects given whole: each global, the classes it descends from, what they make, and Intl's own classes.
  const platform = new Set<object>(), listed = new Map<object, ReadonlySet<string>>([...api].map(([made, names]) => [made.prototype as object, new Set(names)]));
  const give = (root: unknown) => {
    for (let at = root as object | null; at && (typeof at === 'object' || typeof at === 'function') && at !== Object.prototype && at !== Function.prototype && !platform.has(at); at = Object.getPrototypeOf(at) as object | null) {
      platform.add(at);
      if (typeof at === 'function') give((at as {prototype?: unknown}).prototype);
    }
  };
  for (const root of [...Object.values(hostGlobals), ...BYTE_CLASSES, ...Object.getOwnPropertyNames(Intl).map(name => (Intl as unknown as Record<string, unknown>)[name])]) give(root);
  /** Whether a step may reach `prop` on a host object (to set it, with `set`: nothing of the host's own classes is set). */
  const lends = (target: object, prop: string, set = false): boolean => {
    if (typeof target === 'function') {
      if (FUNCTION_MEMBERS.has(prop)) return true;
    } else {
      // A byte view's own bytes.
      if (ArrayBuffer.isView(target) && /^\d+$/.test(prop)) return true;
      for (let at = Object.getPrototypeOf(target) as object | null; at && at !== Object.prototype; at = Object.getPrototypeOf(at) as object | null) {
        const names = listed.get(at);
        if (names) return !set && names.has(prop);
      }
    }
    // A platform object's member: lent by the platform object that defines it.
    for (let at: object | null = target; at && at !== Object.prototype && at !== Function.prototype; at = Object.getPrototypeOf(at) as object | null) if (Object.hasOwn(at, prop)) return platform.has(at);
    return false;
  };
  const byteCopies = new WeakMap<object, object>(), backingStores = new WeakSet<object>();
  // A host object's bound methods, one per name, so `page.click` is the same function each time; they go with their object.
  const bound = new WeakMap<object, Map<string, (...args: unknown[]) => unknown>>();
  // `limitMs` is the running step's limit: the sandbox's, or the step's own.
  let limitMs = timeoutMs, disposed = false, running = false, deadline = Infinity, promoteTimeout = false, printed: string[] = [], images: DisplayedImage[] = [], stepNumber = 0;
  // The heartbeat: a timer that cannot fire while the guest runs synchronously, so a stale beat means a blocked stretch.
  let beat = performance.now(), stopped: 'time' | 'blocked' | 'aborted' | 'crashed' | undefined;
  // The step's clock: its timeout timer, re-armed when a hold ends; `held` counts holds in progress.
  let clock: {timer?: NodeJS.Timeout | undefined; fire?: (() => void) | undefined} = {}, held = 0, heldSince = 0;
  let interruptStep: ((reason: 'timeout' | 'aborted' | 'blocked') => void) | undefined;
  const activeTimers = new Map<number, {handle: NodeJS.Timeout; repeat: boolean}>();
  const clearHostTimer = (id: number) => {
    const entry = activeTimers.get(id);
    if (!entry) return;
    activeTimers.delete(id);
    if (entry.repeat) clearInterval(entry.handle);
    else clearTimeout(entry.handle);
  };
  const arm = () => {
    clearTimeout(clock.timer);
    if (Number.isFinite(deadline) && clock.fire && !held) clock.timer = setTimeout(clock.fire, Math.max(0, deadline - now()));
  };
  const heart = setInterval(() => { beat = performance.now(); }, HEARTBEAT_MS);
  heart.unref();
  runtime.setInterruptHandler(() => {
    if (stopped) return true;
    if (!promoteTimeout && !held && now() > deadline) stopped = 'time';
    else if (running && performance.now() - beat > blockedMs) stopped = 'blocked';
    return !!stopped;
  });
  const admitHost = () => {
    if (disposed || stopped) throw new Error(INTERRUPTED_MESSAGE);
    admit?.();
  };

  /** A guest ArrayBuffer's bytes, copied into one of the host's own; undefined for anything else. */
  const bytesOf = (handle: QuickJSHandle): ArrayBuffer | undefined => {
    if (vm.typeof(handle) !== 'object') return undefined;
    try {
      const view = vm.getArrayBuffer(handle);
      try {
        return view.value.slice().buffer;
      } finally {
        view.dispose();
      }
    } catch {
      return undefined;
    }
  };
  /** The host object a guest handle's ref names; undefined for anything else. */
  const targetOf = (ref: QuickJSHandle): unknown => {
    try {
      return vm.unwrapHostRef(ref);
    } catch {
      return undefined;
    }
  };
  const kindOf = (value: unknown) => typeof value === 'function' ? 'function' : (value as {constructor?: {name?: string}})?.constructor?.name ?? 'object';
  /** Whether a step finds `prop` on a host object: a namespace's copy holds all of it, a handle what it is lent. */
  const there = (target: object, prop: string) => prop in target && (typeof target !== 'function' && isPlain(target) && !platform.has(target) || lends(target, prop));
  /** A host object as `console.log` writes it. */
  const describeOf = (target: unknown) => typeof (target as {describe?: unknown} | undefined)?.describe === 'function' ? String((target as {describe(): unknown}).describe()) : `[${kindOf(target)}]`;
  /** A host object's kind, for an error: the word its description starts with (`[Locator …]`), as the built daemon's class
   * names are minified. */
  const called = (target: object) => typeof target === 'function' ? 'This function' : isPlain(target) ? 'This object' : /^\[(\w+)/.exec(describeOf(target))?.[1] ?? kindOf(target);
  // QuickJS says only `not a function` when a step calls what a host object lacks, and the read before the call has to
  // stay undefined (`if (locator.foo)`). So each read of nothing is noted with where it was made, and the error of a call
  // at that very place (the `(` right after the name) says what was missing, on what, and what the object does have.
  // Anything else keeps QuickJS's words: an error thrown elsewhere, and a plain function's `return object.foo()`, a tail
  // call, which QuickJS places at its `return`.
  let missed: {where: string; column: number; target: object; prop: string}[] = [];
  /** ` It has: …`: a host object's methods, sorted, for an error naming what it lacks: a namespace's or a function's own,
   * an instance's by its classes (its own properties are data, and a buffer's are its every byte). */
  const has = (target: object) => {
    const names = new Set<string>(), first = typeof target === 'function' || isPlain(target) ? target : Object.getPrototypeOf(target) as object | null;
    for (let at = first; at && at !== Object.prototype && at !== Function.prototype; at = Object.getPrototypeOf(at) as object | null)
      for (const [name, {value}] of Object.entries(Object.getOwnPropertyDescriptors(at))) if (typeof value === 'function' && !HOST_IMPLEMENTATION.has(name) && there(target, name)) names.add(name);
    const sorted = [...names].sort(), more = sorted.length - METHODS_SHOWN;
    return sorted.length ? ` It has: ${sorted.slice(0, METHODS_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : '';
  };
  /** The error line for QuickJS's bare `not a function` thrown where the step read nothing off a host object. */
  const missing = (error: unknown): string | undefined => {
    const {name, message, stack} = (error ?? {}) as {name?: unknown; message?: unknown; stack?: unknown};
    const site = name === 'TypeError' && message === 'not a function' ? SITE.exec(String(stack).split('\n')[0]!) : null;
    const miss = site && missed.findLast(miss => miss.where === site[1] && miss.column + miss.prop.length + 1 === Number(site[2]));
    return miss ? `TypeError: ${miss.prop} is not a function: ${called(miss.target)} has no "${miss.prop}".${has(miss.target)}` : undefined;
  };
  /** A thrown value as the step's error line. */
  const told = (error: unknown) => missing(error) ?? messageOf(error);

  let wrap: QuickJSHandle, namespace: QuickJSHandle, textWith: QuickJSHandle;
  /** A host object as a guest wrapper, whatever its shape (a namespace object such as `Intl` is plain but has to stay live).
   * The wrapper holds a HostRef: the host keeps the object while the guest holds a wrapper of it, and no longer once the
   * guest has let every one go, so a screenshot's bytes or a locator a step dropped is freed (5a, "Handles"). */
  function wrapped(value: object): QuickJSHandle {
    const ref = vm.newHostRef(value), kind = vm.newString(kindOf(value));
    try {
      const hasURL = listed.get(Object.getPrototypeOf(value))?.has('url');
      return vm.unwrapResult(vm.callFunction(wrap, vm.undefined, ref.handle, kind, hasURL ? vm.true : vm.false));
    } finally {
      ref.dispose();
      kind.dispose();
    }
  }
  /** A host value as a guest value (a new handle the caller disposes). Iterative + cycle-safe so deep or cyclic host
   * structures never overflow Node's call stack or leak QuickJS handles. */
  function toGuest(rootValue: unknown): QuickJSHandle {
    const leaf = (value: unknown): QuickJSHandle | undefined => {
      if (value === undefined) return vm.undefined;
      if (value === null) return vm.null;
      if (typeof value === 'boolean') return value ? vm.true : vm.false;
      if (typeof value === 'number') return vm.newNumber(value);
      if (typeof value === 'string') return vm.newString(value);
      if (typeof value === 'bigint') return vm.newString(String(value));
      if (ArrayBuffer.isView(value)) {
        if (backingStores.has(value.buffer)) return wrapped(value);
        let copy = byteCopies.get(value);
        if (!copy) {
          const bytes = new Uint8Array(value.byteLength);
          bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
          copy = Buffer.isBuffer(value) ? Buffer.from(bytes.buffer) : value instanceof DataView ? new DataView(bytes.buffer) : Reflect.construct(value.constructor, [bytes.buffer]) as object;
          backingStores.add(bytes.buffer);
          byteCopies.set(value, copy);
        }
        return wrapped(copy);
      }
      if (value instanceof String) return undefined;
      if (Array.isArray(value)) return undefined;
      if (typeof value === 'object' && !(value instanceof Uint8Array) && isPlain(value)) return undefined;
      return wrapped(value as object);
    };
    const direct = leaf(rootValue);
    if (direct !== undefined) return direct;
    // A text with facts about it stays a text in the step, sliced and searched as one, with its facts as properties.
    if (rootValue instanceof String) {
      const text = vm.newString(String(rootValue));
      const facts = toGuest(Object.fromEntries(Object.entries(rootValue).filter(([key]) => !/^\d+$/.test(key))));
      try {
        return vm.unwrapResult(vm.callFunction(textWith, vm.undefined, text, facts));
      } finally {
        text.dispose();
        facts.dispose();
      }
    }
    const seen = new Map<object, QuickJSHandle>();
    const owned: QuickJSHandle[] = [];
    type GuestFrame = {
      source: object;
      handle: QuickJSHandle;
      list: boolean;
      entries: [string, unknown][] | null;
      index: number;
      callable: boolean;
      parent: QuickJSHandle | null;
      parentKey: string | number | null;
    };
    const makeContainer = (source: object): {handle: QuickJSHandle; list: boolean; entries: [string, unknown][] | null} => {
      const list = Array.isArray(source);
      const handle = list ? vm.newArray() : vm.newObject();
      seen.set(source, handle);
      owned.push(handle);
      return {handle, list, entries: list ? null : Object.entries(source)};
    };
    const rootBox = makeContainer(rootValue as object);
    let rootResult: QuickJSHandle = rootBox.handle;
    const stack: GuestFrame[] = [{
      source: rootValue as object,
      handle: rootBox.handle,
      list: rootBox.list,
      entries: rootBox.entries,
      index: 0,
      callable: false,
      parent: null,
      parentKey: null,
    }];
    let succeeded = false;
    try {
      while (stack.length) {
        const frame = stack[stack.length - 1]!;
        const length = frame.list ? (frame.source as unknown[]).length : frame.entries!.length;
        if (frame.index >= length) {
          stack.pop();
          if (!frame.list && frame.callable) {
            // A namespace: its copy notes the reads of what it lacks, as a handle does.
            const ref = vm.newHostRef(frame.source);
            let proxied: QuickJSHandle;
            try {
              proxied = vm.unwrapResult(vm.callFunction(namespace, vm.undefined, ref.handle, frame.handle));
            } finally {
              ref.dispose();
            }
            owned.push(proxied);
            if (frame.parent !== null && frame.parentKey !== null) vm.setProp(frame.parent, frame.parentKey, proxied);
            else rootResult = proxied;
          }
          continue;
        }
        const key: string | number = frame.list ? frame.index : frame.entries![frame.index]![0];
        const item: unknown = frame.list ? (frame.source as unknown[])[frame.index] : frame.entries![frame.index]![1];
        frame.index++;
        if (!frame.list && typeof item === 'function') frame.callable = true;
        const itemLeaf = leaf(item);
        if (itemLeaf !== undefined) {
          vm.setProp(frame.handle, key, itemLeaf);
          itemLeaf.dispose();
          continue;
        }
        if (item instanceof String) {
          const itemHandle = toGuest(item);
          vm.setProp(frame.handle, key, itemHandle);
          itemHandle.dispose();
          continue;
        }
        const obj = item as object;
        const existing = seen.get(obj);
        if (existing) {
          vm.setProp(frame.handle, key, existing);
          continue;
        }
        const child = makeContainer(obj);
        vm.setProp(frame.handle, key, child.handle);
        stack.push({
          source: obj,
          handle: child.handle,
          list: child.list,
          entries: child.entries,
          index: 0,
          callable: false,
          parent: frame.handle,
          parentKey: key,
        });
      }
      succeeded = true;
      return rootResult;
    } finally {
      for (const handle of owned) {
        if (succeeded && handle === rootResult) continue;
        handle.dispose();
      }
    }
  }
  /** A guest value (already passed through the prelude's `out`) as a host value; `refsHandle` holds the refs of the handles
   * in it, by place. */
  const fromGuest = (handle: QuickJSHandle, refsHandle?: QuickJSHandle): unknown => {
    const refs: unknown[] = [];
    for (let index = 0, length = refsHandle ? vm.getLength(refsHandle) ?? 0 : 0; index < length; index++) {
      const ref = vm.getProp(refsHandle!, index);
      try {
        refs.push(targetOf(ref) ?? bytesOf(ref));
      } finally {
        ref.dispose();
      }
    }
    return revive(vm.dump(handle), refs);
  };
  const revive = (rootValue: unknown, refs: readonly unknown[]): unknown => {
    const leaf = (value: unknown): {done: true; value: unknown} | {done: false; value: unknown[] | Record<string, unknown>} => {
      if (Array.isArray(value)) return {done: false, value};
      if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (typeof record.__aux_handle === 'number') return {done: true, value: refs[record.__aux_handle]};
        if (typeof record.__aux_regex === 'string') return {done: true, value: regexOf(record.__aux_regex, String(record.flags ?? ''))};
        if (typeof record.__aux_bytes === 'number') return {done: true, value: bytesKind(refs[record.__aux_bytes], record.kind)};
        if (typeof record.__aux_fn === 'string') {
          const fn = {__aux_fn: record.__aux_fn};
          // The call back, out of sight of JSON and of what sends the source to a page.
          if (typeof record.__aux_callback === 'number') Object.defineProperty(fn, '__aux_call', {value: callBack(record.__aux_callback, stepNumber)});
          return {done: true, value: fn};
        }
        return {done: false, value: record};
      }
      return {done: true, value};
    };
    const first = leaf(rootValue);
    if (first.done) return first.value;
    const isList = Array.isArray(first.value);
    const rootOut: unknown[] | Record<string, unknown> = isList ? new Array(first.value.length) : {};
    const stack: {source: unknown[] | Record<string, unknown>; target: unknown[] | Record<string, unknown>; list: boolean; entries: [string, unknown][] | null; index: number}[] = [{
      source: first.value,
      target: rootOut,
      list: isList,
      entries: isList ? null : Object.entries(first.value),
      index: 0,
    }];
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const length = frame.list ? (frame.source as unknown[]).length : frame.entries!.length;
      if (frame.index >= length) {
        stack.pop();
        continue;
      }
      const key = frame.list ? frame.index : frame.entries![frame.index]![0];
      const item = frame.list ? (frame.source as unknown[])[frame.index] : frame.entries![frame.index]![1];
      frame.index++;
      const next = leaf(item);
      if (next.done) {
        (frame.target as Record<string | number, unknown>)[key] = next.value;
        continue;
      }
      const childList = Array.isArray(next.value);
      const child: unknown[] | Record<string, unknown> = childList ? new Array(next.value.length) : {};
      (frame.target as Record<string | number, unknown>)[key] = child;
      stack.push({source: next.value, target: child, list: childList, entries: childList ? null : Object.entries(next.value), index: 0});
    }
    return rootOut;
  };
  // Promise results must remain owned even when Stop wins the race. QuickJS's resolvePromise duplicates the result
  // inside a guest callback; its host Promise may deliver that handle only after this sandbox has been disposed.
  const settledHandles = new Set<QuickJSHandle>();
  const release = (handle: QuickJSHandle) => {
    settledHandles.delete(handle);
    handle.dispose();
  };
  const resolvePromise = (promise: QuickJSHandle) => new Promise<{value: QuickJSHandle; error?: undefined} | {error: QuickJSHandle; value?: undefined}>(resolve => {
    const result = (handle: QuickJSHandle) => {
      const copy = handle.dup();
      settledHandles.add(copy);
      return copy;
    };
    const fulfilled = vm.newFunction('fulfilled', value => { resolve({value: result(value)}); });
    const rejected = vm.newFunction('rejected', error => { resolve({error: result(error)}); });
    const then = vm.getProp(promise, 'then');
    try {
      vm.unwrapResult(vm.callFunction(then, promise, fulfilled, rejected)).dispose();
    } finally {
      then.dispose();
      fulfilled.dispose();
      rejected.dispose();
    }
  });
  /** A guest function the host may call during the step it was handed over in: its answer as a host value. */
  const callBack = (callback: number, ofStep: number) => async (...args: unknown[]) => {
    if (disposed || stopped) throw new Error(INTERRUPTED_MESSAGE);
    if (!running || ofStep !== stepNumber) throw new Error(CALLBACK_ENDED_MESSAGE);
    const idHandle = vm.newNumber(callback), argsHandle = toGuest(args);
    beat = performance.now();
    const called = vm.callFunction(invoke, vm.undefined, idHandle, argsHandle);
    idHandle.dispose();
    argsHandle.dispose();
    if (called.error) {
      const error = vm.dump(called.error);
      called.error.dispose();
      throw new Error(stopped === 'blocked' ? blockedMessage : stopped === 'time' ? timedOutMessage(limitMs) : told(error));
    }
    const settled = resolvePromise(called.value);
    called.value.dispose();
    vm.runtime.executePendingJobs().dispose();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`The function did not finish within ${CALLBACK_SETTLE_MS} ms.`)), CALLBACK_SETTLE_MS); });
    try {
      const result = await Promise.race([settled, late]);
      if (result.error) {
        const error = vm.dump(result.error);
        release(result.error);
        throw new Error(told(error));
      }
      // `[value, refs]`, as the prelude's invoke answers.
      const [value, refs] = [vm.getProp(result.value, 0), vm.getProp(result.value, 1)];
      try {
        return fromGuest(value, refs);
      } finally {
        value.dispose();
        refs.dispose();
        release(result.value);
      }
    } finally {
      clearTimeout(timer);
    }
  };
  const errorOf = (error: unknown) => {
    const made = vm.newError(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.name !== 'Error') {
      const name = vm.newString(error.name);
      vm.setProp(made, 'name', name);
      name.dispose();
    }
    return made;
  };
  /** The guest promises a host call has not settled yet: settled at dispose, so the guest's own promises can finish. */
  const pending = new Set<QuickJSDeferredPromise>();
  const hostCalls = new Set<Promise<unknown>>();
  const hostCallErrors: unknown[] = [];
  /** A host promise as a guest promise, settled with the host's result. */
  const toGuestPromise = (promise: Promise<unknown>): QuickJSHandle => {
    const deferred = vm.newPromise();
    pending.add(deferred);
    const settled = promise.then(value => {
      if (disposed || !deferred.alive) return;
      const handle = toGuest(value);
      deferred.resolve(handle);
      handle.dispose();
    }, error => {
      if (disposed || !deferred.alive) return;
      const handle = errorOf(error);
      deferred.reject(handle);
      handle.dispose();
    }).finally(() => {
      pending.delete(deferred);
      if (disposed) return;
      deferred.dispose();
      vm.runtime.executePendingJobs().dispose();
    });
    hostCalls.add(settled);
    // Remove settled promises in both outcomes so rejected calls never stick in hostCalls;
    // keep any settlement error so drain() still surfaces it instead of reporting a clean release.
    void settled.then(
      () => { hostCalls.delete(settled); },
      error => { hostCalls.delete(settled); hostCallErrors.push(error); },
    );
    return deferred.handle;
  };
  const define = (name: string, fn: (...args: QuickJSHandle[]) => QuickJSHandle | undefined) => {
    const handle = vm.newFunction(name, fn);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  };
  const property = (handle: QuickJSHandle) => {
    admitHost();
    const name = vm.getString(handle);
    if (HOST_IMPLEMENTATION.has(name)) throw new Error(`Host implementation property '${name}' is not available in the REPL.`);
    return name;
  };

  define('__aux_get', (refHandle, propHandle) => {
    const target = targetOf(refHandle) as Record<string, unknown> | undefined, prop = property(propHandle);
    if (target === undefined || target === null) return vm.undefined;
    // What is not lent reads as what is not there; as text, every host object is what `console.log` writes of it.
    const value = lends(target, prop) ? target[prop] : prop === 'toString' ? () => describeOf(target) : undefined;
    if (typeof value !== 'function') return toGuest(value);
    // A method: one bound function per object and name, so `page.click` is the same function each time.
    let methods = bound.get(target);
    if (!methods) bound.set(target, methods = new Map());
    let method = methods.get(prop);
    if (!method) methods.set(prop, method = (value as (...args: unknown[]) => unknown).bind(target));
    return toGuest(method);
  });
  define('__aux_set', (refHandle, propHandle, valueHandle, refsHandle) => {
    const target = targetOf(refHandle) as Record<string, unknown> | undefined, prop = property(propHandle);
    if (target && (typeof target === 'function' || readonlyGlobals.has(target))) throw new Error('Host globals and functions are read-only in the REPL.');
    if (target && !lends(target, prop, true)) throw new Error(`${called(target)} has no "${prop}" a step may set.`);
    if (target) target[prop] = fromGuest(valueHandle, refsHandle);
    return vm.undefined;
  });
  define('__aux_has', (refHandle, propHandle) => {
    const target = targetOf(refHandle), prop = property(propHandle);
    return target && typeof target === 'object' && there(target, prop) ? vm.true : vm.false;
  });
  define('__aux_call', (refHandle, argsHandle, refsHandle) => {
    const fn = targetOf(refHandle);
    if (typeof fn !== 'function') return {error: errorOf(new TypeError(fn && typeof fn === 'object' ? `${called(fn)} is not a function.${has(fn)}` : 'Not a function'))} as never;
    try {
      admitHost();
      const result = fn(...(fromGuest(argsHandle, refsHandle) as unknown[]));
      return result instanceof Promise ? toGuestPromise(result) : toGuest(result);
    } catch (error) {
      return {error: errorOf(error)} as never;
    }
  });
  define('__aux_new', (refHandle, argsHandle, refsHandle) => {
    const made = targetOf(refHandle);
    if (typeof made !== 'function') return {error: errorOf(new TypeError('Not a constructor'))} as never;
    try {
      admitHost();
      return toGuest(new (made as new (...args: unknown[]) => unknown)(...(fromGuest(argsHandle, refsHandle) as unknown[])));
    } catch (error) {
      return {error: errorOf(error)} as never;
    }
  });
  define('__aux_describe', refHandle => {
    admitHost();
    return vm.newString(describeOf(targetOf(refHandle)));
  });
  define('__aux_missed', (refHandle, propHandle, stackHandle) => {
    const target = targetOf(refHandle), prop = vm.getString(propHandle);
    // The step's own frame: the first below the prelude's. A property that is there and undefined is not a missing one.
    const site = SITE.exec(vm.getString(stackHandle).split('\n').find(line => !line.includes('(aux-prelude.js:')) ?? '');
    if (!site || !target || (typeof target !== 'object' && typeof target !== 'function') || there(target, prop)) return vm.undefined;
    if (missed.push({where: site[1]!, column: Number(site[2]), target, prop}) > MISSED) missed.shift();
    return vm.undefined;
  });
  define('__aux_named', (nameHandle, messageHandle, stackHandle) => {
    const named = missing({name: vm.dump(nameHandle), message: vm.dump(messageHandle), stack: vm.dump(stackHandle)});
    return named === undefined ? vm.undefined : vm.newString(named);
  });
  define('__aux_print', textHandle => {
    printed.push(vm.getString(textHandle));
    return vm.undefined;
  });
  define('__aux_display', (imageHandle, refsHandle) => {
    // The bytes themselves (a screenshot's, or ones the step made: any typed array or ArrayBuffer), or {data, mimeType}.
    const image = fromGuest(imageHandle, refsHandle) as {data?: unknown; mimeType?: string} | ArrayBuffer | ArrayBufferView | undefined;
    const bytesOf = (value: unknown) => value instanceof ArrayBuffer ? Buffer.from(value)
      : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : undefined;
    const whole = bytesOf(image), bytes = whole ?? bytesOf((image as {data?: unknown} | undefined)?.data);
    if (bytes) images.push({data: bytes.toString('base64'), mimeType: whole ? 'image/png' : (image as {mimeType?: string}).mimeType ?? 'image/png'});
    return vm.undefined;
  });
  define('__aux_timer_set', (idHandle, delayHandle, repeatHandle) => {
    admitHost();
    if (!running) return vm.undefined;
    const id = vm.getNumber(idHandle), raw = vm.getNumber(delayHandle), repeat = vm.dump(repeatHandle) === true;
    const ms = Number.isFinite(raw) ? Math.max(0, Math.min(MAX_TIMER_MS, Math.trunc(raw))) : 0;
    const ofStep = stepNumber;
    const fire = () => {
      if (disposed || stopped || !running || ofStep !== stepNumber) {
        clearHostTimer(id);
        return;
      }
      if (!repeat) activeTimers.delete(id);
      beat = performance.now();
      const arg = vm.newNumber(id);
      const outcome = vm.callFunction(fireTimer, vm.undefined, arg);
      arg.dispose();
      if (outcome.error) {
        const error = vm.dump(outcome.error);
        outcome.error.dispose();
        if (stopped === 'blocked' || stopped === 'time') interruptStep?.(stopped === 'blocked' ? 'blocked' : 'timeout');
        else printed.push(`Uncaught ${told(error)}`);
      } else {
        outcome.value.dispose();
      }
      if (!disposed) vm.runtime.executePendingJobs().dispose();
      if (stopped === 'blocked' || stopped === 'time') interruptStep?.(stopped === 'blocked' ? 'blocked' : 'timeout');
    };
    const handle = repeat ? setInterval(fire, ms) : setTimeout(fire, ms);
    handle.unref();
    activeTimers.set(id, {handle, repeat});
    return vm.undefined;
  });
  define('__aux_timer_clear', idHandle => {
    admitHost();
    clearHostTimer(vm.getNumber(idHandle));
    return vm.undefined;
  });
  define('__aux_random_uuid', () => {
    admitHost();
    return vm.newString(randomUUID());
  });
  define('__aux_random_hex', lengthHandle => {
    admitHost();
    const length = Math.max(0, Math.min(MAX_RANDOM_BYTES, Math.trunc(vm.getNumber(lengthHandle)) || 0));
    return vm.newString(randomBytes(length).toString('hex'));
  });
  vm.unwrapResult(vm.evalCode(PRELUDE, 'aux-prelude.js')).dispose();
  // The prelude holds the bridge and the host its three members; none of it stays on the guest's global scope, so a
  // step sees only the documented globals.
  const invoke = vm.getProp(vm.global, '__aux_invoke'), forget = vm.getProp(vm.global, '__aux_forget'), encode = vm.getProp(vm.global, '__aux_value');
  const snapshotGlobal = vm.getProp(vm.global, '__aux_snapshot_global');
  const fireTimer = vm.getProp(vm.global, '__aux_timer_fire'), clearGuestTimers = vm.getProp(vm.global, '__aux_timer_clear_all');
  wrap = vm.getProp(vm.global, '__aux_wrap');
  namespace = vm.getProp(vm.global, '__aux_namespace');
  textWith = vm.getProp(vm.global, '__aux_text');
  vm.unwrapResult(vm.evalCode(`for (const name of ${JSON.stringify([...BRIDGE, '__aux_invoke', '__aux_forget', '__aux_value', '__aux_snapshot_global', '__aux_wrap', '__aux_namespace', '__aux_text', '__aux_timer_fire', '__aux_timer_clear_all'])}) delete globalThis[name];`)).dispose();
  const clearAllTimers = () => {
    for (const id of [...activeTimers.keys()]) clearHostTimer(id);
    if (!disposed && !stopped) vm.callFunction(clearGuestTimers, vm.undefined).dispose();
  };

  const setGlobal = (name: string, value: unknown) => {
    const handle = toGuest(value);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  };
  for (const [name, value] of Object.entries(hostGlobals)) {
    const handle = wrapped(value as object);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  }
  for (const [name, value] of Object.entries(globals)) setGlobal(name, value);
  const systemGlobalNames = new Set<string>(
    (() => {
      const h = vm.unwrapResult(vm.evalCode('Object.getOwnPropertyNames(globalThis)'));
      try { return vm.dump(h) as string[]; } finally { h.dispose(); }
    })(),
  );
  systemGlobalNames.add('inputs');
  const lastGlobalSnapshots = new Map<string, {json: string; value: unknown; sizeBytes: number; fingerprint: string}>();

  let queue: Promise<unknown> = Promise.resolve();
  /** A step's completion value as the guest encodes it (5b), or why it could not be. */
  const encodedValue = (handle: QuickJSHandle): unknown => {
    const result = vm.callFunction(encode, vm.undefined, handle);
    if (result.error) {
      const reason = messageOf(vm.dump(result.error));
      result.error.dispose();
      return {$aux: 'unencodable', reason};
    }
    try {
      return JSON.parse(vm.getString(result.value));
    } finally {
      result.value.dispose();
    }
  };
  async function step(code: string, signal?: AbortSignal, ownLimit?: number, start?: (cut: AbortSignal) => Promise<void>, completion = false, promoteOnTimeout = false): Promise<StepResult> {
    const started = now();
    printed = [];
    images = [];
    missed = [];
    limitMs = ownLimit ?? timeoutMs;
    deadline = started + limitMs;
    promoteTimeout = promoteOnTimeout;
    let parsedBlocks: ReturnType<typeof parseInputBlocks>;
    try {
      parsedBlocks = parseInputBlocks(code);
    } catch (error) {
      return {output: '', images: [], error: messageOf(error), errorName: error instanceof Error ? error.name : 'SyntaxError', elapsedMs: now() - started};
    }
    const effectiveCode = parsedBlocks.code;
    const moduleError = (error: string) => MODULE_ERRORS.test(error) || (error.startsWith('SyntaxError') && importsStatically(effectiveCode));
    const finish = (error?: string, thrown?: unknown, completed?: {value: unknown}): StepResult => {
      const name = (thrown as {name?: unknown} | undefined)?.name;
      return {output: printed.join('\n'), images, ...completed, ...error === undefined ? {} : {error: moduleError(error) ? MODULES_MESSAGE : error, ...typeof name === 'string' ? {errorName: name} : {}},
        elapsedMs: now() - started};
    };
    if (stopped) return finish(INTERRUPTED_MESSAGE);
    if (signal?.aborted) {
      stopped = 'aborted';
      return finish('The step was stopped.');
    }
    if (parsedBlocks.count > 0) {
      const existing = (() => {
        const h = vm.getProp(vm.global, 'inputs');
        try {
          const dumped = vm.dump(h);
          return dumped && typeof dumped === 'object' && !Array.isArray(dumped) ? dumped as Record<string, unknown> : {};
        } catch { return {}; }
        finally { h.dispose(); }
      })();
      setGlobal('inputs', {...existing, ...parsedBlocks.inputs});
    }
    stepNumber++;
    vm.callFunction(forget, vm.undefined).dispose();
    running = true;
    let promoted = false;
    let onAbort: (() => void) | undefined;
    const ended = new Promise<'timeout' | 'aborted' | 'blocked'>(resolve => {
      interruptStep = resolve;
      clock = {fire: () => resolve('timeout')};
      arm();
      onAbort = () => resolve('aborted');
      signal?.addEventListener('abort', onAbort, {once: true});
    });
    const timedOut = timedOutMessage(limitMs);
    const cleanupStep = () => {
      clearAllTimers();
      interruptStep = undefined;
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      clearTimeout(clock.timer);
      clock = {};
      running = false;
      deadline = Infinity;
      promoteTimeout = false;
    };
    try {
      if (start) {
        // The step's start ran out its time or was stopped: the interpreter ran nothing, so it stays usable for the next step.
        const cut = new AbortController();
        const first = await Promise.race([start(cut.signal).catch(() => undefined), ended]);
        if (first) {
          cut.abort();
          return finish(first === 'timeout' ? timedOut : first === 'blocked' ? blockedMessage : 'The step was stopped.');
        }
      }
      beat = performance.now();
      const compile = (body: string) => vm.evalCode(`(async () => {${body}\n})()`, 'repl.js');
      let evaluated = compile(persistentBody(effectiveCode, {completion}));
      // Returning the last expression can only turn a step that parses into one that doesn't (a statement read as an
      // expression): it then runs as written, with no value. A step that fails to parse runs nothing, so nothing runs twice.
      if (completion && evaluated.error && (vm.dump(evaluated.error) as {name?: unknown} | undefined)?.name === 'SyntaxError') {
        evaluated.error.dispose();
        evaluated = compile(persistentBody(effectiveCode));
      }
      if (evaluated.error) {
        const error = vm.dump(evaluated.error);
        evaluated.error.dispose();
        return finish(stopped === 'blocked' ? blockedMessage : stopped === 'time' ? timedOut : told(error), stopped ? undefined : error);
      }
      const settled = resolvePromise(evaluated.value);
      evaluated.value.dispose();
      vm.runtime.executePendingJobs().dispose();
      const outcome = await Promise.race([settled, ended]);
      if (outcome === 'blocked') {
        stopped = 'blocked';
        return finish(blockedMessage);
      }
      if (outcome === 'timeout') {
        if (promoteOnTimeout && !stopped) {
          promoted = true;
          clearTimeout(clock.timer);
          clock = {};
          deadline = Infinity;
          if (onAbort) {
            signal?.removeEventListener('abort', onAbort);
            onAbort = undefined;
          }
          const partialOutput = printed.join('\n');
          const partialImages = [...images];
          let onBgAbort: (() => void) | undefined;
          const bgEnded = new Promise<'aborted' | 'blocked'>(resolve => {
            if (signal?.aborted || disposed) {
              resolve('aborted');
              return;
            }
            interruptStep = reason => {
              if (reason === 'blocked' || reason === 'aborted') resolve(reason);
            };
            onBgAbort = () => resolve('aborted');
            signal?.addEventListener('abort', onBgAbort, {once: true});
          });
          const continuation = (async (): Promise<StepResult> => {
            try {
              const bgOutcome = await Promise.race([settled, bgEnded]);
              if (bgOutcome === 'blocked') {
                stopped = 'blocked';
                return finish(blockedMessage);
              }
              if (bgOutcome === 'aborted') {
                stopped = 'aborted';
                return finish('The step was stopped.');
              }
              if (bgOutcome.error) {
                const error = vm.dump(bgOutcome.error);
                release(bgOutcome.error);
                return finish(stopped === 'blocked' ? blockedMessage : told(error), stopped ? undefined : error);
              }
              const value = completion ? encodedValue(bgOutcome.value) : undefined;
              release(bgOutcome.value);
              if (stopped) return finish(stopped === 'blocked' ? blockedMessage : 'The step was stopped.');
              return finish(undefined, undefined, completion ? {value} : undefined);
            } catch (error) {
              return finish(messageOf(error), error);
            } finally {
              if (onBgAbort) signal?.removeEventListener('abort', onBgAbort);
              cleanupStep();
            }
          })();
          return {output: partialOutput, images: partialImages, elapsedMs: now() - started, backgrounded: true, continuation};
        }
        stopped = 'time';
        return finish(timedOut);
      }
      if (outcome === 'aborted') {
        stopped = 'aborted';
        return finish('The step was stopped.');
      }
      if (outcome.error) {
        const error = vm.dump(outcome.error);
        release(outcome.error);
        // A stretch the interrupt handler stopped: at the deadline, or for not yielding.
        return finish(stopped === 'blocked' ? blockedMessage : stopped === 'time' ? timedOut : told(error), stopped ? undefined : error);
      }
      const value = completion ? encodedValue(outcome.value) : undefined;
      release(outcome.value);
      // Encoding is the step's own code (getters run): a stretch of it the interrupt handler stopped stops the step.
      if (stopped) return finish(stopped === 'blocked' ? blockedMessage : timedOut);
      return finish(undefined, undefined, completion ? {value} : undefined);
    } catch (error) {
      // Defensive recovery if QuickJS WASM ever throws a host-level error (e.g. RangeError / RuntimeError):
      // mark the interpreter stopped so the session rotates to a fresh runtime on the next step instead of crashing the daemon.
      stopped ??= 'crashed';
      return finish(messageOf(error), error);
    } finally {
      if (!promoted) cleanupStep();
    }
  }

  return {
    async drain(timeoutMs?: number) {
      const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
      while (hostCalls.size) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out draining ${hostCalls.size} pending REPL host call(s) after ${timeoutMs}ms.`);
        const batch = Promise.allSettled([...hostCalls]);
        if (!Number.isFinite(remaining)) {
          await batch;
        } else {
          let timer: NodeJS.Timeout | undefined;
          const timedOut = await Promise.race([
            batch.then(() => false),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), remaining); }),
          ]);
          clearTimeout(timer);
          if (timedOut) throw new Error(`Timed out draining ${hostCalls.size} pending REPL host call(s) after ${timeoutMs}ms.`);
        }
      }
      const errors = hostCallErrors.splice(0);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'REPL host call settlement failed.');
    },
    interrupted: () => stopped !== undefined,
    isBusy: () => running,
    run(code, {signal, timeoutMs: ownLimit, start, completion, promoteOnTimeout} = {}) {
      const run = queue.then(() => step(code, signal, ownLimit, start, completion, !!promoteOnTimeout));
      // Keep subsequent steps queued behind a promoted background continuation so QuickJS state stays serialized.
      queue = run.then(result => result.continuation ?? undefined).catch(() => undefined);
      return run;
    },
    async hold(work) {
      if (!held++) {
        heldSince = now();
        clearTimeout(clock.timer);
      }
      try {
        return await work();
      } finally {
        if (!--held) {
          deadline += now() - heldSince;
          arm();
        }
      }
    },
    remaining() {
      if (!running || promoteTimeout || !Number.isFinite(deadline)) return Infinity;
      return Math.max(0, deadline - now() + (held ? now() - heldSince : 0));
    },
    setGlobal(name, value) {
      systemGlobalNames.add(name);
      setGlobal(name, value);
    },
    /** Restores a user-owned persisted binding into globalThis without marking it as a system global. */
    restoreUserGlobal(name: string, value: unknown) {
      setGlobal(name, value);
    },
    deleteGlobal(name: string) {
      lastGlobalSnapshots.delete(name);
      if (disposed || stopped) return;
      vm.unwrapResult(vm.evalCode(`delete globalThis[${JSON.stringify(name)}];`)).dispose();
    },
    /** Snapshots serializable user-created globals (excluding host/system globals, Promises, and non-plain objects) with byte sizes & fingerprints.
     * Caches serialized JSON/fingerprint/parsed values per name so unchanged globals skip redundant `JSON.parse` and SHA-256. */
    snapshotUserGlobals(extraExclude?: ReadonlySet<string>): Map<string, {value: unknown; sizeBytes: number; fingerprint: string}> {
      const out = new Map<string, {value: unknown; sizeBytes: number; fingerprint: string}>();
      if (disposed || stopped) return out;
      const namesResult = vm.evalCode('Object.keys(globalThis)');
      if (namesResult.error) {
        namesResult.error.dispose();
        return out;
      }
      let names: string[];
      try {
        names = vm.dump(namesResult.value) as string[];
      } finally {
        if (namesResult.value.alive) namesResult.value.dispose();
      }
      const userNames = names.filter(name => !systemGlobalNames.has(name) && !extraExclude?.has(name));
      if (!userNames.length) {
        lastGlobalSnapshots.clear();
        return out;
      }
      const liveNames = new Set(userNames);
      for (const cached of lastGlobalSnapshots.keys()) {
        if (!liveNames.has(cached)) lastGlobalSnapshots.delete(cached);
      }
      for (const name of userNames) {
        const nameHandle = vm.newString(name);
        try {
          const serialized = vm.callFunction(snapshotGlobal, vm.undefined, nameHandle);
          if (serialized.error) {
            if (serialized.error.alive) serialized.error.dispose();
            lastGlobalSnapshots.delete(name);
            continue;
          }
          try {
            if (vm.typeof(serialized.value) !== 'string') {
              lastGlobalSnapshots.delete(name);
              continue;
            }
            const json = vm.getString(serialized.value);
            const cached = lastGlobalSnapshots.get(name);
            if (cached && cached.json === json) {
              out.set(name, {value: cached.value, sizeBytes: cached.sizeBytes, fingerprint: cached.fingerprint});
              continue;
            }
            const value = JSON.parse(json) as unknown;
            const sizeBytes = Buffer.byteLength(json, 'utf8');
            const fingerprint = createHash('sha256').update(json).digest('hex').slice(0, 16);
            lastGlobalSnapshots.set(name, {json, value, sizeBytes, fingerprint});
            out.set(name, {value, sizeBytes, fingerprint});
          } finally {
            if (serialized.value.alive) serialized.value.dispose();
          }
        } catch {
          lastGlobalSnapshots.delete(name);
          // Non-serializable (circular, etc.); skip cleanly.
        } finally {
          if (nameHandle.alive) nameHandle.dispose();
        }
      }
      return out;
    },
    getGlobal(name) {
      const handle = vm.getProp(vm.global, name);
      try {
        const ref = vm.typeof(handle) === 'function' || vm.typeof(handle) === 'object' ? vm.getProp(handle, '__aux_handle') : undefined;
        const known = ref && vm.typeof(ref) === 'object' ? targetOf(ref) : undefined;
        if (ref?.alive) ref.dispose();
        return known === undefined ? vm.dump(handle) : known;
      } finally {
        if (handle.alive) handle.dispose();
      }
    },
    dispose() {
      if (disposed) return;
      interruptStep?.('aborted');
      const crashed = stopped === 'crashed';
      clearAllTimers();
      if (crashed) {
        clearInterval(heart);
        disposed = true;
        pending.clear();
        settledHandles.clear();
        return;
      }
      for (const deferred of pending) {
        const error = vm.newError('The session ended.');
        deferred.reject(error);
        error.dispose();
        deferred.dispose();
      }
      pending.clear();
      lastGlobalSnapshots.clear();
      clearInterval(heart);
      vm.runtime.executePendingJobs().dispose();
      disposed = true;
      for (const handle of settledHandles) handle.dispose();
      settledHandles.clear();
      invoke.dispose();
      forget.dispose();
      encode.dispose();
      snapshotGlobal.dispose();
      fireTimer.dispose();
      clearGuestTimers.dispose();
      wrap.dispose();
      namespace.dispose();
      textWith.dispose();
      vm.dispose();
      vm.runtime.dispose();
    },
  };
}

/** Bytes from a step as the kind they were made as: an ArrayBuffer, a DataView or a typed array; any other kind is a
 * Uint8Array of the same bytes. */
function bytesKind(buffer: unknown, kind: unknown): ArrayBuffer | ArrayBufferView | undefined {
  if (!(buffer instanceof ArrayBuffer)) return undefined;
  if (kind === 'ArrayBuffer') return buffer;
  const made = BYTE_CLASSES.find(byteClass => byteClass.name === kind && byteClass !== ArrayBuffer) as (new (buffer: ArrayBuffer) => ArrayBufferView) | undefined;
  try {
    return made ? new made(buffer) : new Uint8Array(buffer);
  } catch {
    return new Uint8Array(buffer);
  }
}

/** A step's RegExp as the host's: the same source and flags (QuickJS and V8 read the same syntax). */
function regexOf(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new SyntaxError(`This RegExp cannot be used here: /${source}/${flags} (${(error as Error).message})`);
  }
}

/** A thrown value's message, as the step's error line. */
function messageOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const {name, message} = error as {name?: string; message?: string};
    if (message !== undefined) return name && name !== 'Error' ? `${name}: ${message}` : message;
  }
  return String(error);
}
