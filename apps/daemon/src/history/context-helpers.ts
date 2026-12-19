import {diffArrays} from 'diff';
import {kindLabel} from './kind-label.ts';

export const REDACTED = '[redacted:capture]';

// ---------------------------------------------------------------------------------------------------------------------
// 7.1 Writing

const AUTH_PARAMS = new Set(['code', 'state', 'access_token', 'refresh_token', 'id_token', 'token', 'auth_token', 'assertion', 'samlresponse', 'saml_response', 'session',
  'session_id', 'sessionid', 'session_state', 'sid', 'ticket', 'otp', 'one_time_code', 'signature', 'sig', 'apikey', 'api_key', 'client_secret', 'secret', 'password',
  'oauth_token', 'oauth_verifier', 'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-goog-signature', 'x-goog-credential']);
const TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'gclsrc', 'fbclid', 'mc_cid', 'mc_eid', 'msclkid', 'twclid', 'li_fat_id',
  '_ga', '_gl', '_t', '_ts', '_nc'];
const GOOGLE_SEARCH_PARAMS = ['sca_esv', 'sxsrf', 'gs_lp', 'gs_lcp', 'gs_lcrp', 'gs_ssp', 'sclient', 'uact', 'ved', 'oq', 'aqs', 'sourceid', 'ei', 'biw', 'bih'];
export type ScrubReport = {inspected: number; byRule: Record<string, number>};
const count = (report: ScrubReport, rule: string) => void (report.byRule[rule] = (report.byRule[rule] ?? 0) + 1);

/** `code` and `state` are an OAuth response's only when they come together or on a sign-in path; alone they are ordinary
 * values (`?state=TX`, `?code=48151`) and are kept. */
const OAUTH_PAIR = new Set(['code', 'state']);
const SIGN_IN_PATH = /(?:^|\/)(?:callback|oauth2?|auth|authorize|sso|saml|signin|sign-in|login|redirect)(?:[\/._-]|$)/i;

/** Auth values replaced by `redacted` in a query string; answers whether any was. */
function scrubParams(params: URLSearchParams, report: ScrubReport, pathname = ''): boolean {
  const keys = new Set([...params.keys()].map(key => key.toLowerCase()));
  const oauth = (keys.has('code') && keys.has('state')) || SIGN_IN_PATH.test(pathname);
  const secret = (lower: string) => AUTH_PARAMS.has(lower) && (!OAUTH_PAIR.has(lower) || oauth);
  let scrubbed = false;
  for (const [key] of [...params]) {
    const lower = key.toLowerCase();
    if (!secret(lower)) continue;
    count(report, `url-param:${lower}`);
    scrubbed = true;
  }
  if (scrubbed) for (const key of new Set([...params.keys()])) if (secret(key.toLowerCase())) params.set(key, 'redacted');
  return scrubbed;
}

/** A captured address without credentials, auth values or tracking parameters, then through the text redaction (7.1). */
export function scrubUrl(url: string, report: ScrubReport = {inspected: 0, byRule: {}}): string {
  let out = url;
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {}
  if (parsed) {
    let changed = false;
    if (parsed.username) {
      count(report, 'url-param:username');
      parsed.username = '';
      changed = true;
    }
    if (parsed.password) {
      count(report, 'url-param:password');
      parsed.password = '';
      changed = true;
    }
    if (scrubParams(parsed.searchParams, report, parsed.pathname)) changed = true;
    const fragment = parsed.hash.slice(1);
    if (fragment.includes('=')) {
      const question = fragment.indexOf('?'), before = question >= 0 ? fragment.slice(0, question) : '';
      if (question >= 0 && !before.includes('=')) {
        const params = new URLSearchParams(fragment.slice(question + 1));
        if (scrubParams(params, report, `${parsed.pathname}/${before}`)) {
          parsed.hash = `${before}?${params}`;
          changed = true;
        }
      } else {
        const params = new URLSearchParams(fragment);
        if (scrubParams(params, report, parsed.pathname)) {
          parsed.hash = String(params);
          changed = true;
        }
      }
    }
    const google = /(^|\.)google\.[a-z.]+$/.test(parsed.hostname) && parsed.pathname === '/search';
    for (const key of [...TRACKING_PARAMS, ...google ? GOOGLE_SEARCH_PARAMS : []]) {
      if (!parsed.searchParams.has(key)) continue;
      parsed.searchParams.delete(key);
      changed = true;
    }
    if (changed) out = parsed.toString();
  }
  report.inspected += 1;
  const redacted = redactSecretsInText(out);
  if (!redacted) return out;
  for (const rule of redacted.rules) count(report, rule);
  return redacted.value;
}

const NETWORKS: readonly [RegExp, readonly number[]][] = [
  [/^4/, [13, 16, 19]],                                                  // Visa
  [/^(5[1-5]|2(2[2-9][1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/, [16]],     // Mastercard
  [/^3[47]/, [15]],                                                      // American Express
  [/^(6011|65|64[4-9])/, [16, 19]],                                      // Discover
  [/^35(2[89]|[3-8]\d)/, [16, 19]],                                      // JCB
  [/^(30[0-5]|36|38|39)/, [14, 16, 19]],                                 // Diners Club
  [/^62/, [16, 17, 18, 19]],                                             // UnionPay
];
function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let value = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) value = value * 2 > 9 ? value * 2 - 9 : value * 2;
    sum += value;
  }
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0 && NETWORKS.some(([prefix, lengths]) => prefix.test(digits) && lengths.includes(digits.length));
}
// A bare "code" counts only after a word that makes it a sign-in code: "building code 2026" and "project code 48151" are kept.
const OTP_WORD = '(?:one[\\s-]?time\\s+pass(?:word|code)|passcode|otp|(?<=\\b(?:verification|security|login|sign[\\s-]?in|confirmation|auth|authentication|access|2fa|mfa|sms|your)\\s+)code)';
const NOT_OTP = /(?:zip|postal|error|status|area)\s*$/i;
/** 2.7's value shapes, in 7.1's order. */
const SHAPES: readonly {rule: string; pattern: RegExp; keep?(match: string, before: string): boolean}[] = [
  {rule: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g},
  {rule: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g},
  {rule: 'api-key', pattern: /\b(?:github_pat|sk|pk|rk|ghp|gho)[_-][A-Za-z0-9_-]{16,}/g},
  {rule: 'slack-token', pattern: /\bxox[pborsa]-[A-Za-z0-9-]{10,}/g},
  {rule: 'private-key-block', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g},
  {rule: 'labeled-secret', pattern: /\b(?:cvv|cvc|pin)\s*[:=]\s*\d{3,6}\b|\b(?:secret\s+key|api\s+key|password|passphrase|token)\s*[:=]\s*\S{8,}/gi},
  {rule: 'otp-numeric', pattern: new RegExp(`\\b${OTP_WORD}\\b[\\s:#-]*(?:is\\s+)?(\\d(?:[\\s-]?\\d){3,7})\\b`, 'gi'), keep: (_match, before) => NOT_OTP.test(before)},
  {rule: 'otp-numeric-reverse', pattern: new RegExp(`\\b(\\d(?:[\\s-]?\\d){3,7})\\b[\\s:-]*(?:is\\s+)?(?:your\\s+)?${OTP_WORD}\\b`, 'gi')},
];
const CARD = /\b\d(?:[ -]?\d){12,18}\b[ -]?/g;

/** Each value shape replaced by `[redacted:capture]`, then card numbers (network prefix and Luhn); null when nothing matched. */
export function redactSecretsInText(text: string): {value: string; rules: string[]} | null {
  const rules: string[] = [];
  let value = text;
  for (const {rule, pattern, keep} of SHAPES) {
    value = value.replace(pattern, (match, ...rest) => {
      const at = rest.at(-2) as number, whole = rest.at(-1) as string;
      if (keep?.(match, whole.slice(0, at))) return match;
      if (!rules.includes(rule)) rules.push(rule);
      return REDACTED;
    });
  }
  value = value.replace(CARD, match => {
    if (!luhn(match.replace(/[ -]/g, ''))) return match;
    if (!rules.includes('payment-card')) rules.push('payment-card');
    return REDACTED;
  });
  return rules.length ? {value, rules} : null;
}

/** `\"` as `"`, without literal `\n`, white space or one trailing `…`. */
export const compactText = (text: string): string => text.replace(/\\"/g, '"').replace(/\\n|\s+/g, '').replace(/…$/, '');

/** Content-defined chunks: a cut where the rolling sum of the last 8 codes has its low 6 bits clear (at 16 units or more),
 * or at 256; never after a high surrogate. */
export function contentChunks(text: string): string[] {
  const chunks: string[] = [];
  let start = 0, sum = 0;
  for (let index = 0; index < text.length; index++) {
    sum += text.charCodeAt(index);
    if (index >= 8) sum -= text.charCodeAt(index - 8);
    const length = index - start + 1, code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) continue;
    if ((length >= 16 && (sum & 63) === 0) || length >= 256) {
      chunks.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

/** The lines of `after` no unused equal line of `before` matched (`appeared`), and the lines of `before` none consumed (`gone`). */
export function multisetDiff(before: readonly string[], after: readonly string[]): {appeared: string[]; gone: string[]} {
  const left = new Map<string, number>();
  for (const line of before) left.set(line, (left.get(line) ?? 0) + 1);
  const appeared: string[] = [], used = new Map<string, number>();
  for (const line of after) {
    if ((left.get(line) ?? 0) > (used.get(line) ?? 0)) used.set(line, (used.get(line) ?? 0) + 1);
    else appeared.push(line);
  }
  const gone: string[] = [];
  for (const line of before) {
    if ((used.get(line) ?? 0) > 0) used.set(line, used.get(line)! - 1);
    else gone.push(line);
  }
  return {appeared, gone};
}

export const isStructuralChange = (changedLines: number, totalLines: number): boolean => changedLines > Math.max(8, totalLines / 4);

/** The tokens that identify an element but say nothing of its content, removed from an `aria` capture before storing. */
export const ariaActorTokens = / \[(?:ref=[^\]]*|size=\d+x\d+|hidden|scrollable|focused)\]/g;

/** A unified line diff with no context (`@@ -a,b +c,d @@`), or `No changes detected`; null past `limit` changed lines. */
export function diff(before: string, after: string, limit = Infinity): string | null {
  const parts = diffArrays(before.split('\n'), after.split('\n'));
  const hunks: string[] = [];
  let oldLine = 1, newLine = 1, changed = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (!part.added && !part.removed) {
      oldLine += part.value.length;
      newLine += part.value.length;
      continue;
    }
    const removed = part.removed ? part.value : [], next = parts[index + 1], added = part.removed && next?.added ? next.value : part.added ? part.value : [];
    if (part.removed && next?.added) index++;
    changed += removed.length + added.length;
    const range = (start: number, length: number) => length === 1 ? `${start}` : `${length ? start : start - (length ? 0 : 0)},${length}`;
    hunks.push(`@@ -${range(oldLine, removed.length)} +${range(newLine, added.length)} @@`, ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`));
    oldLine += removed.length;
    newLine += added.length;
  }
  if (changed > limit) return null;
  return hunks.length ? `${hunks.join('\n')}\n` : 'No changes detected\n';
}

type Field = {role?: string; title?: string; placeholder?: string};
const AX_LINE = /^(\s*)(AX\w+)((?:\s+\w+="(?:[^"\\]|\\.)*")*)\s*$/;
const attributesOf = (text: string) => Object.fromEntries([...text.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map(match => [match[1]!, match[2]!.replace(/\\"/g, '"')]));
/** The text typed into one accessibility field, apart from the rest of an `ax` capture (7.1). */
export function splitComposer(axText: string, field: Field): {rest: string[]; text: string; document?: string} | undefined {
  if (!field?.role) return undefined;
  const lines = axText.split('\n'), rest: string[] = [], texts: string[] = [];
  let document: string | undefined, found = -1, depth = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const doc = /^document="((?:[^"\\]|\\.)*)"$/.exec(line);
    if (doc) {
      document = compactText(doc[1]!);
      continue;
    }
    if (line.startsWith('… AX tree truncated')) continue;
    const parsed = AX_LINE.exec(line), indent = parsed?.[1]!.length ?? 0;
    if (found >= 0 && depth >= 0 && parsed && indent > depth) {
      const value = attributesOf(parsed[3]!).value;
      if (value !== undefined) texts.push(compactText(value));
      continue;
    }
    depth = -1;
    const attributes = parsed ? attributesOf(parsed[3]!) : {};
    if (parsed && parsed[2] === field.role && (field.title === undefined || attributes.title === field.title) && (field.placeholder === undefined || attributes.placeholder === field.placeholder)) {
      if (found >= 0) return undefined;
      found = index;
      depth = indent;
      if (attributes.value !== undefined) texts.push(compactText(attributes.value));
      continue;
    }
    rest.push(line);
  }
  if (found < 0) return undefined;
  return {rest, text: texts.join(''), ...document !== undefined ? {document} : {}};
}

// ---------------------------------------------------------------------------------------------------------------------
// 7.2 Reading evidence

const TEXT_KINDS = new Set(['keyboard.text_input', 'selection.changed', 'screen.ocr']);
/** How a capture's stored content reads: `text`, a stored shape, else `ax` (macOS) or `aria`. */
export function captureShape(source: string, kind: string, shape?: string): string {
  if (TEXT_KINDS.has(kind)) return 'text';
  if (kind === 'content.snapshot' && shape) return shape;
  return source === 'mac_ax' ? 'ax' : 'aria';
}

/** ATX headings as bold lines, outside fenced code (7.2). */
export function flattenObservedHeadings(markdown: string): string {
  let fence: string | undefined;
  return markdown.split('\n').map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^\s*[`~]+\s*$/.test(line)) fence = undefined;
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    const heading = /^( {0,3})#{1,6}(?:\s+(.*?))?(?:\s+#+)?\s*$/.exec(line);
    if (!heading || /^ {0,3}#{7}/.test(line)) return line;
    return heading[2]?.trim() ? `${heading[1]}**${heading[2].trim()}**` : heading[1]!;
  }).join('\n');
}

/** At most `maxBytes` UTF-8 bytes of the text, never a character cut in two. */
export function takeBytes(text: string, maxBytes: number): {text: string; bytes: number; truncated: boolean} {
  const total = Buffer.byteLength(text);
  if (total <= maxBytes) return {text, bytes: total, truncated: false};
  let out = '', bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) break;
    out += character;
    bytes += size;
  }
  return {text: out, bytes, truncated: true};
}

/** Whole lines from `offset` within `maxBytes`, then a cut line when nothing fitted or 1,024 bytes are left (7.2). */
export function takeLines(text: string, maxBytes: number, offset = 0): {text: string; bytes: number; shown: number; remaining: number; truncated: boolean} {
  const lines = text ? text.split('\n').slice(offset) : [], taken: string[] = [];
  let bytes = 0, truncated = false, shown = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + (taken.length ? 1 : 0);
    if (bytes + size > maxBytes) break;
    taken.push(line);
    bytes += size;
  }
  shown = taken.length;
  const left = maxBytes - bytes;
  if (taken.length < lines.length && (taken.length === 0 || left >= 1024)) {
    const cut = takeBytes(lines[taken.length]!, Math.max(0, left - (taken.length ? 1 : 0)));
    taken.push(cut.text);
    bytes += cut.bytes + (taken.length > 1 ? 1 : 0);
    truncated = true;
    if (shown === 0) shown = 1;
  }
  return {text: taken.join('\n'), bytes, shown, remaining: lines.length - shown, truncated: truncated || shown < lines.length};
}

/** Observed text that could pass for Aux's own markup made inert (7.2): the one neutraliser, engine/agent-message.ts. */
export {INJECTION, neutralise as neutralizePromptInjectionSyntax} from '../engine/agent-message.ts';

// ---------------------------------------------------------------------------------------------------------------------
// 7.3 Reading history

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (value: number) => String(value).padStart(2, '0');
/** The local date as `YYYY-MM-DD ddd`. */
export function localDayHeading(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${DAYS[date.getDay()]}`;
}
const clock = (ms: number, seconds = false) => {
  const date = new Date(ms);
  return `${two(date.getHours())}:${two(date.getMinutes())}${seconds ? `:${two(date.getSeconds())}` : ''}`;
};
const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const quoted = (text: string | undefined, max: number) => text ? ` "${clip(text, max)}"` : '';

type Entry = {type?: string; id: string; sameAs?: string[]; occurredAt?: number; lastOccurredAt?: number; windowFrom?: number; windowTo?: number; title?: string; domain?: string | null;
  windowTitle?: string; appName?: string; kind?: string; submitted?: number | boolean; axMode?: string | null; since?: string; changes?: {added: number; removed: number}};
/** The first line of a `history_read` block (7.2). */
export function readHead(entry: Entry): string {
  if (entry.type && entry.type !== 'event') return `⟨s:${entry.id}⟩ summary ${localDayHeading(entry.windowFrom!)} ${clock(entry.windowFrom!)}–${clock(entry.windowTo!)}${quoted(entry.title, 80)}`;
  const ids = [entry.id, ...entry.sameAs ?? []].map(id => `⟨e:${id}⟩`).join(' = ');
  const time = `${clock(entry.occurredAt!, true)}${entry.lastOccurredAt !== undefined && entry.lastOccurredAt !== entry.occurredAt ? `–${clock(entry.lastOccurredAt, true)}` : ''}`;
  const where = `${entry.appName || entry.kind}${entry.domain ? ` · ${entry.domain}` : ''}${quoted(entry.windowTitle, 80)}`;
  const change = entry.since ? `, since ⟨e:${entry.since}⟩${entry.changes ? ` (+${entry.changes.added} −${entry.changes.removed} lines)` : ''}` : '';
  return `${ids} ${localDayHeading(entry.occurredAt!)} ${time} ${where} ${kindLabel(entry.kind!, !!entry.submitted)}${entry.axMode === 'diffFromPrevious' ? ' diff' : ''}${change}`;
}

const TRACKING = new Set(TRACKING_PARAMS);
const withoutTracking = (url: string) => {
  try {
    const parsed = new URL(url);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) if (TRACKING.has(key)) {
      parsed.searchParams.delete(key);
      changed = true;
    }
    return changed ? parsed.toString() : url;
  } catch {
    return url;
  }
};
/** A description clipped to 200 characters at a sentence end after character 40, else as it is. */
const description = (text: string) => {
  if (text.length <= 200) return text;
  const head = text.slice(0, 200), end = Math.max(...['. ', '! ', '? '].map(mark => head.lastIndexOf(mark)));
  return end > 40 ? head.slice(0, end + 1) : clip(text, 200);
};
type HistoryRow = {type: string; id?: string; windowFrom?: number; windowTo?: number; title?: string; description?: string; evidence?: string; at?: number; url?: string;
  visitCount?: number; occurredAt?: number; firstOccurredAt?: number; appName?: string; windowTitle?: string; domain?: string | null; kind?: string; submitted?: boolean | number;
  hasContent?: boolean; kinds?: Record<string, number>; axMode?: string | null; chromeOnly?: boolean; snippet?: string};
/** The lines of one `history_search` row, indented two spaces (7.3). */
export function renderHistoryRow(row: HistoryRow): string[] {
  if (row.type === 'summary') return [`  ${clock(row.windowFrom!)}–${clock(row.windowTo!)} summary ⟨s:${row.id}⟩ ${clip(row.title ?? '', 80)}`, row.evidence ?? description(row.description ?? '')];
  if (row.type === 'visit') return [`  ${clock(row.at!)} visited${quoted(row.title, 80)} ${clip(withoutTracking(row.url ?? ''), 128)}${(row.visitCount ?? 1) > 1 ? ` ×${row.visitCount}` : ''}`];
  const where = `${row.appName || row.kind}${quoted(row.windowTitle, 80)}${row.url ? ` ${clip(row.url, 128)}` : row.domain ? ` · ${row.domain}` : ''}`;
  // With evidence the first line names the place, and the row's own id when its evidence does not already show it.
  if (row.evidence) return [`  ${where}${row.hasContent && !row.evidence.includes(`⟨e:${row.id}⟩`) ? ` ⟨e:${row.id}⟩` : ''}`, row.evidence];
  const time = row.firstOccurredAt !== undefined && row.firstOccurredAt !== row.occurredAt ? `${clock(row.firstOccurredAt)}–${clock(row.occurredAt!)}` : clock(row.occurredAt!);
  const kinds = Object.entries(row.kinds ?? {[row.kind!]: 1}).map(([kind, times]) => `${kind === row.kind ? kindLabel(kind, !!row.submitted) : kindLabel(kind, false)}${times > 1 ? `×${times}` : ''}`).join('·');
  const first = `  ${time} ${where}${row.hasContent ? ` ⟨e:${row.id}⟩` : ''} ${kinds}${row.axMode === 'diffFromPrevious' ? ' diff' : ''}${row.chromeOnly ? ' (chrome-only match)' : ''}`;
  return row.snippet ? [first, `      ${row.snippet}`] : [first];
}

// ---------------------------------------------------------------------------------------------------------------------
// 7.2 The projection of a capture

type TreeNode = {role: string; name?: string; value?: string; text?: string; flags: string[]; children: TreeNode[]; depth: number; raw?: boolean};
export type Projection = {text: string; reading: string; prose: string; outline?: string[]; document?: string; truncation?: string; content?: string; changes?: {added: number; removed: number}};

const AX_ROLES: Readonly<Record<string, string>> = {
  AXButton: 'button', AXDisclosureTriangle: 'button', AXColorWell: 'button', AXDockItem: 'button', AXStaticText: 'text', AXRow: 'row', AXCell: 'cell', AXColumn: 'column',
  AXCheckBox: 'checkbox', AXRadioButton: 'radio', AXRadioGroup: 'radiogroup', AXTabGroup: 'tablist', AXTextField: 'textbox', AXTextArea: 'textbox', AXSecureTextField: 'textbox',
  AXDateField: 'textbox', AXTimeField: 'textbox', AXPopUpButton: 'combobox', AXComboBox: 'combobox', AXMenuButton: 'combobox', AXLink: 'link', AXImage: 'img',
  AXHeading: 'heading', AXList: 'list', AXOutline: 'tree', AXBrowser: 'tree', AXTable: 'table', AXToolbar: 'toolbar', AXMenuBar: 'menubar', AXMenu: 'menu',
  AXMenuItem: 'menuitem', AXSlider: 'slider', AXIncrementor: 'spinbutton', AXProgressIndicator: 'progressbar', AXBusyIndicator: 'progressbar', AXLevelIndicator: 'meter',
  AXSheet: 'dialog', AXDrawer: 'complementary', AXHelpTag: 'tooltip', AXGroup: 'group',
  'AXRow/AXOutlineRow': 'treeitem', 'AXCheckBox/AXSwitch': 'switch', 'AXCheckBox/AXToggleButton': 'button', 'AXRadioButton/AXTabButton': 'tab',
  'AXTextField/AXSearchField': 'searchbox', 'AXTextArea/AXSearchField': 'searchbox', 'AXGroup/AXTabPanel': 'tabpanel', 'AXGroup/AXDialog': 'dialog',
  'AXGroup/AXListItem': 'listitem', 'AXGroup/AXWebApplication': 'application', 'AXGroup/AXDocument': 'document',
};
const AX_DROPPED = new Set(['AXSplitter', 'AXScrollBar', 'AXGrowArea', 'AXValueIndicator', 'AXMatte', 'AXRuler', 'AXRulerMarker', 'AXHandle', 'AXCloseButton', 'AXMinimizeButton',
  'AXFullScreenButton', 'AXZoomButton']);
const AX_TRANSPARENT = new Set(['AXWindow', 'AXWebArea', 'AXScrollArea', 'AXSplitGroup', 'AXLayoutArea', 'AXLayoutItem', 'AXElement', 'AXUnknown']);
const NAMELESS_WRAPPERS = new Set(['group', 'generic', 'img', 'text', 'application', 'log', 'status', 'alert']);
const CHROME = new Set(['navigation', 'complementary', 'banner', 'contentinfo', 'toolbar', 'menubar', 'tablist', 'search']);
const CHROME_LINE = '… chrome follows (navigation, sidebars, toolbars)';
const TEXT_LIKE = new Set(['text', 'img', 'status']);
const unquote = (text: string) => text.replace(/\\"/g, '"');
const ariaQuoted = String.raw`"(?:[^"\\]|\\.)*"`;
const ariaLine = new RegExp([
  String.raw`^\s*- (?<role>[a-z][a-z0-9]*)`,
  `(?: (?<name>${ariaQuoted}))?`,
  String.raw`(?<flags>(?: \[[^\]]*\])*)(?<selected> \(selected\))?`,
  `(?: value=(?<value>${ariaQuoted}))?`,
  `(?::(?: (?<quoted>${ariaQuoted})| (?<plain>.*))?)?\\s*$`,
].join(''));
const ariaString = (token: string) => unquote(token.slice(1, -1));

/** An `aria` line as a node, or a text node for a line not of that form. */
function ariaNode(line: string): TreeNode {
  const clean = line.replace(ariaActorTokens, ''), indent = /^\s*/.exec(clean)![0].length;
  const found = ariaLine.exec(clean)?.groups;
  if (!found) return {role: 'text', text: clean.trim(), flags: [], children: [], depth: Math.floor(indent / 2)};
  const flags = [...found.flags!.matchAll(/\[([^\]]*)\]/g)].map(match => match[1]!);
  if (found.selected) flags.push('selected');
  return {role: found.role!, ...found.name === undefined ? {} : {name: ariaString(found.name)},
    ...found.value === undefined ? {} : {value: ariaString(found.value)},
    ...found.quoted !== undefined ? {text: ariaString(found.quoted)} : found.plain ? {text: found.plain} : {},
    flags, children: [], depth: Math.floor(indent / 2)};
}

/** An `ax` line as a node; null for one that is dropped, `transparent` for one whose children move up. */
function axNode(line: string): TreeNode | null | 'transparent' {
  const found = AX_LINE.exec(line);
  if (!found) return {role: 'text', text: line.trim(), flags: [], children: [], depth: Math.floor((/^\s*/.exec(line)![0].length) / 2)};
  const role = found[2]!, attributes = attributesOf(found[3]!), subrole = attributes.subrole;
  if (AX_DROPPED.has(role) || (subrole && AX_DROPPED.has(subrole))) return null;
  if (AX_TRANSPARENT.has(role)) return 'transparent';
  let outline = (subrole && AX_ROLES[`${role}/${subrole}`]) ?? AX_ROLES[role];
  if (role === 'AXGroup' && subrole && /^AX(?:Landmark|Application|Document)/.test(subrole) && !AX_ROLES[`${role}/${subrole}`]) outline = subrole.replace(/^AX/, '').toLowerCase();
  outline ??= role.replace(/^AX/, '').toLowerCase();
  const name = attributes.title ?? attributes.description, flags: string[] = [];
  let value = attributes.value;
  if (value === '0' || value === '1') {
    const flag = ['checkbox', 'switch', 'radio'].includes(outline) ? 'checked' : outline === 'tab' ? 'selected' : ['button', 'menuitem'].includes(outline) ? 'pressed' : undefined;
    if (flag) {
      if (value === '1') flags.push(flag);
      value = undefined;
    }
  }
  if (outline === 'heading' && value !== undefined && /^\d+$/.test(value)) {
    flags.push(`level=${value}`);
    value = undefined;
  }
  if (attributes.placeholder !== undefined) flags.push(`placeholder="${attributes.placeholder}"`);
  const node: TreeNode = {role: outline, flags, children: [], depth: Math.floor(found[1]!.length / 2), ...name !== undefined ? {name} : {}};
  if (value !== undefined) outline === 'text' ? node.text = value : node.value = value;
  return node;
}

/** The lines as a forest, by indent; transparent nodes give their children to their parent. */
function forest(nodes: (TreeNode | null | 'transparent')[], depths: number[]): TreeNode[] {
  const roots: TreeNode[] = [], stack: {depth: number; node: TreeNode | null}[] = [];
  nodes.forEach((node, index) => {
    const depth = depths[index]!;
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = [...stack].reverse().find(entry => entry.node)?.node;
    if (node === 'transparent') return void stack.push({depth, node: null});
    if (node === null) return void stack.push({depth, node: {role: '__dropped', flags: [], children: [], depth}});
    if (parent?.role === '__dropped') return void stack.push({depth, node: {role: '__dropped', flags: [], children: [], depth}});
    (parent ? parent.children : roots).push(node);
    stack.push({depth, node});
  });
  return roots;
}

const isText = (node: TreeNode) => node.role === 'text' && !node.name && !node.children.length;
/** Prunes a node: repeated text dropped, nameless wrappers with nothing left dropped, a value with children made the first
 * text, consecutive short texts joined. */
function prune(node: TreeNode, join = true): TreeNode | null {
  let children = node.children.map(child => prune(child, join)).filter((child): child is TreeNode => !!child);
  if (node.name) {
    const name = node.name;
    children = children.filter(child => !(TEXT_LIKE.has(child.role) && !child.children.length && ((child.text ?? child.name ?? '') === name || ((child.text ?? '').length >= 12 && name.includes(child.text!)))));
  }
  if (join && node.value !== undefined && children.length) {
    children.unshift({role: 'text', text: node.value, flags: [], children: [], depth: node.depth + 1});
    delete node.value;
  }
  const joined: TreeNode[] = [];
  for (const child of children) {
    const last = joined.at(-1);
    if (join && last && isText(last) && isText(child) && `${last.text} ${child.text}`.length <= 300) last.text = `${last.text} ${child.text}`.replace(/\s+/g, ' ').trim();
    else joined.push(isText(child) ? {...child} : child);
  }
  node.children = joined;
  if (node.role === 'generic' && !node.name && node.value === undefined && !node.flags.length && node.text === undefined) return joined.length === 1 ? joined[0]! : joined.length ? node : null;
  if (NAMELESS_WRAPPERS.has(node.role) && !node.name && node.value === undefined && !node.flags.length && node.text === undefined && !joined.length) return null;
  return node;
}

const lineOf = (node: TreeNode, depth: number) => `${'  '.repeat(depth)}${node.role}${node.name !== undefined ? ` "${node.name}"` : ''}${node.flags.map(flag => ` [${flag}]`).join('')}`
  + `${node.value !== undefined ? `: "${node.value}"` : node.text !== undefined ? `: "${node.text}"` : ''}${node.children.length ? ':' : ''}`;
function render(nodes: TreeNode[], depth: number, out: string[]) {
  for (const node of nodes) {
    out.push(lineOf(node, depth));
    render(node.children, depth + 1, out);
  }
}
/** Chrome subtrees moved out of the main tree, in order. */
function splitChrome(nodes: TreeNode[], chrome: TreeNode[]): TreeNode[] {
  return nodes.filter(node => {
    if (CHROME.has(node.role)) return void chrome.push(node), false;
    node.children = splitChrome(node.children, chrome);
    return true;
  });
}

/** Names and values in order, the raw ones (before texts were joined). */
function readingOf(nodes: TreeNode[], out: string[]) {
  for (const node of nodes) {
    for (const part of [node.name, node.value, node.text]) if (part !== undefined && part !== '') out.push(part);
    readingOf(node.children, out);
  }
}
/** The readable texts, list items with `• ` (7.2). */
function proseOf(nodes: TreeNode[], out: string[], bullet: {pending: boolean}) {
  for (const node of nodes) {
    const isItem = node.role === 'listitem';
    if (isItem) bullet.pending = true;
    if (node.role !== 'button') {
      const parts = [node.name, node.value ?? node.text, ...node.flags.filter(flag => !flag.startsWith('level=')).map(flag => `[${flag}]`)].filter((part): part is string => part !== undefined && part !== '');
      if (parts.length && (node.name !== undefined || node.value !== undefined || node.text !== undefined || node.flags.some(flag => !flag.startsWith('level=')))) {
        out.push(`${bullet.pending ? '• ' : ''}${parts.join(' ')}`);
        bullet.pending = false;
      }
    }
    proseOf(node.children, out, bullet);
    if (isItem) bullet.pending = false;
  }
}

/** A long document's text as `text: "…"` lines of at most 4,000 characters, cut at a space. */
const documentLines = (text: string) => {
  const lines: string[] = [];
  let rest = text;
  while (rest.length > 4000) {
    const cut = rest.lastIndexOf(' ', 4000);
    lines.push(rest.slice(0, cut > 0 ? cut : 4000));
    rest = rest.slice(cut > 0 ? cut + 1 : 4000);
  }
  if (rest) lines.push(rest);
  return lines;
};

/** A capture read for the model and the summaries (7.2). */
export function projectCapture(content: string, shape: string): Projection {
  const cleaned = content.replace(/[￼﻿]/g, ' ');
  if (shape === 'text') return {text: cleaned, reading: cleaned, prose: cleaned};
  if (cleaned.startsWith('@@')) return projectDiff(cleaned, shape);
  return projectTree(cleaned, shape);
}

function parseTree(content: string, shape: string): {roots: TreeNode[]; truncation?: string; documentText?: string} {
  const lines = content ? content.split('\n') : [];
  let truncation: string | undefined, documentText: string | undefined;
  const nodes: (TreeNode | null | 'transparent')[] = [], depths: number[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (shape === 'ax') {
      const doc = /^document="((?:[^"\\]|\\.)*)"$/.exec(line);
      if (doc) {
        documentText = unquote(doc[1]!);
        continue;
      }
      if (line.startsWith('… AX tree truncated')) {
        truncation = line;
        continue;
      }
    }
    nodes.push(shape === 'ax' ? axNode(line) : ariaNode(line));
    depths.push(Math.floor(/^\s*/.exec(line)![0].length / 2));
  }
  return {roots: forest(nodes, depths), ...truncation ? {truncation} : {}, ...documentText !== undefined ? {documentText} : {}};
}

function projectTree(content: string, shape: string): Projection {
  const {roots: parsed, truncation, documentText} = parseTree(content, shape);
  const reading: string[] = [], prose: string[] = [];
  // Reading and prose take the texts as captured; the outline joins them.
  const raw = structuredClone(parsed).map(node => prune(node, false)).filter((node): node is TreeNode => !!node);
  const rawChrome: TreeNode[] = [], rawMain = splitChrome(raw, rawChrome);
  const roots = structuredClone(parsed).map(node => prune(node)).filter((node): node is TreeNode => !!node);
  const chrome: TreeNode[] = [], main = splitChrome(roots, chrome);
  // The document's text after the last stored text it already holds (the outline shows the rest).
  let document = documentText;
  if (document !== undefined) {
    let cut = 0;
    const texts: string[] = [];
    const collect = (nodes: TreeNode[]) => nodes.forEach(node => {
      if (node.role === 'text' && node.text && node.text.length >= 12) texts.push(node.text);
      collect(node.children);
    });
    collect(parsed);
    for (const text of texts) {
      const at = document.lastIndexOf(text);
      if (at >= 0) cut = Math.max(cut, at + text.length);
    }
    document = document.slice(cut).trim();
  }
  const mainLines: string[] = [], chromeLines: string[] = [];
  render(main, 0, mainLines);
  render(chrome, 0, chromeLines);
  const documentNodes = document ? documentLines(document).map(text => ({role: 'text', text, flags: [], children: [], depth: 0}) as TreeNode) : [];
  readingOf(rawMain, reading);
  readingOf(rawChrome, reading);
  readingOf(documentNodes, reading);
  proseOf(rawMain, prose, {pending: false});
  proseOf(documentNodes, prose, {pending: false});
  const tail = [...truncation ? [truncation] : [], ...documentNodes.map(node => lineOf(node, 0))];
  const contentLines = [...mainLines, ...tail];
  const text = [...mainLines, ...chromeLines.length ? [CHROME_LINE, ...chromeLines] : [], ...tail].join('\n');
  return {text, reading: reading.join(' · '), prose: prose.join('\n'), ...truncation ? {truncation} : {}, outline: [...mainLines, ...chromeLines],
    ...document ? {document} : {}, content: contentLines.join('\n')};
}

/** One captured or outline line as a node at its depth, pruned alone; undefined when it shows nothing. */
function lineNode(line: string, shape: string): TreeNode | undefined {
  const parsed = shape === 'ax' ? axNode(line) : ariaNode(line);
  if (!parsed || parsed === 'transparent') return undefined;
  // An `ax` capture's window is its root and is transparent, so its children render one level up.
  if (shape === 'ax') parsed.depth = Math.max(0, parsed.depth - 1);
  return prune(parsed, false) ?? undefined;
}
/** The prose of changed lines, each with its sign, a repeated line once. */
const signedProse = (sign: string, nodes: TreeNode[]) => {
  const out: string[] = [];
  for (const node of nodes) {
    const lines: string[] = [];
    proseOf([node], lines, {pending: false});
    for (const line of lines) if (out.at(-1) !== `${sign} ${line}`) out.push(`${sign} ${line}`);
  }
  return out;
};

/** A stored delta read as a change list (7.2): each changed line alone, removed before added. */
function projectDiff(delta: string, shape: string): Projection {
  const lines = delta.split('\n').filter(line => /^[-+]/.test(line) && !line.startsWith('@@'));
  const removed = lines.filter(line => line.startsWith('-')).map(line => lineNode(line.slice(1), shape)).filter((node): node is TreeNode => !!node);
  const added = lines.filter(line => line.startsWith('+')).map(line => lineNode(line.slice(1), shape)).filter((node): node is TreeNode => !!node);
  const reading: string[] = [];
  readingOf(added, reading);
  return {text: [...removed.map(node => `- ${lineOf(node, node.depth)}`), ...added.map(node => `+ ${lineOf(node, node.depth)}`)].join('\n'), reading: reading.join(' · '),
    prose: [...signedProse('-', removed), ...signedProse('+', added)].join('\n'), changes: {added: added.length, removed: removed.length}};
}

/** An outline line read back as a node. */
const outlineNode = (line: string) => {
  const indent = /^\s*/.exec(line)![0];
  return ariaNode(`${indent}- ${line.slice(indent.length)}`);
};
const WORD_WIDENING = 32;
/** The changed stretch of a document between two captures: content-defined chunks compared, each changed run trimmed of
 * what both share and widened to whole words (up to 32 characters each way). */
function documentChanges(before: string, after: string): {removed: string[]; added: string[]} {
  const runs = diffArrays(contentChunks(before), contentChunks(after)), removed: string[] = [], added: string[] = [];
  const widen = (text: string, start: number, end: number) => {
    let from = start, to = end;
    for (let step = 0; from > 0 && !/\s/.test(text[from - 1]!) && step < WORD_WIDENING; step++) from--;
    for (let step = 0; to < text.length && !/\s/.test(text[to]!) && step < WORD_WIDENING; step++) to++;
    return text.slice(from, to).trim();
  };
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    if (!run.added && !run.removed) continue;
    const gone = run.removed ? run.value.join('') : '', next = runs[index + 1], came = run.removed && next?.added ? next.value.join('') : run.added ? run.value.join('') : '';
    if (run.removed && next?.added) index++;
    let head = 0;
    while (head < gone.length && head < came.length && gone[head] === came[head]) head++;
    let tail = 0;
    while (tail < gone.length - head && tail < came.length - head && gone[gone.length - 1 - tail] === came[came.length - 1 - tail]) tail++;
    const left = widen(gone, head, gone.length - tail), right = widen(came, head, came.length - tail);
    if (left) removed.push(left);
    if (right) added.push(right);
  }
  return {removed, added};
}

/** What changed from one projection of a window to the next (7.2), or undefined to show the whole capture. */
export function projectCaptureSince(before: Projection, after: Projection): Projection | undefined {
  const {appeared, gone} = multisetDiff(before.outline ?? [], after.outline ?? []);
  const removed = gone.map(line => `- ${line}`), added = appeared.map(line => `+ ${line}`);
  const prose = [...signedProse('-', gone.map(outlineNode)), ...signedProse('+', appeared.map(outlineNode))];
  if ((before.document ?? '') !== (after.document ?? '')) {
    if (before.document) removed.push(...documentLines(before.document).map(text => `- text: "${text}"`));
    if (after.document) added.push(...documentLines(after.document).map(text => `+ text: "${text}"`));
    const changed = documentChanges(before.document ?? '', after.document ?? '');
    prose.push(...changed.removed.map(text => `- ${text}`), ...changed.added.map(text => `+ ${text}`));
  }
  const changes = {added: added.length, removed: removed.length}, total = (after.outline ?? []).length;
  if (isStructuralChange(Math.max(changes.added, changes.removed), total) || (total > 0 && changes.added + changes.removed >= total)) return undefined;
  const truncation = after.truncation ? {truncation: after.truncation} : {};
  if (!changes.added && !changes.removed) return {text: '(no visible change)', reading: after.reading, prose: '', ...truncation, changes};
  return {text: [...removed, ...added, ...after.truncation ? [after.truncation] : []].join('\n'), reading: after.reading, prose: prose.join('\n'), ...truncation, changes};
}
