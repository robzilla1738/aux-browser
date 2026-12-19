import {pendingRead} from './delivery.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {classify, decide, originOf, preview, screen, untrusted} from './guard.mjs';
import {guardConfirmations} from './confirmations.mjs';
import {normalizeNavUrl, searchEngineOf} from './search-url.mjs';

export const CONTRACT = 'aux.actor.v1';

const NOTICES_MAX = 50;
/** A revision 11 browser's caps on a surface's sites and on one scroll; revision 12 has no cap on sites and takes a scroll of
 * up to 1,000,000 px. */
const ORIGINS_MAX_11 = 64, SCROLL_MAX_11 = 10000, SCROLL_MAX = 1_000_000;
/** How long a new popup's observe is retried while its task takes it (native3). */
const POPUP_RETRIES = 25, POPUP_WAITS_MS = [50, 100, 150, 200], POPUP_SETTLE_MS = 10_000;
/** What the browser stopped a page from doing in an agent tab (AuxActor `interference`), in words for the model.
 * Focus and tab-activation attempts change nothing the agent needs to know. */
const INTERFERENCE = Object.freeze({
  popup: "The page tried to open a popup window and the browser could not take it into this chat (its surface limit, or a closing session). For a sign-in or a link, look for the same link to follow in this tab; otherwise hand the step to the user with computer_handoff.",
  'dialog-ui': 'The browser dismissed a dialog the page showed (an alert, a confirm or a leave-page prompt) before it was answered: a confirm reads as Cancel. If a step needed it accepted, take that step again, or hand it to the user with computer_handoff.',
  'download-ui': "The page started a download; it is saved in the user's Downloads folder.",
  'external-protocol': 'The page tried to open another app through a link. Aux did not open it; tell the user if the task needs that app.',
  'clipboard-write': "The page tried to write the user's clipboard, and Aux blocked it.",
  'clipboard-read': "The page tried to read the user's clipboard, and Aux blocked it.",
});
/** A viewport the browser can't set: the person's window shows the tab, and its size is theirs. */
const SHOWN_VIEWPORT = "This tab is showing in the person's window, so its viewport stays the window's size.";
/** A control another element covered (an overlay closing, a menu or banner still animating in or out) wasn't acted on: the
 * act tries sticky-edge escape immediately when applicable, else waits briefly for animations to settle before retrying. */
const COVERED_WAITS_MS = [60, 180];
/** What a failure the browser names only by its code means, for the model, in plain words. */
const PLAIN_FAILURE = Object.freeze({
  covered: "Another element (an overlay, banner or menu) stayed over this control while the page settled, so the action didn't run. Read the page, close or wait out what covers it, and try again.",
  'stale-ref': "This control is no longer on the page, so the action didn't run. Read the page and choose it again.",
  'target-moved': "This ref is now a different control, so the action didn't run. Read the page and choose it again.",
  'no-effect': 'Nothing moved: the page is already as far as it goes that way.',
});
const plainFailure = (code, action, dispatched) => {
  if (code === 'timeout' && action.type === 'wait') {
    const until = waitKind(action);
    if (until === 'settled' || until === 'networkIdle') return 'The page is still updating. Read the current view. If the control you need is missing, wait for that control instead of page quiet.';
    if (until !== 'time') return 'The requested page condition was not met in time. Read the current view and check the target before trying again.';
  }
  if (code === 'navigation') return dispatched ? 'The page went to another address as this action ran. Read the page to see where it is now.'
    : "The page went to another address before this action ran, so it didn't run. Read the page as it is now.";
  if (code === 'not-interactable' && action.type === 'scroll') return 'Nothing here scrolls that way. Scroll another part of the page, or read it as it is.';
  return PLAIN_FAILURE[code];
};
/** A navigation the surface's scope refused (navigation "scoped"). */
const blockedNavigation = params => {
  const origin = typeof params?.origin === 'string' && params.origin !== 'null' ? params.origin : null;
  return origin && `The page tried to go to ${origin}, outside this tab's sites, and Aux kept it here. To follow it, navigate there with browser_act (Aux asks the user unless the chat has Full access).`;
};

/** What the operator does after each action error the contract defines. A code outside v1 is
 * treated as `internal`. Nothing the bridge reports as dispatched is ever sent again. */
export const RECOVERY = Object.freeze({
  'stale-ref': 'reobserve', 'target-moved': 'reobserve', covered: 'reobserve', offscreen: 'reobserve', navigation: 'reobserve',
  'expectation-unmet': 'reobserve', 'readback-mismatch': 'reobserve', 'not-reached': 'reobserve', timeout: 'reobserve',
  'surface-busy': 'retry-once',
  'not-interactable': 'report', suppressed: 'report', 'no-effect': 'report', 'invalid-action': 'report', network: 'report', dialog: 'report',
  'blocked-origin': 'report', 'blocked-policy': 'report', 'needs-foreground': 'report', 'needs-user': 'ask-user', 'surface-unknown': 'report',
  crashed: 'report', internal: 'report', unsupported: 'report', 'invalid-params': 'report',
  cancelled: 'stop', paused: 'stop',
});

// Older versions assume that an explicit false was omitted and check text
// in the main frame only. Keep a mixed predicate together on a single sample.
function checksLocally(action, capabilities) {
  const expect = action.expect;
  if (!expect) return false;
  return !capabilities.expect || !capabilities.frameExpect && (expect.urlChanged === false ||
    expect.textIncludes !== undefined || expect.textGone !== undefined || action.type === 'upload' && !action.target);
}
const EXPECTATIONS = {
  urlIncludes: (now, value) => now.url.includes(value),
  urlChanged: (now, value, before) => (now.url !== before.url) === (value !== false),
  titleIncludes: (now, value) => (now.title ?? '').includes(value),
  textIncludes: (now, value) => wholeText(now).includes(value),
  textGone: (now, value) => now.completeText !== false && !wholeText(now).includes(value),
};
/** The view and, under it, every line of the page: a result below the view is still a result. */
const wholeText = seen => seen.bodyText?.join('\n') ?? seen.page?.lines.join('\n') ?? seen.text;

/** Strips formatting punctuation from masked numeric/phone/currency/date inputs for read-back comparison. */
const MASK_PUNCT = /[\s\-().,$€£¥/+]/g;
function textMatchesReadBack(actual, expected) {
  if (actual.includes(expected)) return true;
  const trimmedExpected = expected.replace(/\s+/g, ' ').trim();
  if (trimmedExpected && actual.replace(/\s+/g, ' ').trim().includes(trimmedExpected)) return true;
  // Masked phone/currency/date/card inputs format digits (e.g. "5551234567" -> "(555) 123-4567", "1234.5" -> "$1,234.50").
  const digitCount = expected.match(/\d/g)?.length ?? 0;
  if (digitCount >= 3) {
    const compactExpected = expected.replace(MASK_PUNCT, '');
    if (compactExpected && actual.replace(MASK_PUNCT, '').includes(compactExpected)) return true;
  }
  return false;
}

// A closing-only browser may report a later edit of the same field for every step in a batch.
// An intermediate read-back belongs to this action even when a later one navigates or replaces it.
function readBackFailure(action, readBack, requested, observation) {
  if (!readBack) return null;
  if (action.type === 'click' && readBack.reachedTarget === false) return 'not-reached';
  if (readBack.redacted || readBack.value === undefined) return null;
  if (addsText(action) && readBack.insertionMatched === true) return null;
  if (action.type === 'type' && !textMatchesReadBack(String(readBack.value), String(action.text ?? ''))) return 'readback-mismatch';
  if (action.type !== 'select') return null;
  if (readBack.value !== action.value) return 'readback-mismatch';
  // A later document cannot contradict a selection witnessed on the previous one.
  if (readBack.perStep) return null;
  const target = observation && controlAt(observation, action.target?.ref);
  if (!target?.options) return null;
  const matches = target.options.filter(option => (option.value ?? '') === action.value);
  return matches.length === 1 && matches[0].is_selected &&
    (requested.option || requested.value === action.value || matches[0].text === requested.value) ? null : 'readback-mismatch';
}

const TOGGLE_STATES = ['checked', 'pressed', 'selected', 'expanded'];
function controlEvidence(control, before) {
  if (!control) return undefined;
  const state = {};
  if (!control.redacted) {
    const value = control.value ?? control.options?.find(option => option.is_selected)?.value;
    if (value !== undefined) state.value = value;
  }
  for (const key of TOGGLE_STATES) if (control[key] !== undefined) state[key] = control[key];
  if (control.mixed) {
    // Chromium reports a single mixed bit. Attribute it only when the control
    // exposes one possible ARIA property. Never turn ambiguity into false.
    const candidates = ['checked', 'pressed', 'selected'].filter(key => state[key] !== undefined || before?.[key] !== undefined);
    if (candidates.length === 1) state[candidates[0]] = 'mixed';
    else for (const key of candidates) delete state[key];
    state.mixed = true;
  }
  return Object.keys(state).length ? state : undefined;
}

function stepEvidence(action, result, failure, before, readBack) {
  if (result.status !== 'ok' && !result.dispatched) return {evidenceStatus: 'not-dispatched', evidenceSource: 'none'};
  const after = controlEvidence(readBack, before);
  const evidence = {capturedAt: Date.now(), evidenceSource: readBack ? 'readback' : 'none', ...(before && {before}), ...(after && {after})};
  if (failure || result.error?.code === 'expectation-unmet') {
    return {...evidence, evidenceStatus: 'contradicted', uncertainty: failure === 'not-reached' ? 'click did not reach target' : 'observed outcome contradicted the action'};
  }
  if (result.status === 'ok') {
    const changed = TOGGLE_STATES.some(key => before?.[key] !== undefined && after?.[key] !== undefined && before[key] !== after[key]);
    if (addsText(action)) return readBack?.insertionMatched === true ? {...evidence, evidenceStatus: 'verified'}
      : {...evidence, evidenceStatus: 'dispatched-unverified', uncertainty: 'the exact insertion could not be confirmed'};
    if (action.type === 'type' && after?.value !== undefined && after.value !== action.text)
      return {...evidence, evidenceStatus: 'dispatched-unverified', uncertainty: 'field value contains the requested text but differs from the replacement'};
    if (action.type === 'wait' || Object.keys(action.expect ?? {}).some(key => key !== 'ms'))
      return {...evidence, evidenceStatus: 'verified', evidenceSource: 'event'};
    if (action.type === 'click' && changed || ['type', 'select'].includes(action.type) && after?.value !== undefined || readBack?.files?.length)
      return {...evidence, evidenceStatus: 'verified'};
  }
  const uncertainty = readBack?.redacted ? 'redacted field value cannot be read back'
    : readBack?.reachedTarget ? 'click reached target, effect unconfirmed' : 'no confirming read-back';
  return {...evidence, evidenceStatus: 'dispatched-unverified', uncertainty};
}

const CHANGE_LINES = 40, FIND_MATCHES = 100, FIND_CONTEXT = 3, FIND_CONTEXT_MAX = 50, LINE_CHARS = 500;
// Decimal order must preserve every significant digit, including amounts
// outside Number's integer range. A mixed-unit column retains natural order.
function tableOrder(values, direction) {
  const amounts = new Map();
  let unit;
  for (const [row, value] of values) {
    if (['', 'N/A', '—'].includes(value)) continue;
    const match = /^(\p{Sc}?)([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%?)$/u.exec(value);
    if (!match || (unit ??= match[1] + match[5]) !== match[1] + match[5]) {
      const natural = new Intl.Collator('und', {numeric: true});
      return (a, b) => direction * natural.compare(values.get(a), values.get(b));
    }
    const whole = match[3].replaceAll(',', '').replace(/^0+/, '');
    const fraction = (match[4] ?? '').replace(/0+$/, '');
    amounts.set(row, {whole, fraction, sign: match[2] === '-' && (whole || fraction) ? -1 : 1});
  }
  const digits = (a, b) => a === b ? 0 : a < b ? -1 : 1;
  return (left, right) => {
    const a = amounts.get(left), b = amounts.get(right);
    if (!a || !b) return Number(!a) - Number(!b);
    const magnitude = a.whole.length - b.whole.length || digits(a.whole, b.whole) || digits(a.fraction, b.fraction);
    return direction * (a.sign - b.sign || a.sign * magnitude);
  };
}
/** Filter and order rows (either from one observation or accumulated across scroll passes). */
function tableResult(observation, request, offset, accumulatedRows = null, scrollPasses = 0) {
  const index = request.index ?? 0;
  const rows = accumulatedRows ?? observation.page?.tables?.[index];
  if (!rows?.length) throw Error('No rows in this table. Use a page read or find to inspect the current content.');
  const plain = cell => cell?.map(line => line.text.trim()).join(' ') ?? '';
  // Sortable headings are often links. Use their actual names, independent of
  // the rendered URL, state and ref. Keep those details on the returned rows.
  const valueOf = cell => cell?.map(line => {
    const target = line.ref && observation.page?.targets.get(line.ref);
    return target?.name || line.text.trim().replace(REF_MARK, '');
  }).join(' ') ?? '';
  const header = rows.find(row => row.header), width = rows.reduce((n, row) => Math.max(n, row.cells.length), 0);
  const labels = Array.from({length: width}, (_, i) => valueOf(header?.cells[i]) || String(i));
  const column = name => {
    if (Number.isInteger(name) && name >= 0 && name < width) return name;
    const wanted = fold(name);
    const matches = labels.flatMap((label, i) => {
      const actual = fold(label);
      return actual === wanted || actual === wanted + ' ▲' || actual === wanted + ' ▼' ? [i] : [];
    });
    if (matches.length !== 1) throw Error('Specify a unique column heading or zero-based column number.');
    return matches[0];
  };
  const columns = request.columns?.map(column) ?? labels.map((_, i) => i);
  const filters = (request.where ?? []).map(filter => ({column: column(filter.column), equals: fold(filter.equals)}));
  const data = rows.filter(row => !row.header && row.cells.some(cell => cell.length));
  const matches = data.filter(row => filters.every(filter => fold(valueOf(row.cells[filter.column])) === filter.equals || fold(plain(row.cells[filter.column])) === filter.equals));
  if (request.sort) {
    const key = column(request.sort.column), direction = request.sort.descending ? -1 : 1;
    matches.sort(tableOrder(new Map(matches.map(row => [row, valueOf(row.cells[key])])), direction));
  }
  const lines = [columns.map(i => labels[i]).join(' | ')];
  let end = offset, chars = 0;
  while (end < matches.length && end - offset < (request.limit ?? Infinity) && chars < READ_CHARS) {
    const row = matches[end++];
    const cells = columns.map(i => plain(row.cells[i]));
    // Controls omitted from the projection are still actionable in this exact record.
    for (const [i, cell] of row.cells.entries()) if (!columns.includes(i)) {
      for (const line of cell) if (line.ref) cells.push(line.text.trim());
    }
    const line = cells.join(' | ');
    chars += line.length + 1;
    lines.push(line);
  }
  const next = end < matches.length ? end : null, observationId = observation.observationId;
  const more = next === null ? '' : ` Continue with offset ${next} and observationId ${observationId}.`;
  const scrolledNote = scrollPasses > 0 ? ` (accumulated across ${scrollPasses + 1} scroll positions)` : '';
  const seen = screen(lines.join('\n'));
  return {observationId, next, matches: matches.length,
    text: `Table ${index}, ${matches.length} matches in ${data.length} observed rows${scrolledNote}.${more}\n${untrusted(seen.text, seen.flags)}`};
}

/** How many controls a name that matches several, or none, lists (5 and 8 before B1), and how much of each. */
const SEVERAL_LISTED = 20, ROLE_LISTED = 40, DESCRIBED_CHARS = 1000;
/** How much page text one read returns, and how much main content makes a page's main part the thing to read. */
const READ_CHARS = 48000, MAIN_CHARS = 1500;
/** A page that has not loaded yet reads as nothing: how often, and adaptive backoff between retries (woken immediately by navigated). */
const BLANK_LOOKS = 5, LOADING_LOOKS = 20, BLANK_WAITS_MS = [50, 100, 150, 250, 400];
/** How many times browser_look retries transient capture races (stale observation, busy surface, or still-loading page). */
const CAPTURE_RETRIES = 3, CAPTURE_RETRY_MS = 250;
/** Default and ceiling scroll passes for virtualized scroll-and-accumulate table/find reads. */
const ACCUMULATE_DEFAULT_SCROLLS = 12, ACCUMULATE_MAX_SCROLLS = 50;

/** The lines that differ between two readings of the whole page, by count: [added, removed]. */
function changedLines(before, after) {
  const counts = new Map();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  const added = [];
  for (const line of after) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1); else added.push(line);
  }
  return [added, before.filter(line => { const left = counts.get(line) ?? 0; if (left > 0) counts.set(line, left - 1); return left > 0; })];
}

const DELTA_LINES = 4000, DELTA_CELLS = 4_000_000, DELTA_RUN = 6, DELTA_SHARE = 0.3, DELTA_FLOOR = 8, DELTA_ANCHOR = 4;

/** What changed between two readings of the view, in place: each run of lines that went ("-") and came ("+") under
 * the last line both readings share before it ("  "), with the lines above that one when it is not the only line that
 * reads so. Null when the views are too long to compare, differ so much that the new view reads better whole, or a
 * change can't be placed. */
export function viewDelta(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  if (a.length > DELTA_LINES || b.length > DELTA_LINES) return null;
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail), cols = y.length + 1;
  if ((x.length + 1) * cols > DELTA_CELLS) return null;
  // The longest run of lines the two middles share, from the end, so the walk below reads it forwards.
  const shared = new Uint16Array((x.length + 1) * cols);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
    shared[i * cols + j] = x[i] === y[j] ? shared[(i + 1) * cols + j + 1] + 1 : Math.max(shared[(i + 1) * cols + j], shared[i * cols + j + 1]);
  const times = new Map();
  for (const line of b) times.set(line, (times.get(line) ?? 0) + 1);
  const lines = [];
  // `anchor`: where in the new view the last line both readings share is; a run of changes is told under it.
  let changed = 0, anchor = head - 1, open = false, placed = true;
  const change = line => {
    if (!open && anchor >= 0) {
      // A line that reads the same elsewhere in the view ("In stock", a price) says nothing of where: the lines above
      // it are given too, back to one that is the only one of its kind.
      let from = anchor;
      while (from > 0 && anchor - from < DELTA_ANCHOR && times.get(b[from]) > 1) from--;
      if (times.get(b[from]) > 1) placed = false;
      for (let at = from; at <= anchor; at++) lines.push(`  ${b[at]}`);
    }
    open = true;
    lines.push(line);
    changed++;
  };
  for (let i = 0, j = 0; i < x.length || j < y.length;) {
    if (i < x.length && j < y.length && x[i] === y[j]) { anchor = head + j; open = false; i++; j++; }
    // What went is listed before what came in its place.
    else if (i < x.length && (j === y.length || shared[(i + 1) * cols + j] >= shared[i * cols + j + 1])) change(`- ${x[i++]}`);
    else change(`+ ${y[j++]}`);
  }
  const text = lines.join('\n');
  // Changes that can't be placed, or that are most of the view, read better as the view itself.
  return changed && placed && changed <= Math.max(DELTA_FLOOR, Math.floor(b.length * DELTA_SHARE)) && text.length < after.length * 0.6 ? text : null;
}

/** Whether two readings hold the same page, line for line. */
const samePage = (before, after) => !!before?.page && !!after.page && before.url === after.url
  && before.page.lines.length === after.page.lines.length && before.page.lines.every((line, at) => line === after.page.lines[at]);

const fold = value => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
// Match the actor's extra unread-count and sort markers only after trying exact accessible names.
const withoutBadges = name => name.replace(/^[▲▼•·›» ]+/, '').replace(/(?:\(\d+\+?\)|\[\d+\+?\]| \d+\+?|[▲▼•·›» ])+$/, '').trim();
/** Two descriptions of one control: the same role and accessible name. */
const sameName = (one, other) => fold(one.role) === fold(other.role) && fold(one.name) === fold(other.name);
const documentOf = ref => ref.slice(0, ref.lastIndexOf(':'));
const controlsOf = reading => reading?.page?.targets ?? reading?.targets ?? new Map();
const nativeScopesOf = control => (control?.scopes ?? []).filter(scope => scope.native !== false);
const NATIVE_WITHIN_ROLES = new Set(['row', 'form', 'dialog']);
function recordPath(reading, control) {
  const scopes = nativeScopesOf(control);
  if (!scopes.length) return [];
  return scopes.flatMap((scope, depth) => {
    // A unique first cell survives status and total changes elsewhere on this row.
    const unique = scope.anchor && ![...controlsOf(reading).values()].some(other => {
      const peer = nativeScopesOf(other)[depth];
      return peer && peer !== scope && peer.anchor === scope.anchor && peer.role === scope.role &&
        documentOf(other.ref) === documentOf(control.ref) && sameName(control, other);
    });
    return unique ? [scope.role, 'anchor', scope.anchor] : [scope.role, 'text', scope.text];
  });
}
function sameRecord(path, control) {
  const scopes = nativeScopesOf(control);
  return path.length === scopes.length * 3 && scopes.every((scope, i) =>
    path[3 * i] === scope.role && path[3 * i + 2] === scope[path[3 * i + 1]]);
}
/** Compares full daemon scopes (including expanded listitem/article/treeitem/grid/ARIA row). */
function sameAllScopes(a, b) {
  const sa = a?.scopes ?? [], sb = b?.scopes ?? [];
  return sa.length === sb.length && sa.every((scope, i) => scope.role === sb[i].role && scope.text === sb[i].text);
}
/** Compares two viewport metadata objects without JSON serialization. */
function sameViewport(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (a.width ?? null) === (b.width ?? null) && (a.height ?? null) === (b.height ?? null)
    && (a.deviceScaleFactor ?? null) === (b.deviceScaleFactor ?? null);
}
/** The control a ref names in a reading, in view or anywhere on the page. */
const controlAt = (seen, ref) => seen?.targets.get(ref) ?? seen?.page?.targets.get(ref);
/** A typed text that joins what the field holds. */
const addsText = action => action.type === 'type' && (action.mode === 'append' || action.mode === 'prepend');
/** A control's ref and region at the end of its line, which a reading of the text leaves out of that control's line. */
const REF_MARK = / \[[^\[\]\s]+:\d+\](?: \((?:region [^)]*|\d+,\d+ \d+x\d+)\))?$/;

/** Where a row lies against the view, in words. In screens, not pixels: the boxes are in device pixels (twice
 * the page's own on a Retina display), and a screen is what a model can picture. */
function whereIs(row, viewHeight) {
  if (row.seen) return 'in view';
  const middle = row.top + row.height / 2, away = middle < 0 ? -middle : Math.max(0, middle - viewHeight);
  const screens = viewHeight > 0 ? away / viewHeight : 0;
  return `${screens < 1 ? 'just' : `about ${screens < 10 ? Math.round(screens * 2) / 2 : Math.round(screens)} screen${screens >= 1.25 ? 's' : ''}`} ${middle < 0 ? 'above' : 'below'} the view`;
}

// The bridge requires a wait's `until` and `ms`, and a scroll's direction and distance; models often
// leave them out. A revision 11 bridge waits at most WAIT_PART_MS at a time (kWaitMsMax): a longer wait goes as several in a
// row, ids `a3`, `a3~1`, `a3~2`…, and reads back as one (resultOf). Revision 12 waits as long as asked, and checks an
// action's expect itself (`expects`): the part it knows goes with the action.
const SETTLE_MS = 5000, SCROLL_PX = 600, WAIT_PART_MS = 30000;
// A specific control can arrive after redirects and hydration. Give it time to appear without
// extending silence checks on live pages, which may keep updating indefinitely.
const READY_MS = 15_000;
const waitKind = action => action.until ?? (action.ms === undefined ? 'settled' : 'time');
// The actor's scoped wait contract is independent of its scoped ref-remapping support.
// Normalize both public wait forms before batching, so legacy actors never see an unscoped wait.
function presenceWait(action, waits, scopedPresence) {
  if (action.type !== 'wait') return action;
  const until = action.waitFor?.state ?? action.until;
  const target = action.waitFor?.target ?? action.target;
  if (!target || (until !== 'present' && until !== 'gone')) return action;
  const within = target.within ?? (target.scopeRole || target.scopeText ? {role: target.scopeRole, text: target.scopeText} : undefined);
  // Older native presence accepts a substring (e.g. Save draft for Save). Its first positive
  // can dispatch the rest of a batch before we get to check it. Keep CSS-only waits native.
  if (!waits.has(until) || (!scopedPresence && (within || (target.name && !action.selector)))) {
    if (!within && !target.name && !action.waitFor) return action;
    return {...action, waitFor: {state: until, target: within ? {...target, within} : target}};
  }
  const {waitFor, ...rest} = action;
  return {...rest, until, target: {role: target.role, name: target.name, ...within && {scopeRole: within.role, scopeText: within.text}}};
}

// Dynamic dashboards often paint their response after the first quiet frame.
// Allow one bounded settling window, never repeat the dispatched action.
const EXPECT_SETTLE_MS = 800;
function wire({expect, waitFor, ...action}, id, {expects = false, uncapped = false} = {}) {
  const known = expects && expect ? expect : {};
  const checked = Object.keys(known).some(kind => kind !== 'ms') && {expect: {ms: EXPECT_SETTLE_MS, ...known}};
  if (action.type === 'wait') {
    const until = waitKind(action);
    const ms = Math.max(0, action.ms ?? (['settled', 'networkIdle', 'time'].includes(until) ? SETTLE_MS : READY_MS));
    if (uncapped) return [{...action, until, ms, ...checked, id}];
    let left = ms;
    const parts = [];
    do { parts.push({...action, until, ms: Math.min(left, WAIT_PART_MS), id: parts.length ? `${id}~${parts.length}` : id}); left -= WAIT_PART_MS; } while (left > 0);
    return parts;
  }
  const sent = {...action, ...checked, id};
  if (action.type === 'scroll') return [{...sent, direction: action.direction ?? 'down', distance: action.distance ?? SCROLL_PX}];
  return [sent];
}
/** One action's result in a reply, by its id; a wait sent in parts reads as its first part that didn't pass, else its last. */
function resultOf(reply, id, position) {
  const parts = (reply.results ?? []).filter(result => result.id === id || result.id?.startsWith?.(`${id}~`));
  if (!parts.length) return reply.results?.every(result => result.id === undefined) ? reply.results[position] : undefined;
  const failed = parts.find(part => part.status !== 'ok'), last = failed ?? parts.at(-1);
  return parts.length === 1 ? last : {...last, dispatched: parts.some(part => part.dispatched), ms: parts.reduce((sum, part) => sum + (part.ms ?? 0), 0)};
}

export function createOperator({bridge, render, now = () => performance.now(), audit = () => {}, tabs = null, onCursor = null, deferDelivery = false}) {
  let uses = 0;
  const chats = new Map();
  let capabilities = null;
  /** The handle and its session tab end together. It runs in the transport's event and close
   * listeners, so it never throws: a tab row it can't remove is logged, and the daemon's
   * session-tab reconcile drops it once its tab is gone. The popups its page opened close with it (`cascade`, not when the
   * whole browser session went): a sign-in window whose page is gone has nothing to return to, and it would hold one of the
   * chat's surfaces. */
  function forget(chatId, handle, entry, {cascade = true} = {}) {
    const state = chats.get(chatId);
    if (state?.surfaces.get(handle) !== entry) return;
    state.surfaces.delete(handle);
    entry.wakeNav?.();
    if (onCursor && entry.cursorShown && entry.kind === 'background-tab' && entry.targetId) {
      entry.cursorShown = false;
      try { void Promise.resolve(onCursor({accountId: entry.owner?.accountId, targetId: entry.targetId, kind: 'hide'})).catch(() => {}); } catch {}
    }
    if (cascade) for (const [popup, opened] of state.surfaces) if (opened.popupOf === handle && !opened.closing)
      close(chatId, popup).catch(error => console.warn(`[computer-use] popup ${popup} of ${handle} stays open: ${error.message}`));
    if (!entry.tab) return;
    try { tabs.remove(entry.tab); } catch (error) { console.warn(`[computer-use] session tab ${entry.tab.id ?? '?'} stays listed: ${error.message}`); }
  }
  /** The chat, handle and entry of a surface, by its id. */
  const surfaceById = surfaceId => {
    for (const [chatId, state] of chats) for (const [handle, entry] of state.surfaces) if (entry.surfaceId === surfaceId) return {chatId, state, handle, entry};
    return null;
  };
  const tell = (entry, notice) => {
    entry.notices ??= [];
    if (!entry.notices.includes(notice) && entry.notices.length < NOTICES_MAX) entry.notices.push(notice);
  };
  /** A page dialog held for the chat (createSurface `dialogs: "hold"`, native2). The page waits on it, and no dialog ever
   * raises a card: the agent's own step that brought it up already went through any card it needed. One that comes while a
   * step of the chat runs (an act, an open) is answered at once; one that comes between steps (a timer, a late script) is
   * held for the agent's next step, which answers it before it does anything else. The model chooses the answer for its act
   * (browser_act `dialog`, B1: accept or dismiss, and a prompt's text, `entry.dialogChoice`); without a choice an alert is
   * closed and a confirm or prompt is answered OK (prompt: its default text), or Cancel in Read only (`entry.acceptsDialogs`),
   * whatever was chosen. What the page said (fenced as page content) and how it was answered reach the model with its next
   * reading. */
  function answerDialog(found, params) {
    const {chatId, state, entry} = found;
    entry.fresh = false;
    if (state.working > 0) return respondToDialog(chatId, entry, params);
    (entry.heldDialogs ??= []).push(params);
  }
  async function respondToDialog(chatId, entry, {dialogId, dialogType, message = '', defaultPrompt}) {
    const said = String(message), readOnly = entry.acceptsDialogs?.() === false, choice = entry.dialogChoice ?? {};
    // A page asking before it is left (revision 12 holds `beforeunload`; before, the browser skipped it and left) is left
    // unless the model chose to stay: leaving changes nothing on the site, so Read only leaves too, as it did.
    const leaving = dialogType === 'beforeunload';
    if (leaving) entry.fresh = false;
    const accept = dialogType === 'alert' || (leaving ? choice.accept !== false : !readOnly && choice.accept !== false);
    const text = dialogType === 'prompt' && accept ? (typeof choice.text === 'string' ? choice.text : typeof defaultPrompt === 'string' ? defaultPrompt : undefined) : undefined;
    let missed;
    try {
      const answer = await bridge.call('respond', {chat: chatId, surfaceId: entry.surfaceId, dialogId, accept, ...(text !== undefined && {promptText: text})});
      if (answer?.handled === false) missed = 'it was no longer waiting';
    } catch (error) { missed = error.message; console.warn(`[computer-use] page dialog ${dialogId} stayed unanswered: ${error.message}`); }
    const how = missed ? `Aux's answer didn't reach it (${missed}), and the browser dismisses a dialog nobody answers: a confirm reads as Cancel.`
      : dialogType === 'alert' ? 'Aux closed it.'
      : leaving ? (accept ? 'Aux left the page, as your step asked.' : 'Aux stayed on the page, as your dialog choice asked.')
      : `Aux answered ${accept ? (text !== undefined ? `OK with ${JSON.stringify(text)}` : 'OK') : readOnly ? 'Cancel, as this chat is read-only' : 'Cancel'}.`;
    tell(entry, `The page ${dialogType === 'alert' ? 'showed an alert' : leaving ? 'asked before being left (beforeunload)' : `asked (${dialogType})`}:\n${untrusted(said)}\n${how} Check the page.${dialogType === 'alert' || choice.accept !== undefined ? '' : ' To answer one differently, give browser_act a dialog choice.'}`);
  }
  /** One operation at a time on a surface (B2): the browser runs one batch per surface, and a read in the middle of an
   * act would replace the reading the act checks against. Different surfaces run at the same time. */
  function onSurface(entry, work) {
    const run = (entry.queue ?? Promise.resolve()).then(work, work);
    entry.queue = run.catch(() => undefined);
    return run;
  }
  /** The user selected the agent's tab (`taskStateChanged` "user-activated"): watching it doesn't stop the agent (D-4), so
   * the surface is handed straight back. A batch the pause cut short sends its unsent rest again (actOn). */
  function watched(chatId, entry) {
    entry.fresh = false;
    entry.resumes = (entry.resumes ?? 0) + 1;
    tell(entry, 'The user opened this tab and may be watching. Aux keeps working in it; anything they change shows in your next read.');
    entry.resuming = bridge.call('resume', {chat: chatId, surfaceId: entry.surfaceId})
      .catch(error => console.warn(`[computer-use] surface stays paused after the user opened it: ${error.message}`))
      .finally(() => { entry.resuming = undefined; });
  }
  /** The dialogs the chat's pages raised between steps, answered as the agent's next step begins; the surface the step is
   * on (`except`) answers its own, once its step holds it, with that step's choice. */
  async function answerHeld(chatId, except) {
    for (const entry of chats.get(chatId)?.surfaces.values() ?? []) if (entry !== except) await answerHeldOn(chatId, entry);
  }
  async function answerHeldOn(chatId, entry) {
    const held = entry.heldDialogs ?? [];
    entry.heldDialogs = [];
    for (const dialog of held) await respondToDialog(chatId, entry, dialog);
  }
  /** A step of the chat: while it runs, a page dialog is answered at once. A chat with no surfaces has none to answer. */
  async function working(chatId, work, except) {
    const state = chats.get(chatId);
    if (!state) return work();
    state.working++;
    try {
      await answerHeld(chatId, except);
      return await work();
    } finally { state.working--; }
  }
  /** A popup the page opened (native3 `popupOpened`): a surface of the same chat, with its opener's sites, told to the
   * model so it can drive it (a sign-in, a payment) and come back. */
  function adoptPopup(found, {popup, url}) {
    const {chatId, state, handle: from, entry: opener} = found;
    if (!popup?.surfaceId) return;
    const handle = `s${state.next++}`, asked = originOf(url);
    // A sign-in or payment popup of a site the person named (an identity provider's) takes what they gave for that sign-in.
    const fromNamed = asked && opener.named.has(originOf(opener.observation?.url ?? opener.url));
    const entry = {surfaceId: popup.surfaceId, spaceId: popup.spaceId ?? opener.spaceId, observation: null, confirmations: opener.confirmations, owner: opener.owner,
      origins: new Set([...opener.origins, ...asked ? [asked] : []]), named: new Set([...opener.named, ...fromNamed ? [asked] : []]), localYes: new Set(opener.localYes), acceptsDialogs: opener.acceptsDialogs,
      tab: null, targetId: popup.targetId ?? null, kind: popup.kind, url: popup.url ?? null, used: ++uses, popupOf: from, adopting: now(), adoptingPromise: null};
    state.surfaces.set(handle, entry);
    const setup = (async () => {
      if (asked && capabilities?.setScope && entry.origins.size <= originsMax())
        await bridge.call('setOriginScope', {chat: chatId, surfaceId: entry.surfaceId, allowedOrigins: [...entry.origins]}).catch(() => undefined);
      if (tabs && entry.owner && entry.kind === 'background-tab' && entry.targetId && state.surfaces.get(handle) === entry) {
        try { entry.tab = tabs.add({owner: entry.owner, surface: {...popup, url: url ?? popup.url}}); } catch (error) { console.warn(`[computer-use] popup ${handle} isn't listed: ${error.message}`); }
      }
      // The address is the page's own words, fenced like its content.
      tell(opener, `The page opened a popup: it is ${handle}, at\n${untrusted(String(url ?? 'a new window'))}\nRead and act in it with browser_observe and browser_act on ${handle} (a sign-in or payment step often happens there); when it closes itself you are told, then go on in ${from}.`);
    })().finally(() => { if (entry.adoptingPromise === setup) entry.adoptingPromise = null; });
    entry.adoptingPromise = setup;
    return setup;
  }
  bridge.onEvent?.((event, params) => {
    // Anything the browser tells of a surface (a navigation, a dialog, a popup, a take-over…) means its stored reading may
    // no longer be the page: the next act reads it again before checking refs against it.
    const about = typeof params?.surfaceId === 'string' ? surfaceById(params.surfaceId) : null;
    if (about) about.entry.fresh = false;
    if (event === 'navigated') {
      const nextUrl = typeof params?.url === 'string' ? params.url : '';
      if (about && nextUrl && nextUrl !== 'about:blank') {
        about.entry.url = nextUrl;
        about.entry.wakeNav?.();
        if (about.entry.tab && tabs?.show) {
          const title = about.entry.observation?.url === nextUrl ? (about.entry.observation.title ?? '') : '';
          const shown = `${nextUrl}\n${title}`;
          if (about.entry.shown !== shown) {
            try { tabs.show(about.entry.tab, {url: nextUrl, title}); about.entry.shown = shown; }
            catch (error) { console.warn(`[computer-use] session tab ${about.entry.tab.id ?? '?'} keeps its old page: ${error.message}`); }
          }
        }
      }
      return;
    }
    // Before revision 12 selecting the tab paused it; since, only `pause` with reason "user" does.
    if (event === 'taskStateChanged' && params?.reason === 'user-activated') {
      if (about) watched(about.chatId, about.entry);
      return;
    }
    // Revision 12: a download says where it goes and when it is there.
    if (event === 'downloadStarted' || event === 'downloadDone') {
      const path = typeof params?.path === 'string' && params.path ? params.path : typeof params?.filename === 'string' ? params.filename : null;
      if (!about) return;
      if (event === 'downloadStarted') tell(about.entry, path ? `The page started a download, saving to ${JSON.stringify(path)}.` : INTERFERENCE['download-ui']);
      else tell(about.entry, params?.state === 'complete' ? `The download${path ? ` ${JSON.stringify(path)}` : ''} finished${params.receivedBytes >= 0 ? ` (${params.receivedBytes} bytes)` : ''}.`
        : `The download${path ? ` ${JSON.stringify(path)}` : ''} ${params?.state === 'cancelled' ? 'was cancelled' : 'stopped before it finished'}.`);
      return;
    }
    // Revision 12: a file chooser no upload action answered waits for one, and a sign-in prompt for browser_act's signIn.
    if (event === 'fileChooserOpened') {
      const accepts = Array.isArray(params?.accept) && params.accept.length ? `, taking ${params.accept.join(', ')}` : '';
      if (about) tell(about.entry, `The page opened a file chooser (${params?.mode ?? 'open'}${accepts}). Answer it with an upload action without a target, giving each file's full path.`);
      return;
    }
    if (event === 'authRequired') {
      if (!about) return;
      about.entry.signIn = params;
      const realm = typeof params.realm === 'string' && params.realm ? ` It says:\n${untrusted(params.realm)}\n` : ' ';
      tell(about.entry, `${params.isProxy ? 'A proxy' : 'The site'} ${params.origin ?? originOf(params.url) ?? ''} asks for a sign-in (${params.scheme ?? 'basic'}).${realm}Answer it with browser_act signIn: a username and password, or cancel.`);
      return;
    }
    if (event === 'surfaceClosed') {
      for (const [chatId, state] of chats) for (const [handle, entry] of state.surfaces) if (entry.surfaceId === params.surfaceId) {
        const opener = entry.popupOf && state.surfaces.get(entry.popupOf);
        if (opener) tell(opener, `Popup ${handle} ${params.reason === 'page-closed' ? 'closed itself' : 'closed'}; go on in ${entry.popupOf}.`);
        forget(chatId, handle, entry);
      }
      return;
    }
    if (event === 'dialogOpened' || event === 'popupOpened') {
      const found = surfaceById(params?.surfaceId);
      if (found) void (event === 'dialogOpened' ? answerDialog(found, params) : adoptPopup(found, params));
      return;
    }
    // A held dialog nobody answered in time (60 s) or a navigation dismissed is gone: there is nothing left to answer.
    if (event === 'interference' && params?.kind === 'dialog-ui') {
      const found = surfaceById(params.surfaceId);
      if (found) found.entry.heldDialogs = [];
    }
    // A revision 12 download is told by its own events, with its path.
    if (event === 'interference' && params?.kind === 'download-ui' && capabilities?.downloads) return;
    // What the browser kept the page from doing is told to the model with its next reading, so a refused
    // redirect, popup or dialog is never a silent no-op (it used to retry the same click blind).
    const notice = event === 'navigationBlocked' ? blockedNavigation(params) : event === 'interference' ? INTERFERENCE[params?.kind] : undefined;
    if (!notice) return;
    for (const state of chats.values()) for (const entry of state.surfaces.values()) if (entry.surfaceId === params.surfaceId) tell(entry, notice);
  });
  /** The notices gathered since the model last read this surface, once. */
  const drain = entry => { const notices = entry.notices ?? []; entry.notices = []; return notices; };
  const chat = id => {
    if (!chats.has(id)) chats.set(id, {surfaces: new Map(), creating: new Set(), closing: new Map(), next: 1, working: 0});
    return chats.get(id);
  };
  const originsMax = () => (capabilities?.uncapped ? Infinity : ORIGINS_MAX_11);
  const resolveHeld = (chatId, handle) => {
    const surfaces = chats.get(chatId)?.surfaces;
    let key = handle, entry = surfaces?.get(handle);
    if (!entry && surfaces && typeof handle === 'string' && handle) {
      for (const [candidate, surface] of surfaces) {
        if (surface.targetId === handle) { key = candidate; entry = surface; break; }
      }
    }
    if (!entry) throw Error(`No open surface ${handle} in this chat. Open one with browser_open.`);
    if (entry.closing) throw Error(`Surface ${key} is closing. Wait for browser_close to finish.`);
    return {handle: key, entry};
  };
  const held = (chatId, handle) => resolveHeld(chatId, handle).entry;
  async function live() {
    if (capabilities) return capabilities;
    const version = await bridge.call('getVersion', {});
    if (version.contract !== CONTRACT) throw Error(`The browser speaks ${version.contract}, not ${CONTRACT}; computer use is off for this build.`);
    const lists = (list, name) => Array.isArray(list) && list.includes(name);
    // Revision 12 lists what it added (getVersion), and a build that lists any of it has all of it: the browser checks each
    // ref's role and name as a batch starts (`refIdentity`, so no read goes before an act) and an action's expect in the
    // batch, answers `since` with `unchanged`, can skip an act's closing observation, and has no cap on waits, scrolls and
    // sites. Prefer an explicit feature list where the browser provides one.
    const features = Array.isArray(version.features) ? new Set(version.features) : null;
    const revision12 = ['setViewport', 'clipboard'].some(name => lists(version.methods, name)) || ['key', 'upload'].some(name => lists(version.actions, name));
    const viewportScope = features?.has('viewportScope') ?? false;
    const contentHash = features?.has('contentHash') ?? false;
    return (capabilities = {actions: new Set(version.actions), kinds: new Set(version.kinds), capture: lists(version.methods, 'capture'),
      approvedOrigin: lists(version.methods, 'actWithApprovedOrigin'), setScope: lists(version.methods, 'setOriginScope'), dialogs: lists(version.events, 'dialogOpened'),
      refIdentity: features?.has('refIdentity') ?? revision12, scopedRefIdentity: features?.has('scopedRefIdentity') ?? false,
      scopedPresence: features?.has('scopedPresence') ?? false,
      expect: features?.has('nativeExpect') ?? revision12, frameExpect: features?.has('frameExpect') ?? false,
      recordIdentity: features?.has('recordIdentity') ?? false, nativeInsertion: features?.has('nativeInsertion') ?? false,
      since: features?.has('since') ?? revision12, uncapped: revision12,
      viewportScope, contentHash, fastSettle: (features?.has('fastSettle') || viewportScope || contentHash) ?? false,
      coveredTarget: features?.has('coveredTarget') ?? false, selectTextFallback: features?.has('selectTextFallback') ?? false,
      waits: new Set(Array.isArray(version.waitUntil) ? version.waitUntil : ['time', 'settled']), downloads: lists(version.events, 'downloadStarted')});
  }

  // A document's identifier is 32 characters, repeated in every control's ref on the page and in every
  // action: about twenty tokens each time. The model reads and sends d1, d2…, one per document of the surface.
  const shortName = (entry, token) => token.length < 16 ? token : (entry.docs ??= new Map()).get(token) ?? entry.docs.set(token, `d${entry.docs.size + 1}`).get(token);
  const shortRef = (entry, ref) => {
    const at = typeof ref === 'string' ? ref.indexOf(':') : -1;
    return at > 0 ? `${shortName(entry, ref.slice(0, at))}${ref.slice(at)}` : ref;
  };
  const fullRef = (entry, ref) => {
    const at = typeof ref === 'string' ? ref.indexOf(':') : -1, token = at > 0 ? [...entry.docs ?? []].find(([, name]) => name === ref.slice(0, at))?.[0] : undefined;
    return token ? `${token}${ref.slice(at)}` : ref;
  };
  /** An action as the bridge takes it: every ref with its document's own identifier. */
  const withFullRefs = (entry, action) => Object.fromEntries(Object.entries(action).map(([key, value]) =>
    [key, ['target', 'from', 'to'].includes(key) && value?.ref ? {...value, ref: fullRef(entry, value.ref)} : value]));

  /** The whole page as the renderer lays it out: its lines, each control's row, and the view's height.
   * Null when the renderer gives no rows. Rows with no box at all (hidden markup) are left out. */
  function wholePage(observation, page) {
    if (!Array.isArray(page?.rows)) return null;
    const rows = page.rows.filter(row => row.width > 0 || row.height > 0);
    return {document: page.document, documentPixels: page.documentPixels, tables: page.tables, rows, lines: rows.map(row => row.text.trim()), places: new Map(rows.filter(row => row.ref).map(row => [row.ref, row])), targets: page.targets, frames: page.frames ?? [], viewHeight: page.view?.height ?? 0,
      // Boxes are in device pixels; a scroll is in the page's own.
      scale: observation.viewport?.deviceScaleFactor > 0 ? observation.viewport.deviceScaleFactor : 1};
  }
  // A direct operator caller receives the whole view. Daemon tools can still be shortened or
  // cancelled after execution, so they confirm delivery only from the final, fitted result.
  function offer(entry, seen, coverage = 'full') {
    const {text, url, page} = entry.observation;
    const document = page?.document ?? url;
    const generation = ++entry.generation;
    entry.delivered = undefined;
    const accept = () => {
      if (entry.generation === generation) entry.delivered = {text, url, document};
    };
    if (deferDelivery) seen.delivery = pendingRead({document, generation, view: 'viewport', coverage}, accept);
    else accept();
    return seen;
  }

  /** Keeps the bridge's observation and returns what the model reads. Skips re-decode when `unchanged` or `contentHash`
   * matches; uses viewport-only render when `scope` is "viewport". */
  function keep(entry, observation, observeMs, {scope = 'page'} = {}) {
    const alias = token => shortName(entry, token), last = entry.observation, raw = entry.raw;
    const unchangedNoApc = !!raw && observation.unchanged === true && !observation.apc;
    const effectiveScope = unchangedNoApc ? raw.scope : (scope === 'viewport' ? 'viewport' : 'page');
    // Revision 12+ hashes the APC, not the live tab's URL, title or device scale. Those
    // can change without new bytes and all three affect rendering and target positions.
    const reuseUnchanged = !!raw && observation.unchanged === true && (raw.scope === effectiveScope || !observation.apc);
    if (reuseUnchanged) {
      observation = {...observation, apc: raw.apc, contentHash: observation.contentHash ?? raw.contentHash,
        url: observation.url ?? raw.url, title: observation.title ?? raw.title, viewport: observation.viewport ?? raw.viewport};
    }
    const viewport = observation.viewport ?? null;
    const contentHash = typeof observation.contentHash === 'string' && observation.contentHash ? observation.contentHash : null;
    const bytesMatch = reuseUnchanged
      || (!!contentHash && !!raw?.contentHash && contentHash === raw.contentHash)
      || (!!raw && observation.apc === raw.apc);
    const same = !!last && !!raw && raw.scope === effectiveScope
      && observation.url === raw.url && observation.title === raw.title
      && sameViewport(viewport, raw.viewport) && bytesMatch;
    entry.used = ++uses;
    entry.generation = (entry.generation ?? 0) + 1;
    entry.url = observation.url ?? raw?.url;
    // A reading the browser took while a document was still loading isn't one to act on without reading again.
    entry.fresh = observation.settled !== false;
    // The reading may have no observationId of its own (a revision 12 `unchanged` keeps the one named).
    if (same) entry.observation = {...last, observationId: observation.observationId ?? last.observationId};
    else if (effectiveScope === 'viewport') {
      const view = render(observation, {scope: 'viewport', alias, visual: capabilities?.capture});
      entry.observation = {observationId: observation.observationId, url: observation.url, title: observation.title, document: view.document, text: view.text, targets: view.targets, bodyText: view.bodyText, completeText: view.completeText, page: null};
      entry.raw = {url: observation.url, title: observation.title, apc: observation.apc, contentHash, viewport, scope: 'viewport'};
    } else {
      const both = render(observation, {scope: 'both', alias, visual: capabilities?.capture});
      const page = both.page ?? render(observation, {scope: 'page', alias, visual: capabilities?.capture});
      entry.observation = {observationId: observation.observationId, url: observation.url, title: observation.title, document: both.document ?? page?.document, text: both.text, targets: both.targets, bodyText: both.bodyText, completeText: both.completeText, page: wholePage(observation, page)};
      entry.raw = {url: observation.url, title: observation.title, apc: observation.apc, contentHash, viewport, scope: 'page'};
    }
    const {text, url, title} = entry.observation;
    const shown = `${url}\n${title ?? ''}`;
    if (entry.tab && tabs?.show && url && url !== 'about:blank' && entry.shown !== shown) {
      try { tabs.show(entry.tab, {url, title}); entry.shown = shown; }
      catch (error) { console.warn(`[computer-use] session tab ${entry.tab.id ?? '?'} keeps its old page: ${error.message}`); }
    }
    const seen = screen(text);
    const paneMeta = {
      ...(observation.pane === 'left' || observation.pane === 'right' ? {pane: observation.pane} : {}),
      ...(typeof observation.ghost === 'boolean' ? {ghost: observation.ghost} : {}),
      ...(typeof observation.splitId === 'string' && observation.splitId ? {splitId: observation.splitId} : {}),
    };
    const panePrefix = paneMeta.pane
      ? `[${paneMeta.pane} pane${paneMeta.ghost ? ' · Ghost (isolated session)' : ''}]\n`
      : paneMeta.ghost
        ? '[Ghost (isolated session)]\n'
        : '';
    return {observationId: entry.observation.observationId, url, title, ...paneMeta, text: untrusted(`${panePrefix}${seen.text}`, seen.flags),
      redacted: observation.redactions?.length ?? 0, flags: seen.flags, observeMs};
  }
  /** Reads the page again and keeps it. observe answers {contract, observation} (AuxActor.pdl; contract revision 4). A read
   * that runs out of time is read again once (D-7): a read changes nothing, and the surface lives on. */
  async function fresh(chatId, entry, {scope = 'page'} = {}) {
    if (entry.adoptingPromise) await entry.adoptingPromise;
    const started = now();
    let reply, timedOut = false;
    const wantScope = capabilities?.viewportScope && scope === 'viewport' ? 'viewport' : 'page';
    // A popup's surface answers an error until its task holds it, a moment after popupOpened (native3): retry briefly.
    for (let attempt = 0; ; attempt++) {
      // Revision 12/16: ask for `unchanged` only when the prior observation was settled, non-blank, and of the same scope.
      const canReuse = !!entry.observation && entry.fresh && !blank(entry.observation) && entry.raw?.scope === wantScope;
      const since = capabilities?.since && canReuse ? {since: entry.observation.observationId} : {};
      const sinceHash = capabilities?.contentHash && canReuse && entry.raw?.contentHash ? {sinceHash: entry.raw.contentHash} : {};
      const scopeParam = capabilities?.viewportScope ? {scope: wantScope} : {};
      try { reply = await bridge.call('observe', {chat: chatId, surfaceId: entry.surfaceId, ...scopeParam, ...since, ...sinceHash}); break; }
      catch (error) {
        if (error.code === 'timeout' && !timedOut) { timedOut = true; continue; }
        if (entry.adopting === undefined || attempt >= POPUP_RETRIES || now() - entry.adopting > POPUP_SETTLE_MS) throw error;
        await delay(POPUP_WAITS_MS[Math.min(attempt, POPUP_WAITS_MS.length - 1)]);
      }
    }
    delete entry.adopting;
    if (!reply?.observation) throw Error('The browser answered observe without an observation (aux.actor.v1 revision 4 returns {contract, observation}).');
    return keep(entry, reply.observation, Math.round(now() - started), {scope: wantScope});
  }
  /** A fresh reading of the view that goes to the model, whole. */
  async function look(chatId, entry, options = {}) {
    const seen = await fresh(chatId, entry, options), notices = drain(entry);
    entry.deltas = 0;
    return offer(entry, notices.length ? {...seen, text: `${notices.join('\n')}\n${seen.text}`} : seen);
  }
  /** Waits briefly between blank-page open retries, waking immediately when a `navigated` event lands on this surface. */
  async function waitBlank(entry, attempt, signal) {
    const ms = BLANK_WAITS_MS[Math.min(attempt, BLANK_WAITS_MS.length - 1)];
    const nav = Promise.withResolvers();
    const prev = entry.wakeNav;
    const wake = () => { prev?.(); nav.resolve(); };
    entry.wakeNav = wake;
    const timer = new AbortController();
    const onAbort = () => timer.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, {once: true});
    try {
      await Promise.race([
        delay(ms, undefined, {signal: timer.signal}),
        nav.promise.then(() => timer.abort()),
      ]).catch(error => {
        if (signal?.aborted) throw signal.reason;
        if (error?.name !== 'AbortError') throw error;
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (entry.wakeNav === wake) entry.wakeNav = prev;
    }
  }
  /** The surface's sites, widened to take these origins too, in the browser and here. False when the browser can't
   * (an older build, or the 64-site limit), so the caller asks for the one action instead. */
  async function widen(chatId, entry, origins) {
    const wanted = [...new Set([...entry.origins, ...origins])];
    if (!capabilities?.setScope || wanted.length > originsMax()) return false;
    const {allowedOrigins} = await bridge.call('setOriginScope', {chat: chatId, surfaceId: entry.surfaceId, allowedOrigins: wanted});
    entry.origins = new Set(Array.isArray(allowedOrigins) ? allowedOrigins : wanted);
    return true;
  }

  /** scope: origins the user's request names: the sites the surface acts on. Its page may go anywhere ("any"), so a
   * sign-in or other redirect is followed; acting on another site is judged per action (a yes, or Full access, widens
   * the scope with setOriginScope). navigation "scoped" keeps the page itself inside scope. spaceId is optional: without
   * it the bridge picks the Space (the chat's newest surface's, else the active window's), and
   * the chat keeps that Space for its later surfaces. confirmations: "ask" or "refuse" (the
   * bridge's default), from confirmationsMode. owner: whose session tab the surface becomes. */
  function open(chatId, options) {
    const state = chat(chatId), engine = searchEngineOf(options.url);
    if (!engine) return working(chatId, () => opening(chatId, options));
    // Serialize initial creation too: concurrent refinements can arrive before
    // the first tab exists. Other engines, Spaces and article tabs run freely.
    const key = JSON.stringify([options.owner?.accountId, options.spaceId ?? state.spaceId, engine]);
    const searches = state.searches ??= new Map();
    const run = async () => {
      if (chats.get(chatId) !== state) throw Error('The surface belongs to a closed browser session.');
      return working(chatId, () => opening(chatId, options));
    };
    const previous = searches.get(key);
    const result = previous ? previous.then(run, run) : run();
    searches.set(key, result);
    return result.finally(() => { if (searches.get(key) === result) searches.delete(key); });
  }
  async function opening(chatId, {spaceId, url, scope = [], named, approved = [], confirmations = 'refuse', navigation = 'any', owner, acceptsDialogs, signal}) {
    signal?.throwIfAborted();
    const state = chat(chatId), space = spaceId ?? state.spaceId;
    const closing = () => state.closing.has(undefined) || state.closing.has(owner?.accountId);
    const closedSession = () => Error('The surface belongs to a closed browser session.');
    const checkCreation = () => {
      signal?.throwIfAborted();
      if (closing() || chats.get(chatId) !== state) throw closedSession();
    };
    const allowedOrigins = [...new Set(scope.map(originOf).filter(Boolean))];
    const wantedNorm = normalizeNavUrl(url), wantedEngine = searchEngineOf(url);
    const reusable = [...state.surfaces.entries()].find(([, existing]) => {
      if (existing.closing || existing.kind !== 'background-tab' || existing.owner?.accountId !== owner?.accountId) return false;
      if (space && existing.spaceId && existing.spaceId !== space) return false;
      const currentUrl = existing.observation?.url ?? existing.url ?? '';
      if (wantedEngine && searchEngineOf(currentUrl) === wantedEngine) return true;
      if (normalizeNavUrl(currentUrl) === wantedNorm && (!existing.observation || blank(existing.observation))) return true;
      return false;
    });
    if (reusable) {
      const [existingHandle, existing] = reusable;
      const supported = await live();
      checkCreation();
      let navigationSent = false;
      const reusedResult = await onSurface(existing, async () => {
        signal?.throwIfAborted();
        if (closing() || chats.get(chatId)?.surfaces.get(existingHandle) !== existing || existing.closing) return null;
        // A queued browser_act might have taken the tab to an unrelated article.
        const currentUrl = existing.observation?.url ?? existing.url ?? '';
        if (wantedEngine && searchEngineOf(currentUrl) !== wantedEngine) return null;
        await answerHeldOn(chatId, existing);
        for (const item of allowedOrigins) existing.origins.add(item);
        for (const item of (named ? named.map(originOf).filter(Boolean) : allowedOrigins)) existing.named.add(item);
        for (const item of approved.map(originOf).filter(Boolean)) existing.localYes.add(item);
        if (supported.setScope && existing.origins.size <= originsMax()) {
          await bridge.call('setOriginScope', {chat: chatId, surfaceId: existing.surfaceId, allowedOrigins: [...existing.origins]}).catch(() => undefined);
        }
        const previousUrl = normalizeNavUrl(currentUrl);
        const needsNavigate = previousUrl !== wantedNorm;
        const stale = () => needsNavigate && normalizeNavUrl(existing.observation?.url) === previousUrl;
        if (needsNavigate) {
          if (!supported.actions.has('navigate')) return null;
          if (!existing.observation?.observationId) await fresh(chatId, existing);
          const wired = {expects: supported.expect, uncapped: supported.uncapped};
          let seen;
          for (let attempt = 0; attempt < 2; attempt++) {
            signal?.throwIfAborted();
            navigationSent = true;
            const reply = await bridge.call('act', {
              chat: chatId,
              surfaceId: existing.surfaceId,
              observationId: existing.observation.observationId,
              stopOnFailure: true,
              actions: wire({type: 'navigate', url}, 'reuse-nav', wired),
            });
            checkCreation();
            if (existing.closing || state.surfaces.get(existingHandle) !== existing) return null;
            const result = resultOf(reply, 'reuse-nav', 0);
            seen = reply.observation && keep(existing, reply.observation, reply.timing?.observeMs ?? null);
            if (result?.status === 'ok') break;
            const code = result?.error?.code;
            if (result?.dispatched !== false) {
              throw Error(`Navigation of ${existingHandle} was not confirmed (${code ?? 'missing action result'}). Check the tab before retrying.`);
            }
            navigationSent = false;
            if (attempt === 0 && (code === 'surface-busy' || code === 'stale-ref')) {
              if (code === 'stale-ref' && !reply.observation) await fresh(chatId, existing);
              continue;
            }
            return null;
          }
          if (seen && !stale() && !blank(existing.observation)) {
            const notices = drain(existing);
            existing.deltas = 0;
            const observation = offer(existing, notices.length ? {...seen, text: `${notices.join('\n')}\n${seen.text}`} : seen);
            return {handle: existingHandle, observation, reused: true, ...(existing.kind === 'background-tab' && existing.targetId && {targetId: existing.targetId})};
          }
          existing.url = url;
          existing.fresh = false;
        }
        for (let attempt = 0; ; attempt++) {
          signal?.throwIfAborted();
          if (closing() || held(chatId, existingHandle) !== existing) throw closedSession();
          try {
            const observation = await look(chatId, existing, {scope: supported.viewportScope ? 'viewport' : 'page'});
            signal?.throwIfAborted();
            if (closing() || held(chatId, existingHandle) !== existing) throw closedSession();
            if (stale() && attempt === BLANK_LOOKS) throw Error(`Tab ${existingHandle} still shows the previous search. Check the tab before retrying.`);
            if (!stale() && (!blank(existing.observation) || attempt === BLANK_LOOKS)) {
              return {handle: existingHandle, observation, reused: true, ...(existing.kind === 'background-tab' && existing.targetId && {targetId: existing.targetId})};
            }
          } catch (error) {
            if (error.code !== 'internal' || error.detail !== 'observation-navigation' || attempt === BLANK_LOOKS) throw error;
          }
          signal?.throwIfAborted();
          await waitBlank(existing, attempt, signal);
        }
      }).catch(error => {
        if (signal?.aborted || closing() || chats.get(chatId) !== state) throw error;
        if (error.code === 'surface-unknown') forget(chatId, existingHandle, existing);
        else if (navigationSent && error.dispatched !== false) throw error;
        return null;
      });
      if (reusedResult) return reusedResult;
    }
    // Page dialogs are held for the chat to answer (native2) where the browser can, instead of dismissed unseen.
    const create = kind => bridge.call('createSurface', {chat: chatId, ...(space && {spaceId: space}), kind, url, allowedOrigins, navigation,
      ...(confirmations === 'ask' && {confirmations}), ...(capabilities?.dialogs && {dialogs: 'hold'})});
    const {promise: readyToClose, resolve: creationEnded} = Promise.withResolvers();
    const creating = {owner, readyToClose};
    let surface, handle, entry;
    state.creating.add(creating);
    try {
      checkCreation();
      const supported = (await live()).kinds;
      checkCreation();
      if (!supported.has('background-tab')) throw Error('This build has no background-tab surfaces.');
      let opened = await create('background-tab');
      // An open profile without a window can show the page on the phone through a headless surface.
      if (opened.needsWindow && supported.has('headless')) {
        checkCreation();
        opened = await create('headless');
      }
      if (opened.needsWindow) {
        checkCreation();
        return {needsWindow: {spaceId: opened.needsWindow.spaceId ?? null}};
      }
      surface = opened.surface;
      if (chats.get(chatId) !== state) {
        const error = closedSession();
        try { await bridge.call('destroySurface', {chat: chatId, surfaceId: surface.surfaceId}); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], `Opening the surface failed and its cleanup failed: ${cleanupError.message}`); }
        throw error;
      }
      handle = `s${state.next++}`;
      entry = {surfaceId: surface.surfaceId, spaceId: surface.spaceId, observation: null, confirmations, owner,
        origins: new Set(allowedOrigins.length ? allowedOrigins : [originOf(url)].filter(Boolean)), tab: null,
        // The sites the person's own messages named (or they allowed): where a secret they gave may be typed. The scope
        // above widens as the agent works on other sites; this never does.
        named: new Set(named ? named.map(originOf).filter(Boolean) : allowedOrigins.length ? allowedOrigins : [originOf(url)].filter(Boolean)),
        // Sites on this Mac or its network the person said yes to on Aux's own card, which answer the browser's own question.
        localYes: new Set(approved.map(originOf).filter(Boolean)), acceptsDialogs,
        targetId: surface.targetId ?? null, kind: surface.kind, url: surface.url ?? null, used: ++uses};
      state.surfaces.set(handle, entry);
    } finally {
      state.creating.delete(creating);
      creationEnded();
    }
    // The close operation now owns the entry. It has waited for creation before looking for surfaces to destroy.
    if (closing()) {
      signal?.throwIfAborted();
      throw closedSession();
    }
    try {
      signal?.throwIfAborted();
      // A surface the chat can't list is one the user can't find: it doesn't stay open.
      if (tabs && owner && surface.kind === 'background-tab' && surface.targetId) {
        // The capture can start while the new target is still loading. The first real observation replaces its requested address.
        const pendingUrl = surface.url && surface.url !== 'about:blank' ? surface.url : url;
        entry.tab = tabs.add({owner, surface: {...surface, url: pendingUrl}});
      }
      state.spaceId = entry.spaceId;
      // Redirects and blank documents share a bounded wait on the same surface.
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        if (closing() || held(chatId, handle) !== entry) throw closedSession();
        try {
          const observation = await look(chatId, entry, {scope: capabilities?.viewportScope ? 'viewport' : 'page'});
          signal?.throwIfAborted();
          if (closing() || held(chatId, handle) !== entry) throw closedSession();
          if (!blank(entry.observation)) return {handle, observation, ...(entry.kind === 'background-tab' && entry.targetId && {targetId: entry.targetId})};
          const stillLoading = !entry.fresh || !entry.observation.url || entry.observation.url === 'about:blank';
          if (attempt >= (stillLoading ? LOADING_LOOKS : BLANK_LOOKS)) return {handle, observation, ...(entry.kind === 'background-tab' && entry.targetId && {targetId: entry.targetId})};
        } catch (error) {
          if (error.code !== 'internal' || error.detail !== 'observation-navigation' || attempt >= BLANK_LOOKS) throw error;
        }
        signal?.throwIfAborted();
        await waitBlank(entry, attempt, signal);
      }
    } catch (cause) {
      const error = signal?.aborted && cause?.name === 'AbortError' ? signal.reason : cause;
      if (chats.get(chatId)?.surfaces.get(handle) !== entry) throw error;
      try { await (entry.closing ?? close(chatId, handle)); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], `Opening the surface failed and its cleanup failed. Retry browser_close for ${handle}: ${error.message}; ${cleanupError.message}`); }
      throw error;
    }
  }

  /** No address yet, or nothing under the title and address. */
  const blank = seen => !seen.url || seen.url === 'about:blank' || seen.text.split('\n').filter(line => line.trim()).length <= 2;

  /** A step of the chat on one of its surfaces, after the operations already queued on that surface (onSurface). dialog:
   * the step's answer to the surface's page dialogs, the ones waiting from before it too. */
  async function step(chatId, handle, work, {dialog} = {}) {
    const {handle: key, entry} = resolveHeld(chatId, handle);
    return working(chatId, () => onSurface(entry, async () => {
      if (chats.get(chatId)?.surfaces.get(key) !== entry || entry.closing) throw Error(`Surface ${key} closed.`);
      if (entry.adoptingPromise) await entry.adoptingPromise;
      entry.dialogChoice = dialog;
      try {
        await answerHeldOn(chatId, entry);
        return await work(entry, key);
      } catch (error) {
        if (error?.code === 'surface-unknown') {
          forget(chatId, key, entry);
          throw Object.assign(Error(`Surface ${key} is no longer open in the browser (the tab closed or reset). Open a new tab with browser_open.`), {code: 'surface-unknown', cause: error});
        }
        throw error;
      } finally { entry.dialogChoice = undefined; }
    }), entry);
  }
  const observe = (chatId, handle) => step(chatId, handle, async entry => {
    const {viewportScope} = await live();
    return look(chatId, entry, {scope: viewportScope ? 'viewport' : 'page'});
  });
  function playbookScope(chatId, handle) {
    const entry = held(chatId, handle), target = originOf(entry.url);
    return entry.spaceId && target ? {kind: 'browser', space: entry.spaceId, target} : undefined;
  }

  const capture = (chatId, handle, region, signal, options) => step(chatId, handle, entry => picture(chatId, entry, region, signal, options));
  async function picture(chatId, entry, region, signal, {format, quality, scale: shrink, marks, fullPage, overview, edge} = {}) {
    const {capture: can, since: revision12, viewportScope} = await live();
    if (!can) throw Error('This browser does not support an owned tab picture.');
    if (region) {
      const {x, y, width, height} = region;
      if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1) throw Error('Use a region inside the viewport in whole viewport points.');
    }
    let shot, view, applied;
    const read = entry.observation;
    const refreshScope = fullPage ? 'page' : viewportScope ? 'viewport' : 'page';
    for (let attempt = 0, reread = !entry.fresh || !read || (fullPage && entry.raw?.scope !== 'page'); ; attempt++, reread = true) {
      const {observationId} = reread ? await fresh(chatId, entry, {scope: refreshScope}) : entry.observation;
      signal?.throwIfAborted();
      view = entry.raw?.viewport ?? null;
      const whole = revision12 || !view ? {} : {x: 0, y: 0, width: Math.round(view.width), height: Math.round(view.height)};
      // The picture's size at the display's scale, cut to the model's edge for its shape when that is smaller.
      const dpr = view?.deviceScaleFactor > 0 ? view.deviceScaleFactor : 1;
      const document = entry.observation.page?.documentPixels;
      const bounds = overview && document?.width && document?.height && {width: document.width / dpr, height: document.height / dpr};
      const size = region ?? (fullPage ? bounds : view);
      const longest = size ? Math.max(size.width, size.height) * dpr : 0, cap = size && edge?.(size.width, size.height);
      applied = revision12 ? Math.min(shrink ?? 1, cap > 0 && longest > cap ? cap / longest : 1) : undefined;
      const options = revision12 ? {...(format && {format}), ...(quality !== undefined && {quality}), ...(applied < 1 && {scale: applied}), ...(marks && {marks: true}), ...(fullPage && {fullPage: true})} : {};
      const suspendCursor = onCursor && entry.cursorShown && entry.kind === 'background-tab' && entry.targetId;
      if (suspendCursor) await Promise.resolve(onCursor({accountId: entry.owner?.accountId, targetId: entry.targetId, kind: 'suspend'})).catch(() => {});
      try {
        shot = await bridge.call('capture', {chat: chatId, surfaceId: entry.surfaceId, spaceId: entry.spaceId, observationId, ...(region ?? whole), ...options});
        break;
      } catch (error) {
        if (signal?.aborted || error?.code === 'surface-unknown') throw error;
        const transient = error?.code === 'stale-ref' || error?.code === 'surface-busy'
          || (error?.code === 'blocked-policy' && !entry.fresh)
          || (error?.code === 'invalid-params' && !region);
        if (reread && (!transient || attempt >= CAPTURE_RETRIES)) throw error;
        entry.fresh = false;
        if (reread) await delay(CAPTURE_RETRY_MS, undefined, {signal});
      } finally {
        if (suspendCursor) void Promise.resolve(onCursor({accountId: entry.owner?.accountId, targetId: entry.targetId, kind: 'resume'})).catch(() => {});
      }
    }
    signal?.throwIfAborted();
    if (typeof shot?.data !== 'string' || !shot.data) throw Error('The browser returned no picture. Read the surface again.');
    const seen = shot.observation ? keep(entry, shot.observation, 0) : null;
    // The picture is at the display's device scale: each edge is the region's points times it, rounded.
    const viewport = shot.observation?.viewport ?? view, scale = viewport?.deviceScaleFactor > 0 ? viewport.deviceScaleFactor : 1;
    // Another document than the one the model chose the region from: the picture is the page as it is now, and says so.
    const changed = !!read && !!seen && (read.url !== entry.observation.url || (read.document ?? read.page?.document) !== (entry.observation.document ?? entry.observation.page?.document));
    // Each mark's ref as the model reads it (d1:42), with its box in viewport points.
    const marked = Array.isArray(shot.marks) ? shot.marks.map(mark => ({...mark, ref: shortRef(entry, mark.ref)})) : undefined;
    // The view in viewport points, and the part pictured: the region, or all of the view.
    const shown = viewport, sized = shown && Number.isFinite(shown.width) && Number.isFinite(shown.height) ? {width: shown.width, height: shown.height} : {};
    const effectiveScale = scale * (applied ?? 1);
    const bounds = fullPage && Number.isFinite(shot.width) && Number.isFinite(shot.height)
      ? {width: Math.round(shot.width / effectiveScale), height: Math.round(shot.height / effectiveScale)} : sized;
    return {data: shot.data, mime: shot.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png', observationId: seen?.observationId ?? entry.observation?.observationId,
      scale: effectiveScale, viewport: sized, region: region ?? (bounds.width !== undefined ? {x: 0, y: 0, ...bounds} : undefined), changed, ...(marked && {marks: marked})};
  }

  /** The guard's view of one action on the latest observation. A target it can't describe is
   * treated as consequential, so it asks rather than guess (describe is pending in slice 1). */
  function judge(entry, action, options) {
    const ref = action.target?.ref ?? (action.type === 'drag' ? action.from?.ref : undefined);
    const needsTarget = ['click', 'hover', 'type', 'select', 'drag'].includes(action.type) || (action.type === 'scroll' && action.target);
    const target = ref ? entry.observation?.targets.get(ref) ?? entry.observation?.page?.targets.get(ref) : undefined;
    const risk = needsTarget && !target ? {risk: 'consequential', why: 'Aux could not check what this control is'} : classify(action, target ?? {});
    const pageUrl = action.type === 'navigate' ? action.url : entry.observation?.url;
    const origin = originOf(pageUrl);
    const scopedRead = action.type === 'navigate' || action.type === 'scroll';
    const outsideScope = (risk.risk !== 'read' || scopedRead) && !!origin && !entry.origins.has(origin);
    const verdict = outsideScope && scopedRead && risk.risk === 'read'
      ? decide({risk: 'reversible'}, {...options, readOnly: false, pageUrl, scope: entry.origins, named: entry.named})
      : decide(risk, {...options, pageUrl, scope: entry.origins, named: entry.named, text: action.text ?? action.value});
    if (action.type === 'select' && verdict.decision !== 'refuse') {
      const choices = target?.options;
      const {option, ...selection} = action;
      if (option && (option.observationId !== entry.observation.observationId || option.ref !== shortRef(entry, ref))) {
        return {risk, verdict, selectionError: 'These options belong to a different control or observation. Find the option again.'};
      }
      // Custom ARIA combobox (Radix/MUI/AntD/HeadlessUI/React-Select) has no native <select> options array:
      // route to click-combobox -> pick matching portal listbox option.
      if (!choices && !option && target?.role === 'combobox' && typeof action.value === 'string' && action.value.trim()) {
        return {target: target ?? {}, action: {...selection, value: action.value.trim()}, risk, verdict, site: origin ?? undefined, approvedOrigin: outsideScope ? origin : undefined, customCombobox: true};
      }
      const list = choices ?? [];
      const matches = option ? list.filter((_, index) => index === option.index)
        : list.filter(choice => typeof action.value === 'string' && ((choice.value ?? '') === action.value || choice.text === action.value));
      const choice = matches[0];
      // Chromium selects by value. Even a unique label cannot distinguish two
      // options with the same value, and a value/label collision is ambiguous.
      if (matches.length !== 1 || choice.is_disabled ||
          list.some(other => other !== choice && (other.value ?? '') === (choice.value ?? ''))) {
        return {risk, verdict, selectionError: 'Choose an enabled option with a unique exact value or label on this control.'};
      }
      action = {...selection, value: choice.value ?? ''};
    }
    return {target: target ?? {}, action, risk, verdict, site: origin ?? undefined, approvedOrigin: outsideScope ? origin : undefined};
  }

  /** A named control in the surface's latest reading: the controls of that role (in the row, form or dialog given), the
   * ones of that exact name, and whether exactly one is there in the state asked. partName: a name that is part of one
   * control's name and no other's is that control ("Total" for a column now headed "Total ▲"), and the step says which it
   * took. Never for a wait, which would pass on the wrong control. */
  function nameIn(entry, locator, state, partName) {
    const page = entry.observation.page;
    const targets = page ? [...page.targets.values()].filter(target => page.places.has(target.ref)) : [...entry.observation.targets.values()];
    const inScope = targets.filter(target => fold(target.role) === fold(locator.role)
      && (!locator.within || target.scopes?.some(scope => (!locator.within.role || fold(scope.role) === fold(locator.within.role)) && fold(scope.text).includes(fold(locator.within.text)))));
    const want = fold(locator.name);
    const exact = inScope.filter(target => fold(target.name) === want);
    const matches = exact.length || !want ? exact : inScope.filter(target =>
      partName ? fold(target.name).includes(want) : withoutBadges(fold(target.name)) === want);
    const target = matches[0];
    const ready = matches.length === 1 && (state === 'present' || state === 'enabled' && !target.disabled || state === 'checked' && target.checked === true
      || state === 'unchecked' && target.checked === false && ['checkbox', 'switch', 'radio'].includes(target.role));
    return {inScope, matches, target, ready, partName: !exact.length};
  }
  /** A ref with how the browser names its control (revision 12), plus optional enclosing scope (`scopedRefIdentity`): the
   * browser checks it is still that control (in that row/form/dialog when scoped) as the action dispatches, and moves the
   * action to the one matching control that now is, or fails it unsent. Without `scopedRefIdentity`, a scoped match keeps
   * only its exact ref so the browser cannot rebind it outside its row. */
  const described = (place, control, within) => {
    if (within) {
      const nativeWithin = within.native !== false && NATIVE_WITHIN_ROLES.has(within.role)
        && (!control?.scopes?.length || nativeScopesOf(control).some(s => s.role === within.role));
      if (!capabilities?.scopedRefIdentity || !nativeWithin) return place?.ref ? {ref: place.ref} : place;
      const base = capabilities?.refIdentity && place?.ref && control?.browser ? {...place, role: control.browser.role, name: control.browser.name} : place;
      return base?.ref ? {...base, scopeRole: within.role, scopeText: within.text} : base;
    }
    return capabilities?.refIdentity && place?.ref && control?.browser ? {...place, role: control.browser.role, name: control.browser.name} : place;
  };
  /** An action with each of its refs described as the control `reading` shows there. */
  function bindRef(reading, place) {
    const control = controlAt(reading, place.ref);
    if (!control) return place;
    const path = recordPath(reading, control);
    const duplicate = [...controlsOf(reading).values()].some(other => other.ref !== control.ref &&
      documentOf(other.ref) === documentOf(control.ref) && sameName(other, control) && sameRecord(path, other));
    if (capabilities.recordIdentity) return {...described(place, control), ...(path.length && {recordPath: path}), ...(duplicate && {exactRef: true})};
    if (duplicate) return {ref: place.ref};
    const nativeScopes = nativeScopesOf(control);
    const scope = nativeScopes.findLast(s => s.role === 'row' && s.text) ?? nativeScopes.findLast(s => s.text);
    return described(place, control, scope);
  }
  const describedIn = (reading, action) => Object.fromEntries(Object.entries(action).map(([key, value]) =>
    [key, ['target', 'from', 'to'].includes(key) && value?.ref ? bindRef(reading, value) : value]));
  const describeControl = target => screen([target.role, target.name, target.scopes?.at(-1)?.text, target.ref].filter(Boolean).join(' · ')).text.slice(0, DESCRIBED_CHARS);
  const docOf = obs => obs?.document ?? obs?.page?.document;
  /** Top-N nearest live candidate controls by role + fuzzy token/substring similarity, for self-healing error messages. */
  function nearestCandidates(entry, wanted, limit = 3) {
    const obs = entry.observation;
    if (!obs || !wanted) return [];
    const wantRole = fold(wanted.role), wantName = fold(wanted.name);
    const tokens = wantName ? wantName.split(/\s+/).filter(t => t.length >= 2) : [];
    const pool = [...controlsOf(obs).values()].filter(c => !c.disabled && c.ref);
    const scored = [];
    for (const candidate of pool) {
      const cRole = fold(candidate.role), cName = fold(candidate.name);
      let score = 0;
      if (wantRole && cRole === wantRole) score += 3;
      if (wantName && cName) {
        if (cName === wantName) score += 10;
        else if (cName.includes(wantName) || wantName.includes(cName)) score += 6;
        else if (tokens.length) {
          let hits = 0;
          for (const token of tokens) if (cName.includes(token)) hits++;
          score += (hits / tokens.length) * 5;
        }
      }
      if (score > 0) scored.push({score, candidate});
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(({candidate}) =>
      `${candidate.role}${candidate.name ? ` ${JSON.stringify(candidate.name)}` : ''} [${shortRef(entry, candidate.ref)}]`);
  }
  /** Formats structured covering-element info from Chromium `error.covering` (or local dialog fallback). */
  function coveringDiagnostic(entry, error) {
    const cov = error?.covering ?? error?.obscuring;
    if (cov && typeof cov === 'object' && (cov.ref || cov.role || cov.name || cov.tag)) {
      const ref = cov.ref ? shortRef(entry, cov.ref) : undefined;
      const known = cov.ref ? controlAt(entry.observation, cov.ref) : undefined;
      const role = cov.role || known?.role || cov.tag || 'element';
      const name = cov.name || known?.name || '';
      const label = `${role}${name ? ` ${JSON.stringify(name)}` : ''}${ref ? ` [${ref}]` : ''}`;
      const seen = screen(`covering: ${label}`);
      return {
        detail: `Covered by ${role}${name ? ` ${JSON.stringify(name)}` : ''}${ref ? ` [${ref}]` : ''}. Close or scroll past it, then retry.`,
        match: untrusted(seen.text, seen.flags),
      };
    }
    // Local fallback: mention any visible dialog/dismiss button in view so the agent can clear it immediately.
    const dialogs = [...(entry.observation?.targets.values() ?? [])].filter(t => t.scopes?.some(s => s.role === 'dialog') && !t.disabled);
    if (dialogs.length) {
      const previewList = dialogs.slice(0, 3).map(t => `${t.role}${t.name ? ` ${JSON.stringify(t.name)}` : ''} [${shortRef(entry, t.ref)}]`).join(', ');
      const seen = screen(`visible dialog controls: ${previewList}`);
      return {detail: PLAIN_FAILURE.covered, match: untrusted(seen.text, seen.flags)};
    }
    return null;
  }
  /** Fenced actual-vs-expected diagnostic snippet for expectation-unmet (never stored inside expectationTrace). */
  function expectationMismatch(expect, nowObs, beforeObs) {
    if (!expect || !nowObs) return null;
    const parts = [];
    if (expect.urlIncludes !== undefined) parts.push(`expected urlIncludes ${JSON.stringify(expect.urlIncludes)}; actual url: ${nowObs.url}`);
    if (expect.urlChanged !== undefined) parts.push(`expected urlChanged=${expect.urlChanged}; before: ${beforeObs?.url ?? ''} -> actual: ${nowObs.url}`);
    if (expect.titleIncludes !== undefined) parts.push(`expected titleIncludes ${JSON.stringify(expect.titleIncludes)}; actual title: ${JSON.stringify(nowObs.title ?? '')}`);
    if (expect.textIncludes !== undefined) parts.push(`expected textIncludes ${JSON.stringify(expect.textIncludes)}; visible snippet: ${nowObs.text.slice(0, 240)}`);
    if (expect.textGone !== undefined) parts.push(`expected textGone ${JSON.stringify(expect.textGone)}; text is still present on the page`);
    if (!parts.length) return null;
    const seen = screen(parts.join('\n').slice(0, 1000));
    return untrusted(seen.text, seen.flags);
  }

  /** Resolve an exact semantic target on the redacted page, polling until it is in the state asked or the time is out.
   * observed: a reading already taken for this step (the last batch's closing one); current: the stored reading is the page
   * as it is (nothing changed it since), so the first look needs no read. Either way, a control not yet there or not yet
   * ready reads the page again. Multiple matching controls always require another choice. */
  async function resolveControl(chatId, entry, locator, state, timeout, signal, {partName = false, observed, current = false} = {}) {
    const started = performance.now(), deadline = started + Math.max(0, timeout);
    const origin = originOf(entry.observation.url), document = docOf(entry.observation);
    let held = (observed !== undefined && observed !== null || current) && entry.raw?.scope !== 'viewport';
    for (;;) {
      signal?.throwIfAborted();
      if (!held) observed = await fresh(chatId, entry, {scope: 'page'});
      signal?.throwIfAborted();
      if (originOf(entry.observation.url) !== origin || docOf(entry.observation) !== document) return {error: 'The document changed while resolving the control. Read the new page before continuing.'};
      const {inScope, matches, target, ready, partName: partly} = nameIn(entry, locator, state, partName);
      // A later control can appear just after the reading this step started from.
      if (held && !ready) { held = false; continue; }
      if (state === 'gone' && !matches.length) return {observed};
      if (state !== 'gone' && matches.length > 1) return {error: 'Several controls match. Choose a more specific row, form or dialog.', match: untrusted(matches.slice(0, SEVERAL_LISTED).map(describeControl).join('\n'))};
      // Whether a control is on is in the page content only for a real checkbox or radio; waiting on another would only run out the time.
      if (target && (state === 'checked' || state === 'unchecked') && target.checked === undefined) return {error: "The page doesn't say whether this control is on. Read what its line says.", match: untrusted(describeControl(target))};
      if (ready) {
        // Without native scopedRefIdentity, role/name remap has no ancestor predicate so a scoped match uses its exact ref.
        const place = locator.within ? described({ref: target.ref}, target, locator.within) : described({ref: target.ref}, target);
        return {target: place, match: untrusted(describeControl(target) + ' · ' + state), observed, partName: partly};
      }
      // What there is of that role says what to ask for next, where "no match" alone only invites a guess.
      if (performance.now() >= deadline) {
        const nearest = !target && !inScope.length ? nearestCandidates(entry, locator, 3) : [];
        return {error: target ? `The control is not ${state} after ${timeout} ms.` : `No ${fold(locator.role)} of that name is on the page${inScope.length ? '; these are' : nearest.length ? '; nearest controls' : ''}.`,
          ...(target ? {match: untrusted(describeControl(target))} : inScope.length ? {match: untrusted(inScope.slice(0, ROLE_LISTED).map(describeControl).join('\n'))}
            : nearest.length && {match: untrusted(screen(nearest.join('\n')).text)})};
      }
      const poll = Math.min(250, Math.max(60, (performance.now() - started) / 4));
      await delay(Math.min(poll, deadline - performance.now()), undefined, {signal});
    }
  }

  function movedRefs(read, entry, actions, from = 0) {
    const moved = new Map(), now = entry.observation;
    if (!read || read === now || docOf(read) !== docOf(now)) return moved;
    const refs = actions.flatMap((action, index) => index < from ? [] : ['target', 'from', 'to'].map(key => ({index, key, was: controlAt(read, action[key]?.ref)}))).filter(each => each.was);
    if (!refs.length) return moved;
    const controls = seen => (seen.page ? [...seen.page.targets.values()].filter(target => seen.page.places.has(target.ref)) : [...seen.targets.values()]);
    const asRead = controls(read), onPage = controls(now);
    const describe = target => [target.role, target.name].filter(Boolean).join(' · ');
    for (const {index, key, was} of refs) {
      const path = recordPath(read, was);
      const hasExtraScopes = (was.scopes ?? []).some(s => s.native === false);
      const sameControl = candidate => documentOf(candidate.ref) === documentOf(was.ref) && sameName(was, candidate)
        && sameRecord(path, candidate) && (!hasExtraScopes || sameAllScopes(was, candidate));
      const there = controlAt(now, was.ref);
      if (there && sameControl(there)) continue;
      const matches = onPage.filter(sameControl);
      if (matches.length === 1 && asRead.filter(sameControl).length === 1) { actions[index] = {...actions[index], [key]: bindRef(now, {ref: matches[0].ref})}; continue; }
      const nearest = nearestCandidates(entry, was, 3);
      const hints = nearest.length ? `\nnearest: ${nearest.join(', ')}` : '';
      const seen = screen(`read as: ${describe(was)}\nnow: ${there ? describe(there) : 'gone'}${matches.length > 1 ? `\n${matches.length} controls on the page read as it did` : ''}${hints}`.slice(0, 2000));
      if (!moved.has(index)) moved.set(index, untrusted(seen.text, seen.flags));
    }
    return moved;
  }

  // A preflight may allocate a new observation even on a static
  // page. Only carry handles from this act's original observation
  // through the identical document, record, control and choice.
  function carryOptions(start, entry, given, actions, moved) {
    const live = entry.observation;
    if (live === start || docOf(live) !== docOf(start)) return;
    for (const [index, action] of actions.entries()) {
      const {option} = action;
      if (action.type !== 'select' || !option || option.observationId !== start.observationId || moved.has(index)) continue;
      const ref = fullRef(entry, option.ref);
      const before = controlAt(start, ref), after = controlAt(live, action.target?.ref);
      if (!before || !after || ref !== fullRef(entry, given[index].target?.ref) ||
          documentOf(ref) !== documentOf(after.ref) || !sameName(before, after) || !sameRecord(recordPath(start, before), after)) continue;
      const choice = before.options?.[option.index], current = after.options?.[option.index];
      if (choice && current && choice.value === current.value && choice.text === current.text && !choice.is_disabled && !current.is_disabled)
        actions[index] = {...action, option: {...option, observationId: live.observationId, ref: shortRef(entry, after.ref)}};
    }
  }

  /** Runs actions in order and stops at the first one that is refused, declined, unsupported,
   * fails or misses its expectation. confirm({preview, reason, risk, site}) asks the user; true goes on. granted(risk,
   * origin): the person said "Do not ask again on …" for that kind of step on that site in the chat (guard.mjs decide).
   * dialog: how to answer a page dialog that opens during the act, or waits from before it ({accept, text}).
   *
   * The actions go to the browser in as few batches as the page allows (B1): everything the guard allows without a card,
   * up to an action whose control isn't on the page yet, a field's text to add to, a wait for a control, or an expect the
   * browser can't check itself (revision 12 checks all but textGone). With a browser that checks each ref's role and name
   * as a batch starts (revision 12 `refIdentity`), controls named by role and name later in the batch are found in the
   * same reading and go with it, each ref described for that check. A scoped control is resolved after the preceding
   * actions and goes by its exact ref, since a different row can have the same control. A revision 11 browser has each
   * control found in the reading the batch before it closed with. A wait for an unscoped control is native from revision 12. */
  const act = (chatId, handle, given, options = {}) => step(chatId, handle, async (entry, key) => {
    const {before, expectedOrigin, signal} = options;
    signal?.throwIfAborted();
    if (expectedOrigin) {
      const current = await fresh(chatId, entry);
      if (current.origin !== expectedOrigin && originOf(current.url) !== expectedOrigin)
        throw Error('The tab navigated to a different site. Read where it is before replaying the playbook.');
    }
    const notices = [];
    if (before && (before.signIn || before.clipboard || before.viewport)) {
      if (options.readOnly) return {steps: [], beforeError: 'This chat is read-only, so it can look at pages but not act on them.'};
      if (before.signIn) {
        const answered = await answerSignIn(chatId, entry, before.signIn, options);
        if (answered.failed) return {steps: [], beforeError: answered.text, declined: answered.declined};
        notices.push(answered.text);
      }
      if (before.clipboard) {
        signal?.throwIfAborted();
        await tabClipboard(chatId, entry, before.clipboard);
        notices.push("Set this tab's clipboard.");
      }
      if (before.viewport) {
        signal?.throwIfAborted();
        try {
          await resizeViewport(chatId, entry, before.viewport);
          notices.push(`Resized the page's viewport to ${before.viewport.width}×${before.viewport.height}.`);
        } catch (error) {
          // The tab is in front in the person's window: its viewport is the window's, and the actions go on at that size.
          if (error.code !== 'unsupported') throw error;
          if (!given.length) return {steps: [], beforeError: SHOWN_VIEWPORT};
          notices.push(`${SHOWN_VIEWPORT} The actions ran at that size.`);
        }
      }
    }
    const done = await actOn(chatId, key, entry, given, options);
    done.notices = [...notices, ...done.notices ?? []];
    return done;
  }, {dialog: options.dialog});
  async function actOn(chatId, handle, entry, given, {signal, confirm, readOnly = false, unattended = false, trusted = false, asksFirst = false, supplied, granted} = {}) {
    const judging = {readOnly, unattended, trusted, asksFirst, ...supplied && {supplied}, ...granted && {granted}};
    const state = chat(chatId), steps = [], timing = [];
    const {actions: supported, approvedOrigin: canApproveOrigin, setScope: canWiden, refIdentity, scopedRefIdentity, scopedPresence, expect: nativeExpect, since: answersSince, uncapped, fastSettle, waits} = await live();
    given = given.map(action => presenceWait(action, waits, scopedPresence));
    const actions = given.map(action => describedIn(entry.observation, withFullRefs(entry, action)));
    const record = (index, status, extra = {}) => {
      const defaultEvidence = extra.evidenceStatus !== undefined ? {}
        : status === 'ok' ? {evidenceStatus: 'verified', evidenceSource: 'apc', capturedAt: Date.now()}
        : extra.dispatched === true || (extra.dispatched === undefined && extra.error?.code === 'timeout')
          ? {evidenceStatus: 'dispatched-unverified', evidenceSource: 'none', capturedAt: Date.now(), uncertainty: extra.error?.detail ?? extra.error?.code ?? 'action outcome could not be verified'}
          : {evidenceStatus: 'not-dispatched', evidenceSource: 'none'};
      const step = {index, type: actions[index].type, status, ...defaultEvidence, ...extra};
      steps.push(step);
      audit({chat: chatId, handle, action: actions[index], ...step});
      return step;
    };
    const onAbort = () => bridge.call('stop', {chat: chatId, surfaceId: entry.surfaceId}).catch(() => {});
    signal?.addEventListener('abort', onAbort, {once: true});
    // The actor asks before acting on a sensitive origin (localhost); only this act's confirm answers.
    // A no to that question comes back from the bridge as blocked-origin; it is reported as the user's no.
    let refusedLocal = null;
    const answered = record => { if (record.confirmation === 'decided' && !record.granted) refusedLocal = record; audit(record); };
    // A site the person allowed in this chat (its scope, or the yes just given in this act) answers the browser's own question.
    let allowedNow = null;
    const stopAnswering = entry.confirmations === 'ask' ? guardConfirmations({bridge, chatId, surfaceId: entry.surfaceId, confirm, audit: answered, unattended, readOnly, trusted, asksFirst,
      approved: origin => entry.localYes.has(origin) || origin === allowedNow}) : null;
    let last = null, pendingSubmit = false;
    const start = entry.observation, delivered = entry.delivered, revealed = new Set();
    /** The actions whose named control was found by part of its name, with what was taken, for their step. */
    const taken = new Map();
    /** The actions whose named control was found in the reading a batch before them went from, and the actions the
     * browser's stale answer had this act read the page again for (once each). */
    const early = new Set(), rechecked = new Set();
    /** How many times each action found its control covered and waited for the page to finish moving. */
    const covered = new Map();
    const scrolledCovered = new Set();
    /** A small scroll away from a top sticky header or bottom fixed bar when a covered click sits near the viewport edge. */
    function stickyEscape(index) {
      const action = actions[index];
      if (scrolledCovered.has(index) || !supported.has('scroll') || action?.type !== 'click') return null;
      const ref = action.target?.ref, page = entry.observation?.page;
      const row = ref ? page?.places?.get(ref) : undefined;
      const scale = page?.scale || 1, viewHeight = (page?.viewHeight ?? 0) / scale;
      if (!row || viewHeight <= 0) return null;
      const top = row.top / scale, height = row.height / scale, edge = Math.min(160, viewHeight * 0.22);
      const direction = top < edge ? 'up' : top + height > viewHeight - edge ? 'down' : null;
      if (!direction) return null;
      const scroll = {type: 'scroll', direction, distance: Math.round(Math.min(260, Math.max(120, viewHeight * 0.25)))};
      if (judge(entry, scroll, judging).verdict.decision !== 'allow') return null;
      scrolledCovered.add(index);
      return scroll;
    }
    /** The control an action is on, when the whole page shows it and the view doesn't. */
    const outOfView = action => {
      const ref = action.target?.ref ?? action.from?.ref, seen = entry.observation;
      return ref && !seen?.targets.has(ref) ? seen?.page?.places.get(ref) : undefined;
    };
    /** The scrolls that bring an action's control into view. The browser's actor scrolls a control into view itself
     * before it acts on it, so none is sent ahead: these are for an action the bridge refused as `offscreen`, once. []
     * when the control can't be placed or a scroll isn't allowed here. */
    function wayTo(index) {
      const row = revealed.has(index) || !supported.has('scroll') ? undefined : outOfView(actions[index]);
      if (!row) return [];
      revealed.add(index);
      const page = entry.observation.page, offset = (row.top + row.height / 2 - page.viewHeight / 2) / page.scale, direction = offset > 0 ? 'down' : 'up', scrolls = [];
      const most = capabilities?.uncapped ? SCROLL_MAX : SCROLL_MAX_11;
      for (let left = Math.round(Math.abs(offset)); left > 0; left -= most) scrolls.push({type: 'scroll', direction, distance: Math.min(most, left)});
      return scrolls.length && judge(entry, scrolls[0], judging).verdict.decision === 'allow' ? scrolls : [];
    }
    // With the browser checking each ref's role and name (revision 12 `refIdentity`), the page isn't read before an act: every
    // ref is described, so the browser checks it against the page as it is, from any reading. A ref it can't check (a scroll
    // area) goes on the stored reading only when nothing happened on the surface since it was taken (B1). A field's text to
    // add to is read from the page as it is now. A revision 11 browser can't tell a reused node from the control read, so
    // the page is read first (movedRefs).
    const describedAll = actions.every(action => ['target', 'from', 'to'].every(key => !action[key]?.ref || action[key].role !== undefined));
    const legacyInsert = action => addsText(action) && !capabilities.nativeInsertion;
    const refreshRefs = action => ['target', 'from', 'to'].some(key => {
      const place = action[key];
      return place?.ref && !capabilities.recordIdentity && (refIdentity && !place.role || !!controlAt(start, place.ref)?.scopes?.length);
    });
    const current = refIdentity && !!start && !actions.some(legacyInsert) && !actions.some(refreshRefs) && (entry.fresh === true || describedAll);
    try {
      let moved = new Map();
      const hasRefs = actions.some(action => ['target', 'from', 'to'].some(key => controlAt(start, action[key]?.ref)));
      if (!signal?.aborted && !current && hasRefs) {
        // A surface that can't be read now (paused, gone) can't be acted on either, and the act's own call reports why.
        let readable = true;
        try { await fresh(chatId, entry); } catch { readable = false; }
        if (readable) {
          moved = movedRefs(start, entry, actions);
          carryOptions(start, entry, given, actions, moved);
        } else if (actions.some(legacyInsert) || actions.some(refreshRefs)) {
          record(0, 'failed', {dispatched: false, error: {code: 'stale-ref', detail: 'The live field or record could not be read.'}, recovery: 'reobserve'});
          return {handle, steps, timing, observation: null, notices: drain(entry)};
        }
      }
      for (let i = 0; i < actions.length;) {
        if (signal?.aborted) { record(i, 'cancelled'); break; }
        if (!supported.has(actions[i].type)) { record(i, 'failed', {error: {code: 'unsupported', detail: `${actions[i].type} isn't available in this build`}, dispatched: false}); break; }
        if (moved.has(i)) { record(i, 'failed', {error: {code: 'target-moved', detail: 'This ref is no longer the control you read. Choose it again from the page as it is now.'}, match: moved.get(i), recovery: RECOVERY['target-moved'], dispatched: false}); break; }
        const requested = given[i], condition = requested.waitFor;
        if (i && refreshRefs(actions[i])) {
          const why = movedRefs(start, entry, actions, i).get(i);
          if (why) {
            record(i, 'failed', {error: {code: 'target-moved', detail: 'The record changed before dispatch.'}, match: why, dispatched: false, recovery: 'reobserve'});
            break;
          }
        }
        const locator = requested.target?.role && requested.type !== 'wait' && !early.has(i) ? requested.target : undefined;
        const scoped = !!locator?.within, scopedFresh = scoped && !scopedRefIdentity;
        if (condition && requested.type !== 'wait') { record(i, 'failed', {error: {code: 'invalid-params', detail: 'waitFor belongs to a wait action.'}, dispatched: false}); break; }
        if (condition || locator) {
          const beforeWait = entry.observation;
          const result = await resolveControl(chatId, entry, condition?.target ?? locator, condition?.state ?? 'present', condition ? requested.ms ?? READY_MS : 0, signal,
            {partName: !condition, observed: scopedFresh ? undefined : last, current: !condition && !scopedFresh && !last && (current || entry.observation !== start)});
          if (result.error) { record(i, 'failed', {error: {code: 'expectation-unmet', detail: result.error}, match: result.match, dispatched: false}); break; }
          last = result.observed ?? last;
          if (condition) {
            const missed = Object.entries(requested.expect ?? {}).find(([kind, value]) =>
              EXPECTATIONS[kind] && !EXPECTATIONS[kind](entry.observation, value, beforeWait));
            if (missed) { record(i, 'failed', {error: {code: 'expectation-unmet', detail: JSON.stringify(Object.fromEntries([missed]))}, dispatched: false}); break; }
            record(i, 'ok', {match: result.match, dispatched: false});
            i++;
            continue;
          }
          actions[i] = {...actions[i], target: result.target};
          if (result.partName) taken.set(i, result.match);
        }
        if (legacyInsert(requested)) {
          if (i && !last) {
            record(i, 'failed', {error: {code: 'stale-ref', detail: 'The current field value was unavailable.'}, dispatched: false, recovery: 'reobserve'});
            break;
          }
          // The page was read just before this action (the ref check, or the batch before it), so the field's text is current.
          const field = controlAt(entry.observation, actions[i].target?.ref);
          if (typeof field?.value !== 'string') { record(i, 'failed', {error: {code: 'invalid-action', detail: "Aux can't read this field's text, so it can't add to it. Send the whole text the field should hold, with mode replace."}, dispatched: false}); break; }
          actions[i] = {...actions[i], mode: 'replace', text: requested.mode === 'append' ? `${field.value}${requested.text ?? ''}` : `${requested.text ?? ''}${field.value}`};
        }
        // A run: consecutive actions the guard allows outright, ending where the page must be read before the next can go.
        const run = [], widening = new Set();
        for (let j = i; j < actions.length && supported.has(actions[j].type); j++) {
          let action = actions[j], found = null;
          if (j > i) {
            if (given[j].waitFor || (given[j].target?.within && !scopedRefIdentity) || legacyInsert(actions[j]) ||
                refreshRefs(actions[j]) || checksLocally(actions[j], capabilities) || moved.has(j)) break;
            // A control named by role and name later in the batch is found in the same reading; one the reading doesn't
            // hold yet (an earlier action brings it) ends the run here, and is looked for once that has gone.
            if (given[j].target?.role && given[j].type !== 'wait' && !early.has(j)) {
              // Only when the browser checks the ref's role and name as it acts (v2 `refIdentity`): an earlier action may redraw
              // the page, and a v1 browser would act on whatever the found node became. And only against a reading that is
              // the page as it is: one this act took, or a current stored one.
              if (!refIdentity || (!current && entry.observation === start)) break;
              found = nameIn(entry, given[j].target, 'present', true);
              if (!found.ready) break;
              action = {...action, target: described({ref: found.target.ref}, found.target, given[j].target.within)};
            }
          }
          const judged = judge(entry, action, judging);
          if (judged.verdict.decision !== 'allow' || judged.selectionError) break;
          // Custom ARIA combobox select runs a 2-step click-open + pick-option flow outside normal batches.
          if (judged.customCombobox && j > i) break;
          // Allowed on another site (Full access): the surface's scope takes that site first. Without setOriginScope
          // it goes alone, through the approved-origin path below.
          if (judged.approvedOrigin) {
            if (!canWiden || entry.origins.size + widening.size >= originsMax()) break;
            widening.add(judged.approvedOrigin);
          }
          if (found) {
            actions[j] = action;
            early.add(j);
            if (found.partName) taken.set(j, untrusted(`${describeControl(found.target)} · present`));
          }
          run.push({index: j, action: judged.action, risk: judged.risk.risk, ...(judged.customCombobox && {customCombobox: true})});
          // Without native scopedRefIdentity, a scoped action goes alone. An expect the browser doesn't check ends the run for a closing observation.
          if (judged.customCombobox || scopedFresh || refreshRefs(actions[j]) || checksLocally(actions[j], capabilities)) break;
        }
        let approvedOrigin;
        if (!run.length) {
          const {target, action, risk, verdict, selectionError, site, approvedOrigin: outsideOrigin, customCombobox} = judge(entry, actions[i], judging);
          if (verdict.decision === 'refuse') { record(i, 'refused', {risk: risk.risk, reason: verdict.reason}); break; }
          if (selectionError) { record(i, 'failed', {risk: risk.risk, dispatched: false, error: {code: 'invalid-action', detail: selectionError}}); break; }
          if (outsideOrigin && !canApproveOrigin) {
            record(i, 'failed', {risk: risk.risk, dispatched: false, error: {code: 'blocked-origin', detail: 'Open this site in its own browser surface to continue.'}, recovery: RECOVERY['blocked-origin']});
            break;
          }
          const shown = preview(actions[i], target, entry.observation?.url);
          // Only what the guard says needs a yes asks (decide); an allowed step here goes alone, by the approved-origin path.
          if (verdict.decision === 'confirm' && (!confirm || !(await confirm({preview: shown, reason: verdict.reason, risk: risk.risk, site, ...(outsideOrigin && {outsideScope: true, origin: outsideOrigin})})))) { record(i, 'declined', {risk: risk.risk, preview: shown}); break; }
          if (signal?.aborted) { record(i, 'cancelled'); break; }
          approvedOrigin = outsideOrigin;
          if (verdict.decision === 'confirm' && outsideOrigin) allowedNow = outsideOrigin;
          run.push({index: i, action, risk: risk.risk, confirmed: verdict.decision === 'confirm', ...(customCombobox && {customCombobox: true})});
        }
        // The user opened the tab a moment ago: it is handed back before anything is sent (D-4).
        if (entry.resuming) await entry.resuming;
        const before = entry.observation, resumesBefore = entry.resumes ?? 0, wired = {expects: nativeExpect && !checksLocally(run[0].action, capabilities), uncapped};
        const batchStart = performance.now();
        // Explain missed postconditions without storing a URL or page text
        // in the diagnostic. A changed destination alone cannot prove a redirect.
        const traceExpectation = (index, action, hasLast) => ({
          conditions: Object.keys(EXPECTATIONS).filter(key => Object.hasOwn(actions[index].expect ?? {}, key)),
          batchElapsedMs: Math.round(performance.now() - batchStart),
          navigation: !hasLast ? 'unobserved' : entry.observation.url === before.url ? 'unchanged'
            : action.type !== 'navigate' ? 'changed'
            : entry.observation.url === action.url ? 'requested' : 'different-destination',
        });
        /** Checks expectations the browser didn't verify natively (e.g. textGone or legacy actor), polling up to expect.ms. */
        const verifyLocalExpect = async (index, currentLast) => {
          const expect = actions[index].expect;
          const own = checksLocally(actions[index], capabilities) ? Object.entries(expect).filter(([kind]) => EXPECTATIONS[kind]) : [];
          if (!own.length) return {missed: null, last: currentLast};
          const check = obs => obs ? own.find(([kind, value]) => !EXPECTATIONS[kind](entry.observation, value, before)) : ['observation', 'none'];
          const deadline = performance.now() + (expect?.ms ?? (currentLast ? EXPECT_SETTLE_MS : 0));
          let seenLast = currentLast, missed = check(seenLast);
          while (missed && !signal?.aborted && performance.now() < deadline) {
            await delay(Math.min(80, deadline - performance.now()), undefined, {signal}).catch(() => {});
            if (signal?.aborted) break;
            seenLast = await fresh(chatId, entry).catch(() => null);
            missed = check(seenLast);
          }
          return {missed, last: seenLast};
        };
        // Custom ARIA combobox (Radix/MUI/AntD/HeadlessUI/React-Select): click combobox to open portal listbox, then click matching option.
        if (run.length === 1 && run[0].customCombobox) {
          const {index, action, risk, confirmed} = run[0];
          const base = {risk, confirmed, dispatched: false};
          try {
            if (widening.size && !(await widen(chatId, entry, widening))) throw Object.assign(Error('The browser could not take another site for this tab.'), {code: 'blocked-origin'});
            const openReply = await bridge.call('act', {chat: chatId, surfaceId: entry.surfaceId, observationId: before.observationId, stopOnFailure: true,
              actions: wire({type: 'click', target: action.target}, `cb-open-${index}`, {expects: false, uncapped}),
              ...(approvedOrigin && {approvedOrigin}), ...(fastSettle && {settleQuietMs: 16})});
            const openRes = resultOf(openReply, `cb-open-${index}`, 0);
            last = openReply.observation ? keep(entry, openReply.observation, openReply.timing?.observeMs ?? null) : null;
            if (openRes?.status !== 'ok' || !last) {
              const code = RECOVERY[openRes?.error?.code] ? openRes.error.code : 'internal';
              record(index, 'failed', {...base, dispatched: !!openRes?.dispatched, error: {code, detail: openRes?.error?.detail ?? plainFailure(code, action, !!openRes?.dispatched) ?? code}, recovery: RECOVERY[code]});
              break;
            }
            const want = fold(action.value);
            const optionRoles = new Set(['option', 'menuitem', 'menuitemradio', 'listitem']);
            const allOptions = [...controlsOf(entry.observation).values()].filter(c => !c.disabled && optionRoles.has(fold(c.role)));
            const primary = allOptions.filter(c => fold(c.role) === 'option');
            const pool = primary.length ? primary : allOptions;
            const exact = pool.filter(c => fold(c.name) === want);
            const matches = exact.length ? exact : pool.filter(c => fold(c.name).includes(want));
            if (matches.length !== 1) {
              const listed = pool.slice(0, SEVERAL_LISTED).map(c => `${c.role} ${JSON.stringify(c.name)} [${shortRef(entry, c.ref)}]`).join('\n');
              record(index, 'failed', {...base, dispatched: true, error: {code: 'invalid-action', detail: matches.length > 1 ? `Several combobox options match ${JSON.stringify(action.value)}.` : `No enabled combobox option matches ${JSON.stringify(action.value)}.`},
                ...(listed && {match: untrusted(screen(listed).text)}), recovery: 'reobserve'});
              break;
            }
            const pick = matches[0];
            const pickReply = await bridge.call('act', {chat: chatId, surfaceId: entry.surfaceId, observationId: entry.observation.observationId, stopOnFailure: true,
              actions: wire({type: 'click', target: bindRef(entry.observation, {ref: pick.ref}), ...(action.expect && {expect: action.expect})}, `cb-pick-${index}`, wired),
              ...(answersSince && entry.raw?.scope === 'page' && {since: true}), ...(fastSettle && {settleQuietMs: 16})});
            const pickRes = resultOf(pickReply, `cb-pick-${index}`, 0);
            last = pickReply.observation ? keep(entry, pickReply.observation, pickReply.timing?.observeMs ?? null) : last;
            timing.push({...openReply.timing, actions: 1}, {...pickReply.timing, actions: 1});
            if (pickRes?.status !== 'ok') {
              const code = RECOVERY[pickRes?.error?.code] ? pickRes.error.code : 'internal';
              const expectInfo = code === 'expectation-unmet' && last ? expectationMismatch(actions[index].expect, entry.observation, before) : null;
              record(index, 'failed', {...base, dispatched: true,
                error: {code, detail: pickRes?.error?.detail ?? (code === 'expectation-unmet' && actions[index].expect ? JSON.stringify(actions[index].expect) : plainFailure(code, action, true) ?? code)},
                ...(code === 'expectation-unmet' && {expectationTrace: traceExpectation(index, action, !!last)}),
                ...(expectInfo && {match: expectInfo}), recovery: RECOVERY[code]});
              break;
            }
            const checked = await verifyLocalExpect(index, last);
            last = checked.last;
            if (checked.missed) {
              const expectInfo = last ? expectationMismatch(actions[index].expect, entry.observation, before) : null;
              record(index, 'failed', {...base, dispatched: true, ms: (openRes.ms ?? 0) + (pickRes.ms ?? 0),
                expectationTrace: traceExpectation(index, action, !!last), evidenceStatus: 'contradicted', evidenceSource: last ? 'apc' : 'none',
                error: {code: 'expectation-unmet', detail: JSON.stringify(Object.fromEntries([checked.missed]))},
                ...(expectInfo && {match: expectInfo}), recovery: 'reobserve'});
              break;
            }
            record(index, 'ok', {...base, dispatched: true, ms: (openRes.ms ?? 0) + (pickRes.ms ?? 0), evidenceStatus: 'verified', evidenceSource: 'apc', capturedAt: Date.now(), after: {value: pick.name}});
            i++;
            continue;
          } catch (error) {
            const code = RECOVERY[error.code] ? error.code : 'internal';
            record(index, 'failed', {...base, error: {code, detail: error.message}, recovery: RECOVERY[code]});
            if (error.code === 'surface-unknown') forget(chatId, handle, entry);
            break;
          }
        }
        let reply, retried = false;
        const localOnly = run.every(({action}) => ['hover', 'scroll', 'select'].includes(action.type) || (action.type === 'type' && !action.submit));
        const navExpect = run.some(({action}) => action.expect && ('urlChanged' in action.expect || 'urlIncludes' in action.expect || 'titleIncludes' in action.expect));
        const settleParam = fastSettle && localOnly && !navExpect ? {settleQuietMs: 16} : {};
        try {
          if (widening.size && !(await widen(chatId, entry, widening))) throw Object.assign(Error('The browser could not take another site for this tab.'), {code: 'blocked-origin'});
          if (onCursor && entry.kind === 'background-tab' && entry.targetId) {
            for (const {action} of run) {
              if (action.type === 'wait') continue;
              const ref = action.target?.ref ?? (action.type === 'drag' ? action.to?.ref ?? action.from?.ref : undefined);
              const resolved = ref ? controlAt(before, ref) : undefined;
              entry.cursorShown = true;
              try { void Promise.resolve(onCursor({accountId: entry.owner?.accountId, sessionId: entry.owner?.sessionId, targetId: entry.targetId, action, point: resolved?.point ?? null})).catch(() => {}); } catch {}
            }
          }
          for (;;) {
            // `since` (revision 12): a closing observation that reads as the one acted from comes back `unchanged`.
            // Only request `since` when our cached observation is already full `page` scope (matching act's closing scope).
            reply = await bridge.call('act', {chat: chatId, surfaceId: entry.surfaceId, observationId: before.observationId, stopOnFailure: true,
              actions: run.flatMap(({index, action}) => wire(action, `a${index}`, wired)), ...(approvedOrigin && {approvedOrigin}),
              ...(answersSince && entry.raw?.scope === 'page' && {since: true}), ...settleParam});
            const busy = reply.results.every(r => r.error?.code === 'surface-busy' && !r.dispatched);
            if (!busy || retried) break;
            retried = true;
          }
          // The run's first action was refused as out of view and never sent: the page is scrolled to its
          // control, and the run goes again from there. Nothing that was dispatched is sent again.
          const first = resultOf(reply, `a${run[0].index}`, 0);
          if (!approvedOrigin && first?.error?.code === 'offscreen' && !first.dispatched && reply.observation && !signal?.aborted) {
            keep(entry, reply.observation, reply.timing?.observeMs ?? null);
            const scrolls = wayTo(run[0].index);
            if (scrolls.length) {
              // The run goes again at once and closes with its own reading, so a revision 12+ scroll here reads nothing and skips settle wait.
              const moving = await bridge.call('act', {chat: chatId, surfaceId: entry.surfaceId, observationId: entry.observation.observationId, stopOnFailure: true,
                actions: scrolls.flatMap((scroll, turn) => wire(scroll, `v${run[0].index}-${turn}`, wired)), ...(answersSince && {observe: 'none'}), ...(fastSettle && {settleQuietMs: 0})});
              scrolls.forEach((scroll, turn) => audit({chat: chatId, handle, action: scroll, index: run[0].index, type: 'scroll', status: moving.results?.[turn]?.status ?? 'failed', reveal: actions[run[0].index].target?.ref ?? actions[run[0].index].from?.ref}));
              if (moving.observation) last = keep(entry, moving.observation, moving.timing?.observeMs ?? null);
              if (moving.observation || answersSince) continue;
            }
          }
        } catch (error) {
          // A call error (invalid-params, unsupported, surface-unknown …): the batch was refused whole. A call that ran out of
          // time may have done part of its work: nothing is sent again, the surface stays (D-7), and the next step reads it.
          const code = RECOVERY[error.code] ? error.code : 'internal';
          for (const {index, risk} of run) record(index, 'failed', {risk, dispatched: code === 'timeout' ? undefined : false, error: {code, detail: error.message}, recovery: RECOVERY[code]});
          if (error.code === 'surface-unknown') forget(chatId, handle, entry);
          if (error.code === 'timeout') entry.fresh = false;
          break;
        }
        // The bridge sends no closing observation when the batch's actor task ended under it (Stop).
        last = reply.observation ? keep(entry, reply.observation, reply.timing?.observeMs ?? null) : null;
        timing.push({...reply.timing, actions: run.length});
        // The user's yes for another site holds for that site in this tab from now on, as it does for browser_open.
        if (approvedOrigin && resultOf(reply, `a${run[0].index}`, 0)?.dispatched) {
          if (approvedOrigin === allowedNow) entry.localYes.add(approvedOrigin);
          await widen(chatId, entry, [approvedOrigin]).catch(() => false);
        }
        let stopped = false, again;
        // A subsequent command may reset any field, even when it names a different control.
        // Legacy actors read every result from the closing page. Keep those details available,
        // but only a per-step sample or the last mutation can prove or contradict the edit.
        const lastMutation = run.findLastIndex(({action}) => action.type !== 'wait');
        const priorStates = new Map();
        for (const [k, {index, action, risk, confirmed}] of run.entries()) {
          const result = resultOf(reply, `a${index}`, k) ?? {status: 'failed', dispatched: false, error: {code: 'internal', detail: 'no result for the action'}};
          // The user opened the tab mid-batch and Aux handed it straight back (D-4): what the pause kept from going goes now.
          if (result.error?.code === 'paused' && (entry.resumes ?? 0) > resumesBefore && (!result.dispatched || action.type === 'wait')) { again = index; break; }
          // A control another element covered as its turn came was not acted on: if it sits near a sticky header/footer edge,
          // nudge scroll clear immediately without burning a blind wait; otherwise wait briefly for animations to settle.
          const covers = covered.get(index) ?? 0;
          if (!result.dispatched && result.error?.code === 'covered' && covers < COVERED_WAITS_MS.length && last && !signal?.aborted) {
            covered.set(index, covers + 1);
            const nudge = stickyEscape(index);
            if (nudge) {
              const moving = await bridge.call('act', {chat: chatId, surfaceId: entry.surfaceId, observationId: entry.observation.observationId, stopOnFailure: true,
                actions: wire(nudge, `c${index}`, wired), ...(answersSince && {observe: 'none'}), ...(fastSettle && {settleQuietMs: 0})}).catch(() => null);
              if (moving?.observation) last = keep(entry, moving.observation, moving.timing?.observeMs ?? null);
            } else {
              await delay(COVERED_WAITS_MS[covers], undefined, {signal}).catch(() => {});
            }
            if (!signal?.aborted) { again = index; break; }
          }
          // On rev 12+ (`refIdentity`), any undispatched stale-ref / target-moved (including after a pre-act fresh() on a live SPA)
          // re-resolves once against the fresh closing observation before failing. Rev 11 leaves bridge target-moved to the model.
          if (!result.dispatched && ['stale-ref', 'target-moved'].includes(result.error?.code) && (refIdentity || scoped || early.has(index)) && !rechecked.has(index) && last && !signal?.aborted) {
            rechecked.add(index);
            for (let x = index; x < actions.length; x++) {
              if (!early.delete(x) && !(scoped && x === index)) continue;
              taken.delete(x);
              actions[x] = describedIn(before, withFullRefs(entry, given[x]));
            }
            for (const [x, why] of movedRefs(before, entry, actions, index)) moved.set(x, why);
            again = index;
            break;
          }
          const base = {risk, ms: result.ms ?? null, dispatched: !!result.dispatched, ...(confirmed && {confirmed}), ...(retried && {retried})};
          if (result.status === 'cancelled' || result.status === 'skipped') {
            // Cancelled with `paused`: the tab was paused mid-batch and not handed back.
            const why = result.error?.code && result.error.code !== 'cancelled' ? {error: {code: result.error.code, detail: result.error.code}, recovery: RECOVERY[result.error.code]} : {};
            record(index, result.status, {...base, ...why});
            stopped = true;
            continue;
          }
          // The browser moved the action to the control that now reads as the one read (revision 12 `ref`).
          const acted = result.ref && action.target ? {...action, target: {...action.target, ref: result.ref}} : action;
          const {readBack} = result;
          const sample = readBack?.perStep || readBack?.files || (k >= lastMutation && last) ? readBack : undefined;
          const closing = k === run.length - 1 && last ? entry.observation : null;
          const failure = result.status === 'ok' ? readBackFailure(acted, sample, actions[index], closing) : null;
          const ref = acted.target?.ref;
          const beforeSnap = priorStates.has(ref) ? priorStates.get(ref) : ref ? controlEvidence(controlAt(before, ref)) : undefined;
          const evidence = stepEvidence(acted, result, failure, beforeSnap, sample);
          const expectationTrace = () => traceExpectation(index, action, !!last);
          if (ref && result.dispatched && ['click', 'type', 'select'].includes(acted.type)) priorStates.set(ref, evidence.after);
          if (result.error?.code === 'blocked-origin' && !result.dispatched && refusedLocal) {
            const {by, origin} = refusedLocal;
            record(index, by === 'user' ? 'declined' : 'refused', {...base, evidenceStatus: 'not-dispatched', evidenceSource: 'none', preview: `Let Aux act on ${origin}`,
              ...(by !== 'user' && {reason: `Pages on this computer (${origin}) need the user's yes, and ${by === 'read-only' ? 'this chat is read-only' : 'no one is watching this run'}.`})});
            stopped = true;
            continue;
          }
          if (result.status !== 'ok' || failure) {
            const code = failure ?? (RECOVERY[result.error?.code] ? result.error.code : 'internal');
            // What the control read back is the page's own text (a field's, with what it held before): fenced like the rest.
            const readable = failure && result.readBack && !result.readBack.redacted ? screen(`read back: ${JSON.stringify(result.readBack)}`.slice(0, 4000)) : null;
            const unmet = code === 'expectation-unmet' && !result.error?.detail && actions[index].expect ? JSON.stringify(actions[index].expect) : undefined;
            const covInfo = code === 'covered' ? coveringDiagnostic(entry, result.error) : null;
            const staleHints = (code === 'stale-ref' || code === 'target-moved') && last
              ? nearestCandidates(entry, controlAt(before, ref) ?? action.target, 3) : [];
            const expectInfo = code === 'expectation-unmet' && last ? expectationMismatch(actions[index].expect, entry.observation, before) : null;
            const match = readable ? untrusted(readable.text, readable.flags)
              : covInfo?.match ?? (staleHints.length ? untrusted(screen(`nearest controls:\n${staleHints.join('\n')}`).text) : expectInfo ?? undefined);
            record(index, 'failed', {...base, ...evidence, error: {code, detail: failure ? (readable ? 'The control does not read back as the action meant.' : 'No verifiable read-back was available.') : covInfo?.detail ?? unmet ?? result.error?.detail ?? plainFailure(code, action, !!result.dispatched) ?? result.error?.code},
              ...(code === 'expectation-unmet' && {expectationTrace: expectationTrace()}),
              ...(match && {match}), recovery: RECOVERY[code]});
            stopped = true;
            continue;
          }
          // The closing sample of a background form can predate its navigation. Re-read once only when the closing
          // observation still shows the exact unchanged document (skipping the redundant read on in-place SPA updates).
          if (index === actions.length - 1 && acted.type === 'click' && ref && controlAt(before, ref)?.isSubmit === true) {
            pendingSubmit = evidence.evidenceStatus === 'dispatched-unverified';
            const unchangedDoc = before.url === entry.observation.url && docOf(before) === docOf(entry.observation)
              && entry.observation.text === before.text && (!before.page || samePage(before, entry.observation));
            if (last && state.surfaces.has(handle) && !signal?.aborted && unchangedDoc) {
              last = await fresh(chatId, entry).catch(() => last);
            }
          }
          // What the browser didn't check of the expect is checked here, on the closing observation.
          const checked = await verifyLocalExpect(index, last);
          last = checked.last;
          if (checked.missed) {
            const expectInfo = last ? expectationMismatch(actions[index].expect, entry.observation, before) : null;
            record(index, 'failed', {...base, ...evidence, expectationTrace: expectationTrace(), evidenceStatus: 'contradicted', evidenceSource: last ? 'apc' : 'none', error: {code: 'expectation-unmet', detail: JSON.stringify(Object.fromEntries([checked.missed]))}, ...(expectInfo && {match: expectInfo}), recovery: 'reobserve'});
            stopped = true;
            continue;
          }
          record(index, 'ok', {...base, ...evidence, readBack: readBack ?? null, ...(taken.has(index) && {match: taken.get(index)})});
        }
        if (again !== undefined) {
          if (entry.resuming) await entry.resuming;
          i = again;
          continue;
        }
        if (stopped) break;
        i += run.length;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stopAnswering?.();
    }
    const observation = last ?? (state.surfaces.has(handle) && !signal?.aborted
      ? await look(chatId, entry).catch(error => { if (!steps.length) throw error; return null; }) : null);
    const notices = drain(entry);
    if (pendingSubmit) notices.push('The form may already have been submitted. Check the result before resubmitting.');
    if (!observation) return {handle, steps, timing, observation, notices};
    // The view as the model last read it needs no second reading; what changed outside it does. A view of the same
    // document that changed in a few lines is told as those lines, a few acts running at most.
    const sameDocument = delivered && delivered.url === entry.observation.url &&
      delivered.document === (docOf(entry.observation) ?? entry.observation.url);
    const toldBefore = sameDocument ? delivered.text : undefined;
    const unchanged = toldBefore !== undefined && entry.observation.text === toldBefore;
    const changed = !unchanged && toldBefore !== undefined && sameDocument && (entry.deltas ?? 0) < DELTA_RUN ? viewDelta(toldBefore, entry.observation.text) : null;
    entry.deltas = changed ? (entry.deltas ?? 0) + 1 : unchanged ? entry.deltas ?? 0 : 0;
    // A stopped act's result never reaches the model, so what it would have told counts as not read.
    if (signal?.aborted) entry.delivered = undefined;
    else offer(entry, observation, unchanged ? 'unchanged' : changed ? 'delta' : 'full');
    const delta = changed ? (seen => untrusted(seen.text, seen.flags))(screen(changed)) : null;
    return {handle, steps, timing, observation, unchanged, nothingChanged: unchanged && samePage(start, entry.observation), delta, elsewhere: changesElsewhere(start, entry.observation), notices};
  }

  /** What an act changed on the page outside the view: lines that are new and aren't in the view now,
   * and lines that are gone, unless the view showed them and shows what took their place (the model reads
   * that next). Fenced as page content; null when there is nothing to say (or the page is another one). */
  function changesElsewhere(before, after) {
    if (!before?.page || !after?.page || before.url !== after.url || before.page.document !== after.page.document) return null;
    const [added, removed] = changedLines(before.page.lines, after.page.lines);
    const inView = text => new Set(text.split('\n').map(line => line.trim()));
    const nowSeen = inView(after.text), wasSeen = inView(before.text);
    const list = (lines, mark) => lines.slice(0, CHANGE_LINES).map(line => `${mark} ${line.slice(0, LINE_CHARS)}`).concat(lines.length > CHANGE_LINES ? [`${mark} … ${lines.length - CHANGE_LINES} more`] : []);
    const replacedInView = added.some(line => nowSeen.has(line));
    const lines = [...list(removed.filter(line => !(replacedInView && wasSeen.has(line))), '-'), ...list(added.filter(line => !nowSeen.has(line)), '+')];
    if (!lines.length) return null;
    const seen = screen(lines.join('\n'));
    return untrusted(seen.text, seen.flags);
  }

  async function readingObservation(chatId, entry, {instead, observationId}) {
    if (instead) {
      entry.delivered = undefined; entry.generation++;
      if (entry.raw?.scope !== 'page' && entry.observation) await fresh(chatId, entry, {scope: 'page'});
    } else if (observationId === undefined) {
      await fresh(chatId, entry, {scope: 'page'});
    } else if (entry.observation?.observationId !== observationId) {
      throw Error('The surface has been read or changed since this result. Start the read again without an observationId.');
    } else if (entry.raw?.scope !== 'page') {
      await fresh(chatId, entry, {scope: 'page'});
    }
    return entry.observation;
  }

  /** Builds a line matcher for `find`: supports plain substring, `/pattern/flags` or `{regex: true}`, and multi-term OR `terms`. */
  function buildFindMatcher(query, {regex = false, terms} = {}) {
    const raw = String(query ?? '').trim();
    if (Array.isArray(terms) && terms.length) {
      const needles = terms.map(t => String(t ?? '').trim().toLowerCase()).filter(Boolean);
      if (!needles.length) throw Error('browser_observe find terms must include at least one non-empty term.');
      return {
        key: `terms:${JSON.stringify(needles)}`,
        label: needles.map(n => JSON.stringify(n)).join(' | '),
        test: text => { const low = text.toLowerCase(); return needles.some(n => low.includes(n)); },
        indexOf: text => {
          const low = text.toLowerCase();
          let best = -1, len = 0;
          for (const n of needles) { const at = low.indexOf(n); if (at >= 0 && (best < 0 || at < best)) { best = at; len = n.length; } }
          return {at: best, len};
        },
      };
    }
    if (!raw) throw Error('browser_observe find needs some text to look for.');
    const literal = !regex ? /^\/(.+)\/([dgimsuvy]*)$/.exec(raw) : null;
    if (regex || literal) {
      const source = literal ? literal[1] : raw;
      const flags = (literal ? literal[2] : 'i').replace(/[gy]/g, '');
      let re;
      try { re = new RegExp(source, flags); } catch (error) { throw Error(`Invalid find regular expression: ${error.message}`); }
      return {
        key: `re:/${source}/${flags}`,
        label: JSON.stringify(raw),
        test: text => re.test(text),
        indexOf: text => { const m = re.exec(text); return m ? {at: m.index, len: m[0].length} : {at: -1, len: 0}; },
      };
    }
    const needle = raw.toLowerCase();
    return {
      key: `sub:${needle}`,
      label: JSON.stringify(String(query)),
      test: text => text.toLowerCase().includes(needle),
      indexOf: text => ({at: text.toLowerCase().indexOf(needle), len: needle.length}),
    };
  }

  /** Resolves the scroll container target for virtualized scroll-and-accumulate reads. */
  function resolveScrollContainer(entry, scrollRef) {
    if (scrollRef) {
      const resolved = fullRef(entry, typeof scrollRef === 'string' ? scrollRef.trim() : scrollRef.ref);
      const target = controlAt(entry.observation, resolved);
      if (!target) throw Error(`Scroll container ${scrollRef} is not on the page. Observe the page first.`);
      return {ref: resolved, target};
    }
    // Auto-pick the first container with `more below` when scrollAll is requested without an explicit scrollRef.
    const scroller = [...controlsOf(entry.observation).values()].find(c => c.scrolls?.includes('more below'));
    return scroller ? {ref: scroller.ref, target: scroller} : null;
  }

  /** Scrolls a virtualized container down in steps, accumulating unique rows or table records across scroll passes. */
  async function scrollAndAccumulate(chatId, entry, {scrollRef, maxScrolls, signal, collect}) {
    const {actions: supported, fastSettle, uncapped} = await live();
    if (!supported.has('scroll')) return 0;
    const cap = Math.max(1, Math.min(ACCUMULATE_MAX_SCROLLS, Math.floor(Number(maxScrolls) || ACCUMULATE_DEFAULT_SCROLLS)));
    let passes = 0;
    for (; passes < cap; passes++) {
      signal?.throwIfAborted();
      const scroller = resolveScrollContainer(entry, scrollRef);
      if (scroller && !scroller.target.scrolls?.includes('more below')) break;
      const scrollAction = scroller
        ? {type: 'scroll', target: bindRef(entry.observation, {ref: scroller.ref}), direction: 'down', distance: SCROLL_PX}
        : {type: 'scroll', direction: 'down', distance: SCROLL_PX};
      const reply = await bridge.call('act', {
        chat: chatId, surfaceId: entry.surfaceId, observationId: entry.observation.observationId, stopOnFailure: true,
        actions: wire(scrollAction, `acc-${passes}`, {expects: false, uncapped}),
        ...(fastSettle && {settleQuietMs: 16}),
      });
      if (!reply?.observation) break;
      keep(entry, reply.observation, reply.timing?.observeMs ?? null, {scope: 'page'});
      const added = collect(entry.observation);
      const stepRes = resultOf(reply, `acc-${passes}`, 0);
      if (added === 0 || stepRes?.error?.code === 'no-effect' || stepRes?.status !== 'ok') break;
    }
    return passes;
  }

  /** Searches the whole page for text, regex, or multiple OR terms, with optional virtualized scroll-and-accumulate. */
  const find = (chatId, handle, query, options) => step(chatId, handle, (_entry, key) => search(chatId, key, query, options));
  async function search(chatId, handle, query, {context = FIND_CONTEXT, offset = 0, instead = false, observationId, regex = false, terms, scrollRef, scrollAll = false, maxScrolls, signal} = {}) {
    const entry = held(chatId, handle);
    const matcher = buildFindMatcher(query, {regex, terms});
    let observation = await readingObservation(chatId, entry, {instead, observationId});
    const collectRows = obs => obs.page?.rows ?? obs.text.split('\n').map(text => ({text, seen: true, top: 0, height: 0}));
    let sourceRows = collectRows(observation);
    let scrollPasses = 0;
    const reuseAccumulated = observationId !== undefined && observation.search?.key === matcher.key && Array.isArray(observation.search.rows);
    if (!reuseAccumulated && (scrollRef || scrollAll) && offset === 0 && observationId === undefined) {
      const seenKeys = new Set(sourceRows.map(r => r.text.trim().replace(REF_MARK, '')));
      const merged = [...sourceRows];
      scrollPasses = await scrollAndAccumulate(chatId, entry, {scrollRef, maxScrolls, signal, collect: obs => {
        let added = 0;
        for (const r of collectRows(obs)) {
          const key = r.text.trim().replace(REF_MARK, '');
          if (!key || seenKeys.has(key)) continue;
          seenKeys.add(key);
          merged.push(r);
          added++;
        }
        return added;
      }});
      observation = entry.observation;
      sourceRows = merged;
    }
    const page = observation.page;
    // One result per matching option, even when thousands share a single line.
    // Keep the ordinary control line if the query only matches its label.
    let rows;
    if (reuseAccumulated) {
      rows = observation.search.rows;
      scrollPasses = observation.search.scrollPasses ?? 0;
    } else {
      rows = [];
      for (const row of sourceRows) {
        const field = row.ref && controlAt(observation, row.ref);
        const start = rows.length;
        if (field?.options && !field.redacted) for (const [index, option] of field.options.entries()) {
          if (![option.text, option.value].some(text => text && matcher.test(text))) continue;
          const ref = shortRef(entry, row.ref);
          const handle = JSON.stringify({ref, observationId: observation.observationId, index});
          const state = [option.is_disabled ? 'disabled' : 'enabled', option.is_selected && 'selected'].filter(Boolean).join(' ');
          const text = `${field.name}: ${JSON.stringify(option.text ?? '')} value=${JSON.stringify(option.value ?? '')} ${state} option=${handle} [${ref}]`;
          rows.push({...row, text, option: true});
        }
        if (start === rows.length) rows.push(row);
      }
    }
    const from = Math.max(0, Math.floor(Number(offset) || 0));
    // A match comes with the lines it sits under and the few around it: the price beside a name, the
    // button after it.
    const depth = text => text.length - text.trimStart().length, keepRows = new Map(), around = Math.max(0, Math.min(FIND_CONTEXT_MAX, Math.floor(Number(context) || 0)));
    // A long line that matches is shown around its match, not from its start.
    const excerpt = text => {
      if (text.length <= LINE_CHARS * 2) return text;
      const {at, len} = matcher.indexOf(text);
      const safeAt = at >= 0 ? at : 0;
      const startAt = Math.max(0, safeAt - LINE_CHARS), to = Math.min(text.length, safeAt + len + LINE_CHARS);
      return `${startAt > 0 ? '…' : ''}${text.slice(startAt, to)}${to < text.length ? '…' : ''}`;
    };
    if (observation.search?.key !== matcher.key || scrollPasses > 0 && !reuseAccumulated) {
      const positions = [];
      for (const [index, row] of rows.entries()) if (matcher.test(row.text)) positions.push(index);
      observation.search = {key: matcher.key, positions, ...(scrollPasses > 0 && {rows, scrollPasses})};
    }
    const {positions} = observation.search, matches = positions.length;
    for (const index of positions.slice(from, from + FIND_MATCHES)) {
      keepRows.set(index, true);
      for (let at = Math.max(0, index - around); at <= Math.min(rows.length - 1, index + around); at++) if (!keepRows.has(at)) keepRows.set(at, false);
      for (let at = index - 1, level = depth(rows[index].text); at >= 0 && level > 0; at--) if (depth(rows[at].text) < level) { level = depth(rows[at].text); if (!keepRows.has(at)) keepRows.set(at, false); }
    }
    const lines = [];
    let previous = -1;
    for (const [index, matched] of [...keepRows].sort((a, b) => a[0] - b[0])) {
      if (previous >= 0 && index > previous + 1) lines.push('…');
      const row = rows[index];
      let line = row.option ? row.text : matched ? excerpt(row.text) : row.text.slice(0, LINE_CHARS);
      // The ref follows all the options in a select. A match near its beginning can cut it off.
      const ref = row.ref && row.text.match(REF_MARK)?.[0];
      if (ref && !line.endsWith(ref)) line += ref;
      lines.push(matched ? `${line}  (${whereIs(row, page?.viewHeight ?? 0)})` : line);
      previous = index;
    }
    const through = Math.min(matches, from + FIND_MATCHES), next = through < matches ? through : null;
    const scrolledNote = scrollPasses > 0 ? ` across ${scrollPasses + 1} scroll positions` : '';
    const count = `${matches} line${matches === 1 ? '' : 's'} on the page${scrolledNote} match${matches === 1 ? 'es' : ''} ${matcher.label}`;
    const pageSpan = from || next !== null ? `; showing matches ${from + 1}–${through}` : '';
    const head = !matches ? `Nothing on the page${scrolledNote} matches ${matcher.label}.`
      : !lines.length ? `${count}. There is no match at offset ${from}.`
      : `${count}${pageSpan}, shown with the lines around ${matches === 1 ? 'it' : 'each'}. Act on a ref shown here directly: it is scrolled into view for you.`;
    const continuation = next === null ? '' : ` Find more with offset ${next} and observationId ${observation.observationId}.`;
    const seen = screen(lines.join('\n'));
    return {observationId: observation.observationId, matches, next, text: lines.length ? `${head}${continuation}\n${untrusted(seen.text, seen.flags)}` : head};
  }

  /** The chat's context was compacted: what the model had read of its pages is gone from it, so each surface's next
   * act returns the whole view. */
  function forgetSeen(chatId) {
    for (const entry of chats.get(chatId)?.surfaces.values() ?? []) { entry.delivered = undefined; entry.generation++; entry.deltas = 0; }
  }

  /** The chat's surface it read most recently, for the phone's live view: its page's DevTools target and address. */
  function watchable(chatId) {
    let latest = null;
    for (const entry of chats.get(chatId)?.surfaces.values() ?? []) if (entry.targetId && !entry.closing && (!latest || entry.used > latest.used)) latest = entry;
    return latest && {targetId: latest.targetId, url: latest.url ?? '', kind: latest.kind};
  }

  /** The page's text with no refs, from line `offset`, up to READ_CHARS: the main content when the page marks a
   * substantial one, otherwise everything outside its navigation, header, footer and side columns. */
  const read = (chatId, handle, options) => step(chatId, handle, (_entry, key) => readText(chatId, key, options));
  async function readText(chatId, handle, {offset = 0, instead = false, observationId, table, signal} = {}) {
    const entry = held(chatId, handle);
    let observation = await readingObservation(chatId, entry, {instead, observationId});
    const page = observation.page;
    if (!page) throw Error('This page gives no text to read apart from its visible part. Use browser_observe.');
    if (table) {
      const index = table.index ?? 0;
      const cachedTable = observationId !== undefined ? observation.accumulatedTables?.get(index) : undefined;
      if (cachedTable) return tableResult(observation, table, offset, cachedTable.rows, cachedTable.passes);
      if ((table.scrollRef || table.scrollAll) && offset === 0 && observationId === undefined) {
        const rowKey = row => row.cells.map(c => c.map(l => l.text.trim().replace(REF_MARK, '')).join(' ')).join('\u0000');
        const initial = page.tables?.[index] ?? [];
        const header = initial.find(r => r.header);
        const byKey = new Map();
        const addRows = rows => {
          let added = 0;
          for (const row of rows ?? []) {
            if (row.header || !row.cells.some(c => c.length)) continue;
            const key = rowKey(row);
            if (!byKey.has(key)) { byKey.set(key, row); added++; }
            else byKey.set(key, row); // Keep freshest mounted refs for visible rows.
          }
          return added;
        };
        addRows(initial);
        const passes = await scrollAndAccumulate(chatId, entry, {scrollRef: table.scrollRef, maxScrolls: table.maxScrolls, signal,
          collect: obs => addRows(obs.page?.tables?.[index])});
        observation = entry.observation;
        const merged = [...(header ? [header] : []), ...byKey.values()];
        (observation.accumulatedTables ??= new Map()).set(index, {rows: merged, passes});
        return tableResult(observation, table, offset, merged, passes);
      }
      return tableResult(observation, table, offset);
    }
    const size = rows => rows.reduce((sum, row) => sum + row.text.length, 0), main = page.rows.filter(row => row.part === 'main');
    const body = size(main) >= Math.min(MAIN_CHARS, size(page.rows) / 4) ? main : page.rows.filter(row => row.part !== 'chrome');
    const from = Math.max(0, Math.min(body.length, Math.floor(Number(offset) || 0))), lines = [];
    for (let at = from, chars = 0; at < body.length && (!lines.length || chars < READ_CHARS); at++) {
      const line = body[at].ref ? body[at].text.trim().replace(REF_MARK, '') : body[at].text.trim();
      lines.push(line);
      chars += line.length + 1;
    }
    const next = from + lines.length < body.length ? from + lines.length : null, left = page.rows.length - body.length;
    const head = !lines.length ? `The page's text has ${body.length} line${body.length === 1 ? '' : 's'}; nothing is at line ${from + 1}.`
      : `Lines ${from + 1} to ${from + lines.length} of the ${body.length} in the page's text${left ? ` (${left} more outside its main content are left out; a find searches those too)` : ''}.${next === null ? '' : ` Read on with offset ${next} and observationId ${observation.observationId}.`}`;
    const seen = screen(lines.join('\n'));
    return {observationId: observation.observationId, next, text: lines.length ? `${head}\n${untrusted(seen.text, seen.flags)}` : head};
  }

  /** The surface's own clipboard (revision 12): its pages copy to and paste from it, never the user's. `set` ({text?, html?})
   * replaces it; either way it answers what it holds, {text, html}. */
  const clipboard = (chatId, handle, set = {}) => step(chatId, handle, entry => tabClipboard(chatId, entry, set));
  async function tabClipboard(chatId, entry, set) {
    const {text = '', html = ''} = await bridge.call('clipboard', {chat: chatId, surfaceId: entry.surfaceId, ...set});
    return {text, html};
  }

  /** A headless surface's viewport, in CSS pixels (revision 12); a background tab is the size of its window. */
  const setViewport = (chatId, handle, size) => step(chatId, handle, entry => resizeViewport(chatId, entry, size));
  async function resizeViewport(chatId, entry, {width, height}) {
    await bridge.call('setViewport', {chat: chatId, surfaceId: entry.surfaceId, width, height});
    entry.fresh = false;
  }

  /** Answers the HTTP sign-in the page's site or a proxy asks for (revision 12 `authRequired`): a username and password,
   * judged as a secret typed for that site (guard.mjs decide: what the person gave for a site they named, anything in Full
   * access, otherwise their yes), or cancel, as the user's Cancel would. Returns what happened, in words for the model. */
  const signIn = (chatId, handle, answer, options = {}) => step(chatId, handle, entry => answerSignIn(chatId, entry, answer, options));
  async function answerSignIn(chatId, entry, {username = '', password = '', cancel = false}, {confirm, signal, ...judging} = {}) {
    const asked = entry.signIn;
    if (!asked) return {text: 'No sign-in is waiting in this tab.', failed: true};
    const where = asked.url ?? asked.origin, site = asked.origin ?? originOf(where);
    if (!cancel) {
      const verdict = decide({risk: 'credential', why: `a password for ${site}`}, {...judging, pageUrl: where, scope: entry.origins, named: entry.named, text: password});
      if (verdict.decision === 'refuse') return {text: `The sign-in was not answered: ${verdict.reason}`, failed: true};
      if (verdict.decision === 'confirm' && !(confirm && await confirm({preview: `Sign in to ${site} as ${JSON.stringify(username)}`, reason: verdict.reason, risk: 'credential', site})))
        return {text: 'The user did not allow this sign-in.', failed: true, declined: true};
    }
    signal?.throwIfAborted();
    const reply = await bridge.call('respond', {chat: chatId, surfaceId: entry.surfaceId, dialogId: asked.dialogId, accept: !cancel, ...(!cancel && {username, password})});
    entry.signIn = undefined;
    entry.fresh = false;
    if (reply?.handled === false) return {text: 'The sign-in prompt was no longer waiting.', failed: true};
    return {text: cancel ? `Cancelled the sign-in for ${site}.` : `Signed in to ${site} as ${JSON.stringify(username)}.`};
  }

  /** Stop: cancels at the dispatch boundary on every surface the chat holds. */
  const stop = async chatId => bridge.call('stop', {chat: chatId});

  /** Hands a surface the user took over (they selected its tab) back to the agent, and reads it
   * again: the user may have changed anything there. */
  const resume = (chatId, handle) => step(chatId, handle, async entry => {
    await bridge.call('resume', {chat: chatId, surfaceId: entry.surfaceId});
    return look(chatId, entry);
  });

  async function close(chatId, handle) {
    const {handle: key, entry} = resolveHeld(chatId, handle), closing = (async () => {
      try {
        const result = await bridge.call('destroySurface', {chat: chatId, surfaceId: entry.surfaceId});
        forget(chatId, key, entry);
        return result;
      } catch (error) {
        if (error?.code === 'surface-unknown') {
          forget(chatId, key, entry);
          return {destroyed: false};
        }
        throw error;
      }
    })().finally(() => { entry.closing = undefined; });
    return entry.closing = closing;
  }

  /** The chat ended (archived, deleted or purged): its surfaces close with it, like the other tabs
   * it owns. Every close is tried; one that fails is rethrown after the rest. */
  async function closeChat(chatId, accountId) {
    const state = chats.get(chatId);
    if (!state) return;
    if (state.closing.has(accountId)) return state.closing.get(accountId);
    const owns = ({owner}) => accountId === undefined || owner?.accountId === accountId;
    const closing = (async () => {
      await Promise.all([...state.creating].filter(owns).map(creation => creation.readyToClose));
      if (chats.get(chatId) !== state) return;
      const owned = [...state.surfaces].filter(([, entry]) => owns(entry));
      const results = await Promise.allSettled(owned.map(([handle, entry]) => entry.closing ?? close(chatId, handle)));
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, `${failures.length} of the chat's agent tabs did not close`);
    })().finally(() => {
      state.closing.delete(accountId);
      if (!state.surfaces.size && !state.creating.size && !state.closing.size && chats.get(chatId) === state) chats.delete(chatId);
    });
    state.closing.set(accountId, closing);
    return closing;
  }

  function ownedChats(accountId) {
    const ids = new Set();
    for (const state of chats.values()) for (const {owner} of state.surfaces.values()) {
      if (owner?.accountId === accountId) ids.add(owner.sessionId);
    }
    return [...ids];
  }

  /** The browser session closed: its surfaces are released as ordinary tabs, so every handle and
   * session tab is dead, and the next session may be a different build. */
  function reset() {
    for (const [chatId, state] of chats) for (const [handle, entry] of [...state.surfaces]) forget(chatId, handle, entry, {cascade: false});
    chats.clear();
    capabilities = null;
  }

  function targetIdOf(chatId, handle) {
    const entry = chats.get(chatId)?.surfaces.get(handle);
    return entry?.targetId ?? undefined;
  }

  return {open, observe, find, read, capture, act, clipboard, setViewport, signIn, stop, resume, close, closeChat, ownedChats, reset, forgetSeen, playbookScope, watchable, targetIdOf};
}
