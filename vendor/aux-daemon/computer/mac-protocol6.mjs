
export const PROTOCOL = 6;

/** The commands only an owner of protocol 6 admits. */
export const COMMANDS = Object.freeze(['act.do', 'act.batch', 'act.wait', 'act.text', 'act.window', 'act.table', 'act.clipboard', 'act.open',
  'act.displays', 'act.screen', 'act.recognize', 'act.system']);

/** Whether a helper that reported `version` in its health speaks protocol 6. */
export const speaks6 = version => Number(version) >= PROTOCOL;

/** Commands that send `progress` while they run: a request for one renews its timeout on each, as `act.pointer`'s
 * always has. A wait has no ceiling of its own; an agent ends it with Stop (`act.cancel`). */
export const RENEWS_ON_PROGRESS = new Set(['act.pointer', 'act.snapshot', 'act.wait', 'act.batch', 'act.do', 'act.system', 'act.keys', 'act.recognize', 'act.table']);
export const renewsOnProgress = command => RENEWS_ON_PROGRESS.has(command);

/** Commands a Stop ends between steps or events once they have started. */
export const CANCELLABLE = new Set(['act.pointer', 'act.keys', 'act.batch', 'act.wait', 'act.system', 'act.table']);

export const POINTER_KINDS = Object.freeze(['click', 'doubleClick', 'tripleClick', 'rightClick', 'middleClick', 'longPress', 'drag', 'scroll', 'move',
  'magnify', 'rotate', 'swipe']);
export const GESTURES = Object.freeze(['magnify', 'rotate', 'swipe']);
export const MODIFIERS = Object.freeze(['cmd', 'command', 'shift', 'option', 'opt', 'alt', 'ctrl', 'control', 'fn']);
/** macOS symbolic system hotkeys resolved live by the helper (`CGSGetSymbolicHotKeyValue` -> prefs -> defaults). */
export const SYMBOLIC_HOTKEYS = Object.freeze([
  'spotlight', 'mission_control', 'application_windows', 'show_desktop',
  'space_left', 'space_right', 'focus_menu_bar', 'focus_dock', 'focus_toolbar',
  'focus_next_window', 'focus_next_control', 'next_input_source', 'previous_input_source',
  'focus_floating_window', 'focus_status_items', 'focus_application_window',
  'toggle_dock_autohide', 'look_up_word', 'screenshot',
]);
const SYMBOLIC_HOTKEY_SET = new Set(SYMBOLIC_HOTKEYS);
/** Desktop-wide symbolic hotkeys that target macOS itself rather than one app window. */
export const GLOBAL_SYMBOLIC_HOTKEYS = Object.freeze([
  'spotlight', 'mission_control', 'application_windows', 'show_desktop',
  'space_left', 'space_right', 'focus_dock', 'focus_status_items',
  'toggle_dock_autohide', 'screenshot',
]);
const GLOBAL_SYMBOLIC_HOTKEY_SET = new Set(GLOBAL_SYMBOLIC_HOTKEYS);
export const isSymbolicHotkey = key => typeof key === 'string' && SYMBOLIC_HOTKEY_SET.has(key.trim().toLowerCase());
export const isGlobalSymbolicHotkey = key => typeof key === 'string' && GLOBAL_SYMBOLIC_HOTKEY_SET.has(key.trim().toLowerCase());
export const DO_ACTIONS = Object.freeze(['press', 'confirm', 'increment', 'decrement', 'showMenu', 'pick', 'cancel', 'open', 'scrollToVisible',
  'setValue', 'replaceText', 'focus', 'select', 'expand', 'collapse', 'scrollUp', 'scrollDown', 'scrollLeft', 'scrollRight',
  'click', 'doubleClick', 'rightClick', 'raise']);
export const WAIT_UNTIL = Object.freeze(['present', 'gone', 'value', 'window', 'windowGone', 'stable', 'settled']);
export const TEXT_OPS = Object.freeze(['insert', 'append', 'select', 'selection', 'replace']);
export const WINDOW_OPS = Object.freeze(['raise', 'focus', 'move', 'resize', 'minimize', 'restore', 'zoom', 'fullscreen', 'exitFullscreen', 'close']);
export const CLIPBOARD_OPS = Object.freeze(['read', 'write', 'clear']);
export const OPEN_OPS = Object.freeze(['open', 'quit', 'forceQuit', 'hide', 'unhide', 'activate']);
export const SYSTEM_TARGETS = Object.freeze(['dock', 'menuExtras', 'controlCenter', 'notificationCenter', 'spotlight', 'appleMenu']);
export const SNAPSHOT_SCOPES = Object.freeze(['window', 'menu', 'extras']);
/** What a batch may hold. */
export const BATCH_STEPS = Object.freeze(['act.do', 'act.perform', 'act.pointer', 'act.keys', 'act.wait', 'act.text', 'act.window', 'act.capture', 'act.recognize']);

const fail = message => { throw Object.assign(new TypeError(message), {code: 'usage'}); };
const oneOf = (value, list, name) => { if (!list.includes(value)) fail(`${name} must be one of ${list.join(', ')}`); return value; };
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const positive = (value, name) => { if (value !== undefined && !(Number.isInteger(value) && value > 0)) fail(`${name} must be a positive whole number`); return value; };
const whole = (value, name) => { if (value !== undefined && !(Number.isInteger(value) && value >= 0)) fail(`${name} must be a whole number`); return value; };

/** A control named one way: `ref` (in the snapshot), `elementId` (its lasting `u…` id), or neither (located by name). */
function named({ref, elementId}) {
  if (ref !== undefined && elementId !== undefined) fail('name the control by ref or by elementId, not both');
  if (ref !== undefined && !/^[emt]\d+$/.test(ref)) fail('ref looks like e12');
  if (elementId !== undefined && !/^u\d+$/.test(elementId)) fail('elementId looks like u12');
  return defined({ref, elementId});
}

/** The window a command acts in: a `snapshot`, or `windowId` and `pid` (the helper reads it then). */
function where({snapshot, windowId, pid}) {
  if (snapshot !== undefined) return {snapshot};
  if (windowId === undefined || pid === undefined) fail('name the window by snapshot, or by windowId and pid');
  return {windowId, pid};
}

/** `act.snapshot`'s protocol 6 fields: `since` (an earlier snapshot of the window: only what changed comes back),
 * `values: "hash"` with `valueInline` (long values as their start, hash and length), `appleMenu` and the `extras` scope. */
export function snapshotFields({since, fresh, values, valueInline, appleMenu, scope} = {}) {
  if (since !== undefined && !/^s\d+$/.test(since)) fail('since names a snapshot like s12');
  if (values !== undefined) oneOf(values, ['full', 'hash'], 'values');
  if (scope !== undefined) oneOf(scope, SNAPSHOT_SCOPES, 'scope');
  if (fresh !== undefined && typeof fresh !== 'boolean') fail('fresh must be a boolean');
  return defined({since, fresh, values, valueInline: whole(valueInline, 'valueInline'), appleMenu, scope});
}

/** `act.pointer`'s protocol 6 fields. Points may be left out when the gesture aims at a control (`ref`, `elementId`) or a
 * recognised text (`target`), and for a gesture made in place (magnify, rotate, swipe). With `screen`, points are screen
 * points and the gesture goes to the whole screen, across windows and apps. */
export function pointerFields({kind, points, modifiers, button, holdMs, phase, amount, direction, screen, target, ref, elementId, verdict, dx, dy} = {}) {
  oneOf(kind, POINTER_KINDS, 'kind');
  if (!points && ref === undefined && elementId === undefined && target === undefined && !GESTURES.includes(kind)) fail('points, ref, elementId or target');
  for (const name of modifiers ?? []) oneOf(name, MODIFIERS, 'a modifier');
  if (button !== undefined) oneOf(button, ['left', 'right', 'middle'], 'button');
  if (direction !== undefined) oneOf(direction, ['left', 'right', 'up', 'down'], 'direction');
  if (target !== undefined && !/^t\d+$/.test(target)) fail('target names a recognised text like t3');
  return defined({kind, points, modifiers, button, holdMs, phase, amount, direction, screen, target, ...named({ref, elementId}), verdict, dx, dy});
}

/** `act.keys`'s protocol 6 fields: `global` (to the whole Mac), and the control to focus first. */
export function keysFields({text, keys, global, foreground, holdMs, ref, elementId, verdict, credential} = {}) {
  if ((text === undefined) === (keys === undefined)) fail('act.keys takes text or keys');
  return defined({text, keys, global, foreground, holdMs, ...named({ref, elementId}), verdict, credential});
}

/** `act.do`: find a control (by ref, elementId, or name, role, nth and within), act on it and read it back, in one command. */
export function doCommand({bundleId, action, snapshot, windowId, pid, ref, elementId, name, role, nth, within, value, credential, cursor, fallback, readBack, afterDelta, since, values, valueInline} = {}) {
  oneOf(action, DO_ACTIONS, 'action');
  if (['setValue', 'replaceText'].includes(action) && typeof value !== 'string') fail(`${action} needs value`);
  if (ref === undefined && elementId === undefined && name === undefined && role === undefined) fail('name the control by ref, elementId, name or role');
  if (fallback !== undefined) oneOf(fallback, ['pointer', 'none'], 'fallback');
  if (since !== undefined && !/^s\d+$/.test(since)) fail('since names a snapshot like s12');
  if (values !== undefined) oneOf(values, ['full', 'hash'], 'values');
  return defined({bundleId, action, ...where({snapshot, windowId, pid}), ...named({ref, elementId}), name, role, nth: positive(nth, 'nth'), within, value, credential, cursor, fallback, readBack, afterDelta, since, values, valueInline: whole(valueInline, 'valueInline')});
}

export const MAX_BATCH_STEPS = 10_000; // Native owner kMaxSteps, per request.

/** `act.batch`: steps in one app, in order, each a `{command, ...fields}` without its own id or app. */
export function batchCommand({bundleId, steps, stopOnError, afterDelta, since, values, valueInline} = {}) {
  if (!Array.isArray(steps) || !steps.length) fail('a batch takes one or more steps');
  for (const step of steps) {
    oneOf(step?.command, BATCH_STEPS, 'a step\'s command');
    if ('id' in step || 'sessionScope' in step || 'steps' in step) fail('a step carries no id, sessionScope or steps of its own');
  }
  if (since !== undefined && !/^s\d+$/.test(since)) fail('since names a snapshot like s12');
  if (values !== undefined) oneOf(values, ['full', 'hash'], 'values');
  return defined({bundleId, steps: steps.map(({bundleId: _, ...step}) => step), stopOnError, afterDelta, since, values, valueInline: whole(valueInline, 'valueInline')});
}

/** `act.wait`: until a control is `present`, `gone`, has a `value`; a `window` (by `title`) appears or goes; the window's
 * picture is `stable`; or the app has `settled`. No ceiling unless `timeoutMs`. */
export function waitCommand({bundleId, until, snapshot, windowId, pid, ref, elementId, name, role, within, value, title, timeoutMs, quietMs} = {}) {
  oneOf(until, WAIT_UNTIL, 'until');
  if (['present', 'gone', 'value'].includes(until) && ref === undefined && elementId === undefined && name === undefined && role === undefined) fail(`${until} needs a control`);
  if (until === 'value' && typeof value !== 'string') fail('value needs value');
  const window = snapshot !== undefined ? {snapshot} : defined({windowId, pid});
  if (window.snapshot === undefined && window.pid === undefined) fail('name the window by snapshot, or by pid (and windowId)');
  return defined({bundleId, until, ...window, ...named({ref, elementId}), name, role, within, value, title, timeoutMs: whole(timeoutMs, 'timeoutMs'), quietMs: whole(quietMs, 'quietMs')});
}

export function textCommand({bundleId, snapshot, op, ref, elementId, text, location, length, credential} = {}) {
  oneOf(op, TEXT_OPS, 'op');
  if (['insert', 'append', 'replace'].includes(op) && typeof text !== 'string') fail(`${op} needs text`);
  if (ref === undefined && elementId === undefined) fail('name the field by ref or elementId');
  return defined({bundleId, snapshot, op, ...named({ref, elementId}), text, location: whole(location, 'location'), length: whole(length, 'length'), credential});
}

export function windowCommand({bundleId, windowId, pid, op, x, y, width, height} = {}) {
  oneOf(op, WINDOW_OPS, 'op');
  if (op === 'move' && (x === undefined || y === undefined)) fail('move needs x and y');
  if (op === 'resize' && (width === undefined || height === undefined)) fail('resize needs width and height');
  return defined({bundleId, windowId, pid, op, x, y, width, height});
}

export function tableCommand({bundleId, snapshot, ref, elementId, offset, limit, columns, where} = {}) {
  if (ref === undefined && elementId === undefined) fail('name the table by ref or elementId');
  return defined({bundleId, snapshot, ...named({ref, elementId}), offset: whole(offset, 'offset'), limit: positive(limit, 'limit'), columns, where});
}

export function clipboardCommand({op, text, urls, files} = {}) {
  oneOf(op, CLIPBOARD_OPS, 'op');
  if (op === 'write' && text === undefined && !urls?.length && !files?.length) fail('write needs text, urls or files');
  return defined({op, text, urls, files});
}

export function openCommand({op, bundleId, pid, path, url, documents, arguments: args, activate, newInstance} = {}) {
  oneOf(op, OPEN_OPS, 'op');
  if (op === 'open' && !bundleId && !path && !url && !documents?.length) fail('open needs bundleId, path, documents or url');
  if (op !== 'open' && !bundleId && pid === undefined) fail(`${op} needs bundleId or pid`);
  return defined({op, bundleId, pid, path, url, documents, arguments: args, activate, newInstance});
}

export function screenCommand({display, maxEdge, region, grid, marks} = {}) {
  return defined({display: positive(display, 'display'), maxEdge, region, grid, marks});
}

/** `level: 'accurate'` reads small and dense text better; its first use on a Mac compiles the model (tens of seconds,
 * with progress), later ones take a fraction of a second. */
export function recognizeCommand({bundleId, windowId, pid, region, find, level} = {}) {
  if (level !== undefined) oneOf(level, ['fast', 'accurate'], 'level');
  return defined({bundleId, windowId, pid, region, find, level});
}

export function systemCommand({target, find} = {}) {
  oneOf(target, SYSTEM_TARGETS, 'target');
  return defined({target, find});
}

// Replies.

/** The whole element list after a reply that may be a delta (`since`): `previous` is the list the agent last saw. A full
 * reply is returned as it is. Each element keeps its place; new ones go where the reply put them. */
export function applyDelta(previous, reply) {
  if (!reply?.delta) return reply?.elements ?? [];
  const changed = new Map((reply.changed ?? []).map(element => [element.id, element])), removed = new Set(reply.removed ?? []);
  const moved = new Map(reply.moved ?? []);
  const kept = (previous ?? []).filter(element => !removed.has(element.id)).map(element =>
    changed.get(element.id) ?? (moved.has(element.id) ? {...element, ref: moved.get(element.id)} : element));
  const known = new Set(kept.map(element => element.id));
  const added = (reply.changed ?? []).filter(element => !known.has(element.id));
  return [...kept, ...added].sort((a, b) => refNumber(a.ref) - refNumber(b.ref));
}
const refNumber = ref => Number(String(ref ?? '').replace(/\D/g, '')) || 0;

/** A table reply as rows of `{header: cell}`; a column with no header is named by its number. */
export function tableRows(reply) {
  const headers = (reply?.headers ?? []).map((header, index) => header ?? `column ${index + 1}`);
  return (reply?.rows ?? []).map(row => Object.fromEntries(row.map((cell, index) => [headers[index] ?? `column ${index + 1}`, cell])));
}

/** A recognise reply's targets with their frames as {x, y, width, height} in window points, and their middles. */
export function textTargets(reply) {
  return (reply?.targets ?? []).map(({target, text, confidence, frame: [x, y, width, height]}) =>
    ({target, text, confidence, frame: {x, y, width, height}, centre: [x + width / 2, y + height / 2]}));
}

/** A batch reply's steps: each {command, ok, data | error}, and the step that failed, if one did. */
export function batchSteps(reply) {
  const steps = reply?.steps ?? [];
  const failed = steps.findIndex(step => !step.ok);
  return {steps, completed: reply?.completed ?? 0, failedAt: failed < 0 ? null : failed, snapshot: reply?.snapshot};
}

/** What a pointer or key command's `verdict` says: whether the window's picture changed, how much, and where. */
export function verdictOf(reply) {
  const verdict = reply?.verdict;
  if (!verdict || verdict.unknown) return null;
  return {changed: verdict.changed, fraction: verdict.changedFraction, box: verdict.box ?? null};
}

/** Structured Secure Input diagnostic from a helper reply or error, or null when inactive. */
export function secureInputOf(source) {
  if (source?.secureInput !== true) return null;
  return defined({
    secureInput: true,
    pid: Number.isInteger(source.secureInputPid) ? source.secureInputPid : undefined,
    app: typeof source.secureInputApp === 'string' && source.secureInputApp ? source.secureInputApp : undefined,
    bundleId: typeof source.secureInputBundleId === 'string' && source.secureInputBundleId ? source.secureInputBundleId : undefined,
  });
}
