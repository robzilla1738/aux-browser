
import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';

export const SPACE_FORMAT = 'aux.organization-sync.space.v1';
export const ACCOUNT_FORMAT = 'aux.organization-sync.account.v1';
/** What stands at a Space file's path once the Space is kept on its Macs (the account's `spaceSync` register for it is
 * false): no content, only its id. Builds that predate per-Space sync read it as an unknown format and protect it, so they
 * neither delete their copy of the Space nor upload it again; a later build replaces it when the Space syncs again. */
export const KEPT_FORMAT = 'aux.organization-sync.space-kept.v1';
export const keptSpaceDoc = spaceId => ({format: KEPT_FORMAT, spaceId});
/** The bookmarks bar, Other and Mobile of a group (its profile) are the account's. They sync in the file of a Space of the
 * group that syncs, the group's bookmark home; while none of its Spaces syncs, in the group's roots file
 * (`roots/<rootsId>.json.gz`, ROOTS_FORMAT), whose records are placed at the group's `rootsId`. That id is derived from the
 * group key, so every Mac names the same place without writing it anywhere; it is never a Space. Builds that predate it
 * read the roots file as an unknown format and protect it. */
export const ROOTS_FORMAT = 'aux.organization-sync.roots.v1';
export const PLAIN_ROOTS = new Set(['bar', 'other', 'mobile']);
export function rootsSpaceId(groupKey) {
  const h = createHash('sha256').update(`aux.organization-sync.roots/${groupKey}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${(8 | (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/** A roots id is a version-8 UUID, which no Space id is (Spaces' are random, version 4): a record placed at one is never
 * moved into a Space by the rules for records of a deleted or unknown Space. */
export const isRootsShaped = id => typeof id === 'string' && id[14] === '8';
/** The groups' roots ids in a merged state: rootsId → group key, for the default group, every group the account has, and
 * every group whose roots file was read (`rootsGroups`), so its records are known as that group's wherever they came from. */
export const rootsIds = state => new Map([
  ...['default', ...Object.keys(state.account.groups ?? {})].map(group => [rootsSpaceId(group), group]),
  ...Object.entries(state.rootsGroups ?? {})]);
/** Spaces whose merged `spaceSync` register is false: kept on the Macs that have them, never uploaded. */
export const keptSpaces = account => new Set(Object.entries(account?.spaceSync ?? {}).filter(([, reg]) => reg?.v === false).map(([id]) => id));
// Drive encrypts the gzip bytes as its plaintext. Bound expansion separately before JSON parsing.
export const MAX_PLAINTEXT_BYTES = 2 * 1024 * 1024;
export const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
export const ENTRY_TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;
export const SPACE_TOMBSTONE_MS = 180 * 24 * 60 * 60 * 1000;
export const MAX_SYNCED_SPACES = 200;
export const MAX_ENTRY_DEPTH = 127;
export const MAX_ORDER_KEY_LENGTH = 256;
const VALUE_LIMITS = {name: 1024, icon: 256, title: 4096, url: 32768};
/** What the browser stores, in UTF-8 bytes (organization_model.cc Text(), ApplyBookmarkOp): a longer value is refused. */
const NATIVE_BYTES = {name: 1024, icon: 256, title: 4096};
const utf8 = new TextEncoder();
/** `text` as the browser can take it: without NUL, at most `bytes` of UTF-8, cut at a character boundary. A file's
 * limits count UTF-16 units, so a title the file holds can be too long for the browser; the op carries what fits, and
 * the export it then shows is compared the same way, so the cut is neither applied again nor sent back as an edit. */
export function fitText(text = '', bytes) {
  const clean = text.replaceAll('\0', ''), encoded = utf8.encode(clean);
  if (encoded.length <= bytes) return clean;
  let end = bytes;
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.subarray(0, end));
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isCanonicalId = id => typeof id === 'string' && UUID_RE.test(id);
export const isGroupKey = key => key === 'default' || isCanonicalId(key);

// ---- order keys (fractional-indexing port) ----

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = DIGITS[0];

function midpoint(a, b) {
  if (b != null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a.slice(-1) === ZERO || (b && b.slice(-1) === ZERO)) throw new Error('trailing zero');
  if (b) {
    let n = 0;
    while ((a[n] || ZERO) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b != null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (digitB - digitA > 1) return DIGITS[Math.round(0.5 * (digitA + digitB))];
  if (b && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

function getIntegerLength(head) {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  throw new Error(`invalid order key head: ${head}`);
}

function getIntegerPart(key) {
  const length = getIntegerLength(key[0]);
  if (length > key.length) throw new Error(`invalid order key: ${key}`);
  return key.slice(0, length);
}

function validateOrderKey(key) {
  if (key === 'A' + ZERO.repeat(26)) throw new Error(`invalid order key: ${key}`);
  const i = getIntegerPart(key);
  if (key.slice(i.length).slice(-1) === ZERO) throw new Error(`invalid order key: ${key}`);
}

function incrementInteger(x) {
  const [head, ...digs] = x.split('');
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) + 1;
    if (d === DIGITS.length) digs[i] = ZERO;
    else { digs[i] = DIGITS[d]; carry = false; }
  }
  if (!carry) return head + digs.join('');
  if (head === 'Z') return 'a' + ZERO;
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') digs.push(ZERO); else digs.pop();
  return h + digs.join('');
}

function decrementInteger(x) {
  const [head, ...digs] = x.split('');
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) - 1;
    if (d === -1) digs[i] = DIGITS.slice(-1);
    else { digs[i] = DIGITS[d]; borrow = false; }
  }
  if (!borrow) return head + digs.join('');
  if (head === 'a') return 'Z' + DIGITS.slice(-1);
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') digs.push(DIGITS.slice(-1)); else digs.pop();
  return h + digs.join('');
}

/** The order key strictly between a and b (either may be null for the start or end). */
export function keyBetween(a, b) {
  if (a != null) validateOrderKey(a);
  if (b != null) validateOrderKey(b);
  if (a != null && b != null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a == null) {
    if (b == null) return 'a' + ZERO;
    const ib = getIntegerPart(b), fb = b.slice(ib.length);
    if (ib === 'A' + ZERO.repeat(26)) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res == null) throw new Error('cannot decrement any more');
    return res;
  }
  if (b == null) {
    const ia = getIntegerPart(a), fa = a.slice(ia.length);
    const i = incrementInteger(ia);
    return i == null ? ia + midpoint(fa, null) : i;
  }
  const ia = getIntegerPart(a), fa = a.slice(ia.length);
  const ib = getIntegerPart(b), fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = incrementInteger(ia);
  if (i == null) throw new Error('cannot increment any more');
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

/** n distinct keys in sorted order between a and b (a rebalance writes these). */
export function nKeysBetween(a, b, n) {
  if (n === 0) return [];
  if (n === 1) return [keyBetween(a, b)];
  if (b == null) {
    let c = keyBetween(a, b);
    const result = [c];
    for (let i = 0; i < n - 1; i++) { c = keyBetween(c, b); result.push(c); }
    return result;
  }
  if (a == null) {
    let c = keyBetween(a, b);
    const result = [c];
    for (let i = 0; i < n - 1; i++) { c = keyBetween(a, c); result.push(c); }
    return result.reverse();
  }
  const mid = Math.floor(n / 2), c = keyBetween(a, b);
  return [...nKeysBetween(a, c, mid), c, ...nKeysBetween(c, b, n - mid - 1)];
}

export function isOrderKey(key) {
  if (typeof key !== 'string' || !key || key.length > MAX_ORDER_KEY_LENGTH) return false;
  try { validateOrderKey(key); return true; } catch { return false; }
}

// ---- hybrid logical clocks ----

/** Compare two clocks ({t, d} or registers carrying t and d): t first, then d as a byte string. */
export function compareClocks(a, b) {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  if (a.d === b.d) return 0;
  return a.d < b.d ? -1 : 1;
}

export function maxClock(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareClocks(a, b) >= 0 ? a : b;
}

/** The stamp for a local change: max(wall ms, last + 1). A last that drifted more than 24 h
 * ahead of wall time is reset to wall time and logged, so the device stops winning forever. */
export function clockAfter(last, nowMs, deviceId, log) {
  const t = Math.max(nowMs, (last?.t ?? 0) + 1);
  if (t > nowMs + MAX_CLOCK_SKEW_MS) {
    log?.({event: 'clock-reset', deviceId, was: last?.t ?? null, nowMs});
    return {t: nowMs, d: deviceId};
  }
  return {t, d: deviceId};
}

/** Clamp an observed clock to local time when it is more than 24 h ahead. Returns {clock, clamped}. */
export function clampClock(clock, nowMs) {
  if (clock && clock.t > nowMs + MAX_CLOCK_SKEW_MS) return {clock: {t: nowMs, d: clock.d}, clamped: true};
  return {clock, clamped: false};
}

// ---- registers and records ----

export function register(value, clock) {
  return {v: value, t: clock.t, d: clock.d};
}

const CAPSULE_FRAME = new Map([['standard-capsule', 'standard'], ['glass-capsule', 'glass']]);

export function windowStyleRegister(style, clock) {
  const capsuleFrame = CAPSULE_FRAME.get(style);
  // Older Macs preserve unknown register fields and still apply the Capsule shape.
  return capsuleFrame ? {...register('capsule', clock), capsuleFrame} : register(style, clock);
}

export function windowStyleValue(style) {
  if (style?.v === 'capsule' && (style.capsuleFrame === 'standard' || style.capsuleFrame === 'glass')) {
    return `${style.capsuleFrame}-capsule`;
  }
  return style?.v;
}

/** Last-writer-wins between two registers (either may be undefined). */
export function mergeRegister(a, b) {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return compareClocks(a, b) >= 0 ? a : b;
}

function mergeCreated(a, b) {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return compareClocks(a, b) <= 0 ? a : b;
}

const ENTRY_FIELDS = ['alive', 'pos', 'title', 'url', 'keep'];
const BOOKMARK_FIELDS = ['alive', 'pos', 'title', 'url'];

function mergeRecords(a, b, fields) {
  if (!a) return b ?? undefined;
  if (!b) return a;
  const older = a.created && (!b.created || compareClocks(a.created, b.created) <= 0) ? a : b;
  const out = {kind: older.kind, created: mergeCreated(a.created, b.created)};
  for (const f of fields) {
    const r = mergeRegister(a[f], b[f]);
    if (r !== undefined) out[f] = r;
  }
  return out;
}

function maxWriter(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.t >= b.t ? a : b;
}

// ---- documents (the drive file payloads) ----

export function createSpaceDoc(spaceId, groupKey, created) {
  return {format: SPACE_FORMAT, spaceId, writer: null,
    space: {groupKey, created}, entries: {}, bookmarks: {}, bookmarksOmitted: false};
}

export function createAccountDoc() {
  return {format: ACCOUNT_FORMAT, writer: null, groups: {}, spaces: {}, bookmarkHome: {},
    shortcuts: {overrides: {}}};
}

/** Merge two versions of one Space file, register by register. Entries and bookmarks merge by
 * id, so a record held by both files (a half-written move) converges to the later pos. When one
 * side omitted bookmarks for size, the other side's bookmarks stand. */
export function mergeSpaceDocs(a, b) {
  if (!a) return b ?? undefined;
  if (!b) return a;
  if (a.spaceId !== b.spaceId) throw new Error(`space file id mismatch: ${a.spaceId} vs ${b.spaceId}`);
  const older = a.space.created && (!b.space.created || compareClocks(a.space.created, b.space.created) <= 0) ? a : b;
  const space = {groupKey: older.space.groupKey, created: mergeCreated(a.space.created, b.space.created)};
  for (const f of ['name', 'icon', 'order', 'theme', 'mode']) {
    const r = mergeRegister(a.space[f], b.space[f]);
    if (r !== undefined) space[f] = r;
  }
  const entries = {...a.entries}, bookmarks = {...a.bookmarks};
  for (const [id, rec] of Object.entries(b.entries ?? {})) entries[id] = mergeRecords(entries[id], rec, ENTRY_FIELDS);
  for (const [id, rec] of Object.entries(b.bookmarks ?? {})) bookmarks[id] = mergeRecords(bookmarks[id], rec, BOOKMARK_FIELDS);
  return {format: SPACE_FORMAT, spaceId: a.spaceId, writer: maxWriter(a.writer, b.writer), space,
    entries, bookmarks, bookmarksOmitted: Boolean(a.bookmarksOmitted && b.bookmarksOmitted)};
}

/** Merge two versions of the account file, register by register. */
export function mergeAccountDocs(a, b) {
  if (!a) return b ?? undefined;
  if (!b) return a;
  const groups = {...a.groups};
  for (const [key, g] of Object.entries(b.groups ?? {})) {
    const cur = groups[key];
    if (!cur) groups[key] = g;
    else {
      const older = cur.created && (!g.created || compareClocks(cur.created, g.created) <= 0) ? cur : g;
      groups[key] = {isolated: older.isolated, created: mergeCreated(cur.created, g.created)};
    }
  }
  const spaces = {...a.spaces};
  for (const [id, s] of Object.entries(b.spaces ?? {})) {
    const alive = mergeRegister(spaces[id]?.alive, s.alive);
    if (alive !== undefined) spaces[id] = {alive};
  }
  const bookmarkHome = {...a.bookmarkHome};
  for (const [key, reg] of Object.entries(b.bookmarkHome ?? {})) {
    const merged = mergeRegister(bookmarkHome[key], reg);
    if (merged !== undefined) bookmarkHome[key] = merged;
  }
  const overrides = {...a.shortcuts?.overrides};
  for (const [cmd, reg] of Object.entries(b.shortcuts?.overrides ?? {})) {
    const merged = mergeRegister(overrides[cmd], reg);
    if (merged !== undefined) overrides[cmd] = merged;
  }
  const out = {format: ACCOUNT_FORMAT, writer: maxWriter(a.writer, b.writer), groups, spaces, bookmarkHome,
    shortcuts: {overrides}};
  const alwaysForAux = mergeRegister(a.shortcuts?.alwaysForAux, b.shortcuts?.alwaysForAux);
  if (alwaysForAux !== undefined) out.shortcuts.alwaysForAux = alwaysForAux;
  const windowStyle = mergeRegister(a.windowStyle, b.windowStyle);
  if (windowStyle !== undefined) out.windowStyle = windowStyle;
  const popupShortcut = mergeRegister(a.popupShortcut, b.popupShortcut);
  if (popupShortcut !== undefined) out.popupShortcut = popupShortcut;
  const spaceSync = mergeRegisterMap(a.spaceSync, b.spaceSync);
  if (spaceSync) out.spaceSync = spaceSync;
  const themePresets = mergeRegisterMap(a.themePresets, b.themePresets);
  if (themePresets) out.themePresets = themePresets;
  return out;
}

/** Two maps of registers merged key by key; undefined when neither has one. */
function mergeRegisterMap(a, b) {
  if (!a && !b) return undefined;
  const out = {...a};
  for (const [key, reg] of Object.entries(b ?? {})) {
    const merged = mergeRegister(out[key], reg);
    if (merged !== undefined) out[key] = merged;
  }
  return out;
}

/** Merge every known version of every file into the file-independent state: Space fields by id,
 * entry and bookmark records by id whichever file held them, account registers. */
export function mergeOrganization({spaces = [], accounts = [], roots = []} = {}) {
  const spaceDocs = new Map();
  for (const doc of spaces) if (doc) spaceDocs.set(doc.spaceId, mergeSpaceDocs(spaceDocs.get(doc.spaceId), doc));
  let account = null;
  for (const doc of accounts) if (doc) account = mergeAccountDocs(account, doc);
  account = account ?? createAccountDoc();
  const state = {spaces: {}, entries: {}, bookmarks: {},
    account: {groups: account.groups, spaces: account.spaces, bookmarkHome: account.bookmarkHome,
      shortcuts: account.shortcuts ?? {overrides: {}}}};
  if (account.windowStyle !== undefined) state.account.windowStyle = account.windowStyle;
  if (account.popupShortcut !== undefined) state.account.popupShortcut = account.popupShortcut;
  if (account.spaceSync !== undefined) state.account.spaceSync = account.spaceSync;
  if (account.themePresets !== undefined) state.account.themePresets = account.themePresets;
  for (const doc of spaceDocs.values()) {
    state.spaces[doc.spaceId] = doc.space;
    for (const [id, rec] of Object.entries(doc.entries)) state.entries[id] = mergeRecords(state.entries[id], rec, ENTRY_FIELDS);
    for (const [id, rec] of Object.entries(doc.bookmarks)) state.bookmarks[id] = mergeRecords(state.bookmarks[id], rec, BOOKMARK_FIELDS);
  }
  for (const doc of roots) {
    if (!doc) continue;
    (state.rootsGroups ??= {})[doc.rootsId] = doc.groupKey;
    for (const [id, rec] of Object.entries(doc.bookmarks ?? {})) state.bookmarks[id] = mergeRecords(state.bookmarks[id], rec, BOOKMARK_FIELDS);
  }
  return state;
}

/** The largest clock anywhere in a merged state, or null for an empty state. */
export function maxClockOfState(state) {
  let max = null;
  const see = r => { if (r) max = maxClock(max, r); };
  for (const f of Object.values(state.spaces)) {
    see(f.created);
    for (const k of ['name', 'icon', 'order', 'theme', 'mode']) see(f[k]);
  }
  for (const rec of [...Object.values(state.entries), ...Object.values(state.bookmarks)]) {
    see(rec.created);
    for (const k of ['alive', 'pos', 'title', 'url', 'keep']) see(rec[k]);
  }
  for (const g of Object.values(state.account.groups ?? {})) see(g.created);
  for (const s of Object.values(state.account.spaces ?? {})) see(s.alive);
  for (const reg of Object.values(state.account.bookmarkHome ?? {})) see(reg);
  see(state.account.windowStyle); see(state.account.popupShortcut);
  for (const reg of Object.values(state.account.shortcuts?.overrides ?? {})) see(reg);
  see(state.account.shortcuts?.alwaysForAux);
  for (const reg of Object.values(state.account.spaceSync ?? {})) see(reg);
  for (const reg of Object.values(state.account.themePresets ?? {})) see(reg);
  return max;
}

// ---- liveness and successor resolution ----

function byOrderThenId(state) {
  return (x, y) => {
    const kx = state.spaces[x]?.order?.v ?? '', ky = state.spaces[y]?.order?.v ?? '';
    if (kx !== ky) return kx < ky ? -1 : 1;
    return x < y ? -1 : x > y ? 1 : 0;
  };
}

/** Space liveness from the account file: a Space is dead when it has an alive.v === false
 * tombstone. resolve(spaceId) follows the successor chain, then falls back to the directory
 * neighbor (next live Space, else previous). */
function liveness(state) {
  const dead = new Map();
  for (const [id, s] of Object.entries(state.account.spaces ?? {})) {
    if (s.alive && s.alive.v === false) dead.set(id, s.alive);
  }
  const roots = rootsIds(state);
  const live = Object.keys(state.spaces).filter(id => !dead.has(id) && !roots.has(id)).sort(byOrderThenId(state));
  const all = [...new Set([...Object.keys(state.spaces), ...dead.keys()])].sort(byOrderThenId(state));
  // A group's roots id holds its bar, Other and Mobile while none of its Spaces syncs: a place, never a Space.
  const isLive = id => roots.has(id) || (Boolean(state.spaces[id]) && !dead.has(id));
  const resolve = spaceId => {
    // A roots id this state doesn't know is some group's, never another group's Space: its records stay out of every file.
    if (isRootsShaped(spaceId)) return roots.has(spaceId) ? spaceId : null;
    let cur = spaceId;
    const seen = new Set();
    while (cur && dead.has(cur) && !seen.has(cur)) { seen.add(cur); cur = dead.get(cur).successorSpaceId ?? null; }
    if (cur && isLive(cur)) return cur;
    const idx = all.indexOf(spaceId);
    for (let i = idx + 1; i < all.length; i++) if (isLive(all[i])) return all[i];
    for (let i = idx - 1; i >= 0; i--) if (isLive(all[i])) return all[i];
    return null;
  };
  return {dead, live, isLive, resolve, roots};
}

// ---- normalization ----

/** Deterministic repair: every repair in one pass stamps the same clock, computed only from the
 * merged state ({t: largest t + 1, d: that clock's device}), so two Macs that repair the same
 * object write the same value. */
export function normalizeOrganization(state) {
  state = structuredClone(state);
  const repairs = [], reports = [];
  const max = maxClockOfState(state);
  const repairClock = max ? {t: max.t + 1, d: max.d} : null;
  let live = liveness(state);

  // The last Space (5.4): merging must not leave zero live Spaces.
  if (live.live.length === 0 && live.dead.size > 0 && repairClock) {
    let pick = null;
    for (const [id, reg] of live.dead) if (!pick || compareClocks(reg, live.dead.get(pick)) > 0) pick = id;
    (state.account.spaces[pick] ??= {}).alive = {v: true, t: repairClock.t, d: repairClock.d};
    repairs.push({type: 'revive-space', spaceId: pick});
    if (!state.spaces[pick]) reports.push({type: 'revive-without-content', spaceId: pick});
    live = liveness(state);
  }

  if (repairClock) {
    placeRoots(state, live, repairClock, repairs);
    fixStructure(state.entries, 'entry', state, live, repairClock, repairs, reports);
    fixStructure(state.bookmarks, 'bookmark', state, live, repairClock, repairs, reports);
  }
  return {state, repairs, reports, repairClock: repairs.length ? repairClock : null};
}

/** Rule 7: the bar, Other and Mobile are the account's. A record of them that is not in a Space that syncs (it is in a
 * kept Space, a deleted one, or its group's roots id) moves to where the group's roots are: its bookmark home when that is
 * a Space that syncs, else its first Space that syncs, else its roots id. So they go into the roots file when the last
 * Space of the group that syncs goes, and back into a Space, by the same ids, once one syncs again. A record in a Space
 * that syncs stays where it is. */
function placeRoots(state, live, repairClock, repairs) {
  const kept = keptSpaces(state.account);
  const syncs = id => Boolean(state.spaces[id]) && !live.roots.has(id) && !live.dead.has(id) && !kept.has(id);
  const places = new Map();
  const placeOf = group => {
    if (!places.has(group)) {
      const home = state.account.bookmarkHome?.[group]?.v;
      places.set(group, home && state.spaces[home]?.groupKey === group && syncs(home) ? home
        : live.live.find(id => state.spaces[id].groupKey === group && syncs(id)) ?? rootsSpaceId(group));
    }
    return places.get(group);
  };
  for (const [id, rec] of Object.entries(state.bookmarks)) {
    if (!isAlive(rec) || !PLAIN_ROOTS.has(rec.pos.v.root)) continue;
    const at = rec.pos.v.spaceId;
    if (syncs(at)) continue;
    const group = live.roots.get(at) ?? state.spaces[at]?.groupKey;
    if (!group) continue;
    const to = placeOf(group);
    if (to === at) continue;
    rec.pos = {v: {...rec.pos.v, spaceId: to}, t: repairClock.t, d: repairClock.d};
    rec.alive = {v: true, t: repairClock.t, d: repairClock.d};
    repairs.push({type: 'roots-to-their-place', id, from: at, to});
  }
}

const scopeOf = (rec, kind) => kind === 'entry'
  ? {spaceId: rec.pos.v.spaceId, branch: String(rec.pos.v.pinned)}
  : {spaceId: rec.pos.v.spaceId, branch: rec.pos.v.root};
const sameScope = (a, b) => a.spaceId === b.spaceId && a.branch === b.branch;
const isAlive = rec => rec && rec.alive?.v !== false && rec.pos?.v;

/** Rules 2 to 5 for entries, rule 6 for bookmarks: members of dead Spaces move to the successor,
 * orphans move to their dead parent's effective parent, cycles break at the smallest pos clock,
 * and nothing sits deeper than MAX_ENTRY_DEPTH folders. */
function fixStructure(records, kind, state, live, repairClock, repairs, reports) {
  const effSpace = new Map();
  const effectiveSpace = id => {
    if (!effSpace.has(id)) {
      const rec = records[id];
      effSpace.set(id, isAlive(rec) ? (live.isLive(rec.pos.v.spaceId) ? rec.pos.v.spaceId : live.resolve(rec.pos.v.spaceId)) : null);
    }
    return effSpace.get(id);
  };
  const ids = Object.keys(records).filter(id => isAlive(records[id])).sort();
  const recScope = id => {
    const rec = records[id];
    const spaceId = effectiveSpace(id);
    const s = scopeOf(rec, kind);
    return {spaceId, branch: s.branch};
  };
  const siblings = (spaceId, branch, parentId) => ids
    .filter(id => {
      const rec = records[id], s = recScope(id);
      return rec.pos.v.parentId === parentId && s.spaceId === spaceId && s.branch === branch;
    })
    .sort((a, b) => {
      const ka = records[a].pos.v.key, kb = records[b].pos.v.key;
      return ka !== kb ? (ka < kb ? -1 : 1) : (a < b ? -1 : a > b ? 1 : 0);
    });
  const stamp = (rec, value, type, extra) => {
    rec.pos = {v: value, t: repairClock.t, d: repairClock.d};
    rec.alive = {v: true, t: repairClock.t, d: repairClock.d};
    repairs.push({type, ...extra});
  };

  // Rule 2: live records in a dead or unknown Space move to its successor. The key is kept
  // unless a sibling in the target scope already holds it; then the record goes last.
  for (const id of ids) {
    const rec = records[id], pos = rec.pos.v;
    if (live.isLive(pos.spaceId)) continue;
    const target = live.resolve(pos.spaceId);
    if (!target) { reports.push({type: 'record-without-space', id, kind}); continue; }
    const parent = pos.parentId ? records[pos.parentId] : null;
    const keepParent = pos.parentId && isAlive(parent) && effectiveSpace(pos.parentId) === target &&
      scopeOf(parent, kind).branch === scopeOf(rec, kind).branch;
    const branch = scopeOf(rec, kind).branch;
    const parentId = keepParent ? pos.parentId : null;
    let key = pos.key;
    const peers = siblings(target, branch, parentId);
    if (peers.some(peer => peer !== id && records[peer].pos.v.key === key)) {
      const last = peers.reduce((m, peer) => records[peer].pos.v.key > m ? records[peer].pos.v.key : m, key);
      key = keyBetween(last, null);
    }
    const value = kind === 'entry' ? {spaceId: target, pinned: pos.pinned, parentId, key} : {spaceId: target, root: pos.root, parentId, key};
    stamp(rec, value, 'record-to-live-space', {id, kind, from: pos.spaceId, to: target});
  }

  // Rule 3: a live record whose parent is dead, missing or in another scope moves to the dead
  // parent's own effective parent, keyed right after the dead parent (orphans keep their key
  // order). A missing parent means the scope's top level, appended at the end.
  for (const id of ids) {
    const rec = records[id], pos = rec.pos.v;
    if (!pos.parentId) continue;
    const parent = records[pos.parentId];
    const scope = recScope(id);
    if (isAlive(parent) && sameScope(recScope(pos.parentId), scope)) continue;
    // A Mac whose home is here sees the tagged folder on its bar. Children added on that
    // Mac still belong to the folder. Follow its root once any cycles have been broken.
    if (kind === 'bookmark' && isAlive(parent) && parent.pos.v.spaceId === pos.spaceId &&
        state.account.bookmarkHome?.[state.spaces[pos.spaceId]?.groupKey]?.v === pos.spaceId &&
        [pos.root, parent.pos.v.root].every(root => root === 'space' || root === 'bar')) continue;
    let parentId = null;
    if (parent?.pos?.v) {
      let cur = parent.pos.v.parentId;
      const seen = new Set([id, pos.parentId]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const anc = records[cur];
        if (isAlive(anc) && sameScope(recScope(cur), scope)) { parentId = cur; break; }
        cur = anc?.pos?.v?.parentId ?? null;
      }
    }
    const peers = siblings(scope.spaceId, scope.branch, parentId).filter(peer => peer !== id);
    const anchor = parent?.pos?.v && sameScope(scopeOf(parent, kind), scope) ? parent.pos.v.key : null;
    const after = anchor ?? (peers.length ? records[peers[peers.length - 1]].pos.v.key : null);
    const before = anchor ? (peers.map(peer => records[peer].pos.v.key).filter(k => k > anchor).sort()[0] ?? null) : null;
    const value = kind === 'entry'
      ? {spaceId: scope.spaceId, pinned: pos.pinned, parentId, key: keyBetween(after, before)}
      : {spaceId: scope.spaceId, root: pos.root, parentId, key: keyBetween(after, before)};
    stamp(rec, value, 'orphan-reparented', {id, kind, parentId});
  }

  // Rule 4: concurrent moves can make a parent cycle; the cycle member with the smallest pos
  // clock (then id) moves to its scope's top level, keeping its key.
  for (const id of ids) {
    const chain = [];
    let cur = id;
    const seen = new Map();
    while (cur && !seen.has(cur)) {
      seen.set(cur, chain.length);
      chain.push(cur);
      cur = isAlive(records[cur]) ? records[cur].pos.v.parentId : null;
    }
    if (!cur || !seen.has(cur)) continue;
    const cycle = chain.slice(seen.get(cur));
    const pick = cycle.sort((a, b) => compareClocks(records[a].pos, records[b].pos) || (a < b ? -1 : 1))[0];
    const rec = records[pick], pos = rec.pos.v, scope = recScope(pick);
    const value = kind === 'entry'
      ? {spaceId: scope.spaceId, pinned: pos.pinned, parentId: null, key: pos.key}
      : {spaceId: scope.spaceId, root: pos.root, parentId: null, key: pos.key};
    stamp(rec, value, 'cycle-broken', {id: pick, kind});
  }

  // Rule 5: nothing sits deeper than MAX_ENTRY_DEPTH folders.
  const ancestry = id => {
    let depth = 0, cur = id;
    const seen = new Set([id]);
    while (true) {
      const rec = records[cur];
      const parentId = isAlive(rec) ? rec.pos.v.parentId : null;
      if (!parentId || seen.has(parentId)) return {depth, top: cur};
      seen.add(parentId);
      depth++;
      cur = parentId;
    }
  };
  for (const id of ids) {
    const {depth, top} = ancestry(id);
    if (kind === 'bookmark' && depth && records[id].pos.v.root !== records[top].pos.v.root) {
      const rec = records[id], root = records[top].pos.v.root;
      stamp(rec, {...rec.pos.v, root}, 'bookmark-folder-root', {id, root});
    }
    if (depth <= MAX_ENTRY_DEPTH) continue;
    let anc = id;
    for (let i = 0; i < depth - MAX_ENTRY_DEPTH; i++) anc = records[anc].pos.v.parentId;
    const rec = records[id], pos = rec.pos.v, scope = recScope(id);
    const parentId = records[anc].pos.v.parentId;
    const peers = siblings(scope.spaceId, scope.branch, parentId).filter(peer => peer !== id);
    const anchorKey = records[anc].pos.v.key;
    const before = peers.map(peer => records[peer].pos.v.key).filter(k => k > anchorKey).sort()[0] ?? null;
    const value = kind === 'entry'
      ? {spaceId: scope.spaceId, pinned: pos.pinned, parentId, key: keyBetween(anchorKey, before)}
      : {spaceId: scope.spaceId, root: pos.root, parentId, key: keyBetween(anchorKey, before)};
    stamp(rec, value, 'depth-limited', {id, kind, parentId});
  }
}

/** The effective shortcut bindings after rule 7: when two commands claim one accelerator, the
 * larger clock keeps it and the loser falls back to its default (null) for as long as the
 * conflict lasts. Nothing is written back to the merged state. */
export function effectiveThemePresets(themePresets, existingOrder = []) {
  const live = new Map();
  for (const [id, reg] of Object.entries(themePresets ?? {})) {
    const v = reg?.v;
    if (v && typeof v.name === 'string' && v.tokens && typeof v.tokens === 'object') {
      live.set(id, {id, name: v.name, tokens: v.tokens});
    }
  }
  const ordered = [];
  const placed = new Set();
  for (const item of existingOrder ?? []) {
    if (live.has(item.id) && !placed.has(item.id)) {
      ordered.push(live.get(item.id));
      placed.add(item.id);
    }
  }
  for (const id of [...live.keys()].sort()) {
    if (!placed.has(id)) ordered.push(live.get(id));
  }
  return ordered;
}

export function effectiveShortcuts(shortcuts) {
  const overrides = {}, byAccel = new Map();
  for (const [cmd, reg] of Object.entries(shortcuts?.overrides ?? {})) {
    overrides[cmd] = reg?.v ?? null;
    if (reg?.v != null) {
      if (!byAccel.has(reg.v)) byAccel.set(reg.v, []);
      byAccel.get(reg.v).push({cmd, reg});
    }
  }
  for (const group of byAccel.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => compareClocks(a.reg, b.reg) || (a.cmd < b.cmd ? 1 : -1));
    for (const loser of group.slice(0, -1)) overrides[loser.cmd] = null;
  }
  return {overrides, alwaysForAux: shortcuts?.alwaysForAux?.v ?? []};
}

// ---- file projection (which record lives in which file, tombstone expiry) ----

/** Project merged state back into drive files: one per live Space, one per group whose roots are at its roots id
 * (`roots`, rootsId → doc), and the account file. Entry
 * tombstones older than 30 days and Space tombstones older than 180 days drop out on rewrite;
 * a tombstone keeps only kind, created, alive and pos. Tombstoned records of a dead Space move
 * to the successor's file, since the dead Space's file is deleted. */
export function organizationFiles(state, {nowMs = 0, deviceId = null, writerT = 0} = {}) {
  const live = liveness(state);
  const writer = {deviceId, t: writerT, writtenAtMs: nowMs};
  const account = {format: ACCOUNT_FORMAT, writer, groups: state.account.groups ?? {}, spaces: {},
    bookmarkHome: state.account.bookmarkHome ?? {}, shortcuts: state.account.shortcuts ?? {overrides: {}}};
  for (const [id, s] of Object.entries(state.account.spaces ?? {})) {
    if (!s.alive) continue;
    const age = nowMs - (s.alive.deletedAtMs ?? s.alive.t);
    if (s.alive.v === false && age > SPACE_TOMBSTONE_MS) continue;
    account.spaces[id] = s;
  }
  if (state.account.windowStyle !== undefined) account.windowStyle = state.account.windowStyle;
  if (state.account.popupShortcut !== undefined) account.popupShortcut = state.account.popupShortcut;
  if (state.account.themePresets !== undefined) account.themePresets = state.account.themePresets;
  // Written even when empty: a register that left the merge leaves the account, rather than staying as an unknown field.
  account.spaceSync = state.account.spaceSync ?? {};
  const spaces = new Map();
  for (const id of live.live) {
    spaces.set(id, {format: SPACE_FORMAT, spaceId: id, writer, space: state.spaces[id],
      entries: {}, bookmarks: {}, bookmarksOmitted: false});
  }
  const fileOf = spaceId => live.isLive(spaceId) ? spaceId : live.resolve(spaceId);
  const place = (recs, bucket) => {
    for (const [id, rec] of Object.entries(recs)) {
      if (!rec.pos?.v) continue;
      let out = rec;
      if (rec.alive?.v === false) {
        if (nowMs - (rec.alive.deletedAtMs ?? rec.alive.t) > ENTRY_TOMBSTONE_MS) continue;
        out = {kind: rec.kind, created: rec.created, alive: rec.alive, pos: rec.pos};
      }
      const target = fileOf(rec.pos.v.spaceId);
      if (target && spaces.has(target)) spaces.get(target)[bucket][id] = out;
      else if (bucket === 'bookmarks' && live.roots.has(target)) {
        if (!roots.has(target)) roots.set(target, {format: ROOTS_FORMAT, rootsId: target, groupKey: live.roots.get(target), writer, bookmarks: {}});
        roots.get(target).bookmarks[id] = out;
      }
    }
  };
  const roots = new Map();
  place(state.entries, 'entries');
  place(state.bookmarks, 'bookmarks');
  return {account, spaces, roots};
}

// ---- op planning (merged state minus native export) ----

const jsonEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The applyRemoteOrganization ops that bring the native export to the merged state, in this
 * order: groups, Spaces in directory order, entries and bookmarks parents first,
 * removals children first, Space deletes, then account-wide ops.
 *
 * Planning is sequential: each op is diffed against a projected native state that absorbs every
 * earlier op of the batch, so the batch carries no redundant moves (a reorder needs only the ops
 * for the items that actually change predecessor). Spaces about to be removed are already out of
 * the projected directory when Space order is compared, so their neighbors need no move op.
 * A folder whose Space changes carries its subtree (native kMoveEntry and bookmark moves do),
 * so a carried child gets no op of its own. removeEntry never closes a tab: the action is
 * 'unkeep' when the export reports a live tab, else 'archive'. Tombstoned entries of a Space
 * that is being removed are left to removeSpace, whose native flow keeps open tabs; tombstoned
 * bookmarks are always removed explicitly, because the native handover would move them instead. */
export function planOrganizationOps(state, exportState) {
  const live = liveness(state);
  const reports = [];
  let applySpaces = live.live;
  if (applySpaces.length > MAX_SYNCED_SPACES) {
    reports.push({type: 'space-limit', kept: MAX_SYNCED_SPACES, dropped: applySpaces.length - MAX_SYNCED_SPACES});
    applySpaces = applySpaces.slice(0, MAX_SYNCED_SPACES);
  }
  const applySet = new Set(applySpaces);
  const ops = [];

  // The projected native state: the export plus every op planned so far.
  const proj = {
    groups: new Set((exportState.groups ?? []).map(g => g.groupKey)),
    spaceOrder: (exportState.spaces ?? []).map(s => s.spaceId),
    spaces: new Map((exportState.spaces ?? []).map(s => [s.spaceId, s])),
    entries: new Map(), entryScopes: new Map(),
    bookmarks: new Map(), bookmarkScopes: new Map(),
    homes: new Map(),
    windowStyle: exportState.windowStyle,
    popupShortcut: exportState.popupShortcut ?? null,
    shortcuts: {overrides: {...(exportState.shortcuts?.overrides ?? {})},
      alwaysForAux: [...(exportState.shortcuts?.alwaysForAux ?? [])]},
    themePresets: Array.isArray(exportState.themePresets) ? exportState.themePresets.map(p => ({...p})) : null,
  };
  const entryScopeKey = (spaceId, pinned, parentId) => `${spaceId}|${pinned}|${parentId}`;
  const bookmarkScopeKey = (spaceId, root, parentId) => `${spaceId}|${root}|${parentId}`;
  // Each scope's projected order is a linked list, so a lookup, insert or removal costs the same however many
  // siblings a scope holds (it was an array scanned with indexOf: quadratic in a large folder).
  const scopeList = (scopes, key) => {
    if (!scopes.has(key)) scopes.set(key, {head: null, tail: null, prev: new Map(), next: new Map()});
    return scopes.get(key);
  };
  const link = (list, id, prev, next) => {
    list.prev.set(id, prev);
    list.next.set(id, next);
    if (prev === null) list.head = id; else list.next.set(prev, id);
    if (next === null) list.tail = id; else list.prev.set(next, id);
  };
  const scopeOrder = (scopes, key) => {
    const list = scopes.get(key), order = [];
    for (let id = list?.head ?? null; id !== null; id = list.next.get(id)) order.push(id);
    return order;
  };
  for (const s of exportState.spaces ?? []) {
    if (s.bookmarkHome) proj.homes.set(s.groupKey, s.spaceId);
    for (const e of s.entries ?? []) {
      proj.entries.set(e.entryId, {...e, spaceId: s.spaceId});
      const list = scopeList(proj.entryScopes, entryScopeKey(s.spaceId, e.pinned, e.parentId));
      link(list, e.entryId, list.tail, null);
    }
    for (const b of s.bookmarks ?? []) {
      proj.bookmarks.set(b.uuid, {...b, spaceId: s.spaceId});
      const list = scopeList(proj.bookmarkScopes, bookmarkScopeKey(s.spaceId, b.root, b.parentId));
      link(list, b.uuid, list.tail, null);
    }
  }
  const projectedAfterId = (scopes, key, id) => scopes.get(key)?.prev.get(id) ?? null;
  /** After `afterId`; first when it is null; last when the scope doesn't hold it. */
  const insertScoped = (scopes, key, id, afterId) => {
    const list = scopeList(scopes, key);
    if (afterId == null) link(list, id, null, list.head);
    else if (!list.prev.has(afterId)) link(list, id, list.tail, null);
    else link(list, id, afterId, list.next.get(afterId));
  };
  const removeScoped = (scopes, key, id) => {
    const list = scopes.get(key);
    if (!list?.prev.has(id)) return;
    const prev = list.prev.get(id), next = list.next.get(id);
    if (prev === null) list.head = next; else list.next.set(prev, next);
    if (next === null) list.tail = prev; else list.prev.set(next, prev);
    list.prev.delete(id);
    list.next.delete(id);
  };

  const dying = new Set([...live.dead.keys()].filter(id => proj.spaces.has(id)));
  // Space adjacency is compared with dying Spaces already out of the directory: their removal
  // is scheduled this batch, so their neighbors need no move op.
  const projSpaceAfter = id => {
    const arr = proj.spaceOrder.filter(s => !dying.has(s));
    const idx = arr.indexOf(id);
    return idx > 0 ? arr[idx - 1] : null;
  };
  const insertSpace = (id, afterId) => {
    proj.spaceOrder = proj.spaceOrder.filter(s => s !== id);
    let at = afterId == null ? proj.spaceOrder.findIndex(s => !dying.has(s)) : proj.spaceOrder.indexOf(afterId) + 1;
    if (at < 0) at = proj.spaceOrder.length;
    proj.spaceOrder.splice(at, 0, id);
  };

  // A fresh profile keeps its seed until the first upsertSpace. Leave historical groups and
  // their roots in the account until a Space here actually needs the profile.
  const requiredGroups = new Set(applySpaces.map(id => state.spaces[id].groupKey));
  for (const groupKey of [...requiredGroups].sort()) {
    if (proj.groups.has(groupKey) || !Object.hasOwn(state.account.groups ?? {}, groupKey)) continue;
    ops.push({op: 'ensureGroup', groupKey, isolated: true});
    proj.groups.add(groupKey);
  }

  applySpaces.forEach((id, i) => {
    const f = state.spaces[id], cur = proj.spaces.get(id);
    const want = {op: 'upsertSpace', spaceId: id, groupKey: f.groupKey,
      name: fitText(f.name?.v ?? cur?.name ?? '', NATIVE_BYTES.name), icon: fitText(f.icon?.v ?? cur?.icon ?? '', NATIVE_BYTES.icon),
      afterSpaceId: i === 0 ? null : applySpaces[i - 1],
      theme: f.theme ? f.theme.v : null, mode: f.mode?.v ?? 'system'};
    if (!cur || cur.groupKey !== want.groupKey || fitText(cur.name, NATIVE_BYTES.name) !== want.name || fitText(cur.icon, NATIVE_BYTES.icon) !== want.icon ||
        projSpaceAfter(id) !== want.afterSpaceId || !jsonEq(cur.theme ?? null, want.theme) ||
        (cur.mode ?? 'system') !== want.mode) ops.push(want);
    proj.spaces.set(id, {...(cur ?? {}), spaceId: id, groupKey: want.groupKey, name: want.name,
      icon: want.icon, theme: want.theme, mode: want.mode});
    insertSpace(id, want.afterSpaceId);
  });

  const homes = new Map(proj.homes);
  for (const [group, home] of Object.entries(state.account.bookmarkHome ?? {})) {
    if (applySet.has(home?.v)) homes.set(group, home.v);
  }
  const planRecords = kind => {
    const isEntry = kind === 'entry';
    const records = isEntry ? state.entries : state.bookmarks;
    const projected = isEntry ? proj.entries : proj.bookmarks;
    const scopes = isEntry ? proj.entryScopes : proj.bookmarkScopes;
    const scopeKey = isEntry ? entryScopeKey : bookmarkScopeKey;
    // Native promotes a home's tagged folder to the bar and never exports that folder.
    // Project inherited bookmarks the same way, only on Macs where this Space is the home.
    const branchOf = pos => isEntry ? pos.pinned : pos.root;
    const desiredPosition = id => {
      const pos = records[id].pos.v;
      if (isEntry || pos.root !== 'space') return pos;
      const group = proj.spaces.get(pos.spaceId)?.groupKey;
      return homes.get(group) === pos.spaceId ? {...pos, root: 'bar'} : pos;
    };
    const ids = Object.keys(records).filter(id => {
      const rec = records[id];
      return rec.alive?.v !== false && rec.pos?.v &&
        applySet.has(live.isLive(rec.pos.v.spaceId) ? rec.pos.v.spaceId : live.resolve(rec.pos.v.spaceId));
    });
    const depthOf = id => {
      let depth = 0, cur = id;
      const seen = new Set([id]);
      while (true) {
        const parentId = records[cur]?.pos?.v?.parentId ?? null;
        if (!parentId || seen.has(parentId)) return depth;
        seen.add(parentId);
        depth++;
        cur = parentId;
      }
    };
    // Desired siblings and afterId from the merged state, by (key, id).
    const desiredSiblings = new Map();
    for (const id of ids) {
      const pos = desiredPosition(id);
      const key = scopeKey(pos.spaceId, branchOf(pos), pos.parentId);
      if (!desiredSiblings.has(key)) desiredSiblings.set(key, []);
      desiredSiblings.get(key).push(id);
    }
    const desiredPrevious = new Map();
    for (const list of desiredSiblings.values()) {
      list.sort((a, b) => {
        const pa = records[a].pos.v, pb = records[b].pos.v;
        // The inherited children follow the existing bar, even if their order keys overlap.
        if (!isEntry && pa.root !== pb.root) return pa.root === 'space' ? 1 : -1;
        const ka = pa.key, kb = pb.key;
        return ka !== kb ? (ka < kb ? -1 : 1) : (a < b ? -1 : a > b ? 1 : 0);
      });
      list.forEach((id, index) => desiredPrevious.set(id, index > 0 ? list[index - 1] : null));
    }
    const desiredAfter = id => desiredPrevious.get(id) ?? null;
    // Process scopes parents first; inside a scope, in the projected (current native) order,
    // then new records by their merged key.
    const scopeList = [...desiredSiblings.keys()]
      .sort((a, b) => {
        const pa = desiredSiblings.get(a)[0], pb = desiredSiblings.get(b)[0];
        const da = depthOf(pa), db = depthOf(pb);
        if (da !== db) return da - db;
        return a < b ? -1 : a > b ? 1 : 0;
      });
    const carried = new Map();
    const removes = [];
    for (const key of scopeList) {
      const members = desiredSiblings.get(key), memberSet = new Set(members), placed = new Set();
      const projArr = scopeOrder(scopes, key), projSet = new Set(projArr);
      const ordered = [...projArr.filter(id => memberSet.has(id)),
        ...members.filter(id => !projSet.has(id)).sort((a, b) => {
          const ka = records[a].pos.v.key, kb = records[b].pos.v.key;
          return ka !== kb ? (ka < kb ? -1 : 1) : (a < b ? -1 : a > b ? 1 : 0);
        })];
      // Native refuses an afterId this scope doesn't hold yet (MISSING_PREDECESSOR), as when a sibling here moves after
      // one this batch creates. So the members it waits on, not yet in the scope, are placed first, nearest last.
      const waitingOn = id => {
        const chain = [id];
        for (let after = desiredAfter(id); after && memberSet.has(after) && !placed.has(after) && !scopes.get(key)?.prev.has(after); after = desiredAfter(after))
          chain.unshift(after);
        return chain;
      };
      for (const id of ordered.values().flatMap(waitingOn)) {
        if (placed.has(id)) continue;
        placed.add(id);
        const rec = records[id], pos = desiredPosition(id), x = projected.get(id);
        const parentId = pos.parentId;
        const carriedSpace = parentId ? carried.get(parentId) : undefined;
        const want = isEntry
          ? {op: 'upsertEntry', entryId: id, spaceId: pos.spaceId, pinned: pos.pinned, parentId,
            afterId: desiredAfter(id), kind: rec.kind, title: fitText(rec.title?.v?.title ?? x?.title ?? '', NATIVE_BYTES.title),
            titleMode: rec.title?.v?.mode ?? x?.titleMode ?? 'automatic',
            ...(rec.kind === 'tab' ? {launchUrl: rec.url?.v ?? x?.launchUrl ?? ''} : {}),
            keepInSpace: rec.keep?.v ?? false}
          : {op: 'upsertBookmark', uuid: id, spaceId: pos.spaceId, root: pos.root, parentId,
            afterId: desiredAfter(id), kind: rec.kind, title: fitText(rec.title?.v ?? x?.title ?? '', NATIVE_BYTES.title),
            ...(rec.kind === 'url' ? {url: rec.url?.v ?? x?.url ?? ''} : {})};
        const branch = branchOf(pos);
        const moved = carriedSpace !== undefined && carriedSpace === pos.spaceId;
        const differ = !x || (isEntry
          ? (x.spaceId !== pos.spaceId && !moved) || x.pinned !== pos.pinned || x.parentId !== parentId ||
            projectedAfterId(scopes, scopeKey(x.spaceId, x.pinned, x.parentId), id) !== want.afterId ||
            fitText(x.title, NATIVE_BYTES.title) !== want.title || x.titleMode !== want.titleMode ||
            (rec.kind === 'tab' && (x.launchUrl ?? '') !== want.launchUrl) || Boolean(x.keepInSpace) !== want.keepInSpace
          : (x.spaceId !== pos.spaceId && !moved) || x.root !== pos.root || x.parentId !== parentId ||
            projectedAfterId(scopes, scopeKey(x.spaceId, x.root, x.parentId), id) !== want.afterId ||
            fitText(x.title, NATIVE_BYTES.title) !== want.title || (rec.kind === 'url' && (x.url ?? '') !== want.url));
        if (differ) ops.push(want);
        if (rec.kind === 'folder' && x && x.spaceId !== pos.spaceId &&
            proj.spaces.get(x.spaceId)?.groupKey === proj.spaces.get(pos.spaceId)?.groupKey)
          carried.set(id, pos.spaceId);
        // Absorb the op (or the no-op) into the projection.
        if (x) removeScoped(scopes, scopeKey(x.spaceId, branchOf(x), x.parentId), id);
        projected.set(id, {...(x ?? {}), ...(isEntry ? {entryId: id} : {uuid: id}),
          spaceId: pos.spaceId, parentId, title: want.title});
        if (isEntry) Object.assign(projected.get(id), {pinned: pos.pinned, titleMode: want.titleMode,
          launchUrl: want.launchUrl, keepInSpace: want.keepInSpace});
        else Object.assign(projected.get(id), {root: pos.root, url: want.url});
        insertScoped(scopes, scopeKey(pos.spaceId, branch, parentId), id, want.afterId);
      }
    }
    for (const [id, x] of projected) {
      const rec = records[id];
      if (!rec || rec.alive?.v !== false) continue;
      if (isEntry && dying.has(x.spaceId)) continue; // removeSpace keeps open tabs and clears the rest
      removes.push({depth: depthOf(id), op: isEntry
        ? {op: 'removeEntry', entryId: id, action: x.hasLiveTab ? 'unkeep' : 'archive'}
        : {op: 'removeBookmark', uuid: id}});
    }
    removes.sort((a, b) => (b.depth - a.depth) || ((a.op.entryId ?? a.op.uuid) < (b.op.entryId ?? b.op.uuid) ? -1 : 1));
    for (const {op} of removes) {
      ops.push(op);
      const id = op.entryId ?? op.uuid;
      const x = projected.get(id);
      if (x) removeScoped(scopes, scopeKey(x.spaceId, branchOf(x), x.parentId), id);
      projected.delete(id);
    }
  };

  planRecords('entry');
  planRecords('bookmark');

  for (const id of [...dying].sort(byOrderThenId(state))) {
    const tombstone = live.dead.get(id);
    const successor = tombstone.successorSpaceId && applySet.has(tombstone.successorSpaceId)
      ? tombstone.successorSpaceId : live.resolve(id);
    ops.push({op: 'removeSpace', spaceId: id, successorSpaceId: successor ?? null});
    proj.spaces.delete(id);
    proj.spaceOrder = proj.spaceOrder.filter(s => s !== id);
  }

  for (const [groupKey, reg] of Object.entries(state.account.bookmarkHome ?? {}).sort()) {
    if (reg?.v && proj.homes.get(groupKey) !== reg.v && applySet.has(reg.v)) {
      // Native takes a bookmark into a plain root only from the home Space (else BOOKMARK_HOME_MISMATCH), and finds a
      // later setBookmarkHome only within the same apply call of at most 512 ops. So the home moves just before the
      // first such bookmark, where native would adopt it, and a large restore split across calls still has it first.
      const first = ops.findIndex(op => op.op === 'upsertBookmark' && op.spaceId === reg.v && op.root !== 'space');
      ops.splice(first < 0 ? ops.length : first, 0, {op: 'setBookmarkHome', groupKey, spaceId: reg.v});
      proj.homes.set(groupKey, reg.v);
    }
  }
  const style = windowStyleValue(state.account.windowStyle);
  const alreadyCapsule = style === 'capsule' && CAPSULE_FRAME.has(proj.windowStyle);
  if (style && style !== proj.windowStyle && !alreadyCapsule) {
    ops.push({op: 'setWindowStyle', style});
  }
  if (state.account.popupShortcut && state.account.popupShortcut.v !== proj.popupShortcut) {
    ops.push({op: 'setPopupShortcut', shortcut: state.account.popupShortcut.v});
    proj.popupShortcut = state.account.popupShortcut.v;
  }
  const wantShortcuts = effectiveShortcuts(state.account.shortcuts);
  const keys = new Set([...Object.keys(wantShortcuts.overrides), ...Object.keys(proj.shortcuts.overrides)]);
  const overridesDiffer = [...keys].some(cmd => (wantShortcuts.overrides[cmd] ?? null) !== (proj.shortcuts.overrides[cmd] ?? null));
  if (overridesDiffer || !jsonEq(wantShortcuts.alwaysForAux, proj.shortcuts.alwaysForAux)) {
    ops.push({op: 'setShortcuts', overrides: wantShortcuts.overrides, alwaysForAux: wantShortcuts.alwaysForAux});
    proj.shortcuts = {overrides: Object.fromEntries(Object.entries(wantShortcuts.overrides).filter(([, v]) => v != null)),
      alwaysForAux: [...wantShortcuts.alwaysForAux]};
  }
  if (proj.themePresets !== null && state.account.themePresets) {
    const want = effectiveThemePresets(state.account.themePresets, proj.themePresets);
    const haveMap = new Map(proj.themePresets.map(p => [p.id, {name: p.name, tokens: p.tokens}]));
    const wantMap = new Map(want.map(p => [p.id, {name: p.name, tokens: p.tokens}]));
    const presetsDiffer = haveMap.size !== wantMap.size ||
      [...wantMap.entries()].some(([id, val]) => !jsonEq(haveMap.get(id), val));
    if (presetsDiffer) {
      ops.push({op: 'setThemePresets', presets: want});
      proj.themePresets = want;
    }
  }
  return {ops, reports};
}
// ---- drive file codec ----

/** gzip (level 6) of UTF-8 JSON, deterministic for the same document. Throws with code
 * AUX_ORG_TOO_LARGE past the drive's 2 MiB plaintext cap (`maxBytes`); the caller then retries without
 * bookmarks (bookmarksOmitted) or keeps the Space local. */
export function encodeOrganizationFile(doc, {maxBytes = MAX_PLAINTEXT_BYTES} = {}) {
  const plain = Buffer.from(JSON.stringify(doc), 'utf8');
  if (plain.length > MAX_EXPANDED_BYTES) {
    throw Object.assign(Error('organization JSON exceeds the 64 MiB expansion cap'), {code: 'AUX_ORG_TOO_LARGE'});
  }
  const bytes = gzipSync(plain, {level: 6});
  if (bytes.length > maxBytes) {
    throw Object.assign(Error(`organization gzip is ${bytes.length} bytes, over the ${maxBytes} Drive plaintext cap`), {code: 'AUX_ORG_TOO_LARGE'});
  }
  return bytes;
}

/** Unknown formats and corrupt/oversized files are protected from overwrite by the engine.
 * The Drive limit applies to gzip bytes; maxOutputLength bounds decompression before allocation. */
export function decodeOrganizationFile(bytes, {nowMs = Date.now(), maxBytes = MAX_PLAINTEXT_BYTES} = {}) {
  if (bytes.length > maxBytes) return {ok: false, reason: 'too-large'};
  let plain;
  try { plain = gunzipSync(bytes, {maxOutputLength: MAX_EXPANDED_BYTES}); }
  catch (error) { return {ok: false, reason: error.code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'corrupt'}; }
  let doc;
  try { doc = JSON.parse(plain.toString('utf8')); } catch { return {ok: false, reason: 'corrupt'}; }
  if (doc?.format === KEPT_FORMAT) return isCanonicalId(doc.spaceId) ? {ok: true, doc: keptSpaceDoc(doc.spaceId), clamped: 0, dropped: 0} : {ok: false, reason: 'invalid'};
  if (doc?.format !== SPACE_FORMAT && doc?.format !== ACCOUNT_FORMAT && doc?.format !== ROOTS_FORMAT) return {ok: false, reason: 'unknown-format'};
  const report = {clamped: 0, dropped: 0};
  const out = doc.format === SPACE_FORMAT ? sanitizeSpaceDoc(doc, nowMs, report)
    : doc.format === ROOTS_FORMAT ? sanitizeRootsDoc(doc, nowMs, report) : sanitizeAccountDoc(doc, nowMs, report);
  if (!out) return {ok: false, reason: 'invalid'};
  return {ok: true, doc: out, clamped: report.clamped, dropped: report.dropped};
}

function cleanClocked(reg, needValue, nowMs, report) {
  if (!reg || typeof reg !== 'object' || !Number.isSafeInteger(reg.t) || reg.t < 0 ||
      typeof reg.d !== 'string' || !reg.d || (needValue && !('v' in reg))) return null;
  const out = {...reg};
  if (out.t > nowMs + MAX_CLOCK_SKEW_MS) { out.t = nowMs; report.clamped++; }
  return out;
}

const cleanRegister = (reg, nowMs, report) => cleanClocked(reg, true, nowMs, report);
const cleanCreated = (clock, nowMs, report) => cleanClocked(clock, false, nowMs, report);

function cleanStringRegister(reg, limit, nowMs, report) {
  const out = cleanRegister(reg, nowMs, report);
  if (!out) return null;
  if (typeof out.v !== 'string' || out.v.length > limit) { report.dropped++; return null; }
  return out;
}

function cleanPos(pos, kind, nowMs, report) {
  const out = cleanRegister(pos, nowMs, report);
  if (!out) return null;
  const v = out.v;
  const bad = () => { report.dropped++; return null; };
  if (!v || typeof v !== 'object' || !isCanonicalId(v.spaceId) ||
      !(v.parentId === null || isCanonicalId(v.parentId)) || !isOrderKey(v.key)) return bad();
  if (kind === 'entry') {
    if (typeof v.pinned !== 'boolean') return bad();
    out.v = {spaceId: v.spaceId, pinned: v.pinned, parentId: v.parentId, key: v.key};
  } else {
    if (!['bar', 'other', 'mobile', 'space'].includes(v.root)) return bad();
    out.v = {spaceId: v.spaceId, root: v.root, parentId: v.parentId, key: v.key};
  }
  return out;
}

function cleanRecord(rec, kind, id, nowMs, report) {
  if (!rec || typeof rec !== 'object') return null;
  const out = {...rec};
  const created = cleanCreated(rec.created, nowMs, report);
  const alive = cleanRegister(rec.alive, nowMs, report);
  const pos = cleanPos(rec.pos, kind, nowMs, report);
  if (!created || !alive || !pos || typeof alive.v !== 'boolean' ||
      (kind === 'entry' ? !['tab', 'folder'].includes(rec.kind) : !['url', 'folder'].includes(rec.kind))) {
    report.dropped++;
    return null;
  }
  out.kind = rec.kind;
  out.created = created;
  out.alive = alive;
  out.pos = pos;
  if (rec.title !== undefined) {
    const title = cleanRegister(rec.title, nowMs, report);
    const valid = title && (kind === 'entry'
      ? title.v && typeof title.v === 'object' && typeof title.v.title === 'string' && title.v.title.length <= VALUE_LIMITS.title &&
        typeof title.v.mode === 'string'
      : typeof title.v === 'string' && title.v.length <= VALUE_LIMITS.title);
    if (valid) out.title = title; else { delete out.title; if (title) report.dropped++; }
  }
  if (rec.url !== undefined) {
    const url = cleanStringRegister(rec.url, VALUE_LIMITS.url, nowMs, report);
    if (url) out.url = url; else delete out.url;
  }
  if (kind === 'entry' && rec.keep !== undefined) {
    const keep = cleanRegister(rec.keep, nowMs, report);
    if (keep && typeof keep.v === 'boolean') out.keep = keep; else { delete out.keep; if (keep) report.dropped++; }
  }
  return out;
}

function cleanRecordMap(records, kind, nowMs, report) {
  const out = {};
  for (const [id, rec] of Object.entries(records ?? {})) {
    if (!isCanonicalId(id)) { report.dropped++; continue; }
    const clean = cleanRecord(rec, kind, id, nowMs, report);
    if (clean) out[id] = clean;
  }
  return out;
}

function sanitizeSpaceDoc(doc, nowMs, report) {
  if (!isCanonicalId(doc.spaceId) || !doc.space || typeof doc.space !== 'object' ||
      !isGroupKey(doc.space.groupKey)) return null;
  const out = {...doc, format: SPACE_FORMAT};
  const created = cleanCreated(doc.space.created, nowMs, report);
  if (!created) return null;
  const space = {groupKey: doc.space.groupKey, created};
  const name = cleanStringRegister(doc.space.name, VALUE_LIMITS.name, nowMs, report);
  if (name) space.name = name;
  const icon = cleanStringRegister(doc.space.icon, VALUE_LIMITS.icon, nowMs, report);
  if (icon) space.icon = icon;
  const order = cleanRegister(doc.space.order, nowMs, report);
  if (order && isOrderKey(order.v)) space.order = order;
  const theme = cleanRegister(doc.space.theme, nowMs, report);
  if (theme && (theme.v === null || (theme.v && typeof theme.v === 'object' && !Array.isArray(theme.v)))) space.theme = theme;
  const mode = cleanRegister(doc.space.mode, nowMs, report);
  if (mode && ['system', 'light', 'dark'].includes(mode.v)) space.mode = mode;
  out.space = space;
  out.entries = cleanRecordMap(doc.entries, 'entry', nowMs, report);
  out.bookmarks = cleanRecordMap(doc.bookmarks, 'bookmark', nowMs, report);
  out.bookmarksOmitted = doc.bookmarksOmitted === true;
  if (typeof out.writer !== 'object') out.writer = null;
  return out;
}

function sanitizeRootsDoc(doc, nowMs, report) {
  if (!isGroupKey(doc.groupKey) || doc.rootsId !== rootsSpaceId(doc.groupKey)) return null;
  return {format: ROOTS_FORMAT, rootsId: doc.rootsId, groupKey: doc.groupKey, writer: doc.writer && typeof doc.writer === 'object' ? doc.writer : null,
    bookmarks: cleanRecordMap(doc.bookmarks, 'bookmark', nowMs, report)};
}

function sanitizeAccountDoc(doc, nowMs, report) {
  const out = {...doc, format: ACCOUNT_FORMAT};
  const groups = {};
  for (const [key, g] of Object.entries(doc.groups ?? {})) {
    const created = cleanCreated(g?.created, nowMs, report);
    if (!isCanonicalId(key) || !created || g.isolated !== true) { report.dropped++; continue; }
    groups[key] = {isolated: true, created};
  }
  out.groups = groups;
  const spaces = {};
  for (const [id, s] of Object.entries(doc.spaces ?? {})) {
    const alive = cleanRegister(s?.alive, nowMs, report);
    if (!isCanonicalId(id) || !alive || typeof alive.v !== 'boolean' ||
        (alive.successorSpaceId !== undefined && alive.successorSpaceId !== null && !isCanonicalId(alive.successorSpaceId))) { report.dropped++; continue; }
    spaces[id] = {alive};
  }
  out.spaces = spaces;
  const bookmarkHome = {};
  for (const [key, reg] of Object.entries(doc.bookmarkHome ?? {})) {
    const clean = cleanRegister(reg, nowMs, report);
    if (!isGroupKey(key) || !clean || !isCanonicalId(clean.v)) { if (clean || reg) report.dropped++; continue; }
    bookmarkHome[key] = clean;
  }
  out.bookmarkHome = bookmarkHome;
  const windowStyle = cleanRegister(doc.windowStyle, nowMs, report);
  if (windowStyle && ['standard', 'capsule', 'glass'].includes(windowStyle.v)) {
    const {capsuleFrame, ...legacyStyle} = windowStyle;
    out.windowStyle = windowStyle.v === 'capsule' && (capsuleFrame === 'standard' || capsuleFrame === 'glass')
      ? windowStyle : legacyStyle;
  }
  else delete out.windowStyle;
  const popupShortcut = cleanRegister(doc.popupShortcut, nowMs, report);
  if (popupShortcut && (popupShortcut.v === null || typeof popupShortcut.v === 'string')) out.popupShortcut = popupShortcut;
  else delete out.popupShortcut;
  const overrides = {};
  for (const [cmd, reg] of Object.entries(doc.shortcuts?.overrides ?? {})) {
    const clean = cleanRegister(reg, nowMs, report);
    if (typeof cmd !== 'string' || !clean || !(clean.v === null || typeof clean.v === 'string')) { report.dropped++; continue; }
    overrides[cmd] = clean;
  }
  out.shortcuts = {overrides};
  const alwaysForAux = cleanRegister(doc.shortcuts?.alwaysForAux, nowMs, report);
  if (alwaysForAux && Array.isArray(alwaysForAux.v) && alwaysForAux.v.every(cmd => typeof cmd === 'string')) {
    out.shortcuts.alwaysForAux = alwaysForAux;
  }
  const spaceSync = {};
  for (const [id, reg] of Object.entries(doc.spaceSync ?? {})) {
    const clean = cleanRegister(reg, nowMs, report);
    if (!isCanonicalId(id) || !clean || typeof clean.v !== 'boolean') { report.dropped++; continue; }
    spaceSync[id] = clean;
  }
  // Absent and empty read alike, so an account an older build wrote is not written again only to add the field.
  out.spaceSync = spaceSync;
  if (doc.themePresets && typeof doc.themePresets === 'object' && !Array.isArray(doc.themePresets)) {
    const themePresets = {};
    for (const [id, reg] of Object.entries(doc.themePresets)) {
      const clean = cleanRegister(reg, nowMs, report);
      const v = clean?.v;
      const valid = clean && (v === null || (v && typeof v === 'object' && !Array.isArray(v) &&
        typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 64 &&
        v.tokens && typeof v.tokens === 'object' && !Array.isArray(v.tokens)));
      if (!isCanonicalId(id) || !valid) { report.dropped++; continue; }
      themePresets[id] = clean;
    }
    if (Object.keys(themePresets).length) out.themePresets = themePresets;
    else delete out.themePresets;
  } else {
    delete out.themePresets;
  }
  if (typeof out.writer !== 'object') out.writer = null;
  return out;
}
