/* See THIRD_PARTY.md for applicable source credits. */

/* See THIRD_PARTY.md for applicable source credits. */
// Armed waits a minute for the click: a picker whose chat page closed would otherwise hold the tab's debugger.
export const AUX_PICKER_TIMEOUT_MS = Object.freeze({arming: 2000, armed: 60000, describing: 5000, flashing: 1500});
/** Picks kept for the composer and the REPL, newest last; each carries its crop. */
export const AUX_PICKER_KEEP = 16;
export const AUX_PICKER_KEY = 'aux.picker.v1';

// ---------------------------------------------------------------------------------------------------------
// The machine. off: nothing; arming: inspect mode on its way; armed: waiting for the click; describing: the
// clicked element being read; flashing: the pick highlighted before the picker lets go; closed: the one
// terminal phase. Answers carry the attempt that asked; an older one changes nothing.

export const AUX_PICKER_PHASES = Object.freeze(['off', 'arming', 'armed', 'describing', 'flashing', 'closed']);
const END = Object.freeze({stop: 'off', navigated: 'off', detached: 'off', disposed: 'closed'});
export const AUX_PICKER_MOVES = Object.freeze({
  off: Object.freeze({start: 'arming', ...END}),
  arming: Object.freeze({start: 'arming', armed: 'armed', armFailed: 'off', timeout: 'off', ...END}),
  armed: Object.freeze({start: 'armed', picked: 'describing', timeout: 'off', ...END}),
  describing: Object.freeze({described: 'flashing', describeFailed: 'off', timeout: 'off', ...END}),
  flashing: Object.freeze({start: 'arming', flashed: 'flashing', timeout: 'off', ...END}),
  closed: Object.freeze({}),
});
export const AUX_PICKER_ANSWERS = Object.freeze(['armed', 'armFailed', 'described', 'describeFailed', 'flashed', 'timeout']);

/** The pure transition: {state, effects}. State {phase, attempt}. Effects: arm, disarm, describe, pick,
 * flash, hide, detach, timer, report. An illegal move throws. */
export function auxPickerNext(state, event) {
  if (AUX_PICKER_ANSWERS.includes(event.type) && event.attempt !== state.attempt) return {state, effects: []};
  if (event.type === 'timeout' && event.phase !== state.phase) return {state, effects: []};
  const phase = AUX_PICKER_MOVES[state.phase]?.[event.type];
  if (!phase) throw Error(`Picker: no ${event.type} from ${state.phase}`);
  const attempt = state.attempt + 1, at = next => Object.freeze({phase: next, attempt});
  const report = (next, extra) => ({type: 'report', phase: next, ...extra});
  switch (event.type) {
    case 'start':
      if (state.phase === 'arming' || state.phase === 'armed') return {state, effects: []};
      return {state: at('arming'), effects: [report('arming'), {type: 'timer', phase: 'arming', attempt}, {type: 'arm', attempt}]};
    case 'armed':
      return {state: at('armed'), effects: [report('armed'), {type: 'timer', phase: 'armed', attempt}]};
    case 'picked':
      return {state: at('describing'), effects: [{type: 'disarm'}, report('describing'), {type: 'timer', phase: 'describing', attempt}, {type: 'describe', attempt, backendNodeId: event.backendNodeId}]};
    case 'described':
      return {state: at('flashing'), effects: [{type: 'pick', pick: event.pick}, report('picked', {pick: event.pick}), {type: 'flash', attempt, backendNodeId: event.pick.backendNodeId}]};
    case 'flashed':
      return {state: at('flashing'), effects: [{type: 'timer', phase: 'flashing', attempt}]};
    case 'disposed':
      return {state: Object.freeze({phase: 'closed', attempt}), effects: state.phase === 'off' ? [] : [{type: 'disarm'}, {type: 'hide'}, {type: 'detach'}]};
    default: {
      // stop, navigated, detached, armFailed, describeFailed, timeout: whatever runs ends, and the debugger goes.
      if (state.phase === 'off') return {state, effects: []};
      const failed = event.type === 'armFailed' || event.type === 'describeFailed' || event.type === 'timeout' && state.phase !== 'flashing' && state.phase !== 'armed';
      const error = failed ? event.error ?? (state.phase === 'arming' ? 'The picker couldn’t start on this page.' : 'Aux couldn’t read that element.') : undefined;
      const disarm = state.phase === 'arming' || state.phase === 'armed' ? [{type: 'disarm'}] : [];
      return {state: at('off'), effects: [...disarm, {type: 'hide'}, ...event.type === 'detached' ? [] : [{type: 'detach'}], report('off', error ? {error} : {})]};
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// The page side. Each runs in Aux's isolated world, so the page's own scripts never see it.

/** Local dev servers only: loopback, .localhost, .local and .test names, and private IPv4 addresses. */
export function auxPickerLocal(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /\.(localhost|local|test)$/.test(host)
    || /^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host);
}

/** On the picked element (`this`): a short label, a selector that finds it again (" >>> " enters a shadow
 * root), computed style and text. */
export function auxPickerDescribe() {
  const label = this.localName + (this.id ? '#' + this.id : '') + Array.from(this.classList, name => '.' + name).join('');
  const segments = [];
  for (let start = this; start;) {
    const root = start.getRootNode(), path = [];
    for (let node = start; node; node = node.parentElement) {
      if (node.id && root.querySelectorAll('#' + CSS.escape(node.id)).length === 1) { path.unshift('#' + CSS.escape(node.id)); break; }
      if (node === node.ownerDocument.body) { path.unshift('body'); break; }
      const same = Array.from(node.parentNode?.children ?? []).filter(child => child.localName === node.localName);
      path.unshift(CSS.escape(node.localName) + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(node) + 1) + ')' : ''));
    }
    segments.unshift(path.join(' > '));
    start = root instanceof ShadowRoot ? root.host : undefined;
  }
  const selector = segments.join(' >>> ');
  const text = (this.innerText ?? this.textContent ?? '').trim();
  const css = getComputedStyle(this);
  const styles = Object.fromEntries(Array.from(css, key => [key, css.getPropertyValue(key)]));
  const viewport = {width: innerWidth, height: innerHeight};
  return {styles, viewport, label, selector, ...(text ? {text} : {})};
}

/* See THIRD_PARTY.md for applicable source credits. */
export function auxPickerNote(pick) {
  const quote = value => JSON.stringify(String(value));
  const selector = pick.selector && pick.selector.length <= 300 ? `selector ${quote(pick.selector)}${pick.selector.includes(' >>> ') ? ' (">>>" enters a shadow root)' : ''}` : '';
  const details = [pick.role ? `role ${pick.role}` : '', pick.name ? `accessible name ${quote(pick.name)}` : '',
    pick.text && pick.text !== pick.name ? `text ${quote(pick.text.slice(0, 80))}` : '', selector].filter(Boolean);
  return `[Picked element ${pick.id}: the ${quote(pick.label)} element at ${pick.url}${details.length ? ` (${details.join('; ')})` : ''}. `
    + `In the repl, await picked(${quote(pick.id)}) is a live locator for it until the page navigates or the element goes.]`;
}

// ---------------------------------------------------------------------------------------------------------
// The driver: one picker per tab, over the worker's own debugger attachment.

/** deps: attach(tabId), detach(tabId), send(tabId, method, params), target(tabId) → {targetId, url, ...},
 * refuse(tabId, tab) → a reason or null, save(pick), report(tabId, state), owner, newId(), now(). */
export function auxCreatePicker(deps) {
  const pickers = new Map(), warned = new Set();
  const highlight = {showInfo: true, showStyles: false, showAccessibilityInfo: true, contentColor: {r: 111, g: 168, b: 220, a: 0.66},
    paddingColor: {r: 147, g: 196, b: 125, a: 0.55}, borderColor: {r: 255, g: 229, b: 153, a: 0.66}, marginColor: {r: 246, g: 178, b: 107, a: 0.66}};
  const picked = {...highlight, showInfo: false, showAccessibilityInfo: false};
  // Chromium rejects mode none without a config; a rejected call would leave the picker armed.
  const off = {mode: 'none', highlightConfig: highlight};
  const quiet = promise => promise.then(() => undefined, () => undefined);

  function step(tabId, event) {
    const picker = pickers.get(tabId);
    if (!picker) return;
    let moved;
    try { moved = auxPickerNext(picker.state, event); }
    catch (error) {
      const key = `${picker.state.phase}:${event.type}`;
      if (!warned.has(key)) { warned.add(key); console.warn(`[picker] ${error.message}`); }
      return;
    }
    picker.state = moved.state;
    if (picker.state.phase === 'off' || picker.state.phase === 'closed') clearTimeout(picker.timer);
    for (const effect of moved.effects) run(tabId, picker, effect);
    // An off picker keeps its attempt, so an answer to an earlier start can't pass for a later one's.
    if (picker.state.phase === 'closed') pickers.delete(tabId);
  }

  function run(tabId, picker, effect) {
    const answer = (type, extra) => step(tabId, {type, attempt: effect.attempt, ...extra});
    switch (effect.type) {
      case 'arm':
        return void (async () => {
          if (!picker.attached) {
            await deps.attach(tabId);
            picker.attached = true;
            // A stop, timeout or close while attach was in flight skipped its own detach because attached was still false.
            if (picker.state.attempt !== effect.attempt) {
              picker.attached = false;
              await quiet(deps.detach(tabId));
              return;
            }
          }
          await Promise.all(['DOM.enable', 'Overlay.enable', 'Page.enable'].map(method => deps.send(tabId, method, {})));
          // The picker may have been turned off while the domains were enabling.
          if (picker.state.attempt !== effect.attempt) return;
          await deps.send(tabId, 'Overlay.setInspectMode', {mode: 'searchForNode', highlightConfig: highlight});
        })().then(() => answer('armed'), error => answer('armFailed', {error: error?.message}));
      case 'disarm':
        return void quiet(deps.send(tabId, 'Overlay.setInspectMode', off));
      case 'describe':
        return void describe(tabId, effect.backendNodeId).then(pick => answer('described', {pick}), () => answer('describeFailed'));
      case 'pick':
        return void quiet(Promise.resolve(deps.save(effect.pick)));
      case 'flash':
        return void deps.send(tabId, 'Overlay.highlightNode', {backendNodeId: effect.backendNodeId, highlightConfig: picked}).then(() => answer('flashed'), () => answer('timeout', {phase: 'flashing'}));
      case 'hide':
        return void quiet(deps.send(tabId, 'Overlay.hideHighlight', {}));
      case 'detach':
        if (!picker.attached) return;
        picker.attached = false;
        return void quiet(deps.detach(tabId));
      case 'timer':
        clearTimeout(picker.timer);
        picker.timer = setTimeout(() => step(tabId, {type: 'timeout', phase: effect.phase, attempt: effect.attempt}), AUX_PICKER_TIMEOUT_MS[effect.phase]);
        return;
      default:
        return void quiet(Promise.resolve(deps.report(tabId, {phase: effect.phase, ...effect.error ? {error: effect.error} : {}, ...effect.pick ? {pick: effect.pick} : {}})));
    }
  }

  /** The clicked element as the composer and the REPL need it, read in Aux's isolated world. */
  async function describe(tabId, backendNodeId) {
    const picker = pickers.get(tabId);
    const {frameTree} = await deps.send(tabId, 'Page.getFrameTree', {});
    const frames = [];
    for (const walk = [frameTree]; walk.length;) { const node = walk.shift(); frames.push(node.frame); walk.push(...node.childFrames ?? []); }
    let found;
    for (const frame of frames) {
      const world = await deps.send(tabId, 'Page.createIsolatedWorld', {frameId: frame.id, worldName: 'aux-picker'}).catch(() => null);
      if (!world?.executionContextId) continue;
      const resolved = await deps.send(tabId, 'DOM.resolveNode', {backendNodeId, executionContextId: world.executionContextId}).catch(() => null);
      if (resolved?.object?.objectId) { found = {frame, contextId: world.executionContextId, objectId: resolved.object.objectId}; break; }
    }
    if (!found) throw Error('The picked element is in a frame Aux can’t read.');
    try {
      const [{result}, box, tree] = await Promise.all([
        deps.send(tabId, 'Runtime.callFunctionOn', {objectId: found.objectId, functionDeclaration: auxPickerDescribe.toString(), returnByValue: true}),
        deps.send(tabId, 'DOM.getBoxModel', {backendNodeId}),
        deps.send(tabId, 'Accessibility.getPartialAXTree', {backendNodeId, fetchRelatives: false}).catch(() => null)]);
      const node = tree?.nodes?.find(item => item.backendDOMNodeId === backendNodeId && !item.ignored);
      const role = String(node?.role?.value ?? ''), name = String(node?.name?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const xs = box.model.border.filter((_, index) => index % 2 === 0), ys = box.model.border.filter((_, index) => index % 2 === 1);
      const rect = {x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys)};
      const target = await deps.target(tabId);
      const description = result?.value ?? {};
      const pick = {id: deps.newId(), tabId, targetId: target.targetId, frameId: found.frame.id, loaderId: found.frame.loaderId, backendNodeId,
        url: found.frame.url, label: String(description.label ?? ''), selector: String(description.selector ?? ''), ...description.text ? {text: String(description.text)} : {},
        ...(description.styles && {styles: description.styles, viewport: description.viewport}),
        ...role && !['generic', 'none', 'presentation'].includes(role) ? {role: role.slice(0, 128)} : {}, ...name ? {name} : {},
        rect, cropPng: await crop(tabId, rect, found.contextId).catch(() => ''), comment: '', owner: picker?.owner ?? null, pickedAt: deps.now()};
      return {...pick, note: auxPickerNote(pick)};
    } finally {
      quiet(deps.send(tabId, 'Runtime.releaseObject', {objectId: found.objectId}));
    }
  }

  /** The element and 8 px around it, at native resolution, with no hover highlight on it. */
  async function crop(tabId, rect, contextId) {
    await deps.send(tabId, 'Overlay.hideHighlight', {});
    await Promise.race([deps.send(tabId, 'Runtime.evaluate', {contextId, awaitPromise: true,
      expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'}).catch(() => undefined), new Promise(resolve => setTimeout(resolve, 150))]);
    const {cssVisualViewport: view} = await deps.send(tabId, 'Page.getLayoutMetrics', {});
    const x = Math.max(0, rect.x - 8), y = Math.max(0, rect.y - 8);
    const width = Math.min(view.clientWidth, rect.x + rect.width + 8) - x, height = Math.min(view.clientHeight, rect.y + rect.height + 8) - y;
    if (width < 1 || height < 1) return '';
    const scale = 1;
    const {data} = await deps.send(tabId, 'Page.captureScreenshot', {format: 'png', clip: {x: view.pageX + x, y: view.pageY + y, width, height, scale}});
    return `data:image/png;base64,${data}`;
  }

  return {
    /** Starts the picker on a tab: a local dev page no agent is driving. Resolves once it is on its way. */
    async start(tabId, {owner = null, developer = false} = {}) {
      const tab = await deps.target(tabId);
      if (!developer && !auxPickerLocal(tab.url)) throw Error('The picker works on local dev pages only.');
      const refusal = deps.refuse(tabId, tab);
      if (refusal) throw Error(refusal);
      if (!pickers.has(tabId)) pickers.set(tabId, {state: Object.freeze({phase: 'off', attempt: 0}), attached: false, timer: 0, owner});
      pickers.get(tabId).owner = owner;
      step(tabId, {type: 'start'});
    },
    stop: tabId => step(tabId, {type: 'stop'}),
    /** Whether the user is picking in a tab: an agent can't attach there meanwhile. */
    picking: tabId => !['off', 'closed', undefined].includes(pickers.get(tabId)?.state.phase),
    /** The tab's debugger events, from chrome.debugger.onEvent. */
    event(tabId, method, params) {
      if (pickers.get(tabId)?.state.phase === 'off') return;
      if (method === 'Overlay.inspectNodeRequested') step(tabId, {type: 'picked', backendNodeId: params.backendNodeId});
      else if (method === 'Overlay.inspectModeCanceled') step(tabId, {type: 'stop'});
      else if (method === 'Page.frameNavigated' && !params?.frame?.parentId) step(tabId, {type: 'navigated'});
    },
    /** The debugger went (DevTools took over, or the tab closed). */
    detached(tabId) {
      const picker = pickers.get(tabId);
      if (picker) picker.attached = false;
      step(tabId, {type: 'detached'});
    },
    /** The tab is gone. */
    closed: tabId => step(tabId, {type: 'disposed'}),
    phase: tabId => pickers.get(tabId)?.state.phase ?? 'off',
  };
}
