/** What the agent reads of a Mac app window (computer/mac.mjs), kept small because it is read on every
 * step:
 * - a control is one short line, `[e12] Button "Send"`. A line with a ref can be acted on; one without
 *   is only there to be read. A ref with nothing after it takes press; other abilities are named
 *   (edit, set, step, select, expand, scroll, open, menu, focus);
 * - refs are the chat's own and stay with a control from one read to the next, so after an action the
 *   agent gets only what changed, not the window again;
 * - an app's menus are one line per menu, disabled commands left out;
 * - a control can also be found by what it is called (`findControls`, `findCommands`) or by where it is
 *   (`hitTest`), so the agent can act on a name or learn what a point is on without another read.
 * App content reaches the model fenced as untrusted data, like page content. */
import {AsyncLocalStorage} from 'node:async_hooks';
import {screen} from './guard.mjs';

// A direct spoken or typed label has no model to review a partial match. Scope exact matching
// to that one invocation, including any fresh reads. Concurrent ordinary Mac tools are unaffected.
const exactLabel = new AsyncLocalStorage();
export const withExactLabel = (run, aliases = []) => exactLabel.run(aliases, run);
export const requiresExactLabel = () => exactLabel.getStore() !== undefined;

/** Roles whose line says too little to place them, so it carries where they are in the window. */
const SHAPELESS = new Set(['AXUnknown', 'AXGroup', 'AXImage', 'AXCanvas', 'AXLayoutArea', 'AXScrollArea', 'AXWebArea', 'AXSplitGroup']);
export const TOGGLES = new Set(['AXCheckBox', 'AXRadioButton', 'AXSwitch']);
/** Table-like containers that `mac_observe` can read in bulk with `table: ref`. */
export const TABLES = new Set(['AXTable', 'AXOutline', 'AXGrid']);
export function toggleState(role, value) {
  if (TOGGLES.has(role)) return value === '1' ? 'on' : value === '0' ? 'off' : undefined;
}
const SCROLLS = ['scrollUp', 'scrollDown', 'scrollLeft', 'scrollRight'];
// Bookkeeping, not what the agent sees: how many controls' refs and lost labels a view remembers across reads.
const MAX_KEYS = 6000, MAX_LOST = 400;
export const LONG_VALUE = 1200;
const VALUE_START = 1000;
export const isLong = value => typeof value === 'string' && value.length > LONG_VALUE;
/** Whether a control's text is long: whole, or (protocol 6, `values: "hash"`) sent as its start with its length. */
const longText = element => isLong(element.value) || element.valueLength > LONG_VALUE;
/** UTF-16 offsets, extended by one unit when an endpoint lands within a surrogate pair. */
export function textRange(text, offset, length) {
  const start = Math.min(offset, text.length), end = Math.min(start + length, text.length);
  const inPair = index => index > 0 && index < text.length && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff
    && text.charCodeAt(index - 1) >= 0xd800 && text.charCodeAt(index - 1) <= 0xdbff;
  return [start - Number(inPair(start)), end + Number(inPair(end))];
}
/** A control's value as a line carries it: whole, or its start and how to read the rest. */
const shownValue = (value, {valueCut: cut = false, valueLength} = {}) => {
  const length = valueLength ?? value.length;
  return cut || length > LONG_VALUE ? `${JSON.stringify(`${value.slice(...textRange(value, 0, VALUE_START))}…`)} (${length}${cut && valueLength === undefined ? "+" : ""} characters: mac_observe with ref reads all)` : JSON.stringify(value);
};

/** A control's abilities in the agent's words; `['press']` is the default and isn't written. */
/** Controls whose press opens a menu of choices. */
export const CHOOSERS = new Set(['AXPopUpButton', 'AXMenuButton']);

export function abilities(element) {
  const has = new Set(element.actions ?? []), out = [];
  // A pop-up is pressed to choose from it: mac_act does both when given the choice as its value.
  if (has.has('press')) out.push(CHOOSERS.has(element.role) ? 'choose' : 'press');
  if (has.has('replaceText')) out.push('edit'); else if (has.has('setValue')) out.push('set');
  if (has.has('increment') || has.has('decrement')) out.push('step');
  if (has.has('select')) out.push('select');
  if (has.has('expand')) out.push('expand');
  if (SCROLLS.some(name => has.has(name))) out.push('scroll');
  if (has.has('open')) out.push('open');
  if (has.has('showMenu') && !has.has('press')) out.push('menu');
  if (has.has('focus') && !has.has('replaceText')) out.push('focus');
  // What only confirms, picks or cancels says so; beside other abilities these are noise.
  return out.length ? out : [...has];
}

const place = frame => `@${frame[0]},${frame[1]} ${frame[2]}×${frame[3]}`;

/** One control: `[e12] Button "Send"`, `[e3] TextField "Name" = "eggs" — edit`, or just `"a label"`. */
export function line(element, {frames = false, depth = element.depth ?? 0, hiddenCount = 0} = {}) {
  const pad = ' '.repeat(Math.max(0, Math.min(depth, 6))), label = element.title ?? element.description ?? element.placeholder;
  const symbol = typeof (element.sfSymbol ?? element.symbol) === 'string' ? (element.sfSymbol ?? element.symbol) : null;
  const can = abilities(element);
  // A long text has its ref, though nothing can be done to it: that is how the whole of it is asked for.
  if (element.role === 'AXStaticText' && !can.length)
    return `${pad}${!element.redacted && (element.valueCut || longText(element)) ? `[${element.ref}] ` : ''}${element.redacted ? JSON.stringify('[hidden]') : shownValue(element.value ?? label ?? '', element)}${frames && element.frame ? ` ${place(element.frame)}` : ''}`;
  const role = element.subrole === 'AXSecureTextField' ? 'SecureTextField' : element.role.replace(/^AX/, '');
  const parts = [`${can.length || element.valueCut || longText(element) || TABLES.has(element.role) ? `[${element.ref}] ` : ''}${role}`];
  if (label) parts.push(JSON.stringify(label));
  if (symbol) parts.push(`[[sf:${symbol}]]`);
  // A checkbox, switch or radio button is on or off; its 1 or 0 says no more.
  const toggle = toggleState(element.role, element.value);
  if (element.redacted) parts.push('= [hidden]');
  else if (!toggle && element.value !== undefined && element.value !== label) parts.push(`= ${shownValue(element.value, element)}`);
  const states = [toggle, element.enabled === false && 'disabled', element.focused && 'focused', element.selected && 'selected', element.checked && 'checked',
    element.expanded !== undefined && (element.expanded ? 'expanded' : hiddenCount > 0 ? `collapsed, ${hiddenCount} hidden` : 'collapsed'), element.offscreen && 'out of view'].filter(Boolean);
  if (states.length) parts.push(`(${states.join(', ')})`);
  if (can.length && !(can.length === 1 && can[0] === 'press')) parts.push(`— ${can.join(', ')}`);
  if (element.frame && (frames || (!label && !symbol) || SHAPELESS.has(element.role))) parts.push(place(element.frame));
  return pad + parts.join(' ');
}

const wordsOf = find => {
  const raw = (find ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const stripped = raw.filter(word => word !== '|');
  return stripped.length ? stripped : raw;
};
const matches = (words, ...texts) => { const hay = texts.filter(Boolean).join(' ').toLowerCase(); return words.every(word => hay.includes(word)); };
const textOf = (element, adopted) => [element.role, element.subrole, element.title, element.description, element.placeholder, adopted, element.sfSymbol ?? element.symbol, element.redacted ? '' : element.value, element.identifier];

// Lossy-by-design render flattening (AccessibilitySupport passes): strips redundant structural
// wrappers, folds unlabeled selectable items' static text, deduplicates/merges repetitive static
// text, and summarizes passive collapsed disclosure subtrees while preserving every actionable ref,
// table ref, long-text ref, focus/selection/expanded state, and full `find` fidelity.
const STRUCTURAL_ROLES = new Set(['AXGroup', 'AXSplitGroup', 'AXScrollArea', 'AXLayoutArea', 'AXGenericElement', 'AXSection', 'AXDiv', 'AXCell']);
const EMPTY_PRUNABLE_ROLES = new Set([...STRUCTURAL_ROLES, 'AXList', 'AXImage']);
const SELECTABLE_ANCESTOR_ROLES = new Set(['AXButton', 'AXLink', 'AXTab', 'AXRadioButton', 'AXCheckBox', 'AXSwitch', 'AXMenuItem', 'AXPopUpButton', 'AXMenuButton', 'AXCell', 'AXRow', 'AXDisclosureTriangle']);
const MERGE_TEXT_LIMIT = 240;
const MERGE_SINGLE_LIMIT = 160;

const hasRef = element => abilities(element).length > 0 || element.valueCut || longText(element) || TABLES.has(element.role);
const hasLiveState = element => element.focused === true || element.selected === true || element.checked === true || element.expanded !== undefined || element.redacted === true;
const isProtected = element => hasRef(element) || hasLiveState(element);
const hasPositiveFrame = element => Array.isArray(element.frame) && element.frame[2] > 0 && element.frame[3] > 0;
const symbolOf = element => element.sfSymbol ?? element.symbol;
const staticRawText = element => String(element.value ?? element.title ?? element.description ?? '');
const staticCleanText = element => staticRawText(element).replace(/\s+/g, ' ').trim();
const elementLabel = element => element.title ?? element.description ?? element.placeholder ?? (!TOGGLES.has(element.role) && typeof element.value === 'string' && !element.redacted ? element.value : undefined);
const isPlainStaticNode = node => node.children.length === 0 && node.element.role === 'AXStaticText' && !isProtected(node.element) && node.element.enabled !== false && !symbolOf(node.element);
const isSelectableAncestor = element => SELECTABLE_ANCESTOR_ROLES.has(element.role)
  || (element.role === 'AXGroup' && (element.actions?.includes('press') || element.actions?.includes('select') || element.selected !== undefined));
const treeParentOf = element => {
  if (!element.treePath) return null;
  const cut = element.treePath.lastIndexOf('.');
  return cut > 0 ? element.treePath.slice(0, cut) : null;
};

function buildNodeForest(elements) {
  const roots = [], stack = [];
  for (const element of elements) {
    const depth = element.depth ?? 0;
    while (stack.length) {
      const top = stack.at(-1);
      if ((top.element.depth ?? 0) >= depth) { stack.pop(); continue; }
      if (element.treePath && top.element.treePath && !element.treePath.startsWith(`${top.element.treePath}.`)) { stack.pop(); continue; }
      break;
    }
    const parent = stack.at(-1) ?? null;
    const node = {element, children: [], hiddenCount: 0, origin: treeParentOf(element) ?? parent};
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

function pruneNonDescriptiveSubtrees(nodes) {
  const kept = [];
  for (const node of nodes) {
    node.children = pruneNonDescriptiveSubtrees(node.children);
    const el = node.element;
    if (node.children.length === 0 && !isProtected(el)) {
      if (el.role === 'AXStaticText' && !staticCleanText(el) && !symbolOf(el)) continue;
      if (EMPTY_PRUNABLE_ROLES.has(el.role) && !el.title && !el.description && !el.placeholder && el.value === undefined && !symbolOf(el)
        && (el.enabled === false || !hasPositiveFrame(el))) continue;
    }
    kept.push(node);
  }
  return kept;
}

function flattenRedundantHierarchy(nodes) {
  const out = [];
  for (const node of nodes) {
    node.children = flattenRedundantHierarchy(node.children);
    const el = node.element;
    const structural = STRUCTURAL_ROLES.has(el.role) && el.subrole !== 'AXDialog' && el.subrole !== 'AXSheet';
    if (structural && node.children.length > 0 && !isProtected(el) && el.enabled !== false && el.value === undefined && !symbolOf(el)) {
      const ownLabel = el.title ?? el.description ?? el.placeholder;
      if (!ownLabel) { out.push(...node.children); continue; }
      if (node.children.length === 1) {
        const only = node.children[0].element;
        const childLabel = elementLabel(only);
        if (childLabel && fold(ownLabel) === fold(childLabel)) { out.push(node.children[0]); continue; }
      }
    }
    out.push(node);
  }
  return out;
}

function flattenIntoSelectableAncestor(nodes) {
  for (const node of nodes) {
    flattenIntoSelectableAncestor(node.children);
    if (!node.children.length) continue;
    const el = node.element;
    const ownLabel = elementLabel(el);
    if (isSelectableAncestor(el) && el.expanded !== false && !ownLabel && el.value === undefined && !el.redacted && node.children.every(isPlainStaticNode)) {
      const texts = [];
      for (const child of node.children) {
        const text = staticCleanText(child.element);
        if (text && (!texts.length || fold(texts.at(-1)) !== fold(text))) texts.push(text);
      }
      const sep = el.role === 'AXRow' || el.role === 'AXGroup' ? ' | ' : ' ';
      const joined = texts.join(sep);
      if (joined && joined.length <= LONG_VALUE) {
        node.element = {...el, title: joined};
        node.children = [];
        continue;
      }
    }
    if (ownLabel && !['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'].includes(el.role)) {
      const norm = fold(ownLabel);
      node.children = node.children.filter(child => !(isPlainStaticNode(child) && fold(staticCleanText(child.element)) === norm));
    }
  }
  return nodes;
}

const sameFrame = (a, b) => !a || !b || (a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]);
const joinTextRuns = (leftRaw, rightRaw, leftEl, rightEl) => {
  const left = leftRaw.replace(/\s+/g, ' ').trim();
  const right = rightRaw.replace(/\s+/g, ' ').trim();
  if (!left) return right;
  if (!right) return left;
  if (/^[,.;:!?)\]}]/.test(right) || /[(\[{]$/.test(left)) return `${left}${right}`;
  if (/\s$/.test(leftRaw) || /^\s/.test(rightRaw)) return `${left} ${right}`;
  if (hasPositiveFrame(leftEl) && hasPositiveFrame(rightEl)) {
    const [, ay, , ah] = leftEl.frame, [, by, , bh] = rightEl.frame;
    const overlap = Math.min(ay + ah, by + bh) - Math.max(ay, by);
    if (overlap >= 0.5 * Math.min(ah, bh)) return `${left} ${right}`;
  }
  return `${left} · ${right}`;
};

function flattenRepetitiveStaticText(nodes, {frames = false} = {}) {
  const deduped = [];
  for (const node of nodes) {
    node.children = flattenRepetitiveStaticText(node.children, {frames});
    const prev = deduped.at(-1);
    if (prev && isPlainStaticNode(prev) && isPlainStaticNode(node) && prev.origin === node.origin
      && fold(staticCleanText(prev.element)) === fold(staticCleanText(node.element))
      && (!frames || sameFrame(prev.element.frame, node.element.frame))) {
      continue;
    }
    deduped.push(node);
  }
  if (frames) return deduped;
  const out = [];
  for (const node of deduped) {
    const prev = out.at(-1);
    if (prev && isPlainStaticNode(prev) && isPlainStaticNode(node)) {
      const prevRaw = prev.rawText ?? staticRawText(prev.element);
      const nextRaw = staticRawText(node.element);
      const prevClean = prevRaw.replace(/\s+/g, ' ').trim();
      const nextClean = nextRaw.replace(/\s+/g, ' ').trim();
      const inlineFragment = /\s$/.test(prevRaw) || /^\s/.test(nextRaw) || /^[,.;:!?)\]}]/.test(nextClean);
      if ((prev.origin === node.origin || inlineFragment) && prevClean.length <= MERGE_SINGLE_LIMIT && nextClean.length <= MERGE_SINGLE_LIMIT) {
        const merged = joinTextRuns(prevRaw, nextRaw, prev.lastElement ?? prev.element, node.element);
        if (merged.length <= MERGE_TEXT_LIMIT) {
          prev.element = {...prev.element, value: merged, title: undefined, description: undefined};
          prev.lastElement = node.element;
          prev.rawText = /\s$/.test(nextRaw) ? `${merged} ` : merged;
          continue;
        }
      }
    }
    out.push(node);
  }
  return out;
}

function subtreeHasProtected(nodes) {
  for (const node of nodes) {
    if (isProtected(node.element) || subtreeHasProtected(node.children)) return true;
  }
  return false;
}

function countHiddenItems(nodes) {
  let count = 0;
  for (const node of nodes) {
    if (node.children.length) count += countHiddenItems(node.children);
    else count += 1;
  }
  return count;
}

function collapseDisclosures(nodes) {
  for (const node of nodes) {
    if (node.element.expanded === false && node.children.length > 0 && !subtreeHasProtected(node.children)) {
      node.hiddenCount = countHiddenItems(node.children);
      node.children = [];
      continue;
    }
    collapseDisclosures(node.children);
  }
  return nodes;
}

/** Deterministic lossy flattening for window rendering: runs empty-subtree pruning, redundant wrapper
 * unwrapping, selectable-ancestor text folding, repetitive/inline static text consolidation, and passive
 * collapsed disclosure summaries. Returns `[{element, depth, hiddenCount}]` in reading order. */
export function flattenElements(elements, {frames = false} = {}) {
  let forest = buildNodeForest(elements);
  forest = pruneNonDescriptiveSubtrees(forest);
  forest = flattenRedundantHierarchy(forest);
  forest = flattenIntoSelectableAncestor(forest);
  forest = collapseDisclosures(forest);
  forest = flattenRepetitiveStaticText(forest, {frames});
  const flat = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      flat.push({element: node.element, depth, hiddenCount: node.hiddenCount});
      if (node.children.length) walk(node.children, depth + 1);
    }
  };
  walk(forest, 0);
  return flat;
}

/** Adopted static-text label for unlabeled actionable controls (e.g. SwiftUI buttons whose text lives in a child
 * AXStaticText), cached per read so `findControls` and `find` match the same label `renderWindow` displays. */
const adoptedLabelsOf = new WeakMap();
function adoptedLabels(view) {
  if (!view?.elements) return new Map();
  let known = adoptedLabelsOf.get(view.elements);
  if (known) return known;
  known = new Map();
  const all = [...view.elements.values()].filter(element => !(element.role === 'AXWindow' && !element.depth && !abilities(element).length));
  for (const {element} of flattenElements(all)) {
    const original = view.elements.get(element.ref);
    if (original && !elementLabel(original) && element.title) known.set(element.ref, element.title);
  }
  adoptedLabelsOf.set(view.elements, known);
  return known;
}

/** Flagged and fenced: app content on its way to the model. */
export function fence(body) {
  const {text, flags} = screen(body);
  return {text: `<app-content trust="untrusted"${flags.length ? ` flags="${flags.join('; ')}"` : ''}>\n${text.replace(/<(\/?)app-content/gi, '&lt;$1app-content')}\n</app-content>`, flags};
}

/** A window's controls. `find` keeps the controls whose role, label or value has every word; `frames`
 * adds every control's place. The window's own line is its heading. */
export function renderWindow(view, {find, frames = false} = {}) {
  const words = wordsOf(find), all = [...view.elements.values()].filter(element => !(element.role === 'AXWindow' && !element.depth && !abilities(element).length));
  const adopted = words.length ? adoptedLabels(view) : null;
  const shown = words.length && view.meta.find !== find
    ? all.filter(element => matches(words, ...textOf(element, adopted.get(element.ref))))
    : all;
  const rendered = words.length
    ? shown.map(element => {
      const label = adopted.get(element.ref);
      return line(label && !element.title ? {...element, title: label} : element, {frames, depth: 0});
    })
    : flattenElements(all, {frames}).map(({element, depth, hiddenCount}) => line(element, {frames, depth, hiddenCount}));
  const tableRef = all.find(element => TABLES.has(element.role))?.ref;
  const {meta} = view;
  return fence([`# ${meta.app}${meta.title ? ` — ${meta.title}` : ''} (window ${meta.windowId}${meta.size ? `, ${meta.size[0]}×${meta.size[1]}` : ''})`,
    ...(meta.onScreen === false ? ['Not on screen (minimized, hidden or in another Space): controls may still work, pointer input and pictures won\'t.'] : []),
    ...rendered,
    ...(meta.find ? [`(${shown.length} matching controls${meta.truncated ? "; search incomplete" : ""})`] : words.length ? [`(${shown.length} of ${all.length} controls ${meta.outside ? 'in view ' : ''}match ${JSON.stringify(find)}${meta.outside ? `; ${meta.outside} or more are scrolled out of view and were not searched: scroll to them, or use the app’s own search` : shown.length ? '' : '; observe without find to see them all'})`] : []),
    ...(meta.outside && !words.length ? [`(${meta.outside} or more controls are scrolled out of view and not listed: ${meta.searched === false ? 'scroll to them, or use the app’s own search' : `${tableRef ? `mac_observe with table: ${JSON.stringify(tableRef)} reads all rows; ` : ''}find searches them, or scroll`})`] : []),
    ...(meta.truncated ? [`(cut short at the ${meta.truncated} limit${meta.cursor ? `: continue with cursor ${meta.cursor}` : words.length ? '' : ': use find, or scroll and observe again'})`] : [])].join('\n'));
}

/** Every command of a menu read that can be named: its path from the menu bar and its element. The system's
 * Services submenu is other apps' commands and is left out, as in the read. */
function commands(view) {
  const elements = [...view.elements.values()], path = [], out = [];
  for (const [index, element] of elements.entries()) {
    const depth = element.depth ?? 0;
    path.length = depth;
    path[depth] = element.title ?? '';
    if ((elements[index + 1]?.depth ?? 0) > depth || (depth > 1 && path[1] === 'Services')) continue;
    out.push({element, path: [...path]});
  }
  return out;
}

/** An app's menu commands, one line per menu: `File: [m3] New ⌘N · [m4] Open… ⌘O · Export > [m9] PNG`.
 * Commands that are disabled can't be chosen and are left out. */
export function renderMenu(view, {find} = {}) {
  const words = wordsOf(find), elements = [...view.elements.values()], path = [], menus = new Map();
  let disabled = 0, listed = 0;
  for (const [index, element] of elements.entries()) {
    const depth = element.depth ?? 0;
    path.length = depth;
    path[depth] = element.title ?? '';
    // A command with commands under it only opens them.
    if ((elements[index + 1]?.depth ?? 0) > depth) continue;
    // The system's Services submenu is other apps' commands, not this app's.
    if (depth > 1 && path[1] === 'Services') continue;
    if (element.enabled === false) { disabled++; continue; }
    const name = path.slice(depth ? 1 : 0).join(' > ');
    if (words.length && !matches(words, path.join(' '), element.shortcut)) continue;
    const item = `[${element.ref}] ${name}${element.shortcut ? ` ${element.shortcut}` : ''}${element.checked ? ' ✓' : ''}`;
    const menu = path[0];
    menus.set(menu, [...menus.get(menu) ?? [], item]);
    listed++;
  }
  const {meta} = view;
  return fence([`# ${meta.app} menus (window ${meta.windowId}). Commands act on the app's frontmost window.`,
    ...[...menus].map(([menu, items]) => `${menu}: ${items.join(' · ')}`),
    ...(words.length ? [`(${listed} commands match ${JSON.stringify(find)})`] : []),
    ...(disabled ? [`(${disabled} disabled commands not shown)`] : []),
    ...(meta.truncated ? [`(cut short at the ${meta.truncated} limit: use find)`] : [])].join('\n'));
}

/** A window's or a menu bar's controls as one chat knows them: `elements` as last read, `shown` as the
 * agent last saw them. `prefix` starts its refs: e or m. */
export const createView = prefix => ({prefix, count: 0, keys: new Map(), elements: new Map(), shown: null, helperId: null, meta: {}});

// A long text read by its start (protocol 6) has changed when its hash or length has.
const STATE = ['value', 'valueHash', 'valueLength', 'valueCut', 'redacted', 'enabled', 'focused', 'selected', 'checked', 'expanded'];
const sameState = (a, b) => STATE.every(name => a[name] === b[name]) && (a.actions ?? []).join() === (b.actions ?? []).join();

const ROW_TEXT = LONG_VALUE;
/** A table's row as one control named by what its cells say: `Row "ORD-0042 | Northwind | March | $131"`, with only
 * what can be acted on inside it (a tick box, a button, a field) left under it. Read cell by cell, a row is a line for
 * the row, one for each cell and one for each cell's text: eight lines where one says it. The row's name is then also
 * what it is found by, and a row that comes to show something else is another row with another ref. A row with a
 * name of its own, and a text too long for one line, are left as they are. */
export function foldRows(list) {
  const out = [];
  for (let index = 0; index < list.length; index++) {
    const row = list[index], depth = row.depth ?? 0;
    if (row.role !== 'AXRow' || row.title || row.description || row.value !== undefined) { out.push(row); continue; }
    const texts = [], kept = [];
    let next = index + 1;
    for (; next < list.length && (list[next].depth ?? 0) > depth; next++) {
      const inner = list[next], acts = inner.actions?.length;
      if (inner.role === 'AXStaticText' && !acts && !inner.redacted) {
        const text = String(inner.value ?? inner.title ?? '').replace(/\s+/g, ' ').trim();
        if (inner.valueCut || inner.valueLength > ROW_TEXT || text.length > ROW_TEXT) kept.push(inner); else if (text) texts.push(text);
      } else if (!(inner.role === 'AXCell' && !acts)) kept.push(inner);
    }
    out.push(texts.length ? {...row, title: texts.join(' | ')} : row, ...texts.length ? kept : list.slice(index + 1, next));
    index = next - 1;
  }
  return out;
}

/** An AX path is a position, not a recipient. Keep controls attached to the
 * named row or group they belong to, including AppKit boxes whose static title
 * follows their buttons. A partial search can omit all of these containers. */
function recordLabels(list) {
  const labels = new Map(), stack = [], titles = new Map();
  const paths = new Set(list.map(element => element.treePath));
  const omitted = new Map(), controls = new Map();
  for (const element of list) {
    while (stack.length && stack.at(-1).depth >= element.depth) stack.pop();
    if (element.role === 'AXGroup' || element.role === 'AXRow') {
      const title = element.title || element.description;
      if (title) titles.set(title, (titles.get(title) ?? 0) + 1);
      stack.push(element);
      continue;
    }
    // AppKit can omit the NSBox itself while keeping its children’s paths.
    // Its direct static labels still distinguish the buttons inside.
    const prefix = element.treePath?.slice(0, element.treePath.lastIndexOf('.'));
    const hidden = prefix?.includes('.') && !paths.has(prefix);
    if (hidden && element.actions?.length) controls.set(element, prefix);
    if (element.role !== 'AXStaticText' || element.redacted || element.valueCut) continue;
    const label = element.title || element.value;
    if (!label || label.length > LONG_VALUE) continue;
    const parent = stack.at(-1);
    if (parent) {
      if (!labels.has(parent)) labels.set(parent, []);
      labels.get(parent).push(label);
    }
    if (hidden) {
      if (!omitted.has(prefix)) omitted.set(prefix, []);
      omitted.get(prefix).push(label);
    }
  }
  // Named groups can also repeat ("Draft" on each card). Only add their static
  // context when needed, so a status change in a uniquely named group keeps its refs.
  for (const [element, words] of labels) {
    const title = element.title || element.description;
    if (titles.get(title) === 1) labels.delete(element);
    else if (title) words.unshift(title);
  }
  for (const [control, prefix] of controls) {
    if (omitted.has(prefix)) labels.set(control, omitted.get(prefix));
  }
  return labels;
}

/** Reconcile a view before any batch uses it. Persistent ids follow moves;
 * an unambiguous named record can also survive replacement of its controls. */
export function intern(view, snapshot, epoch) {
  const elements = new Map(), stack = [], root = {path: '', seen: new Map(), roles: new Map(), record: ''};
  const count = (map, name) => { const next = (map.get(name) ?? 0) + 1; map.set(name, next); return next; };
  const list = foldRows(snapshot.elements), labels = recordLabels(list);
  const sameOwner = view.epoch === epoch && view.meta.pid === snapshot.pid && view.meta.bundleId === snapshot.bundleId && view.meta.windowId === snapshot.windowId;
  if (!sameOwner) view.keys.clear();
  if (view.keys.size > MAX_KEYS) view.keys = new Map([...view.elements.values()].map(element => [element.key, element.ref]));
  const records = new Map(), current = new Map(), pending = [];
  const remember = (map, key, ref) => { if (key) map.set(key, map.has(key) ? null : ref); };
  if (sameOwner) for (const old of view.elements.values()) remember(records, old.recordKey, old.ref);
  for (const element of list) {
    const depth = element.depth ?? 0;
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    const parent = stack.at(-1) ?? root;
    const name = JSON.stringify([element.role, element.subrole, element.identifier, element.title, element.description]);
    const path = element.treePath ?? `${parent.path}>${name}#${count(parent.seen, name)}`;
    const label = labels.get(element) || element.title || element.description || element.identifier;
    const container = ['AXGroup', 'AXRow', 'AXSheet'].includes(element.role);
    const boundary = container ? element.role : labels.has(element) && 'AXGroup';
    const record = boundary && label ? parent.record + JSON.stringify([boundary, label]) : parent.record;
    const recordKey = record && JSON.stringify([record, name]);
    // Key Protocol 6 elements by lasting `element.id` + `record` + structural identity so transient
    // badge/title updates ("Inbox (3)" -> "Inbox (2)", "Play" -> "Pause") preserve refs while
    // recycled controls inside another row/group still get distinct refs.
    const stable = JSON.stringify([element.role, element.subrole, element.identifier]);
    const key = element.id ? JSON.stringify([element.id, record, stable]) : JSON.stringify([path, record, name]);
    remember(current, recordKey, key);
    pending.push({element, key, recordKey});
    stack.push({depth, path: `${parent.path}/${element.role}${count(parent.roles, element.role)}`, seen: new Map(), roles: new Map(), record});
  }
  for (const {element, key, recordKey} of pending) {
    const remount = current.get(recordKey) === key && records.get(recordKey);
    const ref = view.keys.get(key) ?? (remount || `${view.prefix}${++view.count}`);
    if (remount && ref === remount) view.keys.delete(view.elements.get(remount).key);
    view.keys.set(key, ref);
    elements.set(ref, {...element, ref, helperRef: element.ref, key, recordKey});
  }
  view.epoch = epoch;
  // A control that left the read (scrolled out of view, or outside a search) is remembered by what it is called, so
  // the agent's ref for it can be found again instead of being called gone.
  const lost = view.lost ?? new Map();
  for (const [ref, old] of view.elements) if (!elements.has(ref)) { lost.delete(ref); lost.set(ref, old.title ?? old.description ?? old.placeholder ?? (typeof old.value === 'string' && !old.redacted ? old.value.slice(...textRange(old.value, 0, 100)) : null)); }
  for (const ref of elements.keys()) lost.delete(ref);
  for (const oldest of lost.keys()) { if (lost.size <= MAX_LOST) break; lost.delete(oldest); }
  const {elements: _, snapshot: helperId, appWindows: __, delta: _d, since: _s, changed: _c, removed: _r, moved: _m, unchanged: _u, ...meta} = snapshot;
  Object.assign(view, {elements, helperId, meta, lost});
  return view;
}
/** What a control this chat has a ref for was called when it was last read, when the read in hand no longer holds it. */
export const lostLabel = (view, ref) => view.lost?.get(ref) ?? null;

/** What is different from what the agent last saw: added, changed (value or state) and gone. `first`
 * when it has seen nothing of this view yet. */
export function changes(view) {
  if (!view.shown) return {first: true, added: [], changed: [], gone: []};
  const added = [], changed = [];
  for (const [ref, element] of view.elements) {
    const old = view.shown.get(ref);
    if (!old) added.push(element); else if (!sameState(old, element)) changed.push(element);
  }
  return {first: false, added, changed, gone: [...view.shown.keys()].filter(ref => !view.elements.has(ref))};
}
export const unchanged = change => !change.first && !change.added.length && !change.changed.length && !change.gone.length;
/** The agent has now seen the view as it is. A narrowed read (the helper's `find`) holds only its matches, so it is
 * never what the next change is measured against: that stays the last whole read. */
export const mark = view => { if (whole(view)) view.shown = view.elements; };
/** Whether the view holds the whole window, not only a search's matches. */
export const whole = view => !view.meta.find && !view.meta.cursor && !view.meta.continued;
/** Whether any control has every word of `find`. */
export const contains = (view, find) => {
  const words = wordsOf(find);
  if (view.meta.find === find) return view.elements.size > 0;
  const adopted = adoptedLabels(view);
  return [...view.elements.values()].some(element => matches(words, ...textOf(element, adopted.get(element.ref))));
};

export function renderChanges({added, changed, gone}) {
  return [...changed.map(element => `~ ${line(element, {depth: 0})}`), ...added.map(element => `+ ${line(element, {depth: 0})}`),
    ...(gone.length ? [`- gone: ${gone.join(', ')}`] : [])];
}

/** Text as a person would say it: one case, single spaces, no trailing ellipsis or colon. */
const fold = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/(…|\.{3}|:)$/, '').trim().toLowerCase();
/** What a model calls a kind of control, as the roles that answer to it (lower case, without AX). */
const KINDS = {textbox: ['textfield', 'textarea', 'searchfield', 'combobox'], field: ['textfield', 'textarea', 'searchfield', 'combobox'], input: ['textfield', 'textarea', 'searchfield', 'combobox'],
  checkbox: ['checkbox', 'switch'], toggle: ['checkbox', 'switch'], switch: ['switch', 'checkbox'], tab: ['radiobutton', 'tab', 'tabbutton'], radio: ['radiobutton'],
  menu: ['popupbutton', 'menubutton'], popup: ['popupbutton', 'menubutton'], dropdown: ['popupbutton', 'menubutton', 'combobox'], row: ['row', 'cell']};
const kindOf = element => element.role.replace(/^AX/, '').toLowerCase();

/** Each control's parent in a read, from the order and depth the helper lists them in; cached per read. */
const parentsOf = new WeakMap();
function parents(view) {
  let known = parentsOf.get(view.elements);
  if (known) return known;
  known = new Map();
  const stack = [];
  for (const element of view.elements.values()) {
    const depth = element.depth ?? 0;
    while (stack.length) {
      const top = stack.at(-1);
      if ((top.depth ?? 0) >= depth) { stack.pop(); continue; }
      if (element.treePath && top.treePath && !element.treePath.startsWith(`${top.treePath}.`)) { stack.pop(); continue; }
      break;
    }
    known.set(element.ref, stack.at(-1) ?? null);
    stack.push(element);
  }
  parentsOf.set(view.elements, known);
  return known;
}
/** A control's containers, nearest first. */
export function ancestors(view, element) {
  const up = parents(view), out = [];
  for (let at = up.get(element.ref); at; at = up.get(at.ref)) out.push(at);
  return out;
}
/** What a control says to a person (not its role): its label, value and identifier. */
const spoken = element => [element.title, element.description, element.placeholder, element.sfSymbol ?? element.symbol, element.redacted ? '' : element.value, element.identifier];
/** A text as its whole words, so "Draft B" is never found in "AXButton". */
const tokens = text => String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Whether texts hold every one of `words` as a whole word. */
const says = (words, ...texts) => { const have = new Set(texts.flatMap(tokens)); return words.every(word => have.has(word)); };
/** What a container holds: its own words and every control's under it. */
function heldText(view, container) {
  const all = [...view.elements.values()], start = all.indexOf(container), depth = container.depth ?? 0, texts = [];
  for (let index = start; index < all.length && (index === start || (all[index].depth ?? 0) > depth); index++) texts.push(...spoken(all[index]));
  return texts;
}
/** The nearest container (a group, a row, a sheet, a box) whose title or contents name a control: how a person tells
 * two Send buttons apart ("the one in Draft B"). The window itself names nothing. */
export const placeName = (view, element) => {
  const named = ancestors(view, element).find(container => container.role !== 'AXWindow' && (container.title ?? container.description));
  return named ? `${named.role.replace(/^AX/, '')} ${JSON.stringify(named.title ?? named.description)}` : null;
};
const inSheet = (view, element) => ancestors(view, element).some(container => container.role === 'AXSheet' || container.subrole === 'AXDialog');

export function findControls(view, {name, role, within, nth}) {
  const wanted = fold(name), kind = fold(role).replace(/^ax/, '').replace(/[\s_-]/g, ''), kinds = kind ? KINDS[kind] ?? [kind] : null;
  if (!wanted) return {matches: [], exact: false, all: []};
  const adopted = adoptedLabels(view);
  const labels = element => [element.title, element.description, element.placeholder, adopted.get(element.ref)].map(fold).filter(Boolean);
  const others = element => [element.identifier, element.sfSymbol ?? element.symbol, element.redacted ? null : element.value].filter(value => typeof value === 'string').map(fold).filter(Boolean);
  const all = [...view.elements.values()].filter(element => abilities(element).length && (!kinds || kinds.includes(kindOf(element))));
  const words = within !== undefined ? tokens(within) : [], list = [...view.elements.values()];
  // Subtree words indexed by treePath prefix (excluding the root window "0"): preserves real AX containers
  // such as AppKit's unlabelled NSBox (AXGroup) even when structural wrappers are omitted from the snapshot.
  let byPrefix = null;
  const prefixWords = () => {
    if (byPrefix) return byPrefix;
    byPrefix = new Map();
    for (const item of list) {
      if (!item.treePath) continue;
      const itemTokens = spoken(item).flatMap(tokens);
      if (!itemTokens.length) continue;
      for (let cut = item.treePath.lastIndexOf('.'); cut > 0; cut = item.treePath.lastIndexOf('.', cut - 1)) {
        const prefix = item.treePath.slice(0, cut);
        if (!prefix.includes('.')) continue;
        let set = byPrefix.get(prefix);
        if (!set) { set = new Set(); byPrefix.set(prefix, set); }
        for (const token of itemTokens) set.add(token);
      }
    }
    return byPrefix;
  };
  // How near a control is to what names its place: its nearest container that holds the words, then how far back in
  // reading order the nearest control that has them is (a heading above a button, where nothing groups them).
  const nearness = element => {
    let level = -1;
    if (element.treePath && element.treePath.includes('.')) {
      const prefixes = [];
      for (let cut = element.treePath.lastIndexOf('.'); cut > 0; cut = element.treePath.lastIndexOf('.', cut - 1)) {
        const prefix = element.treePath.slice(0, cut);
        if (prefix.includes('.')) prefixes.push(prefix);
      }
      if (prefixes.length) {
        const map = prefixWords();
        level = prefixes.findIndex(prefix => {
          const have = map.get(prefix);
          return !!have && words.every(word => have.has(word));
        });
      }
    }
    if (level < 0) {
      level = ancestors(view, element).filter(container => container.role !== 'AXWindow').findIndex(container => says(words, ...heldText(view, container)));
    }
    if (level < 0) return null;
    let index = list.indexOf(element) - 1;
    while (index >= 0 && !says(words, ...spoken(list[index]))) index--;
    // Nothing before it says them: only the container does, which ranks after a control with a heading above it.
    return level * 1e6 + (index < 0 ? 1e5 : list.indexOf(element) - index);
  };
  // Only the nearest are kept: the Send inside Draft B, not every Send in the window that holds Draft B.
  const placed = found => {
    if (!words.length) return found;
    const scored = found.map(element => [element, nearness(element)]).filter(([, score]) => score !== null), best = Math.min(...scored.map(([, score]) => score));
    return scored.filter(([, score]) => score === best).map(([element]) => element);
  };
  const tiers = [[element => labels(element).includes(wanted), true], [element => others(element).includes(wanted), true],
    [element => labels(element).some(label => label.includes(wanted)), false], [element => others(element).some(value => value.includes(wanted)), false]];
  const aliases = exactLabel.getStore();
  // A player can expose “Next track”, “Next song” or “Next”. Always prefer
  // the specific transport label and retain ordinary ambiguity handling.
  const exactTiers = aliases && [tiers[0], ...aliases.map(alias => [element => labels(element).includes(fold(alias)), true])];
  for (const [answers, exact] of exactTiers ?? tiers) {
    const found = placed(all.filter(answers));
    if (!found.length) continue;
    let narrowed = found;
    for (const prefer of [element => !element.offscreen, element => element.enabled !== false, element => inSheet(view, element)]) {
      const kept = narrowed.filter(prefer);
      if (kept.length) narrowed = kept;
    }
    if (nth !== undefined) return {matches: narrowed[nth - 1] ? [narrowed[nth - 1]] : [], exact, all: narrowed};
    return {matches: narrowed, exact, all: found};
  }
  return {matches: [], exact: false, all: []};
}

/** The menu commands a path means, in a menu read: "File > Export > PNG", or only its end ("Export > PNG", "PNG")
 * when that is one command. → [{element, path}], disabled ones included so the caller can say so. */
export function findCommands(view, path) {
  const wanted = String(path ?? '').split('>').map(fold).filter(Boolean);
  if (!wanted.length) return [];
  const all = commands(view).map(command => ({...command, names: command.path.map(fold)}));
  const whole = all.filter(({names}) => names.length === wanted.length && names.every((name, index) => name === wanted[index]));
  return (whole.length ? whole : all.filter(({names}) => names.length > wanted.length && wanted.every((name, index) => names[names.length - wanted.length + index] === name)))
    .map(({element, path}) => ({element, path}));
}

/** The menu commands whose path holds every word of `text`, in any order and form ("Export as PNG" for File > Export >
 * PNG…), when no path answers it as given. → [{element, path}] */
export function commandsWithWords(view, text) {
  const words = String(text ?? '').split(/>|\s+/).map(fold).filter(word => word && !['as', 'to', 'the', 'a', 'an', 'menu'].includes(word));
  if (!words.length) return [];
  return commands(view).filter(({path}) => { const hay = path.map(fold).join(' '); return words.every(word => hay.includes(word)); });
}

/** Where a control shows in its window: all of it, or the part its scroll area lets show. */
const placeOf = element => element.shown ?? element.frame;
const within = (inner, outer) => inner === outer || inner.startsWith(`${outer}.`);

/** What a window point is on, as far as the read can tell: every control whose place holds it (`chain`, outermost
 * first), the innermost of them (`hit`), and whether they are one inside the other (`clear`). Two that hold the point
 * and are not nested overlap (a sheet over a toolbar), and the read does not say which is on top: then nothing about
 * the point is certain. A read without each control's place in the tree can never be clear. */
export function spotAt(view, [x, y]) {
  const chain = [...view.elements.values()].filter(element => {
    const place = placeOf(element);
    return place && !element.offscreen && !(element.role === 'AXWindow' && !element.depth)
      && x >= place[0] && y >= place[1] && x < place[0] + place[2] && y < place[1] + place[3];
  }).sort((a, b) => (a.treePath ?? '').length - (b.treePath ?? '').length);
  const clear = chain.every((element, index) => element.treePath && (!index || within(element.treePath, chain[index - 1].treePath)));
  return {chain, hit: chain.at(-1) ?? null, clear};
}

/** Where a control is for the pointer: the middle of what shows of it, in window points. */
export const centre = element => { const place = placeOf(element); return place ? [place[0] + place[2] / 2, place[1] + place[3] / 2] : null; };
