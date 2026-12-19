import {MAX_TIMEOUT_MS} from '../tools/shell.ts';
import type {LiveTabInfo} from './live-context.ts';
import type {LiveAction, LiveClick, LiveKey, LiveRole} from './live-intent.ts';

/** A target comes from the native editor, never from a transcript or the page. */
export type LiveTarget = {
  bundleId?: string | undefined;
  pid?: number | undefined;
  windowId?: number | undefined;
  appName?: string | undefined;
  windowTitle?: string | undefined;
  selectedText?: string | undefined;
  /** Only the daemon can capture a tab. Null records an empty selection.
   * An absent property still allows a fresh lookup for an uncaptured command. */
  browserTab?: {windowId: number; id: number; info: LiveTabInfo | undefined} | null | undefined;
};
export type LiveBrowserCommand = 'focus' | 'newTab' | 'closeTab' | 'nextTab' | 'previousTab';
export type LiveStep = {
  track?: 'next' | 'previous';
  name: 'slipstream_browser' | 'repl' | 'mac_keys' | 'mac_act' | 'mac_open' | 'mac_observe' | 'mac_look';
  args: import('@earendil-works/pi-ai').ToolCall['arguments'];
};

export type ListedTab = {active?: boolean; focusedWindow?: boolean; windowId?: number; targetId?: string; title?: string; url?: string};

/** The launcher anchor can be hours old. Resolve in the original profile and browsing mode only. */
export function selectedLiveTabInfo(tabs: ListedTab[], windowId: number): LiveTabInfo | undefined {
  const active = tabs.filter(tab => tab.active && tab.targetId);
  const focused = active.filter(tab => tab.focusedWindow);
  const bound = active.filter(tab => tab.windowId === windowId);
  const candidates = tabs.some(tab => tab.focusedWindow) ? focused : bound;
  if (candidates.length !== 1) return undefined;
  const chosen = candidates[0];
  const targetId = chosen?.targetId;
  if (!chosen || !targetId) return undefined;
  const winId = chosen.windowId ?? windowId;
  const openTabs = tabs
    .filter(tab => tab.windowId === winId && (tab.title || tab.url))
    .map(tab => ({title: tab.title, url: tab.url, active: tab.targetId === targetId}));
  return {
    targetId,
    ...(chosen.title ? {title: chosen.title} : {}),
    ...(chosen.url ? {url: chosen.url} : {}),
    ...(openTabs.length > 1 ? {openTabs} : {}),
  };
}

export function selectedLiveTab(tabs: ListedTab[], windowId: number) {
  return selectedLiveTabInfo(tabs, windowId)?.targetId;
}

const browserKeys: Record<LiveKey, string> = {
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  enter: 'Enter', tab: 'Tab', escape: 'Escape', space: 'Space',
  backspace: 'Backspace', delete: 'Delete', pageup: 'PageUp', pagedown: 'PageDown',
};

const macModNames: Readonly<Record<string, string>> = {
  meta: 'cmd', command: 'cmd', cmd: 'cmd',
  control: 'ctrl', ctrl: 'ctrl',
  alt: 'option', option: 'option',
  shift: 'shift',
};

const macKeyNames: Readonly<Record<string, string>> = {
  enter: 'return', return: 'return',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  pageup: 'pageup', pagedown: 'pagedown',
  backspace: 'backspace', delete: 'delete', escape: 'escape', tab: 'tab', space: 'space',
  home: 'home', end: 'end',
};

function macChord(canonical: string): string {
  const parts = canonical.split('+');
  return parts.map((part, index) => {
    const lower = part.toLowerCase();
    if (index < parts.length - 1) return macModNames[lower] ?? lower;
    return macKeyNames[lower] ?? lower;
  }).join('+');
}

/** Use the running chat's bound browser and its permission-aware REPL. Values are JSON literals.
 * Require the original active tab even when a prior command already attached it. */
function inTab(id: string, body: string): LiveStep {
  const code = `await (async () => {
    const id = ${JSON.stringify(id)};
    if (!(await listBrowserTabs()).some(tab => tab.targetId === id && tab.active)) throw Error("The selected tab changed.");
    const p = getTabByTargetId(id) || await attachBrowserTab(id);
    ${body}
  })()`;
  return {name: 'repl', args: {title: 'Slipstream by Aux', code}};
}

// Spoken names often differ only in capitalization. The full label is data, never a pattern.
function exactPattern(label: string): string {
  const exact = new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'iu');
  return `new RegExp(${JSON.stringify(exact.source)}, 'iu')`;
}

function locate(label: string, role?: LiveRole) {
  const match = exactPattern(label);
  return role ? `const target = p.getByRole('${role}', {name: ${match}});` : `const target = p.getByLabel(${match});`;
}

export const NO_MATCH = 'Slipstream by Aux found no matching control. No input was sent.';

type NoMatchPolicy = 'return' | 'throw';
function noMatchStatement(policy: NoMatchPolicy): string {
  return policy === 'return'
    ? `return console.log(${JSON.stringify(NO_MATCH)});`
    : 'throw Error("The selected target changed. Stopped before the next action.");';
}

function unique(selector: string, policy: NoMatchPolicy) {
  return `${selector}
    const matches = await target.count();
    if (!matches) ${noMatchStatement(policy)}
    if (matches !== 1 || !await target.isVisible()) throw Error("Choose one visible control.");`;
}

function locateInteractive(label: string, role: LiveRole | undefined, policy: NoMatchPolicy): string {
  const match = exactPattern(label);
  const miss = noMatchStatement(policy);
  if (role) {
    return `const exact = ${match};
    let target;
    if (typeof p.liveControl === 'function') {
      target = await p.liveControl(${JSON.stringify(label)}, ${JSON.stringify(role)});
      if (!target) ${miss}
    } else {
      target = p.getByRole(${JSON.stringify(role)}, {name: exact});
      const matches = await target.count();
      if (!matches) ${miss}
      if (matches !== 1 || !await target.isVisible()) throw Error("Choose one visible control.");
    }`;
  }
  return `const exact = ${match};
    let target;
    if (typeof p.liveControl === 'function') {
      target = await p.liveControl(${JSON.stringify(label)});
      if (!target) ${miss}
    } else {
      const btn = p.getByRole('button', {name: exact});
      const btnCount = await btn.count();
      if (btnCount === 1 && await btn.isVisible()) {
        target = btn;
      } else if (btnCount > 1) {
        throw Error("Choose one visible control.");
      } else {
        let found = null, total = 0;
        for (const role of ['link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch']) {
          const candidate = p.getByRole(role, {name: exact});
          const count = await candidate.count();
          if (!count) continue;
          total += count;
          if (total > 1 || !await candidate.isVisible()) throw Error("Choose one visible control.");
          found = candidate;
        }
        if (!found) {
          if (btnCount > 0) throw Error("Choose one visible control.");
          ${miss}
        }
        target = found;
      }
    }`;
}

export function liveObservation(tabId: string, options?: {capture?: boolean}) {
  const capture = options?.capture === true;
  return inTab(tabId, `console.log((await snapshot(p, {capture: ${capture ? 'true' : 'false'}})).tree);`);
}

export function liveMacObservation(windowId: number, options?: {capture?: boolean; useLookTool?: boolean}): LiveStep {
  if (options?.useLookTool) return {name: 'mac_look', args: {windowId}};
  return {name: 'mac_observe', args: options?.capture === true ? {windowId, look: true} : {windowId}};
}

type ReplAction = Exclude<LiveAction, {kind: 'activate' | 'appOp' | 'windowOp' | 'track'}>;

function browserAction(action: ReplAction, policy: NoMatchPolicy = 'return'): string {
  switch (action.kind) {
    case 'newTab': return `const opened = await openTab(${JSON.stringify(action.url ?? 'about:blank')});
    await opened.bringToFront();
    if (!(await listBrowserTabs()).some(tab => tab.targetId === opened.targetId && tab.active)) throw Error("Could not confirm the new tab.");`;
    case 'navigate': return action.direction === 'back' ? 'await p.goBack();'
      : action.direction === 'forward' ? 'await p.goForward();'
      : 'await p.reload();';
    case 'tabOp': return action.op === 'close' ? 'await p.close();'
      : action.op === 'next' ? "await p.keyboard.press('Control+Tab');"
      : action.op === 'previous' ? "await p.keyboard.press('Control+Shift+Tab');"
      : "await p.keyboard.press('Meta+Shift+T');";
    case 'zoom': return action.op === 'in' ? "await p.keyboard.press('Meta+=');"
      : action.op === 'out' ? "await p.keyboard.press('Meta+-');"
      : "await p.keyboard.press('Meta+0');";
    case 'shortcut': return `await p.keyboard.press(${JSON.stringify(action.keys)});`;
    case 'compare': return `const target = await p.liveChoice(${JSON.stringify(action.choice)});
    if (!target) ${noMatchStatement(policy)}
    if (await target.count() !== 1 || !await target.isVisible()) throw Error("The choices changed.");
    await target.click();`;
    case 'type': return `await p.keyboard.insertText(${JSON.stringify(action.text)});`;
    case 'key': return `await p.keyboard.press(${JSON.stringify(browserKeys[action.key])});`;
    case 'scroll': {
      const {direction} = action;
      if (direction === 'top' || direction === 'bottom') return `await p.keyboard.press('${direction === 'top' ? 'Home' : 'End'}');`;
      const step = action.amount ?? 540;
      const delta = {up: [0, -step], down: [0, step], left: [-step, 0], right: [step, 0]};
      return `await p.mouse.wheel(${delta[direction].join(', ')});`;
    }
    case 'focus': return `${unique(locate(action.label), policy)} await target.focus();`;
    case 'fill': return `${unique(locate(action.label), policy)} await target.fill(${JSON.stringify(action.value)});`;
    case 'check': return `${unique(locate(action.label), policy)} await target.setChecked(${action.checked});`;
    case 'select': return `${unique(locate(action.label), policy)}
    const options = await target.evaluate(el => Array.from(el.options || [], item => item.label));
    const names = options.filter(name => name.trim().toLowerCase() === ${JSON.stringify(action.value.trim().toLowerCase())});
    if (!names.length) ${noMatchStatement(policy)}
    if (names.length !== 1) throw Error("Choose one option.");
    await target.selectOption({label: names[0]});`;
    case 'click': case 'point': {
      const step = action.kind === 'click' ? 'await target.click();' : `await target.highlight(${JSON.stringify({mark: action.mark ?? 'highlight'})});`;
      return `${locateInteractive(action.label, action.role, policy)}
    ${step}`;
    }
  }
}

export function isBatchableBrowserAction(action: LiveAction): action is ReplAction {
  if (action.kind === 'activate' || action.kind === 'appOp' || action.kind === 'windowOp' || action.kind === 'track') return false;
  if (action.kind === 'newTab' && !action.url) return false;
  if (action.kind === 'tabOp' && action.op !== 'reopen') return false;
  return true;
}

/** Runs consecutive local browser actions in one REPL call, preserving active-tab verification and no-replay safety. */
export function liveBatchStep(actions: readonly LiveAction[], target: LiveTarget, tabId?: string): LiveStep | undefined {
  if (target.bundleId !== 'dev.aux.browser' || !tabId || actions.length === 0) return undefined;
  if (!actions.every(isBatchableBrowserAction)) return undefined;
  if (actions.length === 1) return inTab(tabId, browserAction(actions[0]!, 'return'));
  const body = actions.map((action, index) => `{\n    ${browserAction(action, index === 0 ? 'return' : 'throw')}\n  }`).join('\n  ');
  return inTab(tabId, body);
}

// One interruptible tool call per explicit watch. Every click is resolved and admitted afresh.
// Only a replacement node, disappearance or disable/enable cycle rearms the button.
export function watchButton(targetId: string, action: LiveClick): LiveStep {
  const step = inTab(targetId, `${locate(action.label, action.role ?? 'button')}
    while (true) {
      const [matches, tabs] = await Promise.all([target.count(), listBrowserTabs()]);
      if (!tabs.some(tab => tab.targetId === id && tab.active)) throw Error("The selected tab changed.");
      if (matches !== 1 || !await target.isVisible()) throw Error("Choose one visible button.");
      await target.click({watch: true});
      await target.waitFor({state: 'changed', timeout: ${MAX_TIMEOUT_MS}});
      await target.waitFor({state: 'visible', timeout: ${MAX_TIMEOUT_MS}});
    }`);
  step.args.timeout_ms = MAX_TIMEOUT_MS;
  return step;
}

export function liveStep(action: LiveAction, target: LiveTarget, tabId?: string): LiveStep | undefined {
  if (action.kind === 'track') {
    if (!target.pid || !target.windowId || !target.bundleId || target.bundleId === 'dev.aux.browser') return undefined;
    if (!action.app) return {name: 'mac_keys', args: {windowId: target.windowId, keys: [action.direction]}};
    // System media keys go to Now Playing, which may be a different player.
    // A named request needs the specific app and its own transport control.
    const canonical = (name: string) => name.normalize('NFC').toLowerCase().replace(/\.app$/, '').replace(/\s+/g, '');
    if (canonical(action.app) !== canonical(target.appName ?? '') && action.app !== target.bundleId) return undefined;
    const name = action.direction === 'next' ? 'Next track' : 'Previous track';
    return {name: 'mac_act', track: action.direction, args: {windowId: target.windowId, role: 'button', name, action: 'press'}};
  }
  if (action.kind === 'activate') {
    if (/^(?:aux|aux\.app|dev\.aux\.browser)$/i.test(action.app)) return {name: 'slipstream_browser', args: {action: 'focus'}};
    return {name: 'mac_open', args: {app: action.app, op: 'activate'}};
  }
  if (action.kind === 'appOp') {
    return {name: 'mac_open', args: {app: action.app, op: action.op}};
  }
  if (action.kind === 'newTab' && (target.bundleId === 'dev.aux.browser' || action.aux)) {
    if (!action.url) return {name: 'slipstream_browser', args: {action: 'newTab'}};
    // Internal pages have no attachable target, but opening a web address needs none.
    if (!tabId) return {name: 'repl', args: {title: 'Slipstream by Aux', code: browserAction(action)}};
  }
  if (action.kind === 'tabOp' && target.bundleId === 'dev.aux.browser') {
    if (action.op === 'close') return {name: 'slipstream_browser', args: {action: 'closeTab'}};
    if (action.op === 'next') return {name: 'slipstream_browser', args: {action: 'nextTab'}};
    if (action.op === 'previous') return {name: 'slipstream_browser', args: {action: 'previousTab'}};
    return tabId ? inTab(tabId, browserAction(action)) : undefined;
  }
  if (target.bundleId === 'dev.aux.browser') {
    if (action.kind === 'windowOp') return undefined;
    return tabId ? inTab(tabId, browserAction(action)) : undefined;
  }
  const {windowId, pid, bundleId} = target;
  if (!windowId || !pid || !bundleId) return undefined;
  if (action.kind === 'windowOp') return {name: 'mac_act', args: {windowId, window: action.op}};
  if (action.kind === 'type') return {name: 'mac_keys', args: {windowId, text: action.text}};
  if (action.kind === 'key') return {name: 'mac_keys', args: {windowId, keys: [macKeyNames[action.key] ?? action.key]}};
  if (action.kind === 'shortcut') return {name: 'mac_keys', args: {windowId, keys: [macChord(action.keys)]}};
  if (action.kind === 'navigate') {
    const chord = action.direction === 'back' ? 'cmd+[' : action.direction === 'forward' ? 'cmd+]' : 'cmd+r';
    return {name: 'mac_keys', args: {windowId, keys: [chord]}};
  }
  if (action.kind === 'tabOp') {
    const chord = action.op === 'close' ? 'cmd+w' : action.op === 'next' ? 'ctrl+tab' : action.op === 'previous' ? 'ctrl+shift+tab' : 'cmd+shift+t';
    return {name: 'mac_keys', args: {windowId, keys: [chord]}};
  }
  if (action.kind === 'zoom') {
    const chord = action.op === 'in' ? 'cmd+=' : action.op === 'out' ? 'cmd+-' : 'cmd+0';
    return {name: 'mac_keys', args: {windowId, keys: [chord]}};
  }
  if (action.kind === 'click' && (!action.role || action.role === 'button')) {
    return {name: 'mac_act', args: {windowId, name: action.label, role: 'button', action: 'press'}};
  }
  if (action.kind === 'scroll' && action.direction !== 'left' && action.direction !== 'right') {
    const key = {top: 'home', bottom: 'end', up: 'pageup', down: 'pagedown'}[action.direction];
    if (key) return {name: 'mac_keys', args: {windowId, keys: [key]}};
  }
  return undefined;
}
