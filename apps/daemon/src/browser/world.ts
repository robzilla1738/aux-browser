import {Readable} from 'node:stream';
import {AsyncLocalStorage} from 'node:async_hooks';
import {passiveDelay} from '../engine/passive-wait.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {agentCall, auxScript, FACTS_FUNCTION, pageAct, type PageAct} from '../agent/ask-first/client.ts';
import {Refusal, type ControlFacts} from '../agent/ask-first/rules.ts';
import {webMcpFrames} from '../browse/webmcp.ts';
import {isConsoleActive, pageConsole} from '../browse/console.ts';
import {randomUUID} from 'node:crypto';
import {DOWNLOAD_SEGMENT_BYTES, REPL_FILE_TEXT, UPLOAD_PART_BYTES, type UploadPart} from '../repl/files.ts';
import type {GuestApi} from '../repl/sandbox.ts';
import type {Video} from '../browse/video.ts';
import {tabClosed} from '../lifecycle/tab-route.ts';
import {extensionFrameLabel, FrameTree, isExtensionUrl, type FrameRecord} from './frames.ts';
import {PAGE_SCRIPT_SOURCE, type ElementFacts, type FindSelector, type SelectorHint, type SnapshotOptions, type SnapshotResult} from './page-script.ts';
import {parseChain, SelectorError} from './selectors.ts';
import {checkLiveHighlight, drawHighlight, highlightOptions, type HighlightOptions} from './live-highlight.ts';
import {readChoice, type Comparison} from './live-choice.ts';
import {checkDirectInput, settleAfter, type PageProbes} from './settle.ts';
import {Semaphore} from '../runs.ts';
import {BROWSER_QUITTING, EXTENSION_CONNECTION_LOST, dispatchWithin, type BoundCdp, type DispatchOptions} from './bound-actions.ts';
import {testAll} from './bounded-regex.ts';

export const LOCATOR_TIMEOUT_MS = 6000, WAIT_TIMEOUT_MS = 30_000, NAVIGATION_TIMEOUT_MS = 30_000;
const DETACH_PROOF_MS = 500, SPA_HYDRATE_WAIT_MS = 6000, SPA_QUIET_BLANK_MS = 500;
/** Generous Chromium Network response-body buffers so heavy SPAs don't evict XHR/GraphQL payloads before inspection. */
const NETWORK_ENABLE_PARAMS = {maxTotalBufferSize: 100 * 1024 * 1024, maxResourceBufferSize: 50 * 1024 * 1024};
/** Strictly read-only / idempotent CDP calls safe to retry automatically after a transient mid-command debugger reattach. */
const IDEMPOTENT_CDP = new Set(['Page.enable', 'Network.enable', 'DOM.enable', 'Target.setAutoAttach', 'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.getNavigationHistory',
  'Page.createIsolatedWorld', 'Page.captureScreenshot', 'DOM.getDocument', 'DOM.describeNode', 'DOM.resolveNode', 'DOM.getFrameOwner', 'Network.getCookies', 'Network.getResponseBody']);
const DETACHED_ERROR = /Detached while handling command|Inspected target navigated or closed|Session with given id not found|Target closed|The original task debugger session is unavailable/i;
/** Internal signal from `#to` to `#inFrameRaw` that a read-only isolated-world call lost its session, reattached cleanly, and should retry in a new world. */
class SessionReattached extends Error {}
/** What a call says when the browser let the tab's debugger go and would not let it attach again. */
export const DEBUGGER_LOST = 'The browser let go of Aux\'s debugger on this tab and would not let it attach again';
const NAVIGATION_REPLY_LOST = 'AUX_NAVIGATION_REPLY_LOST';
/** The page whose debugger `resume` is putting back: its own calls go on the new session; everyone else's wait for it. */
const reattaching = new AsyncLocalStorage<Page>();
export class NavigationTimedOut extends Error {
  constructor(url: string, timeout: number) {
    super(`Navigation to ${url} did not finish within ${timeout} ms.`);
  }
}
/** The debugger left before Aux could verify where the tab landed, and could not come back to follow it (`Page.resume`). */
export class NavigationInterrupted extends Error {
  /** `said`: the browser's own words for the failed reply, kept so the agent sees why, not only that it is unknown. */
  constructor(targetId: string, cause: 'detached' | 'canceled-by-user' | 'reply-lost', said?: string) {
    const detail = cause === 'canceled-by-user' ? 'The person stopped Aux\'s debugger on this tab during the navigation'
      : cause === 'detached' ? 'The browser let go of Aux\'s debugger on this tab during the navigation'
        : 'Aux did not get the browser\'s answer to the navigation';
    super(`${detail}${said ? ` (the browser said: ${said})` : ''}, so where the tab ended up is unknown. Read tab ${targetId} with attachBrowserTab("${targetId}") before going on.`);
  }
}
const WORLD = 'aux-page-script';
/** What a page-script call answers in a world that has lost the script: it is installed again and the call sent again. */
const SCRIPT_MISSING = 'The Aux page script is not in this world.';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Source = string | {__aux_fn: string} | ((...args: never[]) => unknown);
/** A function to run in the page: its source, as the REPL hands it over or as a host function. */
const sourceOf = (fn: Source) => typeof fn === 'string' ? fn : typeof fn === 'function' ? String(fn) : fn.__aux_fn;

const KEYS: Record<string, {key: string; code: string; keyCode: number; text?: string}> = {
  Enter: {key: 'Enter', code: 'Enter', keyCode: 13, text: '\r'}, Tab: {key: 'Tab', code: 'Tab', keyCode: 9}, Escape: {key: 'Escape', code: 'Escape', keyCode: 27},
  Backspace: {key: 'Backspace', code: 'Backspace', keyCode: 8}, Delete: {key: 'Delete', code: 'Delete', keyCode: 46}, Insert: {key: 'Insert', code: 'Insert', keyCode: 45},
  ArrowUp: {key: 'ArrowUp', code: 'ArrowUp', keyCode: 38}, ArrowDown: {key: 'ArrowDown', code: 'ArrowDown', keyCode: 40}, ArrowLeft: {key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37},
  ArrowRight: {key: 'ArrowRight', code: 'ArrowRight', keyCode: 39}, Home: {key: 'Home', code: 'Home', keyCode: 36}, End: {key: 'End', code: 'End', keyCode: 35},
  PageUp: {key: 'PageUp', code: 'PageUp', keyCode: 33}, PageDown: {key: 'PageDown', code: 'PageDown', keyCode: 34}, Space: {key: ' ', code: 'Space', keyCode: 32, text: ' '},
  Shift: {key: 'Shift', code: 'ShiftLeft', keyCode: 16}, Control: {key: 'Control', code: 'ControlLeft', keyCode: 17}, Alt: {key: 'Alt', code: 'AltLeft', keyCode: 18}, Meta: {key: 'Meta', code: 'MetaLeft', keyCode: 91},
};
const ALIASES: Record<string, string> = {
  Return: 'Enter', Esc: 'Escape', Del: 'Delete', Ins: 'Insert',
  Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight',
  ' ': 'Space', Spacebar: 'Space', '\t': 'Tab', '\n': 'Enter', '\r': 'Enter',
  Cmd: 'Meta', Command: 'Meta', Super: 'Meta', Win: 'Meta', Windows: 'Meta',
  Ctrl: 'Control', Option: 'Alt', Plus: '+', Add: '+',
};
const PUNCTUATION_CODES: Record<string, {code: string; keyCode: number}> = {
  '-': {code: 'Minus', keyCode: 189}, '_': {code: 'Minus', keyCode: 189},
  '=': {code: 'Equal', keyCode: 187}, '+': {code: 'Equal', keyCode: 187},
  '[': {code: 'BracketLeft', keyCode: 219}, '{': {code: 'BracketLeft', keyCode: 219},
  ']': {code: 'BracketRight', keyCode: 221}, '}': {code: 'BracketRight', keyCode: 221},
  '\\': {code: 'Backslash', keyCode: 220}, '|': {code: 'Backslash', keyCode: 220},
  ';': {code: 'Semicolon', keyCode: 186}, ':': {code: 'Semicolon', keyCode: 186},
  '\'': {code: 'Quote', keyCode: 222}, '"': {code: 'Quote', keyCode: 222},
  '`': {code: 'Backquote', keyCode: 192}, '~': {code: 'Backquote', keyCode: 192},
  ',': {code: 'Comma', keyCode: 188}, '<': {code: 'Comma', keyCode: 188},
  '.': {code: 'Period', keyCode: 190}, '>': {code: 'Period', keyCode: 190},
  '/': {code: 'Slash', keyCode: 191}, '?': {code: 'Slash', keyCode: 191},
};
const MODIFIER_BITS: Record<string, number> = {Alt: 1, Control: 2, Meta: 4, Shift: 8};
for (let n = 1; n <= 12; n++) KEYS[`F${n}`] = {key: `F${n}`, code: `F${n}`, keyCode: 111 + n};
const KEY_LOOKUP = new Map<string, {key: string; code: string; keyCode: number; text?: string}>();
for (const [name, info] of Object.entries(KEYS)) KEY_LOOKUP.set(name.toLowerCase(), info);
const ALIAS_LOOKUP = new Map<string, string>();
for (const [alias, canonical] of Object.entries(ALIASES)) ALIAS_LOOKUP.set(alias.toLowerCase(), canonical);

function canonicalKeyName(name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'controlormeta') return process.platform === 'darwin' ? 'Meta' : 'Control';
  return ALIAS_LOOKUP.get(lower) ?? name;
}

function splitChord(combination: string): string[] {
  if (!combination) return [];
  if (combination === ' ' || combination === '\t' || combination === '\n' || combination === '\r' || combination === '+') return [combination];
  if (!combination.trim()) return [];
  const raw = combination.split('+');
  const parts: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const segment = raw[i]!;
    const isLast = i === raw.length - 1;
    // Trailing `++` (e.g. `Control++` or `Control + +`) means the literal `+` key after the chord separator.
    if (isLast && segment === '' && raw.length >= 2 && raw[i - 1]!.trim() === '') {
      parts.push('+');
      continue;
    }
    // Trailing single space (e.g. `Control+ `) means the Space key rather than empty whitespace.
    if (isLast && segment === ' ') {
      parts.push(' ');
      continue;
    }
    const trimmed = segment.trim();
    if (trimmed) parts.push(trimmed);
  }
  return parts;
}

/** A key name as the input pipeline needs it: by name, alias, or one character; case-insensitive for named keys. */
export function keyOf(name: string) {
  const mapped = canonicalKeyName(name);
  const known = KEYS[mapped] ?? KEY_LOOKUP.get(mapped.toLowerCase());
  if (known) return known;
  if ([...mapped].length === 1) {
    const upper = mapped.toUpperCase(), letter = /[a-z]/i.test(mapped), punct = PUNCTUATION_CODES[mapped];
    return {
      key: mapped,
      code: letter ? `Key${upper}` : /\d/.test(mapped) ? `Digit${mapped}` : punct?.code ?? '',
      keyCode: letter ? upper.charCodeAt(0) : punct?.keyCode ?? mapped.charCodeAt(0),
      text: mapped,
    };
  }
  throw new Error(`Unknown key: ${JSON.stringify(name)}`);
}
/** `Control+Shift+A` as its modifiers and its key; `ControlOrMeta` is Meta on macOS. Preserves literal Space (`" "`) and `+`. */
export function chordOf(combination: string) {
  const parts = splitChord(combination);
  if (!parts.length) throw new Error('An empty key combination.');
  const names = parts.map(canonicalKeyName);
  const key = keyOf(names.at(-1)!);
  const modifiers = names.slice(0, -1).map(name => KEY_LOOKUP.get(name.toLowerCase())?.key ?? name);
  for (const modifier of modifiers) if (!(modifier in MODIFIER_BITS)) throw new Error(`Unknown modifier: ${JSON.stringify(modifier)}`);
  return {key, modifiers, bits: modifiers.reduce((sum, modifier) => sum | MODIFIER_BITS[modifier]!, 0)};
}

const MIME_BY_EXT: Record<string, string> = {
  '.json': 'application/json', '.txt': 'text/plain', '.text': 'text/plain', '.log': 'text/plain',
  '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.ts': 'text/typescript', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
function mimeTypeForFilename(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? MIME_BY_EXT[name.slice(dot).toLowerCase()] ?? '' : '';
}

/** What a locator's action does in the page, given the page script and the element (the source runs in the page). */
const IN_PAGE = {
  facts: (script: {find(steps: unknown): Element[]; facts(element: Element, options?: {scroll?: boolean}): unknown}, {steps, scroll}: {steps: unknown; scroll?: boolean}) => {
    const found = script.find(steps)[0];
    return found ? script.facts(found, {scroll: Boolean(scroll)}) : null;
  },
  // Live watches use the actual DOM node in Aux's isolated world. No page-provided id or
  // unrelated animation counts as a change. Losing the document invalidates the watch.
  changed: (script: {liveButton?: {id: string; node: WeakRef<Element>}; find(steps: unknown): Element[];
    facts(element: Element): {visible: boolean; enabled: boolean}}, {steps, watch}: {steps: unknown; watch: string}) => {
    if (!script.liveButton || script.liveButton.id !== watch) throw Error("The Live page changed.");
    const matches = script.find(steps);
    if (matches.length > 1) throw Error("Choose one visible button.");
    if (!matches.length || matches[0] !== script.liveButton.node.deref()) return true;
    const facts = script.facts(matches[0]!);
    return !facts.visible || !facts.enabled;
  },
  /** Event-driven watch for `state: 'changed'`: preserves exact WeakRef identity & document checks while waking on DOM mutation. */
  waitForChanged: (
    script: {liveButton?: {id: string; node: WeakRef<Element>}; find(steps: unknown): Element[];
      facts(element: Element): {visible: boolean; enabled: boolean}},
    {steps, watch, sliceMs}: {steps: unknown; watch: string; sliceMs: number},
  ) => {
    const check = () => {
      if (!script.liveButton || script.liveButton.id !== watch) throw Error("The Live page changed.");
      const matches = script.find(steps);
      if (matches.length > 1) throw Error("Choose one visible button.");
      if (!matches.length || matches[0] !== script.liveButton.node.deref()) return true;
      const facts = script.facts(matches[0]!);
      return !facts.visible || !facts.enabled;
    };
    if (check()) return true;
    if (sliceMs <= 0) return false;
    const ms = Math.min(250, sliceMs);
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (value: boolean, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        observer.disconnect();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const observer = new MutationObserver(() => {
        try {
          if (check()) finish(true);
        } catch (error) {
          finish(false, error);
        }
      });
      const timer = setTimeout(() => {
        try {
          finish(check());
        } catch (error) {
          finish(false, error);
        }
      }, ms);
      const opts: MutationObserverInit = {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['disabled', 'style', 'class', 'hidden', 'aria-disabled', 'aria-hidden', 'aria-label', 'value', 'open'],
      };
      const observed = new Set<Node>([document]);
      observer.observe(document, opts);
      // MutationObserver on `document` does not cross ShadowRoot boundaries: observe ancestor shadow roots of the watched node too.
      for (let at: Node | null | undefined = script.liveButton?.node.deref(); at; ) {
        const root = at.getRootNode?.();
        if (!root || observed.has(root)) break;
        observed.add(root);
        observer.observe(root, opts);
        at = 'host' in root ? (root as ShadowRoot).host : null;
      }
      const stack: ParentNode[] = [document];
      while (stack.length && observed.size < 64) {
        const scope = stack.pop()!;
        for (const el of scope.querySelectorAll('*')) {
          const sr = el.shadowRoot;
          if (!sr || observed.has(sr)) continue;
          observed.add(sr);
          observer.observe(sr, opts);
          stack.push(sr);
          if (observed.size >= 64) break;
        }
      }
    });
  },
  /** Event-driven wait for `state: 'visible' | 'attached' | 'detached' | 'hidden'`: wakes immediately on DOM mutation without scrolling. */
  waitForState: (
    script: {find(steps: unknown): Element[]; visible(element: Element): boolean},
    {steps, state, sliceMs}: {steps: unknown; state: 'visible' | 'attached' | 'detached' | 'hidden'; sliceMs: number},
  ) => {
    const check = () => {
      const found = script.find(steps)[0];
      const ok = state === 'visible' ? !!found && script.visible(found)
        : state === 'attached' ? !!found
          : state === 'detached' ? !found
            : !found || !script.visible(found);
      return {found, ok};
    };
    const initial = check();
    if (initial.ok) return true;
    if (sliceMs <= 0) return false;
    const ms = Math.min(250, sliceMs);
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (value: boolean, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        observer.disconnect();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const observer = new MutationObserver(() => {
        try {
          if (check().ok) finish(true);
        } catch (error) {
          finish(false, error);
        }
      });
      const timer = setTimeout(() => {
        try {
          finish(check().ok);
        } catch (error) {
          finish(false, error);
        }
      }, ms);
      const opts: MutationObserverInit = {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['disabled', 'style', 'class', 'hidden', 'aria-disabled', 'aria-hidden', 'aria-label', 'value', 'open'],
      };
      const observed = new Set<Node>([document]);
      observer.observe(document, opts);
      for (let at: Node | null | undefined = initial.found; at; ) {
        const root = at.getRootNode?.();
        if (!root || observed.has(root)) break;
        observed.add(root);
        observer.observe(root, opts);
        at = 'host' in root ? (root as ShadowRoot).host : null;
      }
      const stack: ParentNode[] = [document];
      while (stack.length && observed.size < 64) {
        const scope = stack.pop()!;
        for (const el of scope.querySelectorAll('*')) {
          const sr = el.shadowRoot;
          if (!sr || observed.has(sr)) continue;
          observed.add(sr);
          observer.observe(sr, opts);
          stack.push(sr);
          if (observed.size >= 64) break;
        }
      }
    });
  },
  /** Event-driven wait for `state: 'visible'`: wakes immediately on DOM mutation without scrolling. */
  waitForVisible: (
    script: {find(steps: unknown): Element[]; visible(element: Element): boolean},
    {steps, sliceMs}: {steps: unknown; sliceMs: number},
  ) => {
    const check = () => {
      const found = script.find(steps)[0];
      return {found, ok: !!found && script.visible(found)};
    };
    const initial = check();
    if (initial.ok) return true;
    if (sliceMs <= 0) return false;
    const ms = Math.min(250, sliceMs);
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (value: boolean, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        observer.disconnect();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const observer = new MutationObserver(() => {
        try {
          if (check().ok) finish(true);
        } catch (error) {
          finish(false, error);
        }
      });
      const timer = setTimeout(() => {
        try {
          finish(check().ok);
        } catch (error) {
          finish(false, error);
        }
      }, ms);
      const opts: MutationObserverInit = {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['disabled', 'style', 'class', 'hidden', 'aria-disabled', 'aria-hidden', 'aria-label', 'value', 'open'],
      };
      const observed = new Set<Node>([document]);
      observer.observe(document, opts);
      for (let at: Node | null | undefined = initial.found; at; ) {
        const root = at.getRootNode?.();
        if (!root || observed.has(root)) break;
        observed.add(root);
        observer.observe(root, opts);
        at = 'host' in root ? (root as ShadowRoot).host : null;
      }
      const stack: ParentNode[] = [document];
      while (stack.length && observed.size < 64) {
        const scope = stack.pop()!;
        for (const el of scope.querySelectorAll('*')) {
          const sr = el.shadowRoot;
          if (!sr || observed.has(sr)) continue;
          observed.add(sr);
          observer.observe(sr, opts);
          stack.push(sr);
          if (observed.size >= 64) break;
        }
      }
    });
  },
  /** Single-RT exact case-insensitive lookup for Slipstream controls across button or interactive roles. */
  liveControl: (
    script: {find(steps: unknown): Element[]; visible(element: Element): boolean},
    {source, role}: {source: string; role?: 'button' | 'link'},
  ): {buttons: number; visibleButtons: number; others: number; visibleOthers: number; matchedRole?: string} => {
    const name = {kind: 'pattern', source, flags: 'iu'};
    const shown = (el: Element) => {
      if (!script.visible(el)) return false;
      if (typeof el.checkVisibility === 'function') return el.checkVisibility({opacityProperty: true, visibilityProperty: true});
      for (let at: Element | null = el; at; ) {
        if (getComputedStyle(at).opacity === '0') return false;
        const root = at.getRootNode?.();
        at = at.parentElement ?? (root && 'host' in root ? (root as ShadowRoot).host : null);
      }
      return true;
    };
    const countRole = (targetRole: string) => {
      const found = script.find([{kind: 'role', role: targetRole, name, states: {}}]);
      let visible = 0;
      for (const el of found) if (shown(el)) visible++;
      return {total: found.length, visible};
    };
    if (role) {
      const {total, visible} = countRole(role);
      return role === 'button'
        ? {buttons: total, visibleButtons: visible, others: 0, visibleOthers: 0, ...(total === 1 && visible === 1 ? {matchedRole: role} : {})}
        : {buttons: 0, visibleButtons: 0, others: total, visibleOthers: visible, ...(total === 1 && visible === 1 ? {matchedRole: role} : {})};
    }
    const btn = countRole('button');
    if (btn.visible > 0) {
      return {buttons: btn.total, visibleButtons: btn.visible, others: 0, visibleOthers: 0, ...(btn.total === 1 && btn.visible === 1 ? {matchedRole: 'button'} : {})};
    }
    let others = 0, visibleOthers = 0, matchedRole: string | undefined;
    for (const candidate of ['link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch']) {
      const res = countRole(candidate);
      if (res.total > 0) {
        others += res.total;
        visibleOthers += res.visible;
        matchedRole = candidate;
        if (others > 1) break;
      }
    }
    return {buttons: btn.total, visibleButtons: 0, others, visibleOthers, ...(others === 1 && visibleOthers === 1 && matchedRole ? {matchedRole} : {})};
  },
  /** Single-RT readiness check: verifies visibility, enabled state, and two-rect geometry stability in-page. */
  readyFacts: async (
    script: {liveButton?: {id: string; node: WeakRef<Element>}; find(steps: unknown): Element[]; facts(element: Element, options?: {scroll?: boolean}): {visible: boolean; enabled: boolean; x: number; y: number; width: number} | null},
    {steps, scroll, force, allowHidden, watch, fast}: {steps: unknown; scroll?: boolean; force?: boolean; allowHidden?: boolean; watch?: string; fast?: boolean},
  ) => {
    const read = () => {
      const matches = script.find(steps);
      if (watch && matches.length > 1) throw Error("Choose one visible button.");
      const found = matches[0];
      if (found && watch) script.liveButton = {id: watch, node: new WeakRef(found)};
      return {found, facts: found ? script.facts(found, {scroll: Boolean(scroll)}) : null};
    };
    const isAnimating = (el: Element | undefined) => {
      for (let at: Element | null = el ?? null; at; ) {
        if (typeof at.getAnimations === 'function' && at.getAnimations().some(a => a.playState === 'running')) return true;
        const root = at.getRootNode?.();
        at = at.parentElement ?? (root && 'host' in root ? (root as ShadowRoot).host : null);
      }
      return false;
    };
    const {found: firstEl, facts: first} = read();
    if (!first) return {facts: null, stable: false, waited: false};
    if (force || (allowHidden && !first.visible)) return {facts: first, stable: true, waited: false};
    if (!first.visible || !first.enabled) return {facts: first, stable: false, waited: false};
    if (!isAnimating(firstEl)) {
      await new Promise<void>(resolve => {
        let done = false, raf = 0;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
          resolve();
        };
        const timer = setTimeout(finish, 8);
        if (!document.hidden && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(finish);
      });
    } else {
      await new Promise(resolve => setTimeout(resolve, 32));
    }
    const {facts: second} = read();
    if (!second) return {facts: null, stable: false, waited: true};
    const stable = second.visible && second.enabled && first.x === second.x && first.y === second.y && first.width === second.width;
    return {facts: second, stable, waited: true};
  },
  /** Single-RT confirmation that a field holds `expected` now and again after `delayMs` (normalizing nbsp/newlines). */
  confirmFillValue: async (
    script: {find(steps: unknown, acted?: boolean): Element[]},
    {steps, what, expected, delayMs}: {steps: unknown; what: string; expected: string; delayMs: number},
  ) => {
    const normal = (v: string) => v.replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const target = normal(expected);
    const check = () => {
      const element = script.find(steps, true)[0] as HTMLInputElement | undefined;
      if (!element) return false;
      const value = what === 'inputValue' ? element.value : element.innerText ?? element.textContent;
      return typeof value === 'string' && normal(value) === target;
    };
    if (!check()) return false;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    return check();
  },
  /** Single-RT confirmation that `steps` is visible now and again after `delayMs`. */
  confirmVisible: async (
    script: {find(steps: unknown): Element[]; visible(element: Element): boolean},
    {steps, delayMs}: {steps: unknown; delayMs: number},
  ) => {
    const check = () => {
      const element = script.find(steps)[0];
      return !!element && script.visible(element);
    };
    if (!check()) return false;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    return check();
  },
  selectorHints: (script: {selectorHints(steps: unknown): unknown}, {steps}: {steps: unknown}) => script.selectorHints(steps),
  visible: (script: {find(steps: unknown): Element[]; visible(element: Element): boolean}, {steps}: {steps: unknown}) => {
    const element = script.find(steps)[0];
    return !!element && script.visible(element);
  },
  count: (script: {find(steps: unknown): Element[]}, {steps}: {steps: unknown}) => script.find(steps).length,
  read: (script: {find(steps: unknown, acted?: boolean): Element[]}, {steps, what, name, acted}: {steps: unknown; what: string; name?: string; acted?: boolean}) => {
    const element = script.find(steps, acted)[0] as HTMLInputElement | undefined;
    if (!element) return {missing: true};
    const value = what === 'textContent' ? element.textContent : what === 'innerText' ? element.innerText ?? element.textContent : what === 'innerHTML' ? element.innerHTML
      : what === 'inputValue' ? element.value : what === 'attribute' ? element.getAttribute(name!) : what === 'checked' ? (element.getAttribute('aria-checked') ?? String(!!element.checked)) === 'true' : null;
    return {value};
  },
  /** Every match's text, in the order found: `innerText` as `read` gives one's, or `textContent`. */
  texts: (script: {find(steps: unknown): Element[]}, {steps, what}: {steps: unknown; what: string}) =>
    script.find(steps).map(element => (what === 'innerText' ? (element as HTMLElement).innerText ?? element.textContent : element.textContent) ?? ''),
  activate: (script: {find(steps: unknown, acted?: boolean): Element[]}, {steps, acted, clickCount = 1}: {steps: unknown; acted?: boolean; clickCount?: number}) => {
    const element = script.find(steps, acted)[0] as HTMLElement | undefined;
    if (!element) return false;
    for (let i = 0; i < Math.max(1, clickCount); i++) element.click();
    if (clickCount >= 2) element.dispatchEvent(new MouseEvent('dblclick', {bubbles: true, cancelable: true, composed: true, detail: clickCount}));
    return true;
  },
  focus: (script: {find(steps: unknown): Element[]}, {steps, select}: {steps: unknown; select?: boolean}) => {
    let element = script.find(steps)[0] as HTMLInputElement | HTMLLabelElement | undefined;
    if (element?.tagName === 'LABEL') element = ((element as HTMLLabelElement).control ?? element) as HTMLInputElement;
    if (!element) return null;
    (element as HTMLElement).focus();
    if (select) {
      if (typeof (element as HTMLInputElement).select === 'function') (element as HTMLInputElement).select();
      else {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    }
    return {tag: element.tagName.toLowerCase(), type: (element.getAttribute('type') ?? '').toLowerCase(), value: 'value' in element ? (element as HTMLInputElement).value : element.textContent ?? '',
      editable: !(element as HTMLInputElement).disabled && !(element as HTMLInputElement).readOnly && element.getAttribute('contenteditable') !== 'false'};
  },
  setValue: (script: {find(steps: unknown, acted?: boolean): Element[]}, {steps, value, acted}: {steps: unknown; value: string; acted?: boolean}) => {
    let element = script.find(steps, acted)[0] as HTMLInputElement | undefined;
    if (element?.tagName === 'LABEL') element = ((element as unknown as HTMLLabelElement).control ?? element) as HTMLInputElement;
    if (!element) return null;
    if ('value' in element) {
      // Use the native prototype setter when present so React/controlled inputs notice programmatic fallback writes.
      const proto = element.tagName === 'TEXTAREA' ? globalThis.HTMLTextAreaElement?.prototype : element.tagName === 'INPUT' ? globalThis.HTMLInputElement?.prototype : undefined;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
      if (setter) setter.call(element, value);
      else element.value = value;
      element.dispatchEvent(typeof InputEvent === 'function'
        ? new InputEvent('input', {bubbles: true, composed: true, inputType: value ? 'insertText' : 'deleteContentBackward', data: value || null})
        : new Event('input', {bubbles: true, composed: true}));
      element.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
      return element.value;
    }
    // Rich contenteditable editors (Lexical, ProseMirror, Slate, CodeMirror): prefer selection + execCommand / beforeinput
    // so the editor reconciles its internal state instead of clobbering the DOM with raw `textContent`.
    const htmlEl = element as HTMLElement;
    htmlEl.focus();
    const range = document.createRange();
    range.selectNodeContents(htmlEl);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    let applied = false;
    if (typeof document.execCommand === 'function') {
      try {
        applied = value ? document.execCommand('insertText', false, value) : document.execCommand('delete', false);
      } catch {
        applied = false;
      }
    }
    const currentText = (htmlEl.innerText ?? htmlEl.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const wantedText = value.replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!applied || currentText !== wantedText) {
      const inputType = value ? 'insertReplacementText' : 'deleteContentBackward';
      if (typeof InputEvent === 'function') {
        htmlEl.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, composed: true, inputType, data: value || null}));
      }
      htmlEl.textContent = value;
      htmlEl.dispatchEvent(typeof InputEvent === 'function'
        ? new InputEvent('input', {bubbles: true, composed: true, inputType: value ? 'insertText' : 'deleteContentBackward', data: value || null})
        : new Event('input', {bubbles: true, composed: true}));
      htmlEl.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
    }
    return htmlEl.innerText ?? htmlEl.textContent;
  },
  select: (script: {find(steps: unknown): Element[]}, {steps, wanted}: {steps: unknown; wanted: (string | {value?: string; label?: string; index?: number})[]}) => {
    let element = script.find(steps)[0] as HTMLSelectElement | undefined;
    if (element?.tagName === 'LABEL') element = ((element as unknown as HTMLLabelElement).control ?? element) as HTMLSelectElement;
    if (!element || element.tagName !== 'SELECT') return {error: 'selectOption works on a select element only.'};
    const options = [...element.options], chosen = new Set<HTMLOptionElement>();
    for (const item of wanted) {
      // An option's label is its label attribute, else its text.
      const labelOf = (option: HTMLOptionElement) => option.label || (option.textContent ?? '').replace(/\s+/g, ' ').trim();
      const match = options.find((option, index) => typeof item === 'string' ? option.value === item || labelOf(option) === item
        : (item.value !== undefined && option.value === item.value) || (item.label !== undefined && labelOf(option) === item.label) || item.index === index);
      if (!match) return {error: `No option matches ${JSON.stringify(item)}.`};
      chosen.add(match);
      if (!element.multiple) break;
    }
    for (const option of options) option.selected = chosen.has(option);
    element.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    element.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
    return {values: [...chosen].map(option => option.value)};
  },
  /** One part of a file being uploaded, kept in Aux's world as a Blob (which the browser may hold on disk) until `setFiles`
   * takes it, so no file crosses into the page whole. */
  uploadPart: (_script: unknown, {key, base64}: {key: string; base64: string}) => {
    const store = (globalThis as {__auxUploads?: Map<string, Blob[]>}).__auxUploads ??= new Map();
    let parts = store.get(key);
    if (!parts) store.set(key, parts = []);
    parts.push(new Blob([(Uint8Array as unknown as {fromBase64(text: string): Uint8Array<ArrayBuffer>}).fromBase64(base64)]));
    return true;
  },
  /** The parts of an upload that won't be set (it failed on the way). */
  uploadDrop: (_script: unknown, {key}: {key: string}) => {
    const store = (globalThis as {__auxUploads?: Map<string, Blob[]>}).__auxUploads;
    for (const name of [...store?.keys() ?? []]) if (name.startsWith(`${key}:`)) store!.delete(name);
    return true;
  },
  setFiles: (script: {find(steps: unknown): Element[]}, {steps, files, check}: {steps: unknown; files: {name: string; mimeType: string; key: string}[]; check?: boolean}) => {
    const store = (globalThis as {__auxUploads?: Map<string, Blob[]>}).__auxUploads;
    const parts = files.map(file => store?.get(file.key));
    for (const file of files) store?.delete(file.key);
    const isFile = (node: Element | null | undefined): node is HTMLInputElement => node?.tagName === 'INPUT' && (node as HTMLInputElement).type === 'file';
    const near = (root: Element | ShadowRoot | null | undefined): HTMLInputElement | undefined => {
      if (!root) return undefined;
      const seen = new Set<Node>([root]);
      const stack: (Element | ShadowRoot)[] = [root];
      while (stack.length) {
        const current = stack.pop()!;
        const direct = current.querySelector('input[type="file"]');
        if (isFile(direct)) return direct;
        if ('shadowRoot' in current && current.shadowRoot && !seen.has(current.shadowRoot)) {
          seen.add(current.shadowRoot);
          stack.push(current.shadowRoot);
        }
        const kids = current.children;
        for (let i = kids.length - 1; i >= 0; i--) {
          const child = kids[i]!;
          if (child.shadowRoot && !seen.has(child.shadowRoot)) {
            seen.add(child.shadowRoot);
            stack.push(child.shadowRoot);
          }
          if (child.childElementCount && !seen.has(child)) {
            seen.add(child);
            stack.push(child);
          }
        }
      }
      return undefined;
    };
    const element = script.find(steps)[0];
    const label = element?.tagName === 'LABEL' ? element as HTMLLabelElement : undefined;
    const rootNode = element?.getRootNode?.();
    const shadowHost = rootNode && 'host' in rootNode ? (rootNode as ShadowRoot).host : undefined;
    const input = [
      element,
      label?.control,
      near(element),
      near(label),
      near(element?.parentElement),
      near(element?.closest('dialog, [role="dialog"], [role="region"], section, form, main')),
      near(shadowHost),
      near(shadowHost?.parentElement),
    ].find(isFile);
    if (!input) return {error: 'Element is not an <input type="file">'};
    if (check) return {};
    if (parts.some(part => !part)) return {error: 'The file input moved to another frame while its files were sent; set them again.'};
    const transfer = new DataTransfer();
    files.forEach((file, index) => transfer.items.add(new File(parts[index]!, file.name, {type: file.mimeType || ''})));
    input.files = transfer.files;
    if (!files.length) {
      try { input.value = ''; } catch {}
    }
    input.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    input.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
    return {count: files.length};
  },
  /** How much of the visible text changed since the last call, as a share of it (the settle routine's quiet test). The
   * visible text's length (`innerText` lays out the whole page) is deferred lazily until `changed > 0`, never forced on
   * pre-action resets or zero-mutation samples. */
  mutations: (_script: unknown, {measure = false, reset = false}: {measure?: boolean; reset?: boolean} = {}) => {
    const holder = globalThis as unknown as {__auxMutations?: {changed: number; size: number; sizedAt: number; needsMeasure: boolean; observer: MutationObserver}};
    const size = () => Math.max(1, (document.body?.innerText ?? document.body?.textContent ?? '').length);
    if (!holder.__auxMutations) {
      const state = {changed: 0, size: 0, sizedAt: 0, needsMeasure: true, observer: new MutationObserver(records => {
        for (const record of records) state.changed += record.type === 'characterData' ? (record.target.textContent ?? '').length
          : [...record.addedNodes, ...record.removedNodes].reduce((sum, node) => sum + (node.textContent ?? '').length, 0);
      })};
      state.observer.observe(document, {subtree: true, childList: true, characterData: true});
      holder.__auxMutations = state;
      return 0;
    }
    const state = holder.__auxMutations;
    if (measure) state.needsMeasure = true;
    if (reset) {
      state.changed = 0;
      return 0;
    }
    const changed = state.changed;
    if (changed === 0) return 0;
    state.changed = 0;
    if (state.needsMeasure || state.size === 0 || performance.now() - state.sizedAt > 350) {
      state.size = size();
      state.sizedAt = performance.now();
      state.needsMeasure = false;
    }
    return changed / state.size;
  },
  /** Adaptive RAF + MutationObserver quiet check for same-document REPL actions: returns true when the page stays
   * below 1% text mutation across `maxMs` (default 40 ms) and isn't loading. */
  waitQuiet: async (_script: unknown, {maxMs = 40}: {maxMs?: number} = {}) => {
    if (document.readyState === 'loading') return false;
    const holder = globalThis as unknown as {__auxMutations?: {changed: number; size: number; sizedAt: number; needsMeasure: boolean; observer: MutationObserver}};
    const state = holder.__auxMutations;
    if (!state) return true;
    const size = () => Math.max(1, (document.body?.innerText ?? document.body?.textContent ?? '').length);
    const targetMs = Math.max(1, Math.min(maxMs, 60));
    await new Promise<void>(resolve => {
      let done = false, raf = 0;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
        resolve();
      };
      const timer = setTimeout(finish, targetMs);
      if (!document.hidden && targetMs <= 16 && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(finish);
    });
    if ((document.readyState as string) === 'loading') return false;
    const changed = state.changed;
    if (changed === 0) return true;
    state.changed = 0;
    if (state.needsMeasure || state.size === 0 || performance.now() - state.sizedAt > 350) {
      state.size = size();
      state.sizedAt = performance.now();
      state.needsMeasure = false;
    }
    return changed / state.size < 0.01;
  },
  ready: () => document.readyState,
  /** Combined `domReady` + initial `mutationShare` check in one isolated-world round-trip. */
  readyAndMutations: (_script: unknown, {measure = false}: {measure?: boolean} = {}) => {
    const ready = document.readyState === 'interactive' || document.readyState === 'complete';
    if (!ready) return {ready: false, share: 1};
    const holder = globalThis as unknown as {__auxMutations?: {changed: number; size: number; sizedAt: number; needsMeasure: boolean; observer: MutationObserver}};
    const size = () => Math.max(1, (document.body?.innerText ?? document.body?.textContent ?? '').length);
    if (!holder.__auxMutations) {
      const state = {changed: 0, size: 0, sizedAt: 0, needsMeasure: true, observer: new MutationObserver(records => {
        for (const record of records) state.changed += record.type === 'characterData' ? (record.target.textContent ?? '').length
          : [...record.addedNodes, ...record.removedNodes].reduce((sum, node) => sum + (node.textContent ?? '').length, 0);
      })};
      state.observer.observe(document, {subtree: true, childList: true, characterData: true});
      holder.__auxMutations = state;
      return {ready: true, share: 0};
    }
    const state = holder.__auxMutations;
    if (measure) state.needsMeasure = true;
    const changed = state.changed;
    if (changed === 0) return {ready: true, share: 0};
    state.changed = 0;
    if (state.needsMeasure || state.size === 0 || performance.now() - state.sizedAt > 350) {
      state.size = size();
      state.sizedAt = performance.now();
      state.needsMeasure = false;
    }
    return {ready: true, share: changed / state.size};
  },
  hydration: () => {
    const ready = document.readyState;
    if (location.href === 'about:blank' || !document.body) return {ready, hasContent: true};
    if (document.contentType && !/html|xml/i.test(document.contentType)) return {ready, hasContent: true};
    // Splash screens (e.g. Cloudflare logo, X logo, progressbar skeletons) mount an <svg>/<img>/[role] with no text or
    // controls while JS bundles are still hydrating; wait for real text or interactive controls (or network quiet).
    const CONTROLS = 'input, button, a[href], select, textarea, iframe, video';
    const text = (document.body.innerText ?? document.body.textContent ?? '').trim();
    if (text.length > 0 || Boolean(document.body.querySelector(CONTROLS))) return {ready, hasContent: true};
    for (const el of document.body.querySelectorAll('*')) {
      const root = el.shadowRoot;
      if (root && ((root.textContent ?? '').trim().length > 0 || Boolean(root.querySelector(CONTROLS)))) return {ready, hasContent: true};
    }
    return {ready, hasContent: false};
  },
  blur: (script: {find(steps: unknown): Element[]}, {steps}: {steps: unknown}) => {
    const element = script.find(steps)[0];
    if (!element) return false;
    (element as HTMLElement).blur?.();
    return true;
  },
  /** `locator.dispatchEvent` (Playwright's): the event of the type's own kind, bubbling, cancelable and composed unless the
   * init says otherwise. */
  dispatch: (script: {find(steps: unknown): Element[]}, {steps, type, init}: {steps: unknown; type: string; init: Record<string, unknown>}) => {
    const element = script.find(steps)[0];
    if (!element) return false;
    const view = element.ownerDocument.defaultView as unknown as Record<string, (new (type: string, init: object) => Event) | undefined>;
    const kind = /^(?:(?:aux|dbl)?click|contextmenu|mouse\w+)$/.test(type) ? 'MouseEvent' : /^pointer|^(?:got|lost)pointercapture$/.test(type) ? 'PointerEvent'
      : /^key/.test(type) ? 'KeyboardEvent' : /^(?:focus|blur|focusin|focusout)$/.test(type) ? 'FocusEvent' : /^(?:beforeinput|input)$/.test(type) ? 'InputEvent'
        : /^(?:drag\w*|drop)$/.test(type) ? 'DragEvent' : /^touch/.test(type) ? 'TouchEvent' : type === 'wheel' ? 'WheelEvent' : 'Event';
    const Made = view[kind] ?? view.Event!;
    element.dispatchEvent(new Made(type, {bubbles: true, cancelable: true, composed: true, ...init}));
    return true;
  },
  annotate: (script: {latestRefs(): string[]; resolve(ref: string): Element | null}, {extra = []}: {extra?: {ref: string; x: number; y: number; width: number; height: number}[]}) => {
    const key = Symbol.for('aux.annotations'), holder = globalThis as unknown as Record<symbol, {host: HTMLElement; root: ShadowRoot} | undefined>;
    holder[key]?.host.remove();
    const refs = script.latestRefs();
    if (!refs.length && !extra.length) return -1;
    const boxes = [...refs.flatMap(ref => {
      const box = script.resolve(ref)?.getBoundingClientRect();
      return box ? [{ref, x: box.left, y: box.top, width: box.width, height: box.height}] : [];
    }), ...extra].filter(box => box.width > 0 && box.height > 0 && box.x + box.width > 0 && box.y + box.height > 0 && box.x < innerWidth && box.y < innerHeight);
    const host = document.createElement('div');
    Object.assign(host.style, {all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none', background: 'transparent', border: '0', padding: '0', margin: '0'});
    const layer = host.attachShadow({mode: 'closed'});
    const css = [
      '.m{position:fixed;box-sizing:border-box;border:2px solid #d6246e;border-radius:3px;}',
      '.l{position:absolute;left:-2px;padding:0 3px;border-radius:3px;background:#d6246e;color:#fff;font:600 11px/14px ui-monospace,Menlo,monospace;white-space:nowrap;}',
    ].join('');
    let styled = false;
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in layer) {
        const sheet = new CSSStyleSheet();
        if (typeof sheet.replaceSync === 'function') {
          sheet.replaceSync(css);
          layer.adoptedStyleSheets = [sheet];
          styled = true;
        }
      }
    } catch {}
    if (!styled) {
      const style = document.createElement('style');
      style.textContent = css;
      layer.append(style);
    }
    for (const box of boxes) {
      const mark = document.createElement('div'), label = document.createElement('span');
      mark.className = 'm';
      Object.assign(mark.style, {left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px`});
      label.className = 'l';
      label.style.top = box.y >= 16 ? '-16px' : '-2px';
      label.textContent = box.ref;
      mark.append(label);
      layer.append(mark);
    }
    document.documentElement.append(host);
    try {
      if (typeof (host as HTMLElement & {showPopover?: () => void}).showPopover === 'function') {
        host.setAttribute('popover', 'manual');
        (host as HTMLElement & {showPopover(): void}).showPopover();
      }
    } catch {}
    holder[key] = {host, root: layer};
    return boxes.length;
  },
  /** The iframe a capture snapshot marked. */
  captured: (script: {captureFrame(marker: string): Element | null}, {marker}: {marker: string}) => script.captureFrame(marker),
  /** The first match, as an object (its id is what DevTools describes). */
  one: (script: {find(steps: unknown): Element[]}, {steps}: {steps: unknown}) => script.find(steps)[0] ?? null,
  /** Every match, as one object: what `evaluateAll` hands the agent's function. */
  every: (script: {find(steps: unknown): Element[]}, {steps}: {steps: unknown}) => script.find(steps),
  /** The latest snapshot's refs in this frame's view, with their boxes (a child frame's labels for annotatedScreenshot). */
  refBoxes: (script: {latestRefs(): string[]; resolve(ref: string): Element | null}) => script.latestRefs().flatMap(ref => {
    const box = script.resolve(ref)?.getBoundingClientRect();
    return box && box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight ? [{ref, x: box.left, y: box.top, width: box.width, height: box.height}] : [];
  }),
  unannotate: () => {
    const key = Symbol.for('aux.annotations'), holder = globalThis as unknown as Record<symbol, {host: HTMLElement; root: ShadowRoot} | undefined>;
    holder[key]?.host.remove();
    delete holder[key];
  },
};
/** annotatedScreenshot on a page with no snapshot yet: the REPL takes one first (its refs are what get drawn). */
export const ANNOTATE_NEEDS_SNAPSHOT = 'annotatedScreenshot() needs a snapshot of the page first: call snapshot().';
export const SCREENSHOT_MAX_PIXELS = 16_384;
const SCREENSHOT_TIMEOUT_MS = 30_000;
/** `page.pdf` lengths: a number is pixels; a string may carry px, in, cm or mm. Answers inches, as the browser's print takes them. */
export function inches(length: number | string | undefined): number | undefined {
  if (length === undefined) return undefined;
  if (typeof length === 'number') return length / 96;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(px|in|cm|mm)?\s*$/i.exec(length);
  if (!match) throw new Error(`Unknown length "${length}": use a number of pixels, or px, in, cm or mm.`);
  return Number(match[1]) / {px: 96, in: 1, cm: 2.54, mm: 25.4}[(match[2] ?? 'px').toLowerCase() as 'px']!;
}
/** Paper sizes by name, in inches (Playwright's `format`). */
const PAPER: Record<string, [number, number]> = {letter: [8.5, 11], legal: [8.5, 14], tabloid: [11, 17], ledger: [17, 11], a0: [33.1, 46.8], a1: [23.4, 33.1],
  a2: [16.54, 23.4], a3: [11.7, 16.54], a4: [8.27, 11.7], a5: [5.83, 8.27], a6: [4.13, 5.83]};
export const frameStale = (session: string) => `Frame is stale or detached: CDP session ${session} is unavailable`;
export const frameGone = (frameId: string) => `Frame is no longer available: ${frameId}`;
export const refFrameGone = (ref: string) => `Ref "${ref}" belongs to a frame that has closed. Capture another snapshot.`;
export const refStale = (ref: string) => `Ref "${ref}" no longer identifies an element on this page. Refresh the snapshot before trying again.`;
/** A frame ref that can never act again: its frame closed, or its number now names another frame. Only a new snapshot changes
 * that, so an action refuses it at once rather than waiting out its timeout. */
class RefGoneError extends SelectorError {}
const AUTO_ATTACH = {autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{type: 'iframe'}]};
/** A frame owner's content box in its parent's viewport (border and padding inside its box); `scroll` brings it into view first. */
const OWNER_BOX = `function (scroll) {
  if (scroll) this.scrollIntoView({block: 'nearest', inline: 'nearest'});
  const box = this.getBoundingClientRect(), style = getComputedStyle(this);
  return {x: box.left + (this.clientLeft || 0) + (parseFloat(style.paddingLeft) || 0), y: box.top + (this.clientTop || 0) + (parseFloat(style.paddingTop) || 0)};
}`;
const FRAME_READ_CONCURRENCY = 8;
const NETWORK_IDLE_MS = 500;
type SnapshotTraversal = {
  firstRef: number;
  slots: Semaphore;
  unread: Set<string>;
  visited: Set<string>;
  reloaded?: Promise<void>;
};
type EvaluateReply = {result?: {value?: unknown; objectId?: string}; exceptionDetails?: {text?: string; exception?: {description?: string}}};
const failure = (reply: EvaluateReply) => reply.exceptionDetails?.exception?.description?.split('\n')[0] ?? reply.exceptionDetails?.text ?? 'The page script failed.';
export type Where = {frame: string} | {owner: {where: Where | undefined; steps: FindSelector[]}};
const MAIN = 'main';
type RoleOptions = {name?: string | RegExp; exact?: boolean};
/** A text a locator matches (2.4): a RegExp as `/source/flags`, which the selector grammar reads as a pattern; `exact` quotes
 * a string; anything else is a substring. */
const textOf = (text: string | RegExp, exact: boolean) => text instanceof RegExp ? `/${text.source}/${text.flags}` : exact ? JSON.stringify(String(text)) : String(text);
/** getByRole, getByText and getByLabel as selectors (2.4), for a page, a frame and a frame locator alike. A RegExp name is the
 * role filter's `name-regex`. */
const roleSelector = (role: string, {name, exact = false}: RoleOptions = {}) => `role:${role}${name === undefined ? ''
  : name instanceof RegExp ? `[name-regex=${encodeURIComponent(name.source)}]${name.flags ? `[name-regex-flags=${encodeURIComponent(name.flags)}]` : ''}`
    : `[name${exact ? '' : '*'}=${encodeURIComponent(String(name))}]`}`;
const textSelector = (text: string | RegExp, {exact = false}: {exact?: boolean} = {}) => `text:${textOf(text, exact)}`;
const labelSelector = (text: string | RegExp, {exact = false}: {exact?: boolean} = {}) => `label:${textOf(text, exact)}`;
const describeSteps = (steps: readonly FindSelector[]) => steps.map(step => (step as {ref?: string; selector?: string}).ref ?? (step as {selector?: string}).selector ?? step.kind).join(' >> ');
/** The step a page works for (repl/session.ts): how long it has left, and its end, when it stops waiting for what it sent. */
export type StepClock = () => {remainingMs: number; ended: AbortSignal} | undefined;

/** Non-CDP browser action coordinate events surfaced to live cursor listeners (in-page click/focus/scroll/history). */
export type WorldCursorEvent = {
  targetId: string;
  kind: 'click' | 'focus' | 'scroll' | 'navigate';
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
};

/** Optional browser-level AuxActor console client (backed by `daemon.bridge.browserCdp()`) so console capture uses
 * `AuxActor.watchConsole` / `AuxActor.getConsoleMessages` / `AuxActor.consoleMessage` without `Runtime.enable`. */
export interface BrowserActorConsole {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: {method: string; params: unknown; sessionId?: string}) => void): () => void;
}

export interface PageOptions {
  owned: boolean;
  popup?: boolean;
  url?: string;
  title?: string;
  /** The tab's document capability from its last rebind, sent when the debugger attaches. */
  reference?: unknown;
  /** The REPL's file operations through the chat's native session; without them downloads and uploads are refused. */
  files?: WorldFiles | undefined;
  /** `page.close()`: the world's closeTab for this page. */
  close?: ((page: Page) => Promise<unknown>) | undefined;
  /** `page.video()`'s maker (browse/video.ts); without it there is none. */
  video?: ((page: Page) => Video) | undefined;
  /** The REPL step running now, whose clock a page script it awaits follows (TOOL-1); none outside a step. */
  stepClock?: StepClock | undefined;
  /** A dialog's line for the step's result: when it opens, and how it ended (`dialogReport`). */
  dialog?: ((report: string) => void) | undefined;
  /** After the page's debugger came back on the same tab (`Page.resume`): what holds the tab's requests (site limits) is put
   * on the new session before anything else is sent. A throw lets the tab go. */
  resumed?: ((page: Page) => Promise<void>) | undefined;
  /** Main-frame navigation occurred: keeps session tab URL/title in sync even before a snapshot. */
  navigated?: ((page: Page) => void) | undefined;
  /** Native target closed externally or during detach: lets the world prune stale state immediately. */
  onTargetClosed?: ((page: Page) => void) | undefined;
  /** Optional hook notified on non-`Input.dispatchMouseEvent` browser actions so a live cursor overlay can track them. */
  onCursor?: ((event: WorldCursorEvent) => void) | undefined;
  /** Whether realistic pointer micro-offset & natural press duration apply (`false` keeps exact deterministic events for tests). */
  naturalInput?: boolean | undefined;
  /** Optional browser-level `BrowserCdp` console client so `page.console` uses `AuxActor.watchConsole` without `Runtime.enable`. */
  actorConsole?: BrowserActorConsole | undefined;
}

type Dialog = {type: string; message: string; defaultPrompt: string; session: string; url: string; person: boolean; held?: boolean; told?: boolean};
/** How a dialog stands or ended, as its line in the step's result says. */
const DIALOG_LINES = {
  open: 'open: answer it with page.handleDialog({accept}); the tab\'s other calls wait for it',
  person: 'on the person\'s tab, theirs to answer; the tab\'s calls wait until they do',
  accepted: 'accepted',
  dismissed: 'dismissed',
  kept: 'dismissed, so the tab keeps what the person typed',
  unanswered: 'dismissed: no step answered it',
  answered: 'answered by the person',
};
export const dialogReport = ({type, message, defaultPrompt, url}: Dialog, line: keyof typeof DIALOG_LINES) =>
  `[dialog] ${type}${message ? `: ${message}` : ''}${defaultPrompt ? ` [default: ${defaultPrompt}]` : ''} (${DIALOG_LINES[line]}${line === 'open' || line === 'person' ? `; ${url}` : ''})`;
export const NO_DIALOG = 'The page shows no dialog to answer.';
/** A page command refused, or let go, because the page shows a dialog: the renderer answers nothing until it is answered. */
export class DialogShowing extends Error {
  constructor({type, message, person}: Dialog) {
    const shown = `a ${type} dialog${message ? ` ("${message}")` : ''}`;
    super(person ? `The person's tab shows them ${shown}, theirs to answer: work in another tab, or wait until they have.`
      : `The page shows ${shown}: answer it with page.handleDialog({accept}) first.`);
  }
}
/** How long a tab has to answer while it is attached: one already showing a dialog answers nothing, and is let go then. */
export const ATTACH_ANSWER_MS = 5000;

export interface WorldFiles {
  finishedDownload(download: {downloadId: number; guid?: string; filename: string; size: number; chunks: string[]}): Promise<{downloadId: number; absolutePath: string}>;
  saveAs(source: string, asked: string): Promise<string>;
  /** A finished download as a stream of its native pieces (repl/files.ts). */
  readDownload(source: string): Promise<Readable>;
  /** Each path's read permission, then its bytes handed to `send` in parts; answers each file's name and size. */
  setInputFiles(paths: readonly string[], send: (part: UploadPart) => Promise<void>): Promise<{name: string; size: number}[]>;
  screenshot?(asked: string, take: () => Promise<Uint8Array>): Promise<Uint8Array>;
  /** `page.pdf({path})`: the printed bytes, written at the path the chat's permission lets through. */
  pdf?(asked: string, take: () => Promise<Uint8Array>): Promise<Uint8Array>;
  /** A download read from the browser a segment at a time and written straight to disk. */
  streamedDownload?(first: import('../repl/files.ts').DownloadSegment, next: (offset: number, snapshot: string | undefined) => Promise<import('../repl/files.ts').DownloadSegment>): Promise<{downloadId: number; absolutePath: string}>;
}
export const DOWNLOAD_OWNER_REQUIRED = 'Original selected download session is required';
export const UPLOAD_OWNER_REQUIRED = 'The original selected browser session is required for upload';
export const DOWNLOAD_DELETED = 'Download has been deleted.';
export const FILE_CHOOSER_FALLBACK_MS = 2000;
/** A predicate: a host function, or a REPL function the sandbox lets the host call back during its step. */
type Predicate = ((value: unknown) => unknown) | {__aux_fn: string; __aux_call?: (value: unknown) => Promise<unknown>};
const PREDICATE_UNSUPPORTED = 'waitForEvent\'s predicate must be a function.';

export class Download {
  readonly #page: Page;
  readonly #event: {guid: string; url: string; suggestedFilename: string; startedAfterMs: number};
  #exchange: Promise<{downloadId: number; absolutePath: string}> | undefined;
  #deleted = false;
  constructor(page: Page, event: {guid: string; url: string; suggestedFilename: string; startedAfterMs: number}) {
    this.#page = page;
    this.#event = event;
  }
  #live() {
    if (this.#deleted) throw new Error(DOWNLOAD_DELETED);
  }
  #file() {
    this.#live();
    return this.#exchange ??= this.#page.fetchDownload(this.#event);
  }
  describe() {
    return `[Download ${this.#event.suggestedFilename}]`;
  }
  page() {
    this.#live();
    return this.#page;
  }
  suggestedFilename() {
    this.#live();
    return this.#event.suggestedFilename;
  }
  url() {
    this.#live();
    return this.#event.url;
  }
  async path() {
    return (await this.#file()).absolutePath;
  }
  /** A path under the chat's `artifacts/` when relative; checked against the chat's write permission. */
  async saveAs(path: string) {
    const {absolutePath} = await this.#file();
    await this.#page.files().saveAs(absolutePath, String(path));
    return null;
  }
  async createReadStream() {
    const {absolutePath} = await this.#file();
    return this.#page.files().readDownload(absolutePath);
  }
  async failure() {
    try {
      await this.#file();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }
  async cancel() {
    this.#live();
    return null;
  }
  async delete() {
    this.#deleted = true;
    return null;
  }
}

export class FileChooser {
  readonly #page: Page;
  readonly #input: Locator;
  readonly #multiple: boolean;
  constructor(page: Page, input: Locator, multiple: boolean) {
    this.#page = page;
    this.#input = input;
    this.#multiple = multiple;
  }
  describe() {
    return `[FileChooser${this.#multiple ? ' multiple' : ''}]`;
  }
  page() {
    return this.#page;
  }
  element() {
    return this.#input;
  }
  isMultiple() {
    return this.#multiple;
  }
  setFiles(files: Parameters<Locator['setInputFiles']>[0]) {
    return this.#input.setInputFiles(files);
  }
}

// Native reference updates stay outside the Page object's guest-visible methods.
const reboundPages = new WeakMap<Page, (url: string, reference: unknown) => void>();
/** A command a chosen tab's move came between, by the worker's code (worker/relay.ts `PageMoved`, carried by the bridge
 * beside its words): `dispatched` false, it never reached a document and nothing was done; true, it reached the document
 * the tab left, may have acted there, and its answer is lost. Information for the agent, not a failed step: the REPL
 * gives it as an `[Aux]` line (repl/session.ts), by its name: a bundle may carry the class twice, under another name. */
export const PAGE_MOVED = 'PageMoved';
/** Informational REPL step termination when the user closed a tab this session was targeting: rendered as an `[Aux]` note with live tabs, not a raw error card. */
export const TAB_CLOSED = 'TabClosed';
const MISSING_TAB_ERROR = /The task tab is unavailable\.|No Chrome tab found for target|The tab for this task was not found\.|The tab is closed\.|The tab was not found\./i;
export const isMissingTabError = (error: unknown): boolean => MISSING_TAB_ERROR.test(error instanceof Error ? error.message : String(error ?? ''));
export class PageMoved extends Error {
  override name = PAGE_MOVED;
  readonly dispatched: boolean;
  readonly url: string | undefined;
  constructor(dispatched: boolean, url: string | undefined) {
    const where = url ? ` to ${url}` : '';
    super(dispatched
      ? `The page moved${where} while this ran (often its own doing, such as a click it made), so its result could not be read back; what it did may have taken effect. Read the page as it is now before repeating it.`
      : `The page changed${where} before this ran; nothing was done. Read the page as it is now, then go on.`);
    this.dispatched = dispatched;
    this.url = url;
  }
}
/** The worker's coded refusal, as a `PageMoved`; any other failure as it is. */
const pageMovedOf = (error: unknown) => {
  const {code, data} = (error ?? {}) as {code?: unknown; data?: {url?: unknown}};
  if (code !== 'AUX_PAGE_MOVED_BEFORE_DISPATCH' && code !== 'AUX_PAGE_MOVED_AFTER_DISPATCH') return error;
  return new PageMoved(code === 'AUX_PAGE_MOVED_AFTER_DISPATCH', typeof data?.url === 'string' ? data.url : undefined);
};
/** Page acts whose purpose may be to move the page: a press, a submit, Enter or Space. */
const NAVIGATING_ACTS = new Set<PageAct['kind']>(['press', 'submit', 'key']);

/** Where `goto` left the tab: the document's address after any redirects, its title, and the HTTP status it was served with
 * (a 404 page is a page, not a failure; 0 when unknown). */
export type Landed = {url: string; title: string; status: number};

/** One tab a chat acts in. */
export class Page {
  readonly targetId: string;
  /** The chat's own tab (it opened it, or the browser attached it as the chat's agent tab), which it closes; else one the
   * person lent, which it only lets go. */
  get owned() {
    return this.#owned;
  }
  #owned: boolean;
  readonly #popup: boolean;
  /** Whether this world opened or adopted the target, independent of who owns it after attachment. */
  readonly openedHere: boolean;
  /** For Aux's step report (browse.mjs): how many times this page was acted on. */
  readonly cdp = {auxActs: 0};
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly console: ReturnType<typeof pageConsole>;
  closed = false;
  /** Closure of the browser target itself, independent of the debugger's lifetime. */
  targetClosed = false;
  /** Destination URL of a `goto` still in flight (e.g. timed out before committing off `about:blank`). */
  pendingUrl: string | undefined;
  /** Why the last `resume` could not attach again, in the browser's words. */
  resumeError: string | undefined;
  debuggerCanceledByUser = false;
  #targetClosedNotified = false;
  #debuggerGone = Promise.withResolvers<void>();
  #targetSurvivedDetach = false;
  /** The page is being let go on purpose (`release`, `stopFollowing`): a detach from then on is final. */
  #lettingGo = false;
  /** Idle borrowed user tab whose debugger was detached between turns so BFCache stays eligible; reattaches on next use. */
  #parked = false;
  /** The debugger coming back on the same tab (`resume`), while it does; and how many times the page has attached. */
  #resuming: Promise<boolean> | undefined;
  #resumingFrom: string | undefined;
  #generation = 0;
  readonly #resumed: PageOptions['resumed'];
  readonly #navigated: PageOptions['navigated'];
  readonly #onTargetClosed: PageOptions['onTargetClosed'];
  readonly #onCursor: PageOptions['onCursor'];
  #session = '';
  #url: string;
  #title: string;
  /** The page's frames and the session each is reached on (frames.ts). */
  readonly #frames = new FrameTree();
  #numbers = new Map<number, string>();
  #numberOf = new Map<string, number>();
  /** Which frame issued each frame ref (`f2e5`), at its latest snapshot: frames are renumbered at each full snapshot, so a
   * ref's number alone could name another frame later (the stale-ref refusal then). The newest 10,000. */
  readonly #issued = new Map<string, string>();
  /** The next frame ref number for the page (refs in frames are numbered uniquely across them). */
  #nextFrameRef = 1;
  #snapshotTail: Promise<unknown> = Promise.resolve();
  /** The Frame object of each frame id, made on first ask. */
  readonly #frameObjects = new Map<string, Frame>();
  #requestSequence = 0;
  #networkChangedAt = performance.now();
  /** A redirect keeps its request ID. The sequence lets an action track requests started after it began. */
  readonly #open = new Map<string, {session: string; sequence: number; frameId?: string; loaderId?: string}>();
  #navigations = 0;
  #loaderId: string | undefined;
  /** The next quiet sample reads the visible text's length again: the document or its address changed since the last. */
  #measureNext = false;
  /** The main frame's documents committed lately, by loader id: a navigation whose document a script replaced at once has
   * still committed (goto, TOOL-10). */
  readonly #committed = new Set<string>();
  /** The HTTP status each of the main frame's recent documents was served with, by loader id (its final response, after
   * any redirects); none for a document no response made (Chromium's own error page, `about:blank`). The main frame's
   * alone: a page's many frames never push its own out. */
  readonly #statuses = new Map<string, number>();
  #stop: (() => void) | undefined;
  #reference: unknown;
  readonly #files: WorldFiles | undefined;
  /** Who waits for the page's next download or file chooser. */
  readonly #waiters = new Set<{name: string; take(params: Record<string, unknown>, session: string): void}>();
  readonly #tab: BoundCdp;
  readonly #close: PageOptions['close'];
  readonly #videoFor: PageOptions['video'];
  readonly #clock: StepClock | undefined;
  #video: Video | undefined;
  readonly #report: PageOptions['dialog'];
  /** The dialog the page shows now, from its opening until it closes; and the one Aux is answering. */
  #dialog: Dialog | undefined;
  #answering: Dialog | undefined;
  /** How many dialogs have opened: an action one of them interrupted is done (`settled`). */
  #dialogsOpened = 0;
  /** How many of the agent's actions on the page are in flight, each until its page has settled after it: a dialog that opens
   * meanwhile is the agent's doing. */
  #acting = 0;
  /** Aborted when a dialog opens and stays: what it holds is let go, never cancelled (a cancel closes the chat's task). */
  #dialogShown = new AbortController();
  /** Event-driven lifecycle wakeups so waits (`#untilReady`, `#arrival`, `#waitUntil`, request idle) wake in 0 ms on CDP events. */
  readonly #lifecycleWaiters = new Set<() => void>();
  /** Per-page console event subscribers (wired to `createCdpConsole` so `page.console` never patches main-world `console.*`). */
  readonly #consoleListeners = new Set<(event: {method: string; params: unknown; sessionId?: string}) => void>();
  #consoleActorStop: (() => void) | undefined;
  /** Last dispatched pointer position on this page, for coherent `pointermove` approaches. */
  #lastPointer: {x: number; y: number} | undefined;
  /** Natural input mode passed to `createWorld`: `false` disables micro-offset/press-hold for exact coordinate tests; `true` means `natural-input.ts` already paces press-hold. */
  readonly #naturalInput: boolean | undefined;

  constructor(tab: BoundCdp, targetId: string, {owned, popup = false, url = '', title = '', reference, files, close, video, stepClock, dialog, resumed, navigated, onTargetClosed, onCursor, naturalInput, actorConsole}: PageOptions) {
    this.#tab = tab;
    this.targetId = targetId;
    this.openedHere = owned;
    this.#owned = owned;
    this.#popup = popup;
    this.#url = url;
    this.#title = title;
    this.#reference = reference;
    this.#naturalInput = naturalInput;
    reboundPages.set(this, (url, reference) => {
      if (url) this.#url = url;
      if (reference !== undefined) this.#reference = reference;
    });
    this.#files = files;
    this.#close = close;
    this.#videoFor = video;
    this.#clock = stepClock;
    this.#report = dialog;
    this.#resumed = resumed;
    this.#navigated = navigated;
    this.#onTargetClosed = onTargetClosed;
    this.#onCursor = onCursor;
    this.keyboard = new Keyboard(this);
    this.mouse = new Mouse(this);
    // Console capture uses browser-side `AuxActor.watchConsole` over browser-level `BrowserCdp` (or opt-in CDP
    // `Runtime.enable` fallback) and never monkey-patches main-world `window.console` or installs `Symbol.for('aux.console')`.
    const consolePage = {
      targetId: this.targetId,
      url: () => this.#url,
      ensureAttached: () => this.ensureAttached(),
      hasSession: (sessionId: string) => this.#frames.hasSession(sessionId),
      send: (method: string, params?: Record<string, unknown>) => this.send(method, params),
      ...(actorConsole ? {sendActor: (method: string, params?: Record<string, unknown>) => actorConsole.send(method, params)} : {}),
      subscribe: (listener: (event: {method: string; params: unknown; sessionId?: string}) => void) => {
        this.#consoleListeners.add(listener);
        if (actorConsole && !this.#consoleActorStop) {
          this.#consoleActorStop = actorConsole.onEvent(event => {
            if (event.method !== 'AuxActor.consoleMessage') return;
            const target = (event.params as {targetId?: unknown} | null | undefined)?.targetId;
            if (target !== undefined && target !== this.targetId) return;
            for (const fn of [...this.#consoleListeners]) fn(event);
          });
        }
        return () => {
          this.#consoleListeners.delete(listener);
          if (!this.#consoleListeners.size) {
            this.#consoleActorStop?.();
            this.#consoleActorStop = undefined;
          }
        };
      },
    };
    Object.defineProperties(consolePage, {
      sessionId: {get: () => this.#session, enumerable: true},
      closed: {get: () => this.closed, enumerable: true},
      parked: {get: () => this.#parked, enumerable: true},
    });
    this.console = pageConsole(consolePage);
  }

  /** Internal realistic-pointer settings for `Locator.#pointer` (not listed in `GUEST_API`). */
  get realisticPointer(): 'full' | 'offset-only' | false {
    if (this.#naturalInput === false) return false;
    return this.#naturalInput === true ? 'offset-only' : 'full';
  }
  /** Internal pointer tracker for coherent `pointermove` approaches (not listed in `GUEST_API`). */
  get lastPointer() {
    return this.#lastPointer;
  }
  notePointer(x: number, y: number) {
    this.#lastPointer = {x, y};
  }
  #wakeLifecycle() {
    if (!this.#lifecycleWaiters.size) return;
    for (const wake of [...this.#lifecycleWaiters]) wake();
  }
  #waitLifecycle(maxMs: number, signal?: AbortSignal): Promise<void> {
    if (maxMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#lifecycleWaiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, maxMs);
      timer.unref?.();
      this.#lifecycleWaiters.add(finish);
      signal?.addEventListener('abort', finish, {once: true});
    });
  }

  /** Internal cursor hook for non-CDP actions (in-page click, focus, scroll, history traversal); not listed in GUEST_API. */
  notifyCursor(event: Omit<WorldCursorEvent, 'targetId'>) {
    try { this.#onCursor?.({targetId: this.targetId, ...event}); } catch {}
  }

  /** Attaches the task's debugger to the tab and starts following its frames, navigations and requests, and the frames
   * in other processes, each on the child session the browser attaches for it. */
  async open(): Promise<this> {
    const attached = (await this.#tab.send('Target.attachToTarget', {targetId: this.targetId, flatten: true, ...this.#reference ? {reference: this.#reference} : {}})) as {sessionId: string; reference?: unknown; agentTab?: boolean};
    this.#session = attached.sessionId;
    this.#generation++;
    if (attached.agentTab === true) this.#owned = true;
    // The person's active or named tab comes back with the reference the browser captured for it: adopt it on attach/rebind.
    if (attached.reference !== undefined) this.#reference = attached.reference;
    this.#frames.reset(this.#session);
    this.#stop = this.#tab.onEvent(event => this.#onEvent(event));
    try {
      // A tab showing a dialog answers none of these, and tells of no dialog: it is let go after a short wait, never cancelled.
      await this.#waited(ATTACH_ANSWER_MS, 'Attaching the tab (it may be showing a dialog)', async options => {
        let movedAttempts = 0;
        // A print view can call window.print() before Page.getFrameTree answers.
        // Only a popup adopted from a live opener gets native auto-print handling.
        const enable = this.#popup ? {__auxAgentPopup: true} : {};
        const [,, frameTree] = await Promise.all([
          this.send('Page.enable', enable, options).catch(() => undefined),
          this.send('Network.enable', NETWORK_ENABLE_PARAMS, options).catch(() => undefined),
          (async () => {
            for (;;) {
              try {
                return (await this.send('Page.getFrameTree', {}, options) as {frameTree: Parameters<FrameTree['load']>[1]}).frameTree;
              } catch (error) {
                if (!(error instanceof PageMoved) || movedAttempts >= 5) throw error;
                movedAttempts++;
                if (error.url) this.#url = error.url;
                await delay(150, undefined, {signal: options.release}).catch(cause => {
                  throw options.release?.aborted ? options.release.reason : cause;
                });
              }
            }
          })(),
        ]);
        if (movedAttempts > 0) {
          await Promise.all([
            this.send('Page.enable', enable, options).catch(() => undefined),
            this.send('Network.enable', NETWORK_ENABLE_PARAMS, options).catch(() => undefined),
          ]);
        }
        this.#frames.load(this.#session, frameTree);
        if (frameTree.frame.url) this.#url = frameTree.frame.url + (frameTree.frame.urlFragment ?? '');
      });
    } catch (error) {
      // Not opened, so not the world's to let go later: the tab is let go now, for this chat's retry or another chat (TOOL-104).
      this.stopFollowing();
      await this.detachDebugger().catch(() => undefined);
      throw error;
    }
    await this.send('Target.setAutoAttach', AUTO_ATTACH).catch(() => undefined);
    return this;
  }
  /** Whether this borrowed user tab's debugger is currently parked (detached between turns for BFCache hygiene). */
  get parked() {
    return this.#parked;
  }
  /** Detaches the debugger from an idle borrowed user tab between turns so BFCache stays eligible; the next use reattaches seamlessly. */
  async park(): Promise<boolean> {
    if (this.owned || this.closed || this.#parked || this.#resuming || this.#lettingGo || this.#acting > 0 || this.#dialog?.held) return false;
    if (this.#choosers > 0 || this.#waiters.size > 0 || this.#video?.isActive() || isConsoleActive(this.console)) return false;
    this.#parked = true;
    this.#stop?.();
    this.#stop = undefined;
    this.#open.clear();
    const session = this.#session;
    this.#session = '';
    if (session) await this.#tab.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
    return true;
  }
  /** Ensures a parked or reattaching page has an active debugger session before inspecting frames or starting a capture. */
  async ensureAttached(): Promise<void> {
    if (!this.#parked && !(this.#resuming && reattaching.getStore() !== this)) return;
    if (await this.resume()) return;
    throw new Error(this.targetClosed ? 'The tab is closed.' : this.resumeError ? `${DEBUGGER_LOST}: ${this.resumeError}` : 'The tab is closed.');
  }
  /** Chromium lets a tab's debugger go on some navigations while the tab stays (a document its checks refuse for a moment,
   * a frame another extension put in the page): the page attaches again to the same tab, puts its request holds back on the
   * new session (`resumed`), and goes on from the document the tab shows. False when it may not: the tab closed, the person
   * detached the debugger, the chat let the tab go, or the browser refused the attach (`resumeError` says why). */
  resume(): Promise<boolean> {
    if (this.#resuming) return this.#resuming;
    if (!this.closed && !this.#parked) return Promise.resolve(true);
    if ((!this.#parked && !this.#targetSurvivedDetach) || this.targetClosed || this.debuggerCanceledByUser) return Promise.resolve(false);
    const wasParked = this.#parked, beforeUrl = this.#url;
    this.#resumingFrom = this.#session;
    return this.#resuming ??= (async () => {
      this.#stop?.();
      this.#stop = undefined;
      this.closed = false;
      this.#parked = false;
      this.#debuggerGone = Promise.withResolvers();
      try {
        await reattaching.run(this, async () => {
          await this.open();
          await this.#resumed?.(this);
        });
      } catch (error) {
        this.resumeError = error instanceof Error ? error.message : String(error);
        this.stopFollowing();
        await this.detachDebugger().catch(() => undefined);
        this.closed = true;
        this.#parked = false;
        this.#targetSurvivedDetach = false;
        if (wasParked && isMissingTabError(error)) this.markTargetClosed();
        return false;
      } finally {
        this.#resuming = undefined;
        this.#resumingFrom = undefined;
      }
      // The document the tab shows now is the page's: its loader, as a navigation to it would have recorded it.
      const main = this.#frames.get(this.#frames.mainId);
      if (main?.loaderId) {
        this.#loaderId = main.loaderId;
        this.#committed.add(main.loaderId);
      }
      if (wasParked && this.#url && this.#url !== beforeUrl) {
        this.#navigations++;
        this.#numbers = new Map();
        this.#numberOf = new Map();
        this.#issued.clear();
      }
      this.#targetSurvivedDetach = false;
      this.resumeError = undefined;
      return true;
    })();
  }
  #onEvent(event: {method: string; params: unknown; sessionId?: string}) {
    const session = event.sessionId;
    if (!session || !this.#frames.hasSession(session)) return;
    if (this.#consoleListeners.size && (event.method === 'Runtime.consoleAPICalled' || event.method === 'Runtime.exceptionThrown' || event.method === 'Log.entryAdded')) {
      for (const fn of [...this.#consoleListeners]) fn(event);
    }
    const params = (event.params ?? {}) as Record<string, unknown>, root = session === this.#session;
    if (event.method === 'Target.attachedToTarget') {
      const info = params.targetInfo as {targetId?: string; type?: string; url?: string} | undefined;
      if (info?.type === 'iframe' && info.targetId && typeof params.sessionId === 'string') this.#attachChild(session, params.sessionId, info.targetId, info.url ?? '');
      return;
    }
    if (event.method === 'Target.detachedFromTarget') {
      // The page's own session, or one of its frames' (announced on the parent's session with the child's id).
      if (root && (params.sessionId === undefined || params.sessionId === this.#session)) {
        this.closed = true;
        const targetClosedNow = params.targetClosed === true;
        if (targetClosedNow) this.targetClosed = true;
        this.debuggerCanceledByUser ||= params.canceledByUser === true;
        this.#targetSurvivedDetach = params.targetId === this.targetId && params.targetStillPresent === true && !this.debuggerCanceledByUser && !this.#lettingGo && !targetClosedNow;
        // The requests the page and its frames had in flight went with the session (its frames' sessions end with it): none will
        // be told finished, so a wait for the network to go quiet doesn't wait on them.
        this.#open.clear();
        this.#networkChangedAt = performance.now();
        this.#debuggerGone.resolve();
        this.#wakeLifecycle();
        // When the target itself closed, immediately prune it from world/session state rather than leaving a zombie Page.
        if (targetClosedNow) this.markTargetClosed();
        // The tab is still there: the debugger comes back to it at once, so the agent's next call finds the page as it is.
        else if (this.#targetSurvivedDetach) void this.resume();
      }
      else if (typeof params.sessionId === 'string') {
        this.#frames.detachChild(params.sessionId);
        for (const [id, request] of this.#open) if (request.session === params.sessionId) this.#open.delete(id);
        this.#networkChangedAt = performance.now();
        this.#wakeLifecycle();
      }
      return;
    }
    if (event.method === 'Page.frameNavigated') {
      const frame = params.frame as {id: string; parentId?: string; url: string; urlFragment?: string; loaderId: string};
      this.#networkChangedAt = performance.now();
      for (const [id, request] of this.#open) {
        if (request.frameId === frame.id && request.loaderId && request.loaderId !== frame.loaderId) this.#open.delete(id);
      }
      if (root && !frame.parentId) {
        this.#frames.mainId = frame.id;
        this.#url = frame.url + (frame.urlFragment ?? '');
        if (this.#url && this.#url !== 'about:blank') this.pendingUrl = undefined;
        this.#loaderId = frame.loaderId;
        this.#measureNext = true;
        this.#committed.add(frame.loaderId);
        if (this.#committed.size > 20) this.#committed.delete(this.#committed.values().next().value!);
        this.#navigations++;
        this.#numbers = new Map();
        this.#numberOf = new Map();
        this.#issued.clear();
        this.#navigated?.(this);
        this.#wakeLifecycle();
      }
    }
    if (this.#frames.event(session, event.method, params)) return;
    if (event.method === 'Page.navigatedWithinDocument' && root && params.frameId === this.#frames.mainId) {
      this.#url = String(params.url);
      if (this.#url && this.#url !== 'about:blank') this.pendingUrl = undefined;
      this.#networkChangedAt = performance.now();
      this.#measureNext = true;
      this.#navigations++;
      this.#navigated?.(this);
      this.#wakeLifecycle();
    } else if (event.method === 'Page.domContentEventFired' || event.method === 'Page.loadEventFired') {
      this.#wakeLifecycle();
    } else if (event.method === 'Network.requestWillBeSent') {
      const id = `${session}:${String(params.requestId)}`;
      if (!this.#open.has(id)) this.#open.set(id, {
        session, sequence: ++this.#requestSequence,
        ...typeof params.frameId === 'string' ? {frameId: params.frameId} : {},
        ...typeof params.loaderId === 'string' ? {loaderId: params.loaderId} : {},
      });
      this.#networkChangedAt = performance.now();
    } else if (event.method === 'Network.responseReceived' && root && params.type === 'Document' && params.frameId === this.#frames.mainId &&
      typeof params.loaderId === 'string') {
      // Before its document commits: looked up by the main frame's loader once it has.
      this.#statuses.set(params.loaderId, Number((params.response as {status?: number} | undefined)?.status) || 0);
      if (this.#statuses.size > 20) this.#statuses.delete(this.#statuses.keys().next().value!);
    } else if (event.method === 'Network.loadingFinished' || event.method === 'Network.loadingFailed') {
      if (this.#open.delete(`${session}:${String(params.requestId)}`)) {
        this.#networkChangedAt = performance.now();
        this.#wakeLifecycle();
      }
    }
    // A download or a file chooser in any of the page's frames, on its own session.
    else if (event.method === 'Page.downloadWillBegin') this.#emit('download', params, session);
    else if (event.method === 'Page.fileChooserOpened') this.#emit('filechooser', params, session);
    else if (event.method === 'Page.javascriptDialogOpening') {
      this.#dialogOpened(params, session);
      this.#wakeLifecycle();
    } else if (event.method === 'Page.javascriptDialogClosed' && this.#dialog?.session === session) {
      this.#dialogClosed(this.#dialog);
      this.#wakeLifecycle();
    }
  }
  #dialogOpened(params: Record<string, unknown>, session: string) {
    const type = String(params.type ?? ''), agents = this.#acting > 0;
    const dialog: Dialog = {type, message: String(params.message ?? ''), defaultPrompt: String(params.defaultPrompt ?? ''), session, url: String(params.url ?? this.#url),
      person: type === 'beforeunload' ? !agents : !this.owned && !agents};
    this.#dialog = dialog;
    this.#dialogsOpened++;
    const end = dialog.person ? undefined : type === 'alert' || (type === 'beforeunload' && this.owned) ? 'accepted' : type === 'beforeunload' ? 'kept' : undefined;
    if (!end) return this.#hold(dialog);
    void this.#answer(dialog, {accept: end === 'accepted'}, end, auxScript).catch(() => this.#dialog === dialog && this.#hold(dialog));
  }
  #hold(dialog: Dialog) {
    dialog.held = true;
    this.#report?.(dialogReport(dialog, dialog.person ? 'person' : 'open'));
    const shown = this.#dialogShown;
    this.#dialogShown = new AbortController();
    shown.abort(new DialogShowing(dialog));
  }
  /** The browser closed it: whoever answered it, the page holds nothing more. One Aux was answering is told of by that answer. */
  #dialogClosed(dialog: Dialog) {
    this.#dialog = undefined;
    if (dialog !== this.#answering) this.#report?.(dialogReport(dialog, 'answered'));
  }
  /** Answers the dialog; one the page no longer shows was answered by someone else, which is as good. */
  async #answer(dialog: Dialog, answer: {accept: boolean; promptText?: string}, end: keyof typeof DIALOG_LINES, mark: <P extends object>(params: P) => P) {
    this.#answering = dialog;
    try {
      await this.#tab.send('Page.handleJavaScriptDialog', mark({...answer}), dialog.session);
    } catch (error) {
      if (!/No dialog is showing/i.test((error as Error)?.message ?? '')) throw error;
      end = 'answered';
    } finally {
      if (this.#answering === dialog) this.#answering = undefined;
    }
    if (this.#dialog === dialog) this.#dialog = undefined;
    this.#report?.(dialogReport(dialog, end));
  }
  /** `page.handleDialog({accept, promptText?})`: the agent's answer to the confirm or prompt the page shows. Accepting is the
   * agent's input to the page: refused in a Read only chat, and its own Ask first check, on the dialog's text. */
  async handleDialog({accept, promptText}: {accept?: unknown; promptText?: unknown} = {}) {
    const dialog = this.#dialog;
    if (!dialog?.held) throw new Error(NO_DIALOG);
    if (dialog.person) throw new DialogShowing(dialog);
    if (typeof accept !== 'boolean') throw new Error('handleDialog takes {accept: true} or {accept: false}, and a promptText for a prompt.');
    await this.#answer(dialog, {accept, ...promptText === undefined ? {} : {promptText: String(promptText)}}, accept ? 'accepted' : 'dismissed',
      params => pageAct(params, {kind: 'dialog', message: dialog.message}));
    return null;
  }
  /** A REPL step ended: the agent's dialog is dismissed if a step's result had named it before this step began, so the agent
   * had a whole step to answer it; otherwise this step's result names it. */
  async stepEnded() {
    const dialog = this.#dialog;
    if (!dialog?.held || dialog.person) return;
    if (dialog.told) await this.dismissDialog();
    else dialog.told = true;
  }
  /** The turn ended, the REPL closed or the page is let go with the agent's dialog unanswered: it is dismissed. The person's
   * dialog is left to them. A page that no longer answers holds nothing either. */
  async dismissDialog() {
    const dialog = this.#dialog;
    if (!dialog?.held || dialog.person) return;
    await this.#answer(dialog, {accept: false}, 'unanswered', auxScript).finally(() => {
      if (this.#dialog === dialog) this.#dialog = undefined;
    });
  }
  /** One of the agent's actions on the page: a dialog that opens while it is in flight is the agent's doing. */
  async acting<T>(work: () => Promise<T>): Promise<T> {
    this.#acting++;
    try {
      return await work();
    } finally {
      this.#acting--;
    }
  }
  /** A frame in another process: its session set up as the page's own is (its pages and requests followed, its frames
   * learnt, the frames in further processes attached in turn). */
  #attachChild(parentSession: string, session: string, frameId: string, url: string) {
    this.#frames.attachChild(parentSession, session, frameId, url, async () => {
      const [,, {frameTree}] = await Promise.all([
        this.#to(session, 'Page.enable').catch(() => undefined),
        this.#to(session, 'Network.enable', NETWORK_ENABLE_PARAMS).catch(() => undefined),
        this.#to(session, 'Page.getFrameTree') as Promise<{frameTree: Parameters<FrameTree['load']>[1]}>,
      ]);
      this.#frames.load(session, frameTree);
      await Promise.all([
        this.#to(session, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => undefined),
        ...(this.#choosers ? [this.#intercept(session, true).catch(() => undefined)] : []),
      ]);
    });
  }
  #to(session: string, method: string, params: Record<string, unknown> = {}, options?: DispatchOptions, retryable = IDEMPOTENT_CDP.has(method), retries = 0): Promise<unknown> {
    if (this.closed || this.#parked || (this.#resuming && reattaching.getStore() !== this)) {
      // A debugger the browser let go of (or parked between turns) comes back to the same tab first, its site limits on it;
      // the page's own calls then go on the new session. A frame's session went with the old one.
      const root = this.#parked || session === this.#session || (this.#resumingFrom !== undefined && session === this.#resumingFrom);
      return this.resume().then(back => {
        if (!back) throw new Error(this.targetClosed ? 'The tab is closed.' : this.resumeError ? `${DEBUGGER_LOST}: ${this.resumeError}` : 'The tab is closed.');
        if (!root) throw new SelectorError(frameStale(session));
        return this.#to(this.#session, method, params, options, retryable, retries);
      });
    }
    // A page that shows a dialog answers nothing until it is answered: refused at once, and one sent before is let go.
    if (this.#dialog?.held) return Promise.reject(new DialogShowing(this.#dialog));
    const shown = this.#dialogShown.signal;
    const root = session === this.#session;
    return this.#tab.send(method, params, session, {...options, release: options?.release ? AbortSignal.any([options.release, shown]) : shown})
      .catch(async (error: unknown) => {
        if (shown.aborted) throw shown.reason;
        const mapped = pageMovedOf(error);
        const code = (mapped as {code?: unknown} | null)?.code;
        const message = mapped instanceof Error ? mapped.message : String(mapped);
        const detached = root && reattaching.getStore() !== this && method !== 'Page.navigate'
          && !(mapped instanceof PageMoved) && !(mapped instanceof Refusal)
          && code !== EXTENSION_CONNECTION_LOST && code !== NAVIGATION_REPLY_LOST
          && (this.closed || this.#resuming !== undefined || DETACHED_ERROR.test(message));
        if (!detached) throw mapped;
        // Wait briefly for Target.detachedFromTarget (with targetStillPresent / targetClosed / canceledByUser) to arrive.
        if (!this.closed && !this.#resuming) {
          await Promise.race([this.#debuggerGone.promise, delay(DETACH_PROOF_MS, undefined, {ref: false})]).catch(() => undefined);
        }
        if (this.targetClosed) throw new Error('The tab closed while the command was running.');
        if (this.debuggerCanceledByUser) throw new Error('The person stopped Aux\'s debugger on this tab.');
        if (this.#targetSurvivedDetach || this.#resuming !== undefined) {
          const back = await this.resume();
          if (back) {
            if (retryable && retries < 2) {
              // An isolated-world contextId belonged to the previous session; let #inFrameRaw recreate the world and retry.
              if ('contextId' in params && params.contextId !== undefined) throw new SessionReattached();
              return this.#to(this.#session, method, params, options, retryable, retries + 1);
            }
            const title = await this.title().catch(() => this.#title);
            throw new Error(`The browser detached the debugger while ${method} ran, so the action may have taken effect. Aux reattached to the tab (${title ? `${title} — ` : ''}${this.#url}); take a fresh snapshot to verify the page state before retrying.`);
          }
          throw new Error(this.resumeError ? `${DEBUGGER_LOST}: ${this.resumeError}` : 'The tab is closed.');
        }
        throw mapped;
      });
  }
  /** A page script the running step waits on may take as long as the step has left: the bridge's limit follows the step's
   * deadline, and when the step ends the script is no longer waited for, never cancelled (a cancel closes the chat's whole
   * browser task). Outside a step, the bridge's own limit. */
  #stepped(): DispatchOptions | undefined {
    const clock = this.#clock?.();
    return clock && Number.isFinite(clock.remainingMs) ? dispatchWithin(clock.remainingMs, clock.ended) : undefined;
  }
  /** A command its caller waits `ms` for: past that it fails with "<what> timed out after <ms> ms.", and is released (no
   * longer waited for), not cancelled. */
  async #waited<T>(ms: number, what: string, work: (options: DispatchOptions) => Promise<T>): Promise<T> {
    const release = new AbortController(), timer = setTimeout(() => release.abort(new Error(`${what} timed out after ${ms} ms.`)), ms);
    try {
      return await work(dispatchWithin(ms, release.signal));
    } finally {
      clearTimeout(timer);
    }
  }
  /** The main frame's id, and the frames (frames.ts). */
  get frameManager() {
    return {mainFrameId: this.#frames.mainId};
  }

  /** Host-only frame routes. A captured route stops working, before sending, when Chromium detaches the frame or swaps its
   * process; a WebMCP call then finds the frame's current route itself. */
  [webMcpFrames]() {
    return this.#frames.all().flatMap(frame => {
      const {id, url, urlFragment, loaderId, session} = frame;
      if (!session) return [];
      const send = (method: string, params?: Record<string, unknown>) => {
        if (this.#frames.get(id)?.session !== session) throw new Error('This WebMCP frame route ended when the frame moved to another document.');
        return this.#to(session, method, params);
      };
      return [{id, url, urlFragment, loaderId, session, send}];
    });
  }
  /** Host-only: whether `sessionId` is this page's root session or one of its attached child-frame sessions. */
  hasSession(sessionId: string | undefined) {
    return this.#frames.hasSession(sessionId);
  }
  /** Host-only: send a CDP command on a specific session owned by this page (root or child iframe). */
  sendInSession(sessionId: string, method: string, params: Record<string, unknown> = {}, options?: DispatchOptions) {
    return this.#to(sessionId, method, params, options);
  }
  /** The tab's DevTools session, for what holds its requests (site limits and Ask first share one Fetch owner). */
  get sessionId() {
    return this.#session;
  }
  send(method: string, params: Record<string, unknown> = {}, options?: DispatchOptions) {
    return this.#to(this.#session, method, params, options);
  }
  describe() {
    return `[Page ${this.#url || 'about:blank'}]`;
  }
  url() {
    return this.#url;
  }
  /** A reload replaces the document even when the address is unchanged. */
  get documentId() {
    return this.#loaderId;
  }
  /** A new message can name a retained tab after a native navigation whose events this debugger missed. */
  async refreshDocument(signal: AbortSignal) {
    signal.throwIfAborted();
    const revision = this.#navigations, previousUrl = this.#url;
    const {frameTree} = await this.send('Page.getFrameTree', {}, {...this.#stepped(), release: signal}) as {frameTree: Parameters<FrameTree['load']>[1]};
    signal.throwIfAborted();
    if (this.closed) throw new Error('The tab is closed.');
    const {frame} = frameTree;
    if (!frame.url || revision !== this.#navigations) return;
    const url = frame.url + (frame.urlFragment ?? '');
    // A rebind while the read was in flight may already name a newer document.
    if (this.#url !== previousUrl && this.#url !== url) return;
    const sessionId = this.#session, known = this.#frames.get(this.#frames.mainId);
    if (known?.id !== frame.id || known.loaderId !== frame.loaderId) {
      this.#onEvent({method: 'Page.frameNavigated', params: {frame}, sessionId});
      this.#frames.load(sessionId, frameTree);
    } else if (this.#url !== url || known.url + (known.urlFragment ?? '') !== url) {
      this.#onEvent({method: 'Page.navigatedWithinDocument', params: {frameId: frame.id, url}, sessionId});
    }
  }
  async title() {
    return this.#title = String(await this.read('document.title') ?? this.#title);
  }

  /** Runs `fn(arg)` in the page's own world; its value comes back as JSON. */
  async evaluate(fn: Source, arg?: unknown): Promise<unknown> {
    return this.acting(() => this.#evaluate(agentCall({expression: `(${sourceOf(fn)})(${arg === undefined ? '' : JSON.stringify(arg)})`})));
  }
  /** One of Aux's own reads of the page's own world (its title, its size, a step back in its history). */
  read(expression: string): Promise<unknown> {
    return this.#evaluate(auxScript({expression}), true);
  }
  /** Runs `fn(arg)` in a frame's own world (browse.mjs `readPage` reads the main frame this way; `frame.evaluate`). Another
   * frame's own world is reached through its document: resolved with no context, DevTools gives the node in the frame's
   * own world, and the function is called on it there (no `Runtime.enable`, which pages can notice). */
  async evaluateInFrame(frameId: string, fn: Source, arg?: unknown): Promise<unknown> {
    if (frameId === this.#frames.mainId) return this.evaluate(fn, arg);
    const {session} = await this.#frameReady(frameId), held = await this.#objectIn(frameId, '() => document', {});
    if (!held) throw new Error(frameGone(frameId));
    try {
      const {node} = await this.#describe(session, held);
      const {object} = await this.#to(session, 'DOM.resolveNode', {backendNodeId: node.backendNodeId}) as {object: {objectId: string}};
      try {
        return await this.acting(() => this.#call(session, object.objectId, `function () { return (${sourceOf(fn)})(${arg === undefined ? '' : JSON.stringify(arg)}); }`, [], agentCall));
      } finally {
        await this.#to(session, 'Runtime.releaseObject', {objectId: object.objectId}).catch(() => undefined);
      }
    } finally {
      await this.#to(session, 'Runtime.releaseObject', {objectId: held}).catch(() => undefined);
    }
  }
  /** Script in the page's own world, sent as the very object it was marked on: with no mark it is the agent's, as it is. */
  async #evaluate(script: {expression: string}, retryable = false): Promise<unknown> {
    const reply = await this.#to(this.#session, 'Runtime.evaluate', Object.assign(script, {returnByValue: true, awaitPromise: true}), this.#stepped(), retryable) as EvaluateReply;
    if (reply.exceptionDetails) throw new Error(failure(reply));
    return reply.result?.value;
  }
  /** A function called on an object of the page: Aux's own, unless marked as the agent's call. */
  async #call(session: string, objectId: string, functionDeclaration: string, args: unknown[] = [], mark: <P extends object>(params: P) => P = auxScript): Promise<unknown> {
    const reply = await this.#to(session, 'Runtime.callFunctionOn', mark({objectId, functionDeclaration, returnByValue: true, awaitPromise: true, ...args.length ? {arguments: args.map(value => ({value}))} : {}}), this.#stepped()) as EvaluateReply;
    if (reply.exceptionDetails) throw new Error(failure(reply));
    return reply.result?.value;
  }
  /** DevTools' description of a node (its backend id; for a frame's owner, the frame it shows). */
  async #describe(session: string, objectId: string) {
    const ask = () => this.#to(session, 'DOM.describeNode', {objectId}) as Promise<{node: {backendNodeId: number; nodeName?: string; frameId?: string}}>;
    try {
      return await ask();
    } catch (error) {
      if (!/DOM agent|not enabled/i.test(String((error as Error).message))) throw error;
      await this.#to(session, 'DOM.enable');
      return ask();
    }
  }
  /** A frame whose session is known and set up, or the reason it can't be used. */
  async #frameReady(frameId: string): Promise<FrameRecord & {session: string}> {
    await this.ensureAttached();
    const id = frameId === MAIN ? this.#frames.mainId : frameId, frame = this.#frames.get(id);
    if (!frame || frame.detached) throw new SelectorError(frameGone(id));
    const before = frame.session;
    await this.#frames.settled(frame);
    if (!frame.session || frame.detached) throw new SelectorError(frameStale(before ?? frame.session ?? id));
    return frame as FrameRecord & {session: string};
  }
  /** One page-script call in a frame's isolated world, made (and the script installed) on first use. `byValue: false`
   * answers the object's id in that world instead. `act`: the call acts for the agent, and is sent as that act. */
  async #inFrameRaw(frameId: string, fn: ((...args: never[]) => unknown) | string, arg: unknown, byValue: boolean, act?: PageAct): Promise<EvaluateReply['result']> {
    let reinstalled = false;
    const isMain = frameId === MAIN || frameId === this.#frames.mainId;
    for (let attempt = 0; ; attempt++) {
      const targetId = isMain ? this.#frames.mainId : frameId;
      const frame = await this.#frameReady(targetId);
      try {
        let world = frame.world;
        const newWorld = world === undefined;
        if (world === undefined) {
          const made = await this.#to(frame.session, 'Page.createIsolatedWorld', {frameId: targetId, worldName: WORLD}) as {executionContextId: number};
          world = frame.world = made.executionContextId;
          if (act) await this.#install(frame.session, world);
        }
        // A new read installs and runs in one round trip. Keep the install separate from an input dispatch.
        const script = newWorld && !act ? `(globalThis.__auxPage ??= ${PAGE_SCRIPT_SOURCE})`
          : `(globalThis.__auxPage ?? (() => { throw new Error(${JSON.stringify(SCRIPT_MISSING)}); })())`;
        const call = {expression: `(${String(fn)})(${script}, ${JSON.stringify(arg)})`,
          contextId: world, returnByValue: byValue, awaitPromise: true};
        const reply = await this.#to(frame.session, 'Runtime.evaluate', act ? pageAct(call, act) : call, this.#stepped(), !act) as EvaluateReply;
        if (reply.exceptionDetails && !reinstalled && failure(reply).includes(SCRIPT_MISSING)) {
          reinstalled = true;
          await this.#install(frame.session, world);
          attempt--;
          continue;
        }
        if (reply.exceptionDetails) throw new Error(failure(reply));
        return reply.result;
      } catch (error) {
        const moved = error instanceof PageMoved;
        // A press, a submit or a key that reached its document before a navigation replaced it ran there, and moving the
        // page is what a press on a link or a submit does: it is done, and the settle routine around it follows the move.
        // One the move came before never ran: the agent is told so (PageMoved), and nothing is pressed on a page it has
        // not seen.
        if (act && moved && error.dispatched && NAVIGATING_ACTS.has(act.kind)) return undefined;
        if (!act && error instanceof SessionReattached && attempt < 3) {
          frame.world = undefined;
          continue;
        }
        if (attempt >= 3 || error instanceof Refusal || (moved ? !!act : !/context|destroyed|Cannot find|No frame|No node with given id|Inspected target navigated/i.test(String((error as Error).message)))) throw error;
        frame.world = undefined;
        await sleep(300);
      }
    }
  }
  /** The page script, once, into a world of Aux's own. */
  async #install(session: string, contextId: number) {
    const reply = await this.#to(session, 'Runtime.evaluate', {expression: `void (globalThis.__auxPage ??= ${PAGE_SCRIPT_SOURCE})`, contextId, returnByValue: true}) as EvaluateReply;
    if (reply.exceptionDetails) throw new Error(failure(reply));
  }
  /** Runs one of the page-script functions above in a frame's isolated world. */
  async inFrame<T>(frameId: string, fn: ((...args: never[]) => unknown) | string, arg: unknown = {}, act?: PageAct): Promise<T> {
    return (await this.#inFrameRaw(frameId, fn, arg, true, act))?.value as T;
  }
  /** The agent's function called on what a page-script function finds in a frame (`locator.evaluate`): on the object
   * itself and as the agent's call, so it is never sent under the context id that says Aux's own. Undefined: nothing found. */
  async callFound(frameId: string, find: (...args: never[]) => unknown, arg: unknown, functionDeclaration: string, args: unknown[]): Promise<{value: unknown} | undefined> {
    const {session} = await this.#frameReady(frameId), held = await this.#objectIn(frameId, find, arg);
    if (!held) return undefined;
    try {
      return {value: await this.acting(() => this.#call(session, held, functionDeclaration, args, agentCall))};
    } finally {
      void this.#to(session, 'Runtime.releaseObject', {objectId: held}).catch(() => undefined);
    }
  }
  /** The main frame's (handoff.ts and the step reports use it). */
  async inWorld<T>(fn: ((...args: never[]) => unknown) | string, arg: unknown = {}): Promise<T> {
    await this.ensureAttached();
    return this.inFrame<T>(this.#frames.mainId, fn, arg);
  }
  async #objectIn(frameId: string, fn: ((...args: never[]) => unknown) | string, arg: unknown): Promise<string | undefined> {
    return (await this.#inFrameRaw(frameId, fn, arg, false))?.objectId;
  }

  /** Snapshots share frame ref numbering, so they publish in request order. */
  snapshot(options: SnapshotOptions & {refId?: string} = {}) {
    const result = this.#snapshotTail.then(() => this.#snapshot(options));
    this.#snapshotTail = result.catch(() => undefined);
    return result;
  }
  async #snapshot(options: SnapshotOptions & {refId?: string}) {
    await this.ensureAttached();
    const {refId, ...rest} = options, ref = refId ?? rest.ref;
    let selectorSteps: FindSelector[] | undefined;
    if (typeof rest.selector === 'string' && rest.selector) {
      try { selectorSteps = parseChain([rest.selector]); } catch {}
    }
    const given = Object.fromEntries(Object.entries({...rest, ...ref ? {ref} : {}, ...selectorSteps ? {selectorSteps} : {}}).filter(([, value]) => value !== undefined)) as SnapshotOptions;
    const number = ref ? this.#frameNumberOf(ref) : 0, frameId = number ? this.#numbers.get(number)! : this.#frames.mainId;
    const traversal: SnapshotTraversal = {
      firstRef: this.#nextFrameRef,
      slots: new Semaphore(FRAME_READ_CONCURRENCY),
      unread: new Set(),
      visited: new Set(),
    };
    if (!ref) {
      this.#numbers = new Map();
      this.#numberOf = new Map();
      for (const frame of this.#frames.all().slice(1)) this.#numberFor(frame.id);
    }
    const inner = Object.fromEntries(Object.entries({interactive: given.interactive, capture: given.capture}).filter(([, value]) => value !== undefined)) as SnapshotOptions;
    const result = await this.#frameSnapshot(frameId, number, given, inner, traversal);
    const title = number === 0 && typeof result.title === 'string'
      ? (this.#title = result.title)
      : await this.title().catch(() => '');
    const unread = traversal.unread.size;
    const note = unread ? `- note: ${JSON.stringify(`${unread} frame${unread === 1 ? '' : 's'} could not be read. Retry the snapshot or inspect frames through page.frames().`)}` : '';
    const tree = [title ? `- title: ${JSON.stringify(title)}` : '', result.tree, note].filter(Boolean).join('\n');
    return {...result, tree};
  }
  async #frameSnapshot(frameId: string, number: number, given: SnapshotOptions, inner: SnapshotOptions, traversal: SnapshotTraversal): Promise<SnapshotResult> {
    if (traversal.visited.has(frameId)) return {tree: '', refs: 0};
    traversal.visited.add(frameId);
    const {slots, firstRef} = traversal;
    const withSlot = async <T>(read: () => Promise<T>) => {
      const slot = await slots.acquire(this.#clock?.()?.ended);
      try { return await read(); }
      finally { slot.release(); }
    };
    const result = await withSlot(() => this.inFrame<SnapshotResult>(frameId,
      (script: {snapshot(options: unknown): unknown}, opts: unknown) => script.snapshot(opts),
      {...given, ...number ? {frame: number, firstRef} : {}}));
    if (number) {
      // Each projection starts above previous snapshots' refs. Within this snapshot every frame has its own prefix.
      this.#nextFrameRef = Math.max(this.#nextFrameRef, result.next ?? 0);
      for (const [, ref] of result.tree.matchAll(/\[ref=(f\d+e\d+)\]/g)) this.#issue(ref!, frameId);
    }
    const lines = result.tree.split('\n');
    const iframes = lines.flatMap((line, index) => {
      const marker = /^(\s*)- iframe\b.*?\[ref=(\w+)\]/.exec(line);
      return marker ? [{index, indent: `${marker[1]}  `, mark: marker[2]!}] : [];
    });
    const owners = await Promise.all(iframes.map(({mark}) => withSlot(() => (
      /^c\d+$/.test(mark) ? this.#ownerBy(frameId, IN_PAGE.captured, {marker: mark}, mark)
        : this.#owner(frameId, parseChain([mark]) as unknown as FindSelector[])
    ).catch(() => undefined))));
    // A new frame may be visible in its parent before its attach event reaches the browser bridge.
    if (owners.some(owner => owner && !this.#frames.get(owner.frameId))) {
      traversal.reloaded ??= this.#reloadFrames();
      await traversal.reloaded;
    }
    const capture = !!given.capture, matched = new Set<string>();
    let {refs} = result;
    const redactions = result.redactions ? {inspected: result.redactions.inspected, byRule: {...result.redactions.byRule}} : undefined;
    const read = async (child: FrameRecord, label: string | undefined) => {
      if (label && capture) return undefined;
      try {
        const inside = await this.#frameSnapshot(child.id, this.#numberFor(child.id), inner, inner, traversal);
        refs += inside.refs;
        if (redactions && inside.redactions) {
          redactions.inspected += inside.redactions.inspected;
          for (const [rule, count] of Object.entries(inside.redactions.byRule)) redactions.byRule[rule] = (redactions.byRule[rule] ?? 0) + count;
        }
        return inside.tree;
      } catch {
        // An injected extension iframe (e.g. 1Password inline menu) on a normal web page may refuse script injection or close mid-read;
        // do not pollute the snapshot with an unreadable-frame warning for third-party extension overlays.
        if (!(isExtensionUrl(child.url) && !isExtensionUrl(this.#url))) traversal.unread.add(child.id);
        return undefined;
      }
    };
    const inline = iframes.map(async ({index, indent}, at) => {
      const owner = owners[at], child = owner && this.#frames.get(owner.frameId);
      if (!child || matched.has(child.id)) return;
      matched.add(child.id);
      const line = lines[index]!, label = extensionFrameLabel(child.url, owner.src);
      const named = label ? `${line} [origin="${label}"]` : line;
      const inside = await read(child, label);
      lines[index] = inside ? `${named}${named.endsWith(':') ? '' : ':'}\n${inside.split('\n').map(text => indent + text).join('\n')}` : named;
    });
    // Cross-process frames can attach while the parent is being read. Look up its current children, including those with no line.
    const orphans = given.ref || given.selector ? [] : (await this.#frames.childrenOf(frameId)).filter(child => !matched.has(child.id));
    const separate = orphans.map(async child => {
      const label = extensionFrameLabel(child.url), inside = await read(child, label);
      if (!inside) return '';
      return `- iframe${label ? ` [origin="${label}"]` : ''}:\n${inside.split('\n').map(text => `  ${text}`).join('\n')}`;
    });
    const [, outside] = await Promise.all([Promise.all(inline), Promise.all(separate)]);
    return {...result, tree: [...lines, ...outside].filter(Boolean).join('\n'), refs, ...redactions ? {redactions} : {}};
  }
  /** Every session's frame tree read again concurrently (the page's and each cross-process frame's). */
  async #reloadFrames() {
    const sessions = [this.#session, ...this.#frames.childSessions()];
    const replies = await Promise.all(sessions.map(session =>
      this.#to(session, 'Page.getFrameTree').catch(() => undefined) as Promise<{frameTree?: Parameters<FrameTree['load']>[1]} | undefined>,
    ));
    for (let index = 0; index < sessions.length; index++) {
      const reply = replies[index];
      if (reply?.frameTree) this.#frames.load(sessions[index]!, reply.frameTree);
    }
  }
  #issue(ref: string, frameId: string) {
    this.#issued.delete(ref);
    this.#issued.set(ref, frameId);
    if (this.#issued.size > 10_000) this.#issued.delete(this.#issued.keys().next().value!);
  }
  /** A frame's number in the latest snapshot, given to it now if it has none. */
  #numberFor(frameId: string) {
    let number = this.#numberOf.get(frameId);
    if (number === undefined) {
      number = this.#numbers.size + 1;
      this.#numbers.set(number, frameId);
      this.#numberOf.set(frameId, number);
    }
    return number;
  }
  /** The frame number a ref names (0 for the main frame's); a ref of a frame that is gone says to take a fresh snapshot. */
  #frameNumberOf(ref: string) {
    const number = Number(/^f(\d+)e\d+$/.exec(ref)?.[1] ?? 0), frame = number ? this.#frames.get(this.#numbers.get(number) ?? '') : undefined;
    if (number && (!frame || frame.detached)) throw new RefGoneError(refFrameGone(ref));
    // Issued by another frame than the one its number names now: a ref from before the frames were renumbered.
    const issuer = number ? this.#issued.get(ref) : undefined;
    if (issuer && issuer !== frame!.id) throw new RefGoneError(refStale(ref));
    return number;
  }
  /** The frame an owner element (found by `steps` in `frameId`) shows. */
  async #contentFrame(frameId: string, steps: readonly FindSelector[]): Promise<string> {
    return (await this.#owner(frameId, steps)).frameId;
  }
  /** An owner element (found by `steps` in `frameId`): the frame it shows, and its `src` (one describe call gives both). */
  async #owner(frameId: string, steps: readonly FindSelector[]): Promise<{frameId: string; src: string | undefined}> {
    return this.#ownerBy(frameId, IN_PAGE.one, {steps}, describeSteps(steps));
  }
  /** The owner element a page-script function finds in `frameId`: the frame it shows, and its `src`. */
  async #ownerBy(frameId: string, find: (...args: never[]) => unknown, arg: unknown, label: string): Promise<{frameId: string; src: string | undefined}> {
    const {session} = await this.#frameReady(frameId);
    const held = await this.#objectIn(frameId, find, arg);
    if (!held) throw new SelectorError(`Frame locator "${label}" did not resolve to an iframe`);
    try {
      const {node} = await this.#describe(session, held) as {node: {frameId?: string; attributes?: string[]}};
      if (!node.frameId) throw new Error(`Frame locator "${label}" did not resolve to an iframe`);
      const at = node.attributes?.indexOf('src') ?? -1;
      return {frameId: node.frameId, src: at >= 0 && at % 2 === 0 ? node.attributes![at + 1] : undefined};
    } finally {
      void this.#to(session, 'Runtime.releaseObject', {objectId: held}).catch(() => undefined);
    }
  }
  async frameOffset(frameId: string, {scroll = false}: {scroll?: boolean} = {}) {
    let x = 0, y = 0;
    for (let frame = this.#frames.get(frameId); frame?.parentId; frame = this.#frames.get(frame.parentId)) {
      const box = await this.#ownerBox(frame, scroll);
      x += box.x;
      y += box.y;
    }
    return {x, y};
  }
  /** The content box of a frame's owner in its parent's viewport: the owner the parent's session names for the frame
   * (`DOM.getFrameOwner`, a frame of any depth or in a shadow root alike), the box read in the parent's world. */
  async #ownerBox(frame: FrameRecord, scroll: boolean): Promise<{x: number; y: number}> {
    const parentId = frame.parentId!, parent = await this.#frameReady(parentId);
    if (parent.world === undefined) await this.inFrame(parentId, () => true);
    const owner = async () => (await this.#to(parent.session, 'DOM.getFrameOwner', {frameId: frame.id}).catch(() => {
      throw new SelectorError(frameGone(frame.id));
    }) as {backendNodeId: number}).backendNodeId;
    const resolveOwner = async () => {
      const backendNodeId = await owner();
      return this.#to(parent.session, 'DOM.resolveNode', {backendNodeId, executionContextId: this.#frames.get(parentId)?.world}) as Promise<{object: {objectId: string}}>;
    };
    let object: {objectId: string};
    try {
      ({object} = await resolveOwner());
    } catch (error) {
      if (!/context|destroyed|Cannot find|No node with given id/i.test(String((error as Error).message))) throw error;
      parent.world = undefined;
      await this.inFrame(parentId, () => true);
      ({object} = await resolveOwner());
    }
    try {
      return await this.#call(parent.session, object.objectId, OWNER_BOX, [scroll]) as {x: number; y: number};
    } finally {
      void this.#to(parent.session, 'Runtime.releaseObject', {objectId: object.objectId}).catch(() => undefined);
    }
  }
  async locatorFrame(where: Where | undefined, steps: readonly FindSelector[]): Promise<string> {
    await this.ensureAttached();
    const first = steps[0] as (FindSelector & {frame?: number | null}) | undefined;
    if (first?.kind === 'ref') return first.frame ? this.#numbers.get(this.#frameNumberOf(first.ref))! : this.#frames.mainId;
    if (where && 'frame' in where) return (await this.#frameReady(where.frame)).id;
    if (where) return this.#contentFrame(await this.locatorFrame(where.owner.where, where.owner.steps), where.owner.steps);
    return this.#frames.mainId;
  }
  /** Frames searched by page-level `getByRole(...)`: excludes third-party `chrome-extension://` injected iframes on ordinary
   * web pages so extension overlays (e.g. 1Password inline menus) never hijack site role queries. */
  #roleFrames(): FrameRecord[] {
    const frames = this.#frames.all();
    return isExtensionUrl(this.#url) ? frames : frames.filter((frame, index) => index === 0 || !isExtensionUrl(frame.url));
  }
  /** Where a locator's action goes, with the steps to use there. A page's getByRole looks in every site frame, the main frame
   * first and then breadth first, and its nth counts across them (2.3); anything else stays in its one frame. */
  async locatorTarget(where: Where | undefined, steps: readonly FindSelector[]): Promise<{frameId: string; steps: readonly FindSelector[]}> {
    await this.ensureAttached();
    const frames = where || steps[0]?.kind !== 'role' ? [] : this.#roleFrames();
    if (frames.length <= 1) return {frameId: await this.locatorFrame(where, steps), steps};
    const {nth: wanted = 0, ...last} = steps.at(-1)!, every = [...steps.slice(0, -1), last as FindSelector];
    const counts = await this.#counts(frames, every), total = counts.reduce((sum, count) => sum + count, 0);
    let index = wanted === 'last' ? total - 1 : wanted;
    if (index >= 0) for (const [at, count] of counts.entries()) {
      if (index < count) return {frameId: frames[at]!.id, steps: [...every.slice(0, -1), {...last, nth: index} as FindSelector]};
      index -= count;
    }
    // None: the main frame answers "no element".
    return {frameId: this.#frames.mainId, steps};
  }
  async locatorHints(frameId: string, steps: readonly FindSelector[]) {
    const hints = await this.inFrame<SelectorHint[]>(frameId, IN_PAGE.selectorHints, {steps});
    const number = this.#numberOf.get(frameId);
    // A new snapshot may have renumbered the frames. Only show refs the current page can still route.
    return hints.filter(({ref}) => frameId === this.#frames.mainId ? ref.startsWith('e')
      : number !== undefined && ref.startsWith(`f${number}e`) && this.#issued.get(ref) === frameId);
  }
  /** How many elements a locator matches: a page's getByRole adds up every site frame's. */
  async locatorCount(where: Where | undefined, steps: readonly FindSelector[]): Promise<number> {
    await this.ensureAttached();
    const frames = where || steps[0]?.kind !== 'role' ? [] : this.#roleFrames();
    if (frames.length <= 1) return this.inFrame<number>(await this.locatorFrame(where, steps), IN_PAGE.count, {steps});
    return (await this.#counts(frames, steps)).reduce((sum, count) => sum + count, 0);
  }
  /** Every match's text, in the order `nth` counts them: a page's getByRole reads every site frame's, the main frame first. */
  async locatorTexts(where: Where | undefined, steps: readonly FindSelector[], what: 'innerText' | 'textContent'): Promise<string[]> {
    await this.ensureAttached();
    const frames = where || steps[0]?.kind !== 'role' || steps.at(-1)?.nth !== undefined ? [] : this.#roleFrames();
    if (frames.length <= 1) {
      const target = await this.locatorTarget(where, steps);
      return this.inFrame<string[]>(target.frameId, IN_PAGE.texts, {steps: target.steps, what});
    }
    const parts = await Promise.all(frames.map(frame => this.inFrame<string[]>(frame.id, IN_PAGE.texts, {steps, what}).catch(() => [])));
    return parts.flat();
  }
  async #counts(frames: readonly FrameRecord[], steps: readonly FindSelector[]) {
    return Promise.all(frames.map(frame => this.inFrame<number>(frame.id, IN_PAGE.count, {steps}).catch(() => 0)));
  }
  /** A frame's record (frames.ts), for its Frame object. */
  frameRecord(frameId: string) {
    return this.#frames.get(frameId);
  }
  frameOf(frameId: string) {
    let frame = this.#frameObjects.get(frameId);
    if (!frame) this.#frameObjects.set(frameId, frame = new Frame(this, frameId));
    return frame;
  }
  frames() {
    return this.#frames.all().map(frame => this.frameOf(frame.id));
  }
  mainFrame() {
    if (!this.#frames.get(this.#frames.mainId)) throw new Error('Main frame is not available');
    return this.frameOf(this.#frames.mainId);
  }
  /** On the main frame (2.3). */
  frameLocator(selector: string) {
    return new FrameLocator(this, {frame: MAIN}, [selector]);
  }

  locator(selector: string) {
    return new Locator(this, [selector]);
  }
  async adopt(backendNodeId: number, {frameId = this.#frames.mainId}: {frameId?: string} = {}): Promise<Locator> {
    const frame = await this.#frameReady(frameId);
    if (frame.session !== this.#session) throw new Error('Only an element of a frame in the page\'s own process can be picked here.');
    return this.#adopt(backendNodeId, frame);
  }
  /** `adopt` in any frame, the node id being one of the frame's own session (a file chooser's, opened in a frame in
   * another process). */
  async #adopt(backendNodeId: number, frame: FrameRecord & {session: string}): Promise<Locator> {
    const frameId = frame.id, session = frame.session, number = frameId === this.#frames.mainId ? 0 : this.#numberFor(frameId);
    const loaderOf = async () => {
      const find = (node: {frame: {id: string; loaderId?: string}; childFrames?: unknown[]}): string | undefined =>
        node.frame.id === frameId ? node.frame.loaderId : (node.childFrames as typeof node[] | undefined)?.map(find).find(Boolean);
      return find((await this.#to(session, 'Page.getFrameTree') as {frameTree: {frame: {id: string; loaderId?: string}}}).frameTree);
    };
    const loader = await loaderOf();
    await this.inFrame(frameId, () => true);
    const call = async <T>(declaration: string) => {
      const {object} = await this.#to(session, 'DOM.resolveNode', {backendNodeId, executionContextId: this.#frames.get(frameId)?.world}) as {object?: {objectId?: string}};
      const objectId = object?.objectId;
      if (!objectId) return undefined;
      try {
        return await this.#call(session, objectId, declaration) as T | undefined;
      } finally {
        void this.#to(session, 'Runtime.releaseObject', {objectId}).catch(() => undefined);
      }
    };
    const ref = await call<string>(`function () { return globalThis.__auxPage.adopt(this, ${number}); }`);
    if (!ref) throw new Error('The picked element could not be found on the page.');
    if (number) this.#issue(ref, frameId);
    const stale = () => new Error(`Ref ${ref} is not on the page any more. Take a fresh snapshot.`);
    return new Locator(this, [ref], async () => {
      if (await loaderOf().catch(() => undefined) !== loader) throw stale();
      if (await call<boolean>('function () { return this.isConnected; }').catch(() => false) !== true) throw stale();
    });
  }
  /** Bind a verified choice to the same button and displayed data through input dispatch. */
  async liveChoice(choice: Comparison) {
    if (!checkDirectInput()) return null;
    const id = randomUUID();
    const read = (verify: boolean) => this.inWorld<string | undefined>(readChoice, {choice, id, verify});
    const name = await read(false);
    if (!name) return null;
    const selector = roleSelector('button', {name, exact: true});
    return new Locator(this, [selector], async () => {
      if (!checkDirectInput() || await read(true) !== name) throw new Error('The choices changed.');
    }, {frame: this.#frames.mainId});
  }
  /** Single-RT exact case-insensitive interactive control lookup for Slipstream: prefers a unique visible button,
   * then falls back to other interactive roles when `role` is omitted. Returns `null` for 0 matches and throws
   * `"Choose one visible control."` when matches are ambiguous or invisible. */
  async liveControl(label: string, role?: 'button' | 'link'): Promise<Locator | null> {
    const text = String(label ?? '');
    if (!text.trim()) return null;
    if (role !== undefined && role !== 'button' && role !== 'link') {
      throw new TypeError(`liveControl role must be "button" or "link", got ${JSON.stringify(role)}.`);
    }
    await this.ensureAttached();
    const source = '^' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    const arg = role ? {source, role} : {source};
    type Lookup = {buttons: number; visibleButtons: number; others: number; visibleOthers: number; matchedRole?: string};
    const frames = this.#roleFrames();
    const results = frames.length <= 1
      ? [{frameId: this.#frames.mainId, res: await this.inFrame<Lookup>(this.#frames.mainId, IN_PAGE.liveControl, arg)}]
      : await Promise.all(frames.map(async frame => ({
        frameId: frame.id,
        res: await this.inFrame<Lookup>(frame.id, IN_PAGE.liveControl, arg).catch(() => undefined),
      })));
    let totalButtons = 0, visibleButtons = 0, totalOthers = 0, visibleOthers = 0;
    let buttonMatch: {frameId: string; role: string} | undefined;
    let otherMatch: {frameId: string; role: string} | undefined;
    for (const {frameId, res} of results) {
      if (!res) continue;
      totalButtons += res.buttons;
      visibleButtons += res.visibleButtons;
      if (res.buttons === 1 && res.visibleButtons === 1 && res.matchedRole) buttonMatch = {frameId, role: res.matchedRole};
      totalOthers += res.others;
      visibleOthers += res.visibleOthers;
      if (res.others === 1 && res.visibleOthers === 1 && res.matchedRole) otherMatch = {frameId, role: res.matchedRole};
    }
    const name = new RegExp(source, 'iu');
    if (visibleButtons > 0) {
      if (totalButtons === 1 && visibleButtons === 1 && buttonMatch) {
        return new Locator(this, [roleSelector(buttonMatch.role, {name})], undefined, {frame: buttonMatch.frameId});
      }
      throw new SelectorError('Choose one visible control.');
    }
    if (visibleOthers > 0) {
      if (totalOthers === 1 && visibleOthers === 1 && otherMatch) {
        return new Locator(this, [roleSelector(otherMatch.role, {name})], undefined, {frame: otherMatch.frameId});
      }
      throw new SelectorError('Choose one visible control.');
    }
    if (totalButtons + totalOthers > 0) throw new SelectorError('Choose one visible control.');
    return null;
  }
  getByRole(role: string, options: RoleOptions = {}) {
    return new Locator(this, [roleSelector(role, options)]);
  }
  getByText(text: string | RegExp, options: {exact?: boolean} = {}) {
    return new Locator(this, [textSelector(text, options)]);
  }
  getByLabel(text: string | RegExp, options: {exact?: boolean} = {}) {
    return new Locator(this, [labelSelector(text, options)]);
  }
  click(selector: string, options?: ClickOptions) {
    return this.locator(selector).click(options);
  }
  fill(selector: string, value: string) {
    return this.locator(selector).fill(value);
  }

  /** The settle routine's probes over this page (settle.ts). */
  probes(): PageProbes {
    return {
      url: async () => this.#url,
      trackRequests: () => {
        const start = this.#requestSequence;
        const pending = () => {
          let count = 0;
          for (const request of this.#open.values()) if (request.sequence > start) count++;
          return count;
        };
        return {
          started: () => this.#requestSequence - start,
          pending,
          waitIdle: (ms, signal) => pending() === 0 ? Promise.resolve() : this.#waitLifecycle(ms, signal),
          stop() {},
        };
      },
      navigation: () => {
        const start = this.#navigations;
        return {happened: () => this.#navigations !== start, closed: () => this.closed, stop() {}};
      },
      held: () => this.#dialog?.held === true,
      domReady: signal => this.#untilReady(signal),
      documentInteractive: signal => this.#untilReady(signal),
      mutationShare: async () => {
        const measure = this.#measureNext;
        this.#measureNext = false;
        return Number(await this.inWorld(IN_PAGE.mutations, {measure}).catch(() => 1));
      },
      waitForQuiet: async (maxMs, signal) => {
        if (signal?.aborted || this.closed) return false;
        return Boolean(await this.inWorld<boolean>(IN_PAGE.waitQuiet, {maxMs}).catch(() => false));
      },
      readyAndMutationShare: async (signal: AbortSignal) => {
        while (!signal.aborted && !this.closed) {
          const measure = this.#measureNext;
          const result = await this.inWorld<{ready: boolean; share: number} | string>(IN_PAGE.readyAndMutations, {measure}).catch(() => ({ready: false, share: 1}));
          if (typeof result === 'string') {
            if (result === 'interactive' || result === 'complete') {
              this.#measureNext = false;
              return {ready: true, share: Number(await this.inWorld(IN_PAGE.mutations, {measure}).catch(() => 1))};
            }
          } else if (result?.ready) {
            this.#measureNext = false;
            return {ready: true, share: Number(result.share)};
          }
          await this.#waitLifecycle(100, signal);
        }
        return {ready: false, share: 1};
      },
    };
  }
  async #untilReady(signal: AbortSignal) {
    while (!signal.aborted && !this.closed) {
      const state = await this.inWorld<string>(IN_PAGE.ready).catch(() => 'loading');
      if (state === 'interactive' || state === 'complete') return;
      await this.#waitLifecycle(100, signal);
    }
  }
  async requireActive() {
    const {targetInfos} = await this.#tab.send('Target.getTargets') as {targetInfos: {targetId: string; active?: boolean}[]};
    if (!targetInfos.some(tab => tab.targetId === this.targetId && tab.active)) throw new Error('The selected tab changed.');
  }
  /** An action that can change the page, with the settle routine around it; returns a warning when the page never settled. */
  async settled(action: () => Promise<unknown>, outcome?: () => Promise<boolean>, confirmOutcome?: (delayMs: number) => Promise<boolean>) {
    this.cdp.auxActs++;
    await this.inWorld(IN_PAGE.mutations, {measure: true, reset: true}).catch(() => 0);
    // An action whose page opened a dialog is done: the dialog holds the rest of it until it is answered. A dialog that opens
    // while the page settles after it (a handler's timer, a script it started) is the action's too: the agent is acting until
    // the page is quiet (N2).
    const opened = this.#dialogsOpened;
    return this.acting(() => settleAfter(async () => {
      // Waiting for a disabled button or a permission answer may outlast the active tab.
      if (checkDirectInput()) {
        await this.requireActive();
        checkDirectInput();
      }
      await action().catch((error: unknown) => {
        if (!(error instanceof DialogShowing) || this.#dialogsOpened === opened) throw error;
      });
    }, {...this.probes(), ...(outcome && {outcome}), ...(confirmOutcome && {confirmOutcome})}));
  }

  async goto(url: string, {timeout = NAVIGATION_TIMEOUT_MS}: {timeout?: number} = {}) {
    const targetUrl = String(url);
    if (targetUrl && targetUrl !== 'about:blank') this.pendingUrl = targetUrl;
    const timer = new AbortController();
    try {
      const landed = await Promise.race([
        this.acting(() => this.#navigate(url, timer.signal, timeout)),
        delay(timeout, undefined, {signal: timer.signal}).then(() => { throw new NavigationTimedOut(url, timeout); }),
      ]);
      this.pendingUrl = undefined;
      return landed;
    } catch (error) {
      if (!(error instanceof NavigationTimedOut)) this.pendingUrl = undefined;
      throw error;
    } finally {
      timer.abort();
    }
  }
  async #navigate(url: string, signal: AbortSignal, timeout: number): Promise<Landed | null> {
    const address = URL.parse(url)?.href ?? url;
    const stepEnded = this.#clock?.()?.ended;
    const giveUp = stepEnded ? AbortSignal.any([signal, stepEnded]) : signal;
    const MAX_DETACH_RETRIES = 3;
    if (this.closed || this.#resuming) {
      if (giveUp.aborted || !await this.resume()) {
        if (this.targetClosed) throw new Error('The tab was closed during navigation.');
        throw new NavigationInterrupted(this.targetId, this.debuggerCanceledByUser ? 'canceled-by-user' : 'detached', this.resumeError);
      }
    }
    const previousLoader = this.#frames.get(this.#frames.mainId)?.loaderId;
    for (let followed = 0; ; followed++) {
      const generation = this.#generation;
      /** The debugger this attempt went on is gone (a new one may be coming or already here). */
      const lost = () => this.closed || this.#resuming !== undefined || this.#generation !== generation;
      const interrupted = (said?: string) => {
        if (this.targetClosed) return new Error('The tab was closed during navigation.');
        const cause = this.debuggerCanceledByUser ? 'canceled-by-user' : lost() ? 'detached' : 'reply-lost';
        return new NavigationInterrupted(this.targetId, cause, said || this.resumeError);
      };
      let sent: {errorText?: string; isDownload?: boolean; loaderId?: string} | undefined, said: string | undefined;
      try {
        sent = await this.send('Page.navigate', {url}, dispatchWithin(timeout, signal)) as typeof sent;
      } catch (error) {
        if (!lost()) {
          const code = (error as {code?: unknown} | null)?.code;
          if (code !== NAVIGATION_REPLY_LOST && code !== EXTENSION_CONNECTION_LOST) throw error;
          // A rejected browser reply can get here before the worker finishes checking its detach event.
          await Promise.race([this.#debuggerGone.promise, delay(DETACH_PROOF_MS, undefined, {signal: giveUp, ref: false})]).catch(() => undefined);
        }
        said = error instanceof Error ? error.message.trim() || undefined : undefined;
      }
      if (sent?.isDownload) return null;
      if (sent?.errorText) throw new Error(`Could not open ${url}: ${sent.errorText}`);
      if (sent) {
        const landed = await this.#arrival(address, sent.loaderId, lost, signal);
        if (landed) return landed;
      }
      if (!lost() || followed >= MAX_DETACH_RETRIES || giveUp.aborted || !await this.resume()) throw interrupted(said);
      // Back on the tab: a document it committed since the navigation began is where it went.
      let moved = this.#loaderId !== previousLoader ? this.#loaderId : undefined;
      while (moved) {
        const now = this.#generation;
        const landed = await this.#arrival(address, moved, () => this.closed || this.#resuming !== undefined || this.#generation !== now, signal);
        if (landed) return landed;
        if (followed >= MAX_DETACH_RETRIES || giveUp.aborted || !await this.resume()) throw interrupted();
        followed++;
        moved = this.#loaderId !== previousLoader ? this.#loaderId : undefined;
      }
    }
  }
  /** Waits for the navigation's document (by its loader, or by its address for one that answered none) to be interactive,
   * and — for blank SPA shells while scripts/requests are still mounting — waits briefly until visible content appears;
   * undefined once the debugger is gone. */
  async #arrival(address: string, loaderId: string | undefined, lost: () => boolean, signal: AbortSignal): Promise<Landed | undefined> {
    let blankSince: number | undefined;
    while (!lost()) {
      signal.throwIfAborted();
      if (!loaderId && this.#url === address) return this.#landed();
      if (loaderId && this.#committed.has(loaderId)) {
        const current = this.#loaderId;
        const probe = await this.inWorld<{ready: string; hasContent: boolean} | string>(IN_PAGE.hydration).catch(() => ({ready: 'loading', hasContent: false}));
        const ready = typeof probe === 'string' ? probe : probe?.ready;
        const hasContent = typeof probe === 'string' || this.#url === 'about:blank' ? true : Boolean(probe?.hasContent);
        if (!lost() && this.#loaderId === current && (ready === 'interactive' || ready === 'complete')) {
          if (hasContent) return this.#landed();
          blankSince ??= performance.now();
          const elapsed = performance.now() - blankSince;
          const settledBlank = ready === 'complete' && this.#open.size === 0 && performance.now() - this.#networkChangedAt >= SPA_QUIET_BLANK_MS && elapsed >= SPA_QUIET_BLANK_MS;
          if (elapsed >= SPA_HYDRATE_WAIT_MS || settledBlank) return this.#landed();
        }
      }
      await this.#waitLifecycle(100, signal);
      if (signal.aborted) signal.throwIfAborted();
    }
    return undefined;
  }
  /** Native tab removal is independent of debugger detach. Idempotent and prunes listeners/world state immediately. */
  markTargetClosed() {
    this.targetClosed = true;
    this.closed = true;
    this.#parked = false;
    this.#targetSurvivedDetach = false;
    this.pendingUrl = undefined;
    this.#open.clear();
    this.#debuggerGone.resolve();
    this.#wakeLifecycle();
    this.#consoleActorStop?.();
    this.#consoleActorStop = undefined;
    this.#consoleListeners.clear();
    this.stopFollowing();
    if (this.#targetClosedNotified) return;
    this.#targetClosedNotified = true;
    this.#onTargetClosed?.(this);
  }
  /** The HTTP status the document the tab shows was served with; 0 when no response made it or none was seen. */
  documentStatus() {
    return (this.#loaderId && this.#statuses.get(this.#loaderId)) || 0;
  }
  /** The document the tab shows: its address, title and HTTP status. */
  async #landed(): Promise<Landed> {
    const title = await this.title().catch(() => this.#title);
    return {url: this.#url, title, status: this.documentStatus()};
  }
  async reload() {
    await this.settled(() => this.send('Page.reload'));
  }
  async goBack() {
    await this.#traverse('history.back()');
  }
  async goForward() {
    await this.#traverse('history.forward()');
  }
  /** A step in the tab's history: on a chosen tab the browser withholds the script's answer when the step it took has
   * already replaced its document, and that move is what it was for. */
  async #traverse(expression: string) {
    this.notifyCursor({kind: 'navigate'});
    await this.settled(() => this.read(expression).catch((error: unknown) => {
      if (!(error instanceof PageMoved && error.dispatched)) throw error;
    }));
  }
  async content() {
    return String(await this.read('document.documentElement.outerHTML'));
  }
  async waitForLoadState(state: 'load' | 'domcontentloaded' | 'networkidle' = 'load', {timeout = WAIT_TIMEOUT_MS}: {timeout?: number} = {}) {
    const wanted = state === 'domcontentloaded' ? ['interactive', 'complete'] : ['complete'];
    const networkIdle = () => this.#open.size === 0 && performance.now() - this.#networkChangedAt >= NETWORK_IDLE_MS;
    await this.#waitUntil(async () => {
      if (state === 'networkidle' && !networkIdle()) return false;
      // A page showing a dialog answers nothing until it is answered, so its state cannot come while it shows: refused at once
      // like the tab's other calls (4a), not waited out to the timeout (3 s after each step that moved and opened one).
      const ready = wanted.includes(await this.inWorld<string>(IN_PAGE.ready).catch(error => {
        if (error instanceof DialogShowing) throw error;
        return 'loading';
      }));
      return ready && (state !== 'networkidle' || networkIdle());
    }, timeout, `The page's ${state} state`);
  }
  /** The address as given, a glob (`*` within a path part, `**` across them), or a RegExp tested against it. */
  async waitForURL(url: string | RegExp, {timeout = WAIT_TIMEOUT_MS}: {timeout?: number} = {}) {
    const wanted = String(url), pattern = url instanceof RegExp ? new RegExp(url.source, url.flags.replace(/[gy]/g, '')) : undefined;
    const test = pattern ? (value: string) => testAll(pattern, [value])[0]!
      : wanted.includes('*') ? (value: string) => new RegExp(`^${wanted.split('**').map(part => part.split('*').map(text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`).test(value)
        : (value: string) => value === wanted;
    await this.#waitUntil(() => test(this.#url), timeout, `The address ${wanted}`);
  }
  async waitForSelector(selector: string, {timeout = WAIT_TIMEOUT_MS, state = 'visible'}: {timeout?: number; state?: WaitState} = {}) {
    await this.locator(selector).waitFor({timeout, state});
    return this.locator(selector);
  }
  async waitForTimeout(ms: number) {
    await passiveDelay(ms, this.#clock?.()?.ended);
  }
  #emit(name: string, params: Record<string, unknown>, session: string) {
    for (const waiter of [...this.#waiters]) if (waiter.name === name) waiter.take(params, session);
  }
  /** How many `waitForEvent('filechooser')` wait now: while any does, every session of the page intercepts its choosers,
   * a frame's that attaches meanwhile included, so no native Open panel opens. */
  #choosers = 0;
  async #intercept(session: string, enabled: boolean) {
    await this.#to(session, 'Page.setInterceptFileChooserDialog', {enabled});
  }
  async waitForEvent(name: string, options: {timeout?: number; predicate?: Predicate} | Predicate = {}): Promise<Download | FileChooser> {
    await this.ensureAttached();
    const {timeout = WAIT_TIMEOUT_MS, predicate} = typeof options === 'function' || '__aux_fn' in options ? {predicate: options} : options as {timeout?: number; predicate?: Predicate};
    const test = typeof predicate === 'function' ? predicate : predicate?.__aux_call;
    if (predicate && typeof test !== 'function') throw new Error(PREDICATE_UNSUPPORTED);
    if (name !== 'download' && name !== 'filechooser') throw new Error(`waitForEvent("${name}") is not available; wait for "download" or "filechooser".`);
    const startedAfterMs = Date.now();
    if (name === 'filechooser' && this.#choosers++ === 0) {
      try {
        await this.#intercept(this.#session, true);
        await Promise.all(this.#frames.childSessions().map(child => this.#intercept(child, true).catch(() => undefined)));
      } catch (error) {
        this.#choosers--;
        throw error;
      }
    }
    let waiter: {name: string; take(params: Record<string, unknown>, session: string): void} | undefined, timer: ReturnType<typeof setTimeout> | undefined, fallback: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Download | FileChooser>((resolve, reject) => {
        const offer = async (made: Download | FileChooser) => {
          try {
            if (!test || await test(made)) resolve(made);
          } catch (error) {
            reject(error);
          }
        };
        waiter = {name, take: (params, session) => void (async () => {
          if (name === 'download') return offer(new Download(this, {guid: String(params.guid ?? ''), url: String(params.url ?? ''), suggestedFilename: String(params.suggestedFilename ?? ''), startedAfterMs}));
          // The input that opened it, in the frame it is in (the event's own session is that frame's process).
          const frame = this.#frames.get(String(params.frameId ?? (session === this.#session ? this.#frames.mainId : '')));
          const input = typeof params.backendNodeId === 'number' && frame && !frame.detached && frame.session === session
            ? await this.#adopt(params.backendNodeId, frame as FrameRecord & {session: string}).catch(() => undefined) : undefined;
          return offer(new FileChooser(this, input ?? this.locator('input[type="file"]').first(), params.mode === 'selectMultiple'));
        })().catch(reject)};
        this.#waiters.add(waiter);
        timer = setTimeout(() => reject(new Error(`The ${name} event did not come within ${timeout} ms.`)), timeout);
        // A chooser opened in a cross-process frame or shadow root may send no event: after 2 s search all site frames
        // (including open shadow trees via `queryAll`), preferring a visible/enabled file input before falling back to any match.
        if (name === 'filechooser') fallback = setTimeout(() => void (async () => {
          const frames = this.#roleFrames();
          let best: Locator | undefined;
          for (const frame of frames) {
            const loc = frame.id === this.#frames.mainId ? this.locator('input[type="file"]') : this.frameOf(frame.id).locator('input[type="file"]');
            const total = await loc.count().catch(() => 0);
            if (!total) continue;
            if (total === 1) {
              const single = loc.first();
              if (await single.isVisible().catch(() => false)) { best = single; break; }
              best ??= single;
              continue;
            }
            for (let idx = 0; idx < total; idx++) {
              const candidate = loc.nth(idx);
              if (await candidate.isVisible().catch(() => false) && await candidate.isEnabled().catch(() => false)) {
                best = candidate;
                break;
              }
              best ??= candidate;
            }
            if (best && await best.isVisible().catch(() => false)) break;
          }
          if (best) await offer(new FileChooser(this, best, await best.getAttribute('multiple').then(value => value !== null, () => false)));
        })(), FILE_CHOOSER_FALLBACK_MS);
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(fallback);
      if (waiter) this.#waiters.delete(waiter);
      if (name === 'filechooser' && --this.#choosers === 0) {
        await Promise.all([this.#session, ...this.#frames.childSessions()].map(each => this.#intercept(each, false).catch(() => undefined)));
      }
    }
  }
  /** The chat's file operations; refused when the chat has no native session for them. */
  files(): WorldFiles {
    if (!this.#files) throw new Error(DOWNLOAD_OWNER_REQUIRED);
    return this.#files;
  }
  async fetchDownload({guid, suggestedFilename, startedAfterMs}: {guid: string; suggestedFilename: string; startedAfterMs: number}) {
    const files = this.files();
    const asked = {targetId: this.targetId, startedAfterMs, ...guid ? {guid} : {}, ...suggestedFilename ? {expectedFilename: suggestedFilename} : {}};
    if (!files.streamedDownload) return files.finishedDownload(await this.#tab.waitBoundDownload(asked));
    const segment = async (offset: number, snapshot: string | undefined, exact?: string) =>
      await this.#tab.waitBoundDownload({...asked, ...exact ? {guid: exact} : {}, range: {offset, maxBytes: DOWNLOAD_SEGMENT_BYTES, ...snapshot ? {snapshot} : {}}}) as unknown as import('../repl/files.ts').DownloadSegment & {guid: string};
    const first = await segment(0, undefined);
    // A worker that reads no ranges answers the whole file at once: that is published as it is.
    if (typeof first.nextOffset !== 'number') return files.finishedDownload(first);
    return files.streamedDownload(first, (offset, snapshot) => segment(offset, snapshot, first.guid));
  }
  uploads(paths: readonly string[], send: (part: UploadPart) => Promise<void>) {
    if (!this.#files) throw new Error(UPLOAD_OWNER_REQUIRED);
    return this.#files.setInputFiles(paths, send);
  }
  async #waitUntil(test: () => boolean | Promise<boolean>, timeout: number, what: string) {
    const until = Date.now() + timeout;
    const ended = this.#clock?.()?.ended;
    while (!await test()) {
      const left = until - Date.now();
      if (left <= 0) throw new Error(`${what} did not come within ${timeout} ms.`);
      if (ended?.aborted) throw ended.reason ?? new Error('The step ended.');
      await this.#waitLifecycle(Math.min(100, left), ended);
    }
  }
  async screenshot({type = 'png', quality, fullPage = false, clip, path, timeout = SCREENSHOT_TIMEOUT_MS}: {type?: 'png' | 'jpeg' | 'webp'; quality?: number;
    fullPage?: boolean; clip?: {x: number; y: number; width: number; height: number}; path?: string; timeout?: number} = {}): Promise<Uint8Array> {
    const disconnected = (error: unknown) => (error as {code?: string} | null)?.code === EXTENSION_CONNECTION_LOST;
    const take = async () => {
      const capture = async (full: boolean) => {
        let region = clip;
        if (region || full) {
          const scale = Number(await this.read('globalThis.devicePixelRatio || 1')) || 1, most = SCREENSHOT_MAX_PIXELS / scale;
          if (!region) {
            const metrics = await this.send('Page.getLayoutMetrics') as {cssContentSize?: {width: number; height: number}; contentSize?: {width: number; height: number}};
            const size = metrics.cssContentSize ?? metrics.contentSize;
            if (size) region = {x: 0, y: 0, width: size.width, height: size.height};
          }
          if (region) region = {...region, width: Math.min(region.width, most), height: Math.min(region.height, most)};
        }
        const reply = await this.#waited(timeout, full && !clip ? 'The full-page screenshot' : 'The screenshot', options => this.send('Page.captureScreenshot', {format: type,
          ...quality === undefined ? {} : {quality}, ...full && !clip ? {captureBeyondViewport: true} : {}, ...region ? {clip: {...region, scale: 1}} : {}}, options)) as {data: string};
        return Buffer.from(reply.data, 'base64');
      };
      if (!fullPage || clip) return capture(false);
      try {
        return await capture(true);
      } catch (full) {
        if (disconnected(full)) throw full;
        try {
          return await capture(false);
        } catch (viewport) {
          if (disconnected(viewport)) throw viewport;
          throw new Error(`${(full as Error).message} Taken as the viewport instead, it failed too: ${(viewport as Error).message}`);
        }
      }
    };
    const takeShot = () => take().catch(error => {
      if (!disconnected(error)) throw error;
      throw new Error('The browser extension disconnected before this screenshot returned. Reattach the tab in a new REPL call to take a fresh screenshot.', {cause: error});
    });
    if (path === undefined) return takeShot();
    if (!this.#files?.screenshot) throw new Error(REPL_FILE_TEXT.noOwnerSave);
    return this.#files.screenshot(String(path), takeShot);
  }
  async annotatedScreenshot({type = 'png', quality}: {type?: 'png' | 'jpeg' | 'webp'; quality?: number} = {}) {
    await this.ensureAttached();
    // A child frame's refs are drawn on the page too, moved by where the frame sits (fetched in parallel).
    type Box = {ref: string; x: number; y: number; width: number; height: number};
    const extra = (await Promise.all([...this.#numbers.values()].map(async frameId => {
      const boxes = await this.inFrame<Box[]>(frameId, IN_PAGE.refBoxes).catch(() => []);
      if (!boxes.length) return [];
      const offset = await this.frameOffset(frameId).catch(() => undefined);
      return offset ? boxes.map(box => ({...box, x: box.x + offset.x, y: box.y + offset.y})) : [];
    }))).flat();
    const drawn = await this.inWorld<number>(IN_PAGE.annotate, {extra});
    try {
      if (drawn < 0) throw new Error(ANNOTATE_NEEDS_SNAPSHOT);
      return await this.screenshot({type, ...quality === undefined ? {} : {quality}});
    } finally {
      await this.inWorld(IN_PAGE.unannotate).catch(() => undefined);
    }
  }
  async pdf({path, format, width, height, margin = {}, printBackground = true, landscape, scale, pageRanges, displayHeaderFooter, headerTemplate, footerTemplate, preferCSSPageSize}: {
    path?: string; format?: string; width?: number | string; height?: number | string; margin?: {top?: number | string; right?: number | string; bottom?: number | string; left?: number | string};
    printBackground?: boolean; landscape?: boolean; scale?: number; pageRanges?: string; displayHeaderFooter?: boolean; headerTemplate?: string; footerTemplate?: string; preferCSSPageSize?: boolean} = {}) {
    const paper = format === undefined ? undefined : PAPER[format.toLowerCase()];
    if (format !== undefined && !paper) throw new Error(`Unknown paper format "${format}": use one of ${Object.keys(PAPER).join(', ')}.`);
    const given = {paperWidth: inches(width) ?? paper?.[0], paperHeight: inches(height) ?? paper?.[1], marginTop: inches(margin.top), marginRight: inches(margin.right),
      marginBottom: inches(margin.bottom), marginLeft: inches(margin.left), printBackground, landscape, scale, pageRanges, displayHeaderFooter, headerTemplate, footerTemplate, preferCSSPageSize};
    const print = async () => Buffer.from((await this.send('Page.printToPDF', Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined))) as {data: string}).data, 'base64');
    if (path === undefined) return print();
    if (!this.#files?.pdf) throw new Error(REPL_FILE_TEXT.noOwnerSave);
    return Buffer.from(await this.#files.pdf(String(path), print));
  }
  async close() {
    if (!this.#close) throw new Error('This page cannot be closed here.');
    await this.#close(this);
    return null;
  }
  video() {
    if (!this.#videoFor) throw new Error('page.video() is not available here.');
    // What a step holds is the recording's five calls; ending it with its page stays the page's.
    const {describe, start, stop, path, saveAs, delete: remove} = this.#video ??= this.#videoFor(this);
    return {describe, start, stop, path, saveAs, delete: remove};
  }
  /** Closing the page stops its video. */
  async videoClosed() {
    await this.#video?.closed();
  }
  /** The REPL closing: its video ends unsaved. */
  async discardVideo() {
    await this.#video?.discard();
  }
  /** A script's source evaluated as it is (installPageScript). */
  async evaluateSource(source: string) {
    return this.#evaluate({expression: source});
  }
  async bringToFront() {
    await this.send('Page.bringToFront');
  }
  async viewportSize() {
    return await this.read('({width: innerWidth, height: innerHeight})');
  }
  stopFollowing() {
    this.#lettingGo = true;
    this.#parked = false;
    this.#targetSurvivedDetach = false;
    this.#consoleActorStop?.();
    this.#consoleActorStop = undefined;
    this.#stop?.();
  }
  /** Lets the tab go: the task's debugger is detached from it. */
  async detachDebugger() {
    if (this.#session && !this.closed) await this.#tab.send('Target.detachFromTarget', {sessionId: this.#session});
    this.#session = '';
  }
  async release() {
    // Let go on purpose: a debugger the browser let go of meanwhile does not come back.
    this.#lettingGo = true;
    this.#parked = false;
    this.#targetSurvivedDetach = false;
    await this.dismissDialog().catch(() => undefined);
    // Let go outside a tool call (an idle release, the REPL disposed): its video ends unsaved (browse/video.ts).
    await this.#video?.discard();
    this.#stop?.();
    await this.detachDebugger();
    this.closed = true;
  }
}

const CONTROL = `(script, {steps, acted}) => {
  const element = script.find(steps, acted)[0];
  return element ? (${FACTS_FUNCTION}).call(element, null) : null;
}`;
/** What a synthetic event is to Ask first: a click-like one presses its element, Enter or Space keys it, `submit` submits
 * its form. Any other is input. */
const dispatched = (type: string, init: Record<string, unknown>): PageAct =>
  /^(?:(?:aux|dbl)?click|mouse(?:down|up)|pointer(?:down|up)|touch(?:start|end))$/.test(type) ? {kind: 'press'}
    : type === 'submit' ? {kind: 'submit'}
      : /^key(?:down|press)$/.test(type) && (init.key === 'Enter' || init.key === ' ') ? {kind: 'key', key: init.key}
        : {kind: 'input'};

type WaitState = 'attached' | 'detached' | 'visible' | 'hidden' | 'changed';
interface ClickOptions {
  force?: boolean;
  waitForSelector?: string;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  modifiers?: string[];
}

export class Locator {
  readonly #page: Page;
  readonly #chain: string[];
  #watch: string | undefined;
  readonly #steps: FindSelector[];
  /** Checked before every action and read (an adopted element's staleness); builders pass it on without checking. */
  readonly #guard: (() => Promise<void>) | undefined;
  /** Where it looks (a frame, or a frame locator's frame); none is the page. */
  readonly #where: Where | undefined;
  constructor(page: Page, chain: string[], guard?: () => Promise<void>, where?: Where) {
    this.#page = page;
    this.#chain = chain;
    this.#where = where;
    this.#steps = parseChain(chain, {inFrame: !!where}) as unknown as FindSelector[];
    this.#guard = guard;
  }
  describe() {
    return `[Locator ${this.#chain.join(' >> ')}]`;
  }
  locator(selector: string) {
    return new Locator(this.#page, [...this.#chain, selector], this.#guard, this.#where);
  }
  /** Playwright's: inside this locator's matches. */
  getByRole(role: string, options: RoleOptions = {}) {
    return this.locator(roleSelector(role, options));
  }
  getByText(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(textSelector(text, options));
  }
  getByLabel(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(labelSelector(text, options));
  }
  nth(index: number) {
    return new Locator(this.#page, [...this.#chain.slice(0, -1), `${this.#chain.at(-1)}:nth(${index})`], this.#guard, this.#where);
  }
  first() {
    return this.nth(0);
  }
  last() {
    return new Locator(this.#page, [...this.#chain.slice(0, -1), `${this.#chain.at(-1)}:nth(last)`], this.#guard, this.#where);
  }
  filter({hasText}: {hasText?: string | RegExp} = {}) {
    return hasText === undefined ? this : new Locator(this.#page, [...this.#chain.slice(0, -1), `${this.#chain.at(-1)}:has-text(${textOf(hasText, false)})`], this.#guard, this.#where);
  }
  async count() {
    return this.#page.locatorCount(this.#where, this.#steps);
  }
  async all() {
    const count = await this.count();
    return Array.from({length: count}, (_, index) => this.nth(index));
  }

  /** Where it acts, found again at each action, and the steps to use there (a page's getByRole may count across frames). */
  #target(): Promise<{frameId: string; steps: readonly FindSelector[]}> {
    return this.#page.locatorTarget(this.#where, this.#steps);
  }
  async #in<T>(fn: ((...args: never[]) => unknown) | string, arg: Record<string, unknown>): Promise<T> {
    const {frameId, steps} = await this.#target();
    return this.#page.inFrame<T>(frameId, fn, {...arg, steps});
  }
  /** One of the page functions that acts for the agent (a click made in the page, an event sent, a value set), sent as the
   * act it is: a press, a key or a submit with the facts of the control the steps find, for Ask first to read. */
  async #act<T>(act: PageAct, fn: (...args: never[]) => unknown, arg: {acted?: boolean} & Record<string, unknown> = {}): Promise<T> {
    const {frameId, steps} = await this.#target();
    const facts = () => this.#page.inFrame<ControlFacts | null>(frameId, CONTROL, {steps, acted: arg.acted});
    return this.#page.inFrame<T>(frameId, fn, {...arg, steps}, act.kind === 'input' ? act : {...act, facts});
  }
  /** Facts in a child frame are in its viewport: moved into the page's, where the pointer is sent (4a). */
  async #onPage(frameId: string, facts: ElementFacts, scroll: boolean): Promise<ElementFacts> {
    if (frameId === this.#page.frameManager.mainFrameId) return facts;
    const offset = await this.#page.frameOffset(frameId, {scroll});
    return {...facts, left: facts.left + offset.x, top: facts.top + offset.y, x: facts.x + offset.x, y: facts.y + offset.y};
  }
  async #ready({force = false, scroll = true, timeout = LOCATOR_TIMEOUT_MS, allowHidden = false}: {force?: boolean; scroll?: boolean; timeout?: number; allowHidden?: boolean} = {}, clickHints = false): Promise<ElementFacts> {
    await this.#guard?.();
    const until = Date.now() + timeout;
    for (;;) {
      const target = await this.#target().catch(error => {
        if (error instanceof RefGoneError || Date.now() > until) throw error;
        return undefined;
      });
      const frameId = target?.frameId;
      let facts: ElementFacts | null = null;
      let stable = false;
      let waited = false;
      if (target) {
        if (force) {
          facts = await this.#page.inFrame<ElementFacts | null>(target.frameId, IN_PAGE.facts, {steps: target.steps, scroll});
          stable = facts !== null;
        } else {
          const fast = checkDirectInput();
          const raw = await this.#page.inFrame<{facts: ElementFacts | null; stable: boolean; waited: boolean} | ElementFacts | null>(
            target.frameId, IN_PAGE.readyFacts, {steps: target.steps, scroll, force, allowHidden, watch: this.#watch, ...(fast ? {fast: true} : {})});
          if (raw && typeof raw === 'object' && 'facts' in raw) {
            ({facts, stable, waited} = raw);
          } else {
            facts = raw as ElementFacts | null;
            stable = false;
          }
        }
      }
      if (facts && frameId !== undefined && stable) return this.#onPage(frameId, facts, scroll);
      if (Date.now() > until) {
        if (!facts) {
          const lastStep = target?.steps.at(-1);
          const hints = clickHints && target && lastStep?.kind === 'css' && lastStep.hasText
            && (lastStep.nth === undefined || lastStep.nth === 0 || lastStep.nth === 'last')
            ? await this.#page.locatorHints(target.frameId, target.steps).catch(() => []) : [];
          const choices = hints.map(({role, name, ref, inMatchingRow}) => {
            const label = name ? ` ${JSON.stringify(name)}` : '';
            const context = inMatchingRow ? ' (matching label in this row)' : '';
            return `- ${role}${label} [ref=${ref}]${context}`;
          });
          const guidance = choices.length ? [
            'Recent snapshot preview (up to four refs):',
            ...choices,
            "Check which control you intend to click, then pass its exact ref to the page's locator.",
            'If you need more matches or the page changed, run snapshot(page, { find: "target text" }) with your search text.',
          ].join('\n') : 'Take a fresh snapshot and use a ref from it.';
          throw new SelectorError(`No element matches ${this.#chain.join(' >> ')}. ${guidance}`);
        }
        throw new Error(`The element ${this.#chain.join(' >> ')} is ${!facts.visible ? 'not visible' : !facts.enabled ? 'disabled' : 'still moving'}.`);
      }
      if (!waited) await sleep(facts ? 32 : 100);
    }
  }
  async #pointer(facts: ElementFacts, {button = 'left', clickCount = 1, modifiers = [], force}: ClickOptions) {
    const bits = modifiers.reduce((sum, name) => sum | (MODIFIER_BITS[ALIASES[name] ?? name] ?? 0), this.#page.keyboard.held);
    const buttonBits = BUTTON_BITS[button] ?? 1;
    const mode = this.#page.realisticPointer;
    const aimWithin = (box: ElementFacts) => {
      if (!mode || !box.hit || box.width < 10 || box.height < 10) return {x: box.x, y: box.y};
      const maxX = Math.min(3, box.width * 0.15), maxY = Math.min(2, box.height * 0.15);
      const x = Math.max(box.left + 2, Math.min(box.left + box.width - 2, box.x + (Math.random() * 2 - 1) * maxX));
      const y = Math.max(box.top + 2, Math.min(box.top + box.height - 2, box.y + (Math.random() * 2 - 1) * maxY));
      return {x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10};
    };
    const rawCenter = {x: facts.x, y: facts.y};
    const base = {...aimWithin(facts), modifiers: bits};
    const approach = async (to: {x: number; y: number}) => {
      const prev = this.#page.lastPointer;
      if (mode && prev && Math.hypot(to.x - prev.x, to.y - prev.y) > 24) {
        const midX = Math.round((prev.x + (to.x - prev.x) * 0.65) * 10) / 10;
        const midY = Math.round((prev.y + (to.y - prev.y) * 0.65) * 10) / 10;
        await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: midX, y: midY, buttons: 0, modifiers: bits});
      }
      await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: to.x, y: to.y, buttons: 0, modifiers: bits});
      this.#page.notePointer(to.x, to.y);
    };
    await approach(base);
    // Moving onto a control can open a menu or reflow the page. Resolve the locator
    // after hover so the press cannot go to the control that took its old position.
    if (facts.hit && !force) {
      const {frameId, steps} = await this.#target();
      const current = await this.#page.inFrame<ElementFacts | null>(frameId, IN_PAGE.facts, {steps});
      const after = current && await this.#onPage(frameId, current, false);
      if (!after?.visible || !after.enabled || after.x !== rawCenter.x || after.y !== rawCenter.y || !after.hit) {
        const moved = await this.#ready();
        if (!moved.hit) {
          if (this.#guard) await this.#guard();
          checkDirectInput();
          return this.#act({kind: 'press'}, IN_PAGE.activate, {clickCount});
        }
        const retarget = aimWithin(moved);
        base.x = retarget.x;
        base.y = retarget.y;
        await approach(base);
      }
    }
    if (this.#guard) await this.#guard();
    checkDirectInput();
    for (let count = 1; count <= clickCount; count++) {
      await this.#page.send('Input.dispatchMouseEvent', {type: 'mousePressed', button, buttons: buttonBits, clickCount: count, ...base});
      if (mode === 'full') await sleep(15 + Math.floor(Math.random() * 31));
      await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseReleased', button, buttons: 0, clickCount: count, ...base});
      this.#page.notePointer(base.x, base.y);
    }
  }
  async #clickReady(facts: ElementFacts, options: ClickOptions = {}) {
    const expected = options.waitForSelector ? this.#page.locator(options.waitForSelector) : undefined;
    const clicks = options.clickCount ?? 1;
    // Visible unobstructed controls (including `<a href>` links) receive trusted native pointer events (`isTrusted: true`).
    // Reserve in-page activation strictly for extension overlays (`coveredByExtension`) or genuinely obscured controls.
    const inPage = facts.coveredByExtension === true || (clicks === 1 && !facts.hit && !options.force);
    if (inPage) this.#page.notifyCursor({kind: 'click', x: facts.x, y: facts.y, button: options.button ?? 'left', clickCount: clicks});
    const report = await this.#page.settled(
      async () => {
        if (inPage && this.#guard && checkDirectInput()) {
          await this.#guard();
          checkDirectInput();
        }
        return inPage ? this.#act({kind: 'press'}, IN_PAGE.activate, {clickCount: clicks}) : this.#pointer(facts, options);
      },
      expected ? () => expected.isVisible().catch(() => false)
        : this.#watch ? () => this.#in<boolean>(IN_PAGE.changed, {steps: this.#steps, watch: this.#watch}) : undefined,
      expected && (delayMs => expected.#in<boolean>(IN_PAGE.confirmVisible, {delayMs}).catch(() => false)),
    );
    if (expected && !report.stages.includes('outcome')) await expected.waitFor();
    return null;
  }

  async click(options: ClickOptions & {watch?: boolean} = {}) {
    if (options.watch && this.#watch) await this.#in(IN_PAGE.changed, {steps: this.#steps, watch: this.#watch});
    this.#watch = options.watch ? randomUUID() : undefined;
    const facts = await this.#ready(options, true);
    checkDirectInput();
    return this.#clickReady(facts, options);
  }
  dblclick(options: ClickOptions = {}) {
    return this.click({...options, clickCount: 2});
  }
  tap(options: ClickOptions = {}) {
    return this.click(options);
  }
  async hover() {
    const facts = await this.#ready();
    await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: facts.x, y: facts.y});
    return null;
  }
  async focus() {
    const facts = await this.#ready({force: true});
    this.#page.notifyCursor({kind: 'focus', x: facts.x, y: facts.y});
    await this.#act({kind: 'input'}, IN_PAGE.focus);
    return null;
  }
  async blur() {
    await this.#ready({force: true});
    await this.#act({kind: 'input'}, IN_PAGE.blur);
    return null;
  }
  /** Playwright's `dispatchEvent(type, eventInit?)`: an event of the type's kind on the element, as the page's own code would send it. */
  async dispatchEvent(type: string, eventInit: Record<string, unknown> = {}) {
    await this.#ready({force: true});
    const init = eventInit ?? {};
    await this.#page.settled(() => this.#act(dispatched(String(type), init), IN_PAGE.dispatch, {type: String(type), init}));
    return null;
  }
  async dragTo(target: Locator, {force = false, trial = false, steps, sourcePosition, targetPosition, timeout}: {force?: boolean; trial?: boolean; steps?: number;
    sourcePosition?: {x: number; y: number}; targetPosition?: {x: number; y: number}; timeout?: number} = {}) {
    if (!(target instanceof Locator)) throw new Error('dragTo takes a locator.');
    if (target.#page !== this.#page) throw new Error('dragTo drags within one page: the target is on another.');
    const options = {force, ...timeout === undefined ? {} : {timeout}};
    const at = (facts: ElementFacts, offset?: {x: number; y: number}) => offset ? {x: facts.left + offset.x, y: facts.top + offset.y} : {x: facts.x, y: facts.y};
    if (trial) {
      await this.#ready(options);
      await target.#ready(options);
      return null;
    }
    // The target is checked before the button goes down, and the button is always let go, so no failure leaves it held.
    await target.#ready(options);
    const from = at(await this.#ready(options), sourcePosition);
    await this.#page.settled(async () => {
      let where = from;
      await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...from});
      await this.#page.send('Input.dispatchMouseEvent', {type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...from});
      try {
        // Read again where it is now (the source's scroll may have moved it); it was already found ready.
        const to = at(await target.#ready({...options, force: true}), targetPosition);
        const explicitSteps = steps !== undefined;
        const count = explicitSteps ? Math.max(1, Math.floor(Number(steps) || 1)) : 3;
        const dx = to.x - from.x, dy = to.y - from.y, dist = Math.hypot(dx, dy);
        if (!explicitSteps && dist > 6) {
          // Exceed Chromium's ~5 px HTML5 drag threshold on the first step so `dragstart` fires before reaching the target.
          const nudge = Math.min(8, dist * 0.25) / dist;
          where = {x: from.x + dx * nudge, y: from.y + dy * nudge};
          await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', button: 'left', buttons: 1, ...where});
        }
        for (let step = 1; step <= count; step++) {
          where = {x: from.x + dx * step / count, y: from.y + dy * step / count};
          await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', button: 'left', buttons: 1, ...where});
        }
      } finally {
        await this.#page.send('Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...where});
        this.#page.notePointer(where.x, where.y);
      }
    });
    return null;
  }

  async fill(value: string) {
    const text = String(value);
    const facts = await this.#ready();
    this.#page.notifyCursor({kind: 'focus', x: facts.x, y: facts.y});
    const focused = await this.#act<{tag: string; type: string; value: string; editable: boolean} | null>({kind: 'input'}, IN_PAGE.focus, {select: true});
    if (!focused) throw new SelectorError(`No element matches ${this.#chain.join(' >> ')}.`);
    if (!focused.editable) throw new Error(`The element ${this.#chain.join(' >> ')} is not editable.`);
    const direct = ['color', 'date', 'datetime-local', 'month', 'range', 'time', 'week'].includes(focused.type);
    const isContentEditable = focused.tag !== 'input' && focused.tag !== 'textarea';
    const typed = focused.tag === 'textarea' || isContentEditable || ['', 'text', 'email', 'number', 'password', 'search', 'tel', 'url'].includes(focused.type);
    if (!direct && !typed) throw new Error(`An input of type ${focused.type} cannot be filled.`);
    if (focused.type === 'number' && text !== '' && !Number.isFinite(Number(text))) throw new Error(`"${text}" is not a number.`);
    const normal = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const expected = direct ? text.trim() : text;
    const what = isContentEditable ? 'innerText' : 'inputValue';
    const matches = async () => {
      const {value} = await this.#in<{value?: string}>(IN_PAGE.read, {steps: this.#steps, what, acted: true});
      return typeof value === 'string' && normal(value) === normal(expected);
    };
    const clearKey = isContentEditable ? KEYS.Backspace! : KEYS.Delete!;
    const sendClear = () => this.#page.send('Input.dispatchKeyEvent', {type: 'keyDown', ...clearKey, windowsVirtualKeyCode: clearKey.keyCode})
      .then(() => this.#page.send('Input.dispatchKeyEvent', {type: 'keyUp', ...clearKey, windowsVirtualKeyCode: clearKey.keyCode}));
    const report = await this.#page.settled(async () => {
      if (direct) return this.#act({kind: 'input'}, IN_PAGE.setValue, {value: text.trim()});
      // For contenteditable editors (Lexical, ProseMirror, Slate, CodeMirror), clear the selected range with Backspace
      // before inserting replacement text so rich blocks reconcile cleanly rather than appending or leaving phantom breaks.
      if (isContentEditable && focused.value) await sendClear();
      if (text) await this.#page.send('Input.insertText', {text});
      else if (!isContentEditable || !focused.value) await sendClear();
      return undefined;
    }, () => matches().catch(() => false), delayMs => this.#in<boolean>(IN_PAGE.confirmFillValue, {what, expected, delayMs}).catch(() => false));
    // Read back; one fallback sets the value directly. `acted`: a ref's element is the one just typed into, though typing
    // renamed it (a cell or a heading is named by its text).
    if (report.stages.includes('outcome') || await matches()) return null;
    await this.#page.settled(() => this.#act({kind: 'input'}, IN_PAGE.setValue, {value: expected, acted: true}));
    if (!await matches()) throw new Error(`The element ${this.#chain.join(' >> ')} did not take the value.`);
    return null;
  }
  clear() {
    return this.fill('');
  }
  async type(text: string) {
    await this.focus();
    await this.#page.settled(() => this.#page.send('Input.insertText', {text: String(text)}));
    return null;
  }
  async pressSequentially(text: string, {delay = 0}: {delay?: number} = {}) {
    await this.focus();
    // Each character is its own key (`+` and a space too, which a chord's syntax would take), a line break Enter.
    const keys = [...String(text).replace(/\r\n/g, '\n')].map(character => ({key: /[\r\n]/.test(character) ? KEYS.Enter! : keyOf(character), modifiers: [], bits: 0}));
    // The page settles once, after the last key: settling after each held every character 350 ms or more.
    for (const [index, key] of keys.entries()) {
      if (index === keys.length - 1) await this.#page.settled(() => strike(this.#page, key));
      else {
        await strike(this.#page, key);
        if (delay) await sleep(delay);
      }
    }
    return null;
  }
  async press(key: string) {
    await this.focus();
    await this.#page.keyboard.press(key);
    return null;
  }
  async check() {
    await this.setChecked(true);
  }
  async uncheck() {
    await this.setChecked(false);
  }
  async setChecked(wanted: boolean) {
    const read = async (acted = false) => (await this.#in<{value?: boolean}>(IN_PAGE.read, {steps: this.#steps, what: 'checked', acted})).value === true;
    if (await read() === wanted) return null;
    const facts = await this.#ready({allowHidden: true}, true);
    if (!wanted && facts.type === 'radio') throw new Error('A radio button cannot be unchecked.');
    await this.#clickReady(facts, {force: !facts.visible});
    // After the click a ref's element is the one clicked, though the click renamed it (a switch that reads "On", then "Off").
    if (await read(true) !== wanted) {
      this.#page.notifyCursor({kind: 'click', x: facts.x, y: facts.y});
      await this.#act({kind: 'press'}, IN_PAGE.activate, {acted: true});
      if (await read(true) !== wanted) throw new Error(`The element ${this.#chain.join(' >> ')} did not become ${wanted ? 'checked' : 'unchecked'}.`);
    }
    return null;
  }
  async selectOption(wanted: string | string[] | {value?: string; label?: string; index?: number} | {value?: string; label?: string; index?: number}[]) {
    const facts = await this.#ready({force: true});
    this.#page.notifyCursor({kind: 'focus', x: facts.x, y: facts.y});
    let chosen: {values?: string[]; error?: string} = {};
    await this.#page.settled(async () => {
      chosen = await this.#act<{values?: string[]; error?: string}>({kind: 'input'}, IN_PAGE.select, {wanted: Array.isArray(wanted) ? wanted : [wanted]});
    });
    if (chosen.error) throw new Error(chosen.error);
    return chosen.values ?? [];
  }
  /** Paths (each checked against the chat's read permission) or file payloads `{name, mimeType, buffer}`; `[]` clears. */
  async setInputFiles(files: string | {name: string; mimeType?: string; buffer: unknown} | (string | {name: string; mimeType?: string; buffer: unknown})[]) {
    await this.#ready({force: true});
    const list = Array.isArray(files) ? files : [files];
    const paths = list.filter(item => typeof item === 'string'), given = list.filter(item => typeof item !== 'string');
    if (paths.length && given.length) throw new Error('setInputFiles takes paths or file payloads, not both.');
    // Every file goes into the page's Aux world a part at a time (at most UPLOAD_PART_BYTES each) and is put together there,
    // so a file of any size is uploaded without being held whole; the input is found first, before any bytes go.
    const key = randomUUID(), {frameId} = await this.#target();
    const found = list.length ? await this.#in<{error?: string}>(IN_PAGE.setFiles, {files: [], check: true}) : {};
    if (found.error) throw new Error(found.error);
    const send = ({index, bytes}: UploadPart) => this.#page.inFrame(frameId, IN_PAGE.uploadPart, {key: `${key}:${index}`, base64: bytes.toString('base64')}).then(() => {});
    try {
      const files = paths.length ? (await this.#page.uploads(paths, send)).map(({name}) => ({name, mimeType: mimeTypeForFilename(name)})) : [];
      for (const [index, {name, mimeType, buffer}] of given.entries()) {
        const bytes = Buffer.from(buffer as Uint8Array);
        let at = 0;
        do await send({index, bytes: bytes.subarray(at, at += UPLOAD_PART_BYTES)});
        while (at < bytes.length);
        const fileName = String(name);
        files.push({name: fileName, mimeType: mimeType ? String(mimeType) : mimeTypeForFilename(fileName)});
      }
      let set: {error?: string} = {};
      await this.#page.settled(async () => {
        set = await this.#act<{error?: string}>({kind: 'input'}, IN_PAGE.setFiles, {files: files.map((file, index) => ({...file, key: `${key}:${index}`}))});
      });
      if (set.error) throw new Error(set.error);
      return null;
    } catch (error) {
      await this.#page.inFrame(frameId, IN_PAGE.uploadDrop, {key}).catch(() => {});
      throw error;
    }
  }
  async scrollIntoViewIfNeeded() {
    const facts = await this.#ready({force: true});
    this.#page.notifyCursor({kind: 'scroll', x: facts.x, y: facts.y});
    return null;
  }

  async #read(what: string, name?: string) {
    await this.#ready({force: true, scroll: false});
    return (await this.#in<{value?: unknown}>(IN_PAGE.read, {steps: this.#steps, what, ...name === undefined ? {} : {name}})).value ?? null;
  }
  textContent() {
    return this.#read('textContent');
  }
  innerText() {
    return this.#read('innerText');
  }
  innerHTML() {
    return this.#read('innerHTML');
  }
  inputValue() {
    return this.#read('inputValue');
  }
  getAttribute(name: string) {
    return this.#read('attribute', name);
  }
  /** Playwright's `allInnerTexts` and `allTextContents`: every match's text in one read, none waited for or scrolled to. */
  async #texts(what: 'innerText' | 'textContent') {
    await this.#guard?.();
    return this.#page.locatorTexts(this.#where, this.#steps, what);
  }
  allInnerTexts() {
    return this.#texts('innerText');
  }
  allTextContents() {
    return this.#texts('textContent');
  }
  /** Temporary guidance, without focus, pointer movement or activation. Resolve and draw in the same frame. */
  async highlight(options: HighlightOptions) {
    const {mark} = highlightOptions.parse(options);
    checkLiveHighlight(this.#page.targetId);
    await this.#guard?.();
    if (await this.count() !== 1) throw new SelectorError('Choose one visible control.');
    const {frameId, steps} = await this.#target();
    await this.#page.requireActive();
    checkLiveHighlight(this.#page.targetId);
    await this.#page.inFrame(frameId, drawHighlight, {steps, mark}, {kind: 'input'});
  }
  async isVisible() {
    return this.#in<boolean>(IN_PAGE.visible, {steps: this.#steps});
  }
  async isHidden() {
    return !await this.isVisible();
  }
  async isEnabled() {
    await this.#guard?.();
    return (await this.#in<ElementFacts | null>(IN_PAGE.facts, {steps: this.#steps}))?.enabled === true;
  }
  async isDisabled() {
    return !await this.isEnabled();
  }
  async isEditable() {
    await this.#guard?.();
    return (await this.#in<ElementFacts | null>(IN_PAGE.facts, {steps: this.#steps}))?.editable === true;
  }
  async isChecked() {
    return await this.#read('checked') === true;
  }
  async screenshot({margin = 8, type = 'png', quality}: {margin?: number; type?: 'png' | 'jpeg' | 'webp'; quality?: number} = {}) {
    await this.#guard?.();
    const box = await this.boundingBox();
    if (!box) throw new Error('No element matches the locator.');
    const view = await this.#page.read('({width: innerWidth, height: innerHeight, scrollX, scrollY})') as {width: number; height: number; scrollX: number; scrollY: number};
    if (box.width <= 0 || box.height <= 0 || box.x + box.width <= 0 || box.y + box.height <= 0 || box.x >= view.width || box.y >= view.height)
      throw new Error('The element is not in the viewport: call scrollIntoViewIfNeeded() on it first.');
    const left = Math.max(0, box.x - margin), top = Math.max(0, box.y - margin);
    const right = Math.min(view.width, box.x + box.width + margin), bottom = Math.min(view.height, box.y + box.height + margin);
    return this.#page.screenshot({type, ...quality === undefined ? {} : {quality}, clip: {x: left + view.scrollX, y: top + view.scrollY, width: right - left, height: bottom - top}});
  }
  async boundingBox() {
    await this.#guard?.();
    const {frameId, steps} = await this.#target(), found = await this.#page.inFrame<ElementFacts | null>(frameId, IN_PAGE.facts, {steps});
    const facts = found && await this.#onPage(frameId, found, false);
    return facts ? {x: facts.left, y: facts.top, width: facts.width, height: facts.height} : null;
  }
  contentFrame() {
    return new FrameLocator(this.#page, this.#where, this.#chain);
  }
  /** The agent's `fn(found, arg)`, with what one of the page functions finds. */
  async #call(find: (...args: never[]) => unknown, fn: Source, arg: unknown) {
    const {frameId, steps} = await this.#target();
    return this.#page.callFound(frameId, find, {steps}, `function (value) { return (${sourceOf(fn)})(this, value); }`, [arg]);
  }
  /** `fn(element, arg)` in the page, with the locator's element. */
  async evaluate(fn: Source, arg?: unknown) {
    const called = await this.#call(IN_PAGE.one, fn, arg);
    if (!called) throw new Error('No element matches the locator.');
    return called.value;
  }
  async evaluateAll(fn: Source, arg?: unknown) {
    if ((this.#steps as {kind: string}[]).some(step => step.kind !== 'css')) throw new Error('evaluateAll works on CSS selectors only.');
    return (await this.#call(IN_PAGE.every, fn, arg))?.value;
  }
  async waitFor({state = 'visible', timeout = WAIT_TIMEOUT_MS}: {state?: WaitState; timeout?: number} = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      if (state !== 'detached') await this.#guard?.();
      if (this.#watch) checkDirectInput();
      if (state === 'changed' && !this.#watch) throw new Error('Click with watch enabled before waiting for a change.');
      const sliceMs = Math.min(250, Math.max(0, until - Date.now()));
      const stop = new AbortController();
      void passiveDelay(sliceMs, stop.signal).catch(() => undefined);
      let matched: boolean;
      try {
        matched = state === 'changed'
          ? await this.#in<boolean>(IN_PAGE.waitForChanged, {steps: this.#steps, watch: this.#watch, sliceMs})
          : await this.#in<boolean>(IN_PAGE.waitForState, {steps: this.#steps, state, sliceMs});
      } finally {
        stop.abort();
      }
      if (matched) return null;
      if (Date.now() >= until) {
        throw new Error(state === 'changed' ? 'The button did not change.' : `${this.#chain.join(' >> ')} did not become ${state} within ${timeout} ms.`);
      }
    }
  }
}

export class Frame {
  readonly #page: Page;
  readonly #id: string;
  constructor(page: Page, id: string) {
    this.#page = page;
    this.#id = id;
  }
  #record() {
    const record = this.#page.frameRecord(this.#id);
    if (!record || record.detached) throw new Error(frameGone(this.#id));
    return record;
  }
  describe() {
    return `[Frame ${this.#page.frameRecord(this.#id)?.url || this.#id}]`;
  }
  url() {
    return this.#record().url;
  }
  name() {
    return this.#record().name;
  }
  parentFrame(): Frame | null {
    const parent = this.#record().parentId;
    return parent ? this.#page.frameOf(parent) : null;
  }
  /** For messages: `frame <name or url or id>`. */
  label() {
    const record = this.#page.frameRecord(this.#id);
    return `frame ${record?.name || record?.url || this.#id}`;
  }
  locator(selector: string, options?: {hasText?: string | RegExp}) {
    this.#record();
    const made = new Locator(this.#page, [selector], undefined, {frame: this.#id});
    return options ? made.filter(options) : made;
  }
  getByRole(role: string, options: RoleOptions = {}) {
    return this.locator(roleSelector(role, options));
  }
  getByText(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(textSelector(text, options));
  }
  getByLabel(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(labelSelector(text, options));
  }
  frameLocator(selector: string) {
    this.#record();
    return new FrameLocator(this.#page, {frame: this.#id}, [selector]);
  }
  /** `fn(arg)` in the frame's own world. */
  evaluate(fn: Source, arg?: unknown) {
    this.#record();
    return this.#page.evaluateInFrame(this.#id, fn, arg);
  }
  /** `fn(elements, arg)` with every match of a CSS selector in this frame. */
  $$eval(selector: string, fn: Source, arg?: unknown) {
    return this.locator(selector).evaluateAll(fn, arg);
  }
}

/** `page.frameLocator(selector)`, `frame.frameLocator`, `locator.contentFrame()` (Playwright's): the frame an owner element
 * shows, found again at each action, so it follows the frame through navigations. */
export class FrameLocator {
  readonly #page: Page;
  readonly #where: Where | undefined;
  readonly #chain: string[];
  constructor(page: Page, where: Where | undefined, chain: string[]) {
    this.#page = page;
    this.#where = where;
    this.#chain = chain;
  }
  describe() {
    return `[FrameLocator ${this.#chain.join(' >> ')}]`;
  }
  get #inside(): Where {
    return {owner: {where: this.#where, steps: parseChain(this.#chain, {inFrame: !!this.#where}) as unknown as FindSelector[]}};
  }
  locator(selector: string) {
    return new Locator(this.#page, [selector], undefined, this.#inside);
  }
  getByRole(role: string, options: RoleOptions = {}) {
    return this.locator(roleSelector(role, options));
  }
  getByText(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(textSelector(text, options));
  }
  getByLabel(text: string | RegExp, options: {exact?: boolean} = {}) {
    return this.locator(labelSelector(text, options));
  }
  frameLocator(selector: string) {
    return new FrameLocator(this.#page, this.#inside, [selector]);
  }
  /** The owner element itself. */
  owner() {
    return new Locator(this.#page, this.#chain, undefined, this.#where);
  }
  first() {
    return this.nth(0);
  }
  last() {
    return new FrameLocator(this.#page, this.#where, [...this.#chain.slice(0, -1), `${this.#chain.at(-1)}:nth(last)`]);
  }
  nth(index: number) {
    return new FrameLocator(this.#page, this.#where, [...this.#chain.slice(0, -1), `${this.#chain.at(-1)}:nth(${index})`]);
  }
}

/** One key event through the browser's input pipeline. */
async function sendKey(page: Page, type: 'keyDown' | 'keyUp', key: {key: string; code: string; keyCode: number; text?: string}, bits: number) {
  await page.send('Input.dispatchKeyEvent', {type: type === 'keyDown' && key.text && !(bits & ~MODIFIER_BITS.Shift!) ? 'keyDown' : type === 'keyDown' ? 'rawKeyDown' : 'keyUp',
    key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, modifiers: bits, ...type === 'keyDown' && key.text && !(bits & ~MODIFIER_BITS.Shift!) ? {text: key.text} : {}});
}
/** A chord pressed and let go, with the modifiers `keyboard.down` holds (`held`): those stay down, the chord's own others
 * are pressed and let go around the key. The caller settles the page: `keyboard.press` after it, `pressSequentially` after
 * its last. */
async function strike(page: Page, {key, modifiers, bits}: ReturnType<typeof chordOf>, held = page.keyboard.held) {
  const own = modifiers.filter(modifier => !(held & MODIFIER_BITS[modifier]!)), all = bits | held;
  for (const modifier of own) await sendKey(page, 'keyDown', KEYS[modifier]!, all);
  await sendKey(page, 'keyDown', key, all);
  await sendKey(page, 'keyUp', key, all);
  for (const [index, modifier] of [...own].reverse().entries()) await sendKey(page, 'keyUp', KEYS[modifier]!, own.slice(0, own.length - 1 - index).reduce((sum, name) => sum | MODIFIER_BITS[name]!, held));
}

export class Keyboard {
  readonly #page: Page;
  /** The modifiers `down` holds, as CDP's bits: every later key and pointer event carries them until `up` lets them go. */
  #held = 0;
  constructor(page: Page) {
    this.#page = page;
  }
  get held() {
    return this.#held;
  }
  describe() {
    return '[Keyboard]';
  }
  async press(combination: string) {
    const chord = chordOf(String(combination));
    await this.#page.settled(() => strike(this.#page, chord));
    return null;
  }
  async down(name: string) {
    const key = keyOf(name);
    this.#held |= MODIFIER_BITS[key.key] ?? 0;
    await this.#page.acting(() => sendKey(this.#page, 'keyDown', key, this.#held));
  }
  async up(name: string) {
    const key = keyOf(name);
    this.#held &= ~(MODIFIER_BITS[key.key] ?? 0);
    await this.#page.acting(() => sendKey(this.#page, 'keyUp', key, this.#held));
  }
  async type(text: string) {
    await this.#page.settled(() => this.#page.send('Input.insertText', {text: String(text)}));
    return null;
  }
  insertText(text: string) {
    return this.type(text);
  }
}

const BUTTON_BITS: Record<string, number> = {left: 1, right: 2, middle: 4};
/** `page.mouse`: the pointer at page coordinates. */
export class Mouse {
  readonly #page: Page;
  constructor(page: Page) {
    this.#page = page;
  }
  describe() {
    return '[Mouse]';
  }
  #x = 0;
  #y = 0;
  #buttons = 0;
  /** A pointer event where it is, with the modifiers the keyboard holds. */
  #send(params: Record<string, unknown>) {
    const modifiers = this.#page.keyboard.held;
    return this.#page.acting(() => this.#page.send('Input.dispatchMouseEvent', {x: this.#x, y: this.#y, ...params, ...modifiers ? {modifiers} : {}}));
  }
  async move(x: number, y: number, {steps = 1}: {steps?: number} = {}) {
    const fromX = this.#x, fromY = this.#y, count = Math.max(1, Math.floor(Number(steps) || 1));
    for (let step = 1; step <= count; step++)
      await this.#send({type: 'mouseMoved', x: fromX + (x - fromX) * step / count, y: fromY + (y - fromY) * step / count, ...this.#buttons ? {buttons: this.#buttons} : {}});
    this.#x = x;
    this.#y = y;
    this.#page.notePointer(x, y);
  }
  /** Pressed or released where the pointer is (Playwright's `mouse.down` and `mouse.up`). */
  async down({button = 'left', clickCount = 1}: {button?: string; clickCount?: number} = {}) {
    this.#buttons |= BUTTON_BITS[button] ?? 1;
    await this.#send({type: 'mousePressed', button, buttons: this.#buttons, clickCount});
  }
  async up({button = 'left', clickCount = 1}: {button?: string; clickCount?: number} = {}) {
    this.#buttons &= ~(BUTTON_BITS[button] ?? 1);
    await this.#page.settled(() => this.#send({type: 'mouseReleased', button, buttons: this.#buttons, clickCount}));
  }
  async click(x: number, y: number, {button = 'left', clickCount = 1}: {button?: string; clickCount?: number} = {}) {
    const buttonBits = BUTTON_BITS[button] ?? 1;
    await this.#page.settled(async () => {
      await this.move(x, y);
      await this.#send({type: 'mousePressed', button, buttons: buttonBits, clickCount});
      await this.#send({type: 'mouseReleased', button, buttons: 0, clickCount});
      this.#page.notePointer(x, y);
    });
  }
  dblclick(x: number, y: number) {
    return this.click(x, y, {clickCount: 2});
  }
  /** Turned where the pointer is, as a person's wheel scrolls what is under it. */
  async wheel(deltaX: number, deltaY: number) {
    await this.#send({type: 'mouseWheel', deltaX, deltaY});
  }
}

export const GUEST_API: GuestApi = new Map<abstract new (...args: never[]) => unknown, readonly string[]>([
  [Page, ['targetId', 'keyboard', 'mouse', 'console', 'goto', 'reload', 'goBack', 'goForward', 'url', 'title', 'content', 'close', 'bringToFront', 'viewportSize', 'handleDialog',
    'locator', 'liveChoice', 'liveControl', 'getByRole', 'getByText', 'getByLabel', 'frameLocator', 'frames', 'mainFrame', 'click', 'fill', 'evaluate', 'snapshot', 'screenshot', 'pdf', 'video',
    'waitForLoadState', 'waitForURL', 'waitForSelector', 'waitForEvent', 'waitForTimeout']],
  [Locator, ['locator', 'filter', 'first', 'last', 'nth', 'all', 'count', 'contentFrame', 'getByRole', 'getByText', 'getByLabel',
    'click', 'dblclick', 'tap', 'hover', 'focus', 'blur', 'fill', 'clear', 'type', 'press', 'pressSequentially', 'check', 'uncheck', 'setChecked', 'selectOption', 'setInputFiles',
    'dragTo', 'scrollIntoViewIfNeeded', 'dispatchEvent', 'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'allInnerTexts', 'allTextContents', 'boundingBox',
    'highlight', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'evaluate', 'evaluateAll', 'screenshot', 'waitFor', 'pick', 'page']],
  [Frame, ['url', 'name', 'parentFrame', 'label', 'locator', 'getByRole', 'getByText', 'getByLabel', 'frameLocator', 'evaluate', '$$eval']],
  [FrameLocator, ['locator', 'getByRole', 'getByText', 'getByLabel', 'frameLocator', 'owner', 'first', 'last', 'nth']],
  [Keyboard, ['press', 'down', 'up', 'type', 'insertText']],
  [Mouse, ['move', 'down', 'up', 'click', 'dblclick', 'wheel']],
  [Download, ['page', 'suggestedFilename', 'url', 'path', 'saveAs', 'createReadStream', 'failure', 'cancel', 'delete']],
  [FileChooser, ['page', 'element', 'isMultiple', 'setFiles']],
  // A download's stream: read whole, or a chunk at a time.
  [Readable, ['read', 'toArray', 'setEncoding', 'destroy']],
]);

export class TabNotAttachedError extends Error {
  override name = 'TabNotAttachedError';
  readonly targetId: string;
  readonly reason: string;
  readonly tabClosed: boolean;
  constructor(targetId: string, reason: string, options?: ErrorOptions & {tabClosed?: boolean}) {
    super(`tab ${targetId} is not attached: ${reason}`, options);
    this.targetId = targetId;
    this.reason = reason;
    this.tabClosed = options?.tabClosed === true;
  }
}
export const NO_ACTIVE_TAB = 'No active tab to attach: ask the user to bring the tab forward, or choose one with listBrowserTabs() and attachBrowserTab(id).';
export const INSTALL_TRIES = 10, INSTALL_RETRY_MS = 200;
const installed = new WeakMap<Page, Map<string, Promise<unknown>>>();
export function installPageScript(page: Page, key: string, script: Source) {
  if (!(page instanceof Page)) throw new Error('installPageScript takes a page, a key and a script.');
  const keys = installed.get(page) ?? new Map<string, Promise<unknown>>(), name = String(key);
  installed.set(page, keys);
  const known = keys.get(name);
  if (known) return known.then(() => null);
  const run = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return typeof script === 'string' ? await page.evaluateSource(script) : await page.evaluate(script);
      } catch (error) {
        if (attempt >= INSTALL_TRIES || !/Execution context|Cannot find context|not ready/i.test(String((error as Error).message))) throw error;
        await sleep(INSTALL_RETRY_MS);
      }
    }
  })();
  keys.set(name, run);
  run.catch(() => keys.get(name) === run && keys.delete(name));
  return run.then(() => null);
}
/** How long a popup has to attach and be taken in before it is let go (closed). */
export const POPUP_ADOPT_MS = 10_000, POPUP_REPORT_MS = 2000;
export const OPEN_TAB_INTERACTIVE_MS = 15_000;

/** The exact debugger target ID, with or without the tab attachment prefix. */
function namedBrowserTarget(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const targetId = id.startsWith('tab:') ? id.slice(4) : id;
  return targetId && targetId === targetId.trim() ? targetId : undefined;
}

export function createWorld(tab: BoundCdp, {releaseIdle, files, closed, video, stepClock, popup, dialog, resumed, navigated, staleTarget, onCursor, naturalInput, actorConsole}: {releaseIdle?: ((targetId: string) => Promise<void>) | undefined; files?: WorldFiles | undefined;
  video?: PageOptions['video']; stepClock?: StepClock | undefined; dialog?: PageOptions['dialog']; resumed?: PageOptions['resumed'];
  /** Main-frame navigation on an attached page. */
  navigated?: PageOptions['navigated'];
  /** Optional cursor hook notified on non-CDP browser actions (in-page click, focus, scroll, history traversal). */
  onCursor?: PageOptions['onCursor'];
  /** Whether realistic pointer micro-offset & press duration apply (`false` for exact coordinate tests). */
  naturalInput?: boolean | undefined;
  /** Optional browser-level `BrowserCdp` console client for `AuxActor.watchConsole` without `Runtime.enable`. */
  actorConsole?: BrowserActorConsole | undefined;
  /** A target closed or discovered absent before/without a live Page handle in this world. */
  staleTarget?: ((targetId: string) => void) | undefined;
  popup?: ((page: Page) => Promise<void> | void) | undefined;
  /** After closeTab, page.close(), or external target closure: the REPL's own bookkeeping for the tab. */
  closed?: ((page: Page, external?: boolean) => Promise<void> | void) | undefined} = {}) {
  const pages = new Map<string, Page>(), references = new Map<string, unknown>();
  const closingTargets = new Set<string>(), closedNotified = new WeakMap<Page, Promise<void>>(), closedTargetIds = new Set<string>();
  const notifyClosed = (page: Page, external: boolean): Promise<void> => {
    const existing = closedNotified.get(page);
    if (existing) return existing;
    pages.delete(page.targetId);
    references.delete(page.targetId);
    closedTargetIds.add(page.targetId);
    const done = Promise.resolve(closed?.(page, external)).then(() => undefined);
    closedNotified.set(page, done);
    return done;
  };
  const onTargetClosed = (page: Page) => {
    const external = !closingTargets.has(page.targetId);
    void page.videoClosed().catch(() => undefined);
    void notifyClosed(page, external).catch(() => undefined);
  };
  const tabs = () => [...pages.values()].filter(page => !page.closed);
  const closeTab = async (page: Page) => {
    if (!page || !(page instanceof Page)) throw new Error('closeTab takes a page.');
    closingTargets.add(page.targetId);
    try {
      await page.videoClosed();
      // A tab already closed externally needs no bridge close round-trip; finalize local cleanup immediately.
      if (page.targetClosed) {
        page.stopFollowing();
        page.closed = true;
      } else if (page.owned) {
        // A tab the chat opened is closed; one the user lent it is only let go.
        page.stopFollowing();
        try {
          // Release the download lease while its debugger can still answer, before closing the target. A debugger that no longer
          // answers went with its tab (the worker drops a closed tab's attachment), and closing the target ends it anyway: the
          // browser's answer to the close decides. Before this a tab the person had closed failed every retry of the close.
          await page.detachDebugger().catch(() => undefined);
          const answer = await tab.controlTab({action: 'close', targetId: page.targetId});
          page.targetClosed ||= tabClosed(answer);
        } catch (error) {
          // A task that is over left the tab open (its connection gone, or the worker closed it): it is closed as the chat's tab
          // through the profile's connection now. A browser that is quitting ends it itself.
          if (!tab.isOver(error)) throw error;
          if ((error as Error)?.message !== BROWSER_QUITTING) {
            const confirmed = await tab.closeAfterOver(page.targetId);
            page.targetClosed ||= confirmed;
          }
        }
        page.closed = true;
      } else await page.release();
      await notifyClosed(page, false);
      pages.delete(page.targetId);
      return null;
    } finally {
      closingTargets.delete(page.targetId);
    }
  };
  const attach = async (targetId: string, source: 'opened' | 'popup' | 'borrowed') => {
    const owned = source !== 'borrowed';
    const known = pages.get(targetId);
    // A page whose debugger the browser let go of (or parked between turns) while the tab stayed comes back as itself.
    if (known && ((!known.closed && !known.parked) || await known.resume())) return known;
    if (known?.targetClosed) {
      pages.delete(targetId);
      references.delete(targetId);
      staleTarget?.(targetId);
      throw new TabNotAttachedError(targetId, 'The task tab is unavailable.', {tabClosed: true});
    }
    await releaseIdle?.(targetId).catch(() => undefined);
    let info: {targetInfo?: {url?: string; title?: string}} | undefined;
    let missing: unknown;
    try {
      info = await tab.send('Target.getTargetInfo', {targetId}) as {targetInfo?: {url?: string; title?: string}} | undefined;
    } catch (error) {
      if (isMissingTabError(error)) missing = error;
    }
    if (!owned && missing) {
      pages.delete(targetId);
      references.delete(targetId);
      staleTarget?.(targetId);
      throw new TabNotAttachedError(targetId, (missing as Error).message, {cause: missing, tabClosed: true});
    }
    let page: Page;
    try {
      page = await new Page(tab, targetId, {owned, popup: source === 'popup', url: info?.targetInfo?.url ?? '', title: info?.targetInfo?.title ?? '', reference: references.get(targetId), files, close: closeTab, video, stepClock, dialog, resumed, navigated, onTargetClosed, onCursor, naturalInput, actorConsole}).open();
    } catch (error) {
      const closedTarget = isMissingTabError(error);
      if (closedTarget) {
        pages.delete(targetId);
        references.delete(targetId);
        staleTarget?.(targetId);
      }
      throw new TabNotAttachedError(targetId, (error as Error).message, {cause: error, tabClosed: closedTarget});
    }
    pages.set(targetId, page);
    closedTargetIds.delete(targetId);
    return page;
  };
  const adopting = new Set<Promise<unknown>>();
  tab.onEvent(event => {
    if (event.method !== 'Target.targetCreated') return;
    const info = (event.params as {targetInfo?: {targetId?: string; type?: string; openerId?: string}}).targetInfo;
    const opener = info?.openerId ? pages.get(info.openerId) : undefined;
    if (info?.type !== 'page' || !info.targetId || !opener || opener.closed || pages.has(info.targetId)) return;
    const made = adopt(info.targetId).finally(() => adopting.delete(made));
    adopting.add(made);
  });
  /** A popup attached and taken in (its site limits, its row), within POPUP_ADOPT_MS; one that fails, or is attached only
   * after that, is closed: an owned tab the chat holds without its limits or its row is none it should keep. */
  const adopt = async (targetId: string) => {
    const attaching = attach(targetId, 'popup');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), POPUP_ADOPT_MS); });
    try {
      const page = await Promise.race([attaching, late]);
      if (page === 'late') {
        void attaching.then(closeTab, () => undefined).catch(() => undefined);
        return;
      }
      try {
        await Promise.race([Promise.resolve(popup?.(page)), late.then(() => { throw new Error('The popup was not taken in in time.'); })]);
      } catch {
        await closeTab(page).catch(() => undefined);
      }
    } catch {
      // It would not attach: nothing of it is held.
    } finally {
      clearTimeout(timer);
    }
  };
  tab.onEvent(event => {
    if (event.method === 'Target.targetDestroyed') {
      const targetId = (event.params as {targetId?: unknown} | undefined)?.targetId;
      if (typeof targetId !== 'string') return;
      const page = pages.get(targetId);
      if (page) page.markTargetClosed();
      else {
        references.delete(targetId);
        if (!closingTargets.has(targetId) && !closedTargetIds.has(targetId)) {
          closedTargetIds.add(targetId);
          staleTarget?.(targetId);
        }
      }
      return;
    }
    if (event.method !== 'Aux.tabReferenceRebound') return;
    const {targetId, url, documentCapability} = event.params as {targetId?: string; url?: string; documentCapability?: unknown};
    if (!targetId) return;
    const reference = documentCapability === undefined ? undefined : {targetId, url: String(url ?? ''), documentCapability};
    if (reference) references.set(targetId, reference);
    const page = pages.get(targetId);
    if (page) reboundPages.get(page)?.(String(url ?? ''), reference);
  });
  /** Gives a tab up, as an idle chat does when another chat needs it: let go (never closed), and forgotten here. */
  const releasePage = async (targetId: string) => {
    const page = pages.get(targetId);
    if (!page) return false;
    await page.release();
    pages.delete(targetId);
    return true;
  };
  return {
    tabs,
    /** The popups being attached now, waited for up to POPUP_REPORT_MS (a step's report names them; one still coming is
     * named by the next step's). */
    async adopted() {
      const until = Date.now() + POPUP_REPORT_MS;
      while (adopting.size && Date.now() < until) await Promise.race([Promise.all([...adopting]), delay(Math.max(0, until - Date.now()))]);
    },
    async openTab() {
      const made = await tab.createAgentTab('about:blank');
      if (!made.targetId) throw new Error('The browser did not open the tab.');
      try {
        return await attach(made.targetId, 'opened');
      } catch (error) {
        await tab.controlTab({action: 'close', targetId: made.targetId}).catch(async closeError => {
          if (tab.isOver(closeError) && (closeError as Error)?.message !== BROWSER_QUITTING) {
            await tab.closeAfterOver(made.targetId).catch(() => undefined);
          }
        });
        throw error;
      }
    },
    releasePage,
    async releaseAllPages() {
      for (const targetId of [...pages.keys()]) await releasePage(targetId);
    },
    async listBrowserTabs() {
      const {targetInfos} = await tab.send('Target.getTargets') as {
        targetInfos: {
          targetId: string;
          title: string;
          url: string;
          active?: boolean;
          pane?: 'left' | 'right';
          ghost?: boolean;
          splitId?: string;
          partnerTargetId?: string;
        }[];
      };
      return targetInfos.map(({targetId, title, url, active, pane, ghost, splitId, partnerTargetId}) => ({
        id: targetId,
        targetId,
        title,
        url,
        ...(active === true ? {active: true} : {}),
        ...(pane === 'left' || pane === 'right' ? {pane} : {}),
        ...(typeof ghost === 'boolean' ? {ghost} : {}),
        ...(splitId ? {splitId} : {}),
        ...(partnerTargetId ? {partnerTargetId} : {}),
      }));
    },
    /** Attaches both panes of the active Split View (including Split with Ghost) in one step. */
    async attachSplitPanes() {
      const {targetInfos} = await tab.send('Target.getTargets') as {
        targetInfos: {
          targetId: string;
          active?: boolean;
          focusedWindow?: boolean;
          windowId?: number;
          pane?: 'left' | 'right';
          ghost?: boolean;
          splitId?: string;
          partnerTargetId?: string;
        }[];
      };
      const withSplit = targetInfos.filter(info => typeof info.splitId === 'string' && info.splitId);
      const anchor = withSplit.find(info => info.active && info.focusedWindow)
        ?? withSplit.find(info => info.active)
        ?? withSplit[0];
      if (!anchor?.splitId) throw new Error('No Split View pair is open.');
      const pair = withSplit.filter(info => info.splitId === anchor.splitId);
      const leftInfo = pair.find(info => info.pane === 'left') ?? pair[0];
      const rightInfo = pair.find(info => info.pane === 'right') ?? pair.find(info => info.targetId !== leftInfo?.targetId);
      if (!leftInfo || !rightInfo) throw new Error('Split View pair is incomplete.');
      const [left, right] = await Promise.all([attach(leftInfo.targetId, 'borrowed'), attach(rightInfo.targetId, 'borrowed')]);
      return {
        splitId: anchor.splitId,
        left,
        right,
        leftMeta: {pane: leftInfo.pane ?? 'left', ghost: leftInfo.ghost === true, targetId: leftInfo.targetId},
        rightMeta: {pane: rightInfo.pane ?? 'right', ghost: rightInfo.ghost === true, targetId: rightInfo.targetId},
      };
    },
    async attachBrowserTab(id: unknown) {
      const targetId = namedBrowserTarget(id);
      if (!targetId) throw new TypeError('attachBrowserTab requires a tab ID. Use targetId or id from listBrowserTabs().');
      return attach(targetId, 'borrowed');
    },
    getTabByTargetId(id: unknown) {
      const targetId = namedBrowserTarget(id);
      return targetId ? pages.get(targetId) ?? null : null;
    },
    closeTab,
    async attachActiveBrowserTab() {
      const {targetInfos} = await tab.send('Target.getTargets') as {targetInfos: {targetId: string; active?: boolean; focusedWindow?: boolean; windowId?: number}[]};
      const active = targetInfos.filter(info => info.active), bound = (tab as {task?: {context?: {windowId?: number | null}}}).task?.context?.windowId;
      const chosen = active.find(info => info.focusedWindow) ?? active.find(info => bound != null && info.windowId === bound) ?? (active.length === 1 ? active[0] : undefined);
      if (!chosen) throw new Error(NO_ACTIVE_TAB);
      return attach(chosen.targetId, 'borrowed');
    },
    async stepEnded() {
      await Promise.all(tabs().map(page => page.stepEnded().catch(() => undefined)));
    },
    /** The chat's turn ended: the agent's dialogs left unanswered are dismissed. */
    async dismissDialogs() {
      await Promise.all(tabs().map(page => page.dismissDialog().catch(() => undefined)));
    },
    /** Detaches `chrome.debugger` from idle borrowed ordinary user tabs between turns so BFCache stays eligible (S3). */
    async parkIdle(canPark?: (page: Page) => boolean) {
      await Promise.all(tabs().filter(page => !page.owned && !page.parked && (!canPark || canPark(page))).map(page => page.park().catch(() => false)));
    },
    async close() {
      for (const page of pages.values()) await page.discardVideo();
      for (const page of pages.values()) await page.dismissDialog().catch(() => undefined);
      for (const page of pages.values()) page.stopFollowing();
      pages.clear();
      await tab.close();
    },
  };
}
export type World = ReturnType<typeof createWorld>;
