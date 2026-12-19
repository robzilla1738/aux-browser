/* See THIRD_PARTY.md for applicable source credits. */
import {readFile, writeFile, rename, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {clockAfter, compareClocks, maxClockOfState, mergeOrganization, organizationFiles, normalizeOrganization,
  planOrganizationOps, encodeOrganizationFile, decodeOrganizationFile, register, windowStyleValue, effectiveThemePresets,
  KEPT_FORMAT, MAX_PLAINTEXT_BYTES, PLAIN_ROOTS, ROOTS_FORMAT, SPACE_FORMAT, SPACE_TOMBSTONE_MS, keptSpaceDoc, keptSpaces, rootsIds, rootsSpaceId} from './organizationSyncMerge.mjs';
import {stampOrganizationExport, stampSpaceSync} from './organizationSyncExport.mjs';
import {SET_ASIDE_RETRY_MS, isSent, planningState, readRefusals, revisionOf, withSetAside} from './organizationSyncSetAside.mjs';

const ROOT = 'browser/organization/v1/';
const ACCOUNT = `${ROOT}account.json.gz`;
const spacePath = id => `${ROOT}spaces/${id}.json.gz`;
const rootsPath = id => `${ROOT}roots/${id}.json.gz`;
const spaceOfPath = path => /^browser\/organization\/v1\/spaces\/(.+)\.json\.gz$/.exec(path)?.[1];
/** Where a decoded file belongs: a group's roots file, a Space's file (or its stub), or the account file. */
const pathOf = doc => doc.format === ROOTS_FORMAT ? rootsPath(doc.rootsId) : doc.spaceId ? spacePath(doc.spaceId) : ACCOUNT;
const SETTINGS_FIELDS = ['windowStyle', 'popupShortcut', 'shortcuts', 'themePresets'];
const isSettingsOp = op => ['setWindowStyle', 'setPopupShortcut', 'setShortcuts', 'setThemePresets'].includes(op.op);
const settingsFields = value => Object.fromEntries(SETTINGS_FIELDS.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const settingsExport = value => ({...settingsFields(value), groups: [], spaces: [], deletedSpaces: []});
const isKeptStub = doc => doc?.format === KEPT_FORMAT;
const isStale = error => error.status === 412 || error.code === 'STALE_BASE' || /\bSTALE_BASE\b/.test(error.message);
/** The browser isn't there to read or apply organization state yet (at launch, before its extension
 * bridge connects, or before the profile shows the account's sign-in): not an error, a short wait. The
 * browser's own refusal arrives as text naming the code. */
const BROWSER_NOT_READY = 'BROWSER_NOT_READY';
const isNotReady = error => error.code === BROWSER_NOT_READY || /\bBROWSER_NOT_READY\b/.test(error.message);
const READY_RETRY_MS = [2000, 5000, 10000, 30000];
/** The browser refused an operation of the pass. The error's message names the operation and native's code for the log;
 * the status says it in words. */
const APPLY_REJECTED = 'ORGANIZATION_APPLY_REJECTED';
/** What the status says for a failure with one of these codes; the log keeps the message. */
const PERSON_TEXT = {
  [APPLY_REJECTED]: 'Some Spaces, pins or bookmarks couldn’t be added to this Mac. Aux tries again on its own.',
  STATE_FILE_INVALID: 'Spaces, pins and bookmarks don’t sync on this Mac: Aux can’t read the sync record it keeps for them, and leaves it as it is. Send feedback so it can be fixed.',
  SPACE_CHOICES_INVALID: 'Spaces, pins and bookmarks don’t sync on this Mac: Aux can’t read which Spaces you keep on this Mac, so it uploads none of them. Send feedback so it can be fixed.',
  SPACE_GROUP_CHANGED: 'A Space here changed whether it shares sign-ins, which sync can’t carry. Change it back, or duplicate the Space with the setting you want.',
  // The browser's Spaces moved while a pass applied to them: the next pass applies again from what is there.
  STALE_BASE: 'Spaces or pins changed on this Mac while they synced. Aux tries again on its own.',
};
const PROTECTED_TEXT = 'Some synced Spaces couldn’t be read on this Mac.';
const SIGN_IN_TEXT = 'This browser isn’t signed in to your Aux account. Sign in again to sync Spaces, pins and bookmarks.';
/** Longer than the browser takes to show a sign-in it applies (it holds the binding while organization writes finish). */
const SIGN_IN_PATIENCE_MS = 2 * 60 * 1000;
const setAsideText = count => `Sync couldn’t add ${count} item${count === 1 ? '' : 's'} to this Mac.`;
const MAX_ROUNDS = 4;
const POLL_MS = 60000, SAFETY_PASS_MS = 10 * 60000;
/** Pending reasons a poll can wait out without a pass: they change only with the remote content (a new head),
 * a local change (an event) or their retry time. */
const QUIET_PENDING = new Set(['protected', 'space-limit', 'too-large', 'rate', 'quota']);

/** The engine's phase (SM-04). `waiting` is the browser not being there yet: shown as syncing, never as
 * success or failure. `skip` is a poll that found nothing to do. Effects: `ready-retry` after a wait,
 * `retry-due` for pending writes with a retry time, `cancel-retry` when a pass begins, `cancel-timers` on stop. */
export const SYNC_PHASES = Object.freeze(['off', 'idle', 'syncing', 'waiting', 'pending', 'synced', 'error']);
const RESTING = {pass: 'syncing', disabled: 'off', stop: 'off'};
const SYNC_MOVES = Object.freeze({
  off: {...RESTING, start: 'idle'},
  idle: {...RESTING, start: 'idle'},
  // A pass that met a stale base runs again inside the same syncing phase.
  syncing: {pass: 'syncing', synced: 'synced', pending: 'pending', 'not-ready': 'waiting', failed: 'error', disabled: 'off', stop: 'off'},
  waiting: {...RESTING, start: 'waiting'},
  pending: {...RESTING, start: 'pending', skip: 'pending'},
  synced: {...RESTING, start: 'synced', skip: 'synced'},
  error: {...RESTING, start: 'error'},
});
const SYNC_EFFECTS = Object.freeze({pass: ['cancel-retry'], 'not-ready': ['ready-retry'], pending: ['retry-due'], disabled: ['cancel-timers'], stop: ['cancel-timers']});
/** `{phase, effects}` after `event`; an illegal move keeps the phase and says so. */
export function stepSync(phase, event) {
  const next = SYNC_MOVES[phase]?.[event];
  if (!next) return {phase, effects: [], illegal: true};
  return {phase: next, effects: SYNC_EFFECTS[event] ?? []};
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const documents = state => {
  const files = organizationFiles(state);
  return {accounts: [files.account], spaces: [...files.spaces.values()], roots: [...files.roots.values()]};
};

// Keep the old settings checkpoint before the Spaces worker advances its own
// export. Both workers can then migrate without an ordering-dependent reset.
function settingsSeed(saved) {
  return {version: 2, scope: 'settings', userId: saved.userId, generation: saved.generation,
    deviceId: saved.deviceId, lastSeenT: saved.lastSeenT,
    base: mergeOrganization({accounts: [{...saved.base.account, groups: {}, spaces: {}, bookmarkHome: {}}]}),
    lastExport: saved.lastExport ? settingsExport(saved.lastExport) : null, files: {}, pending: {}};
}

function restoreSettings(current, remote) {
  const overrides = Object.fromEntries(Object.entries(remote.shortcuts?.overrides ?? {}).map(([key, value]) => [key, value.v]));
  const style = windowStyleValue(remote.windowStyle);
  const remotePresets = remote.themePresets ? effectiveThemePresets(remote.themePresets, current.themePresets) : undefined;
  const before = {...settingsExport(current), windowStyle: style, popupShortcut: remote.popupShortcut?.v,
    shortcuts: {overrides, alwaysForAux: remote.shortcuts?.alwaysForAux?.v},
    ...(remotePresets !== undefined ? {themePresets: remotePresets} : {})};
  const next = {...settingsExport(current), shortcuts: {...current.shortcuts,
    overrides: {...current.shortcuts?.overrides, ...overrides}}};
  if (style) next.windowStyle = style;
  if (remote.popupShortcut) next.popupShortcut = remote.popupShortcut.v;
  if (remote.shortcuts?.alwaysForAux) next.shortcuts.alwaysForAux = remote.shortcuts.alwaysForAux.v;
  if (remotePresets !== undefined) {
    const merged = new Map((current.themePresets ?? []).map(p => [p.id, p]));
    for (const p of remotePresets) merged.set(p.id, p);
    next.themePresets = [...merged.values()];
  }
  return {before, current: next};
}

function preserveOtherCategory(previous, next, scope) {
  if (scope === 'all') return next;
  const result = {...next};
  for (const field of scope === 'spaces' ? SETTINGS_FIELDS : ['groups', 'spaces', 'bookmarkHome', 'spaceSync']) {
    if (previous?.[field] !== undefined) result[field] = previous[field];
    else if (field === 'shortcuts') result[field] = {overrides: {}};
    else if (['groups', 'spaces', 'bookmarkHome'].includes(field)) result[field] = {};
    else delete result[field];
  }
  return result;
}

// Keep opaque future fields while allowing known fields (including expired records) to disappear.
function preserveUnknownFields(previous, next) {
  if (!previous) return next;
  const out = {...previous, ...next};
  if (next.space) out.space = {...previous.space, ...next.space};
  if (next.shortcuts) out.shortcuts = {...previous.shortcuts, ...next.shortcuts};
  const known = new Set(['kind', 'created', 'alive', 'pos', 'title', 'url', 'keep']);
  for (const bucket of ['entries', 'bookmarks']) {
    if (!next[bucket]) continue;
    out[bucket] = Object.fromEntries(Object.entries(next[bucket]).map(([id, record]) => [id, {
      ...Object.fromEntries(Object.entries(previous[bucket]?.[id] ?? {}).filter(([key]) => !known.has(key))), ...record,
    }]));
  }
  return out;
}

export function resetGroups(current, answered = {}) {
  return new Map((current.groups ?? []).filter(group => group.contentLoaded && group.resetId && answered[group.groupKey] !== group.resetId)
    .map(group => [group.groupKey, group.resetId]));
}

/** The last accepted export without the reset groups' Spaces. Stamped against this, a Space the group no
 * longer shows is not a deletion: it stays alive in the base and the plan gives it back, as a first restore would. */
export function forgetResetGroups(before, groups) {
  if (!before || !groups.size) return before;
  return {...before, spaces: before.spaces.filter(space => !groups.has(space.groupKey))};
}

export function carryLoadedContent(current, before) {
  const old = new Map((before?.spaces ?? []).map(s => [s.spaceId, s]));
  const loaded = new Set(current.groups.filter(g => g.contentLoaded).map(g => g.groupKey));
  return {...current, spaces: current.spaces.map(space => {
    if (loaded.has(space.groupKey) || !old.has(space.spaceId)) return space;
    const previous = old.get(space.spaceId);
    return {...previous, ...space};
  })};
}

/** The Spaces kept once this pass's choices are stamped: the account's registers as this Mac's record and the remote files
 * hold them, with the choices made here since the last accepted export stamped over them (as the export stamp does). */
export function keptAfterChoices(base, remoteAccounts, before, current, clock) {
  const view = mergeOrganization({accounts: [...documents(base).accounts, ...remoteAccounts]});
  stampSpaceSync(view, before, current, new Set(current.spaces.map(space => space.spaceId)), clock);
  return keptSpaces(view.account);
}

/** Spaces in the browser's order: each one's `afterSpaceId` names the Space before it. */
function inOrder(spaces) {
  const next = new Map(spaces.map(space => [space.afterSpaceId ?? null, space])), out = [];
  for (let space = next.get(null); space && !out.includes(space); space = next.get(space.spaceId)) out.push(space);
  return [...out, ...spaces.filter(space => !out.includes(space))];
}

/** The bookmarks bar, Other and Mobile are the account's, not the home Space's: when this Mac's home Space for a group is
 * kept, they sync as the roots of a Space of the group that syncs (the account's home when it is one this Mac has, else
 * the first in the browser's order), or, when none of its Spaces syncs, at the group's roots id (its roots file). Group
 * key → {from: the kept home here, to: that Space or roots id}. */
export function rootHomes(current, kept, accountHomes = {}) {
  const homes = {};
  for (const home of current.spaces.filter(space => space.bookmarkHome && kept.has(space.spaceId))) {
    const candidates = inOrder(current.spaces).filter(space => space.groupKey === home.groupKey && !kept.has(space.spaceId));
    const to = (candidates.find(space => space.spaceId === accountHomes[home.groupKey]?.v) ?? candidates[0])?.spaceId;
    homes[home.groupKey] = {from: home.spaceId, to: to ?? rootsSpaceId(home.groupKey)};
  }
  return homes;
}

/** An export as the account sees it under `homes`: each kept home's plain-root bookmarks are the roots of the Space that
 * holds them for the account, which is the group's home, or are held at the group's roots id (`rootSlots`). The browser
 * keeps them where they are. */
export function withRootHomes(exported, homes) {
  if (!exported || !Object.keys(homes ?? {}).length) return exported;
  const out = {...exported, spaces: exported.spaces.map(space => ({...space})), rootSlots: [...exported.rootSlots ?? []]};
  const plain = rows => rows.filter(row => PLAIN_ROOTS.has(row.root));
  for (const [group, {from, to}] of Object.entries(homes)) {
    const source = out.spaces.find(space => space.spaceId === from);
    if (!source || source.groupKey !== group) continue;
    if (to === rootsSpaceId(group)) {
      out.rootSlots.push({spaceId: to, groupKey: group, ...Array.isArray(source.bookmarks) ? {bookmarks: plain(source.bookmarks)} : {}});
    } else {
      const target = out.spaces.find(space => space.spaceId === to);
      if (!target || target.groupKey !== group) continue;
      if (Array.isArray(source.bookmarks) && Array.isArray(target.bookmarks))
        target.bookmarks = [...target.bookmarks.filter(row => !PLAIN_ROOTS.has(row.root)), ...plain(source.bookmarks)];
      target.bookmarkHome = true;
    }
    if (Array.isArray(source.bookmarks)) source.bookmarks = source.bookmarks.filter(row => !PLAIN_ROOTS.has(row.root));
    source.bookmarkHome = false;
  }
  return out;
}

/** The merged state as the browser here holds it under `homes`, for planning: the bar, Other and Mobile of a group whose
 * home here is kept are in that home, wherever the account has them (a Space that syncs, or the group's roots id), and
 * that home stays the group's. */
export function inBrowser(merged, homes) {
  const entries = Object.entries(homes ?? {});
  if (!entries.length) return merged;
  const out = {...merged, bookmarks: {...merged.bookmarks}, account: {...merged.account, bookmarkHome: {...merged.account.bookmarkHome}}};
  const roots = rootsIds(merged), home = new Map(entries.map(([group, {from}]) => [group, from]));
  for (const [group, {from}] of entries) out.account.bookmarkHome[group] = {...out.account.bookmarkHome[group], v: from};
  for (const [id, rec] of Object.entries(merged.bookmarks)) {
    const pos = rec.pos?.v;
    if (!pos || !PLAIN_ROOTS.has(pos.root)) continue;
    const to = home.get(roots.get(pos.spaceId) ?? merged.spaces[pos.spaceId]?.groupKey);
    if (to && to !== pos.spaceId) out.bookmarks[id] = {...rec, pos: {...rec.pos, v: {...pos, spaceId: to}}};
  }
  return out;
}

/** Kept Spaces (their account `spaceSync` register is false) are this Mac's own: what the merge holds for them is what
 * this Mac holds (`local`), whatever another Mac or the account says: the Space, its liveness in the account, and its pins
 * and bookmarks (by where either side places them). The one exception is a newer placement out of a kept Space into one
 * that syncs, made here or on another Mac that keeps it: the record then syncs from where it went. */
export function keepLocal(merged, local, kept) {
  const out = structuredClone(merged);
  for (const id of kept) {
    if (local.spaces[id]) out.spaces[id] = structuredClone(local.spaces[id]); else delete out.spaces[id];
    if (local.account.spaces[id]) out.account.spaces[id] = structuredClone(local.account.spaces[id]); else delete out.account.spaces[id];
  }
  for (const kind of ['entries', 'bookmarks']) {
    for (const id of new Set([...Object.keys(out[kind]), ...Object.keys(local[kind])])) {
      const mine = local[kind][id], theirs = out[kind][id];
      const mineKept = kept.has(mine?.pos?.v.spaceId), theirsKept = kept.has(theirs?.pos?.v.spaceId);
      if (!mineKept && !theirsKept) continue;
      if (mineKept && theirs?.pos && !theirsKept && compareClocks(theirs.pos, mine.pos) > 0) continue;
      if (mine) out[kind][id] = structuredClone(mine); else delete out[kind][id];
    }
  }
  return out;
}

/** `local` without the kept Spaces this Mac no longer has: one this pass stamped as deleted here, or one this Mac never
 * held. A kept Space's deletion is this Mac's own, so nothing of it stays to be merged, and if the Space syncs again it
 * comes back as any Space would. A kept Space of a group that started again is not gone: this Mac's record of it restores
 * it, as sync restores the group's other Spaces. */
export function forgetKeptGone(local, kept, {shown, base, resets, clock}) {
  const here = new Set(shown.spaces.map(space => space.spaceId));
  const gone = new Set([...kept].filter(id => {
    if (here.has(id)) return false;
    if (!base.spaces[id]) return true;
    if (resets.has(base.spaces[id].groupKey)) return false;
    const alive = local.account.spaces[id]?.alive;
    return alive?.v === false && alive.t === clock.t && alive.d === clock.d;
  }));
  if (!gone.size) return local;
  const out = structuredClone(local);
  for (const id of gone) { delete out.spaces[id]; delete out.account.spaces[id]; }
  for (const kind of ['entries', 'bookmarks']) {
    for (const [id, record] of Object.entries(out[kind])) if (gone.has(record.pos?.v.spaceId)) delete out[kind][id];
  }
  return out;
}

/** The account file without what only kept Spaces hold. Whatever the account already says of a kept Space (a liveness
 * register, a bookmark home naming it) goes back unchanged: this Mac adds nothing of it, and rewriting a value another build
 * wrote would only have that build write it again. An isolated group none of whose Spaces syncs is left out, unless the
 * account already has it. */
export function withoutKept(account, kept, merged, remoteAccount) {
  if (!kept.size) return account;
  const out = {...account, spaces: {...account.spaces}, bookmarkHome: {...account.bookmarkHome}, groups: {...account.groups}};
  for (const id of kept) {
    if (remoteAccount?.spaces?.[id]) out.spaces[id] = remoteAccount.spaces[id]; else delete out.spaces[id];
  }
  for (const [group, reg] of Object.entries(out.bookmarkHome)) {
    if (!kept.has(reg?.v)) continue;
    if (remoteAccount?.bookmarkHome?.[group]) out.bookmarkHome[group] = remoteAccount.bookmarkHome[group]; else delete out.bookmarkHome[group];
  }
  for (const group of Object.keys(out.groups)) {
    const members = Object.entries(merged.spaces).filter(([, space]) => space.groupKey === group).map(([id]) => id);
    if (!remoteAccount?.groups?.[group] && members.length && members.every(id => kept.has(id))) delete out.groups[group];
  }
  return out;
}

/** The `spaceSync` registers the account has let go since this Mac last read it (`seen`): there then, gone now. Only a
 * `true` register lapses, so one that is gone was a choice to sync that aged out, and every Mac's record of an older choice
 * for that Space is spent with it. Without the account file (unreadable, or not there) nothing is known to be gone. */
export function droppedRegisters(seen, account) {
  if (!seen || !account) return new Map();
  return new Map(Object.entries(seen.spaceSync ?? {}).filter(([id]) => !account.spaceSync?.[id]));
}

/** `base` without the registers the account has let go: the ones it held then, or older. A register of this Mac's own that
 * is newer (a choice stamped here that has not reached the account yet) stays. */
export function withoutDropped(base, dropped) {
  const registers = base.account.spaceSync ?? {};
  const spent = [...dropped].filter(([id, seen]) => registers[id] && compareClocks(registers[id], seen) <= 0);
  if (!spent.length) return base;
  const out = {...base, account: {...base.account, spaceSync: {...registers}}};
  for (const [id] of spent) delete out.account.spaceSync[id];
  return out;
}

/** The account's `spaceSync` registers after this pass, in `merged`. A `false` register never lapses: a Space kept on its
 * Macs stays kept until someone turns its sync back on. A `true` one lasts SPACE_TOMBSTONE_MS after it was written, and
 * a Space without a register syncs, so its lapsing changes nothing. A choice made on this Mac to keep a Space it has is
 * written again when the account holds no register for it and has not let one go since this Mac last read it (`dropped`):
 * this Mac's own record alone never brings a choice back. `held` is the Spaces this Mac shows; `choices` the choices
 * made here. */
export function settleSpaceSync(merged, {held, choices, dropped, nowMs, clock}) {
  const registers = merged.account.spaceSync ?? {};
  for (const [id, reg] of Object.entries(registers)) if (reg.v === true && nowMs - reg.t > SPACE_TOMBSTONE_MS) delete registers[id];
  for (const [id, choice] of Object.entries(choices ?? {})) {
    if (!choice.sync && held.has(id) && !registers[id] && !dropped.has(id)) registers[id] = register(false, clock);
  }
  merged.account.spaceSync = registers;
  return merged;
}

/** The choices made here that are done with: a Space this Mac no longer has (neither shown nor alive in its record), a
 * choice another Mac has since changed (the account's register differs and was written after it), a choice to sync whose
 * register lapsed (a Space without one syncs), and one whose register the account has let go. */
export function spentChoices(choices, {shown, merged, dropped}) {
  const here = new Set(shown.spaces.map(space => space.spaceId));
  return Object.fromEntries(Object.entries(choices ?? {}).filter(([id, choice]) => {
    if (!here.has(id) && !(merged.spaces[id] && merged.account.spaces[id]?.alive?.v !== false)) return true;
    const reg = merged.account.spaceSync?.[id];
    if (!reg) return choice.sync || dropped.has(id);
    return reg.v !== choice.sync && reg.t > choice.setAt;
  }));
}

/** io.identity returns {userId, createdAt, generation, enabled}; every change invalidates work.
 * io.drive uses the supplied encrypted head/download/put/delete functions, never raw ciphertext.
 * io.native implements the explicit organization bridge commands on a regular profile. */
/** write(action): runs each write of the state file, so a host can admit it (Aux's daemon: its write boundary).
 * maxFileBytes: the Drive's cap on a file's gzip bytes (a test sets a smaller one, so a Space goes over it with fewer bookmarks). */
export function createOrganizationSync({statePath, identity, drive, native, now = Date.now, scope = 'all', legacyStatePath, log = () => {}, trace = () => {}, onSettled = () => {}, write = action => action(),
  maxFileBytes = MAX_PLAINTEXT_BYTES}) {
  if (!['all', 'spaces', 'settings'].includes(scope)) throw Error('Unknown organization sync scope');
  let queue = Promise.resolve(), timer, poll, state, incarnation, epoch = 0, waiting, retry, waits = 0;
  let confirmed = new Set();
  /** Since when the browser's profile has not shown the account's sign-in, while that is all the pass waits on. */
  let signInSince = null;
  /** The state file as last read or written; a write that would change nothing is skipped. */
  let persisted;
  /** A local change arrived since the last full pass, or no full pass has run since the engine loaded. */
  let dirty = true, lastFullPass = -Infinity;
  let phase = 'idle';
  const illegal = new Set();
  /** Moves the engine and runs the move's effects. Timers are named by the epoch they were set in, so a
   * timer from before a stop never fires a pass. */
  const move = event => {
    const result = stepSync(phase, event);
    if (result.illegal && !illegal.has(`${phase}:${event}`)) {
      illegal.add(`${phase}:${event}`);
      log('Organization sync: illegal move', {scope, phase, event});
    }
    phase = result.phase;
    for (const effect of result.effects) {
      if (effect === 'cancel-retry') { clearTimeout(waiting); clearTimeout(retry); }
      if (effect === 'cancel-timers') { clearTimeout(timer); clearTimeout(waiting); clearTimeout(retry); }
      if (effect === 'ready-retry') schedule('waiting', READY_RETRY_MS[Math.min(waits++, READY_RETRY_MS.length - 1)], 'ready');
      if (effect === 'retry-due') {
        const due = Math.min(...Object.values(status.pending).map(entry => entry.retryAt).filter(Number.isFinite));
        if (Number.isFinite(due)) schedule('retry', Math.max(0, due - now()) + 100, 'retry');
      }
    }
    return result;
  };
  /** A started engine's own retries; an engine nobody started runs only the passes it is asked for. */
  const schedule = (slot, delayMs, reason) => {
    if (!poll) return;
    const at = epoch, handle = setTimeout(() => { if (at === epoch) void trigger(reason).catch(() => {}); }, delayMs);
    handle.unref?.();
    if (slot === 'waiting') { clearTimeout(waiting); waiting = handle; } else { clearTimeout(retry); retry = handle; }
  };
  /** Path, sha256 and identity of content that failed to decode; in memory, so a restart retries it. */
  const undecodable = new Set();
  let status = {status: 'idle', lastSynced: null, error: null, hasRemoteData: null, restore: {completed: 0, total: 0}, pending: {}};
  const token = () => JSON.stringify([epoch, identity()]);
  const check = expected => {
    if (expected !== token() || !identity()?.enabled) throw Object.assign(Error('Organization account changed'), {code: 'ACCOUNT_CHANGED'});
  };
  const io = async (expected, action) => {
    check(expected);
    const result = await action();
    check(expected);
    return result;
  };
  async function load(expected) {
    if (incarnation === expected && state) return;
    let saved, text;
    const account = identity();
    try { saved = JSON.parse(text = await io(expected, () => readFile(statePath, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    persisted = text;
    if (!saved && legacyStatePath) {
      let legacy;
      try { legacy = JSON.parse(await io(expected, () => readFile(legacyStatePath, 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (legacy && (![1, 2].includes(legacy.version) || legacy.version === 2 && !['all', 'spaces'].includes(legacy.scope) ||
          legacy.userId !== account.userId || !legacy.base || !legacy.deviceId))
        throw Object.assign(Error('Invalid legacy organization state file; preserved without overwrite'), {code: 'STATE_FILE_INVALID'});
      if (legacy?.settingsBaseline) saved = legacy.settingsBaseline;
      else if (legacy?.version === 1 || legacy?.scope === 'all') saved = settingsSeed(legacy);
    }
    if (saved && (![1, 2].includes(saved.version) || saved.version === 2 && saved.scope !== scope || saved.userId !== account.userId || !saved.base || !saved.deviceId))
      throw Object.assign(Error('Invalid organization state file; preserved without overwrite'), {code: 'STATE_FILE_INVALID'});
    state = saved ?? {version: 2, scope, userId: account.userId, generation: account.generation,
      deviceId: randomUUID(), lastSeenT: 0, base: mergeOrganization(), lastExport: null, files: {}, pending: {}};
    if (state.version === 1) state = {...state, version: 2, scope,
      ...(scope === 'spaces' ? {settingsBaseline: settingsSeed(state)} : {})};
    if (state.generation !== account.generation) {
      state = {...state, generation: account.generation, files: {}, headRevision: null};
    }
    incarnation = expected;
    dirty = true;
    // Set-asides are tried again once in each run of this engine (Aux starting, a sign-in, sync turned on).
    confirmed = new Set();
  }
  /** Writes the state file when it changed; a failed write leaves it for the next one. */
  async function persist(expected) {
    const text = JSON.stringify(state);
    if (text === persisted) return;
    await io(expected, () => write(() => mkdir(dirname(statePath), {recursive: true})));
    const temporary = `${statePath}.${randomUUID()}.tmp`;
    await io(expected, () => write(() => writeFile(temporary, text, {mode: 0o600})));
    await io(expected, () => write(() => rename(temporary, statePath)));
    persisted = text;
  }
  /** Whether a poll can skip its pass: nothing local changed, the head and every in-scope file are as the last
   * pass left them, anything pending can wait, and the safety pass isn't due. With `inbox`, operations in the
   * browser's inbox can wait too, and the files alone say the Drive is as it was: this engine's own writes
   * moved the head after the pass read it. */
  function quiet(head, inbox = false) {
    if (dirty || !state.lastExport || !inbox && state.headRevision !== head.revision || now() - lastFullPass >= SAFETY_PASS_MS) return false;
    if (!Object.values(state.pending).every(entry => (QUIET_PENDING.has(entry.reason) || inbox && entry.reason === 'native-inbox') && !(entry.retryAt <= now()))) return false;
    const inScope = head.files.filter(entry => scope === 'settings' ? entry.path === ACCOUNT : entry.path.startsWith(ROOT));
    const listed = new Set(inScope.map(entry => entry.path));
    const known = entry => state.files[entry.path]?.sha256 === entry.sha256 ||
      state.pending[entry.path]?.reason === 'protected' && undecodable.has(JSON.stringify([entry.path, entry.sha256, identity()]));
    return inScope.every(known) && Object.keys(state.files).every(path => listed.has(path));
  }
  /** Whether a poll finds the browser still working through its inbox and nothing else to do. The browser applies
   * those operations by itself; a pass meanwhile would plan every one again for the groups it has not finished
   * (their content is not exported until then) and queue them behind the ones already there. The count shown
   * follows the inbox down. */
  async function inboxHolds(expected, head) {
    if (!state.pending['native-inbox'] || !quiet(head, true)) return false;
    const held = (await io(expected, () => native.export())).pendingOperations ?? 0;
    if (!Number.isSafeInteger(held) || held <= 0) return false;
    const {completed, total} = status.restore;
    status = {...status, pending: {...status.pending, 'native-inbox': {reason: 'native-inbox', count: held}},
      restore: {completed: Math.max(completed, total - held), total}};
    return true;
  }
  /** After a failure that came once native batches had applied: if nothing else changed the browser since
   * the last of them, what it now exports is the merged state's doing, so it becomes the accepted export and
   * the next pass stamps no remote value as a local edit. Files and the head stay as they were. */
  async function checkpoint(expected, merged, current, revision, homes, unsent) {
    const applied = carryLoadedContent(await io(expected, () => native.export()), current);
    if (applied.exportRevision !== revision) return;
    // The reset stays unanswered: the next pass again takes what the group shows as restored, not edited. The choices are
    // the ones the pass stamped, as in a pass that finishes.
    state = {...state, base: merged, lastExport: {...applied, spaceSync: current.spaceSync}, rootHomes: homes, unsentBookmarks: [...unsent]};
    await persist(expected);
  }
  async function pass(expected, reason) {
    await load(expected);
    // Always read before stamping: first-sign-in clocks must dominate remote clocks.
    const head = await io(expected, () => drive.head());
    if ((reason === 'poll' || reason === 'inbox') && (phase === 'synced' || phase === 'pending') &&
        (quiet(head) || await inboxHolds(expected, head))) return 'skip';
    const shown = phase;
    move('pass');
    status = {...status, status: shown === 'synced' ? 'synced' : 'syncing', waiting: false, error: null};
    const remote = {accounts: [], spaces: [], roots: []}, protectedPaths = new Set();
    const files = {};
    for (const entry of head.files.filter(e => scope === 'settings' ? e.path === ACCOUNT : e.path.startsWith(ROOT))) {
      const previous = state.files[entry.path];
      // Spec pass step 3: only a new or changed path is downloaded and decoded. An unchanged one reuses
      // the doc decoded when it arrived, so its clamped clocks stay put instead of moving with `now`.
      let decoded = previous?.sha256 === entry.sha256 && previous.doc ? {ok: true, doc: structuredClone(previous.doc)} : null;
      // Content that failed to decode stays protected without a download until its bytes, the account or
      // its key generation change. A download or decryption error is never remembered: it retries.
      const failure = JSON.stringify([entry.path, entry.sha256, identity()]);
      if (!decoded && undecodable.has(failure)) { protectedPaths.add(entry.path); continue; }
      if (!decoded) {
        let bytes;
        try {
          bytes = await io(expected, () => drive.download(entry.path));
        } catch (error) {
          check(expected);
          if (error.code === 'ACCOUNT_CHANGED') throw error;
          protectedPaths.add(entry.path);
          continue;
        }
        try { decoded = decodeOrganizationFile(bytes, {nowMs: now(), maxBytes: maxFileBytes}); }
        catch { decoded = {ok: false}; }
      }
      if (!decoded.ok || pathOf(decoded.doc) !== entry.path) {
        undecodable.add(failure);
        protectedPaths.add(entry.path);
        continue;
      }
      files[entry.path] = {sha256: entry.sha256, doc: decoded.doc,
        ...(previous?.sha256 === entry.sha256 && previous.writtenAt !== undefined ? {writtenAt: previous.writtenAt} : {})};
      // A kept Space's stub holds no content: known, so not protected, and never merged.
      if (isKeptStub(decoded.doc)) continue;
      remote[decoded.doc.format === ROOTS_FORMAT ? 'roots' : decoded.doc.spaceId ? 'spaces' : 'accounts'].push(decoded.doc);
      state.lastSeenT = Math.max(state.lastSeenT, decoded.doc.writer?.t ?? 0);
    }
    state.lastSeenT = Math.max(state.lastSeenT, maxClockOfState(mergeOrganization(remote))?.t ?? 0);
    const current = carryLoadedContent(await io(expected, () => native.export()), state.lastExport);
    const clock = clockAfter({t: state.lastSeenT}, now(), state.deviceId);
    // The choices the account has let go since this Mac last read it are gone from this Mac's record too.
    const dropped = scope === 'settings' ? new Map() : droppedRegisters(state.files[ACCOUNT]?.doc, files[ACCOUNT]?.doc);
    const base = withoutDropped(state.base, dropped);
    state.lastSeenT = clock.t;
    // Kept Spaces, the choices made here in this pass included. The content of one is never taken in, here or below
    // (keepLocal holds this Mac's own).
    const kept = scope === 'settings' ? new Set() : keptAfterChoices(base, remote.accounts, state.lastExport, current, clock);
    remote.spaces = remote.spaces.filter(doc => !kept.has(doc.spaceId));
    if (state.hasRemoteData === undefined) state.hasRemoteData = scope === 'settings'
      ? remote.accounts.some(account => account.windowStyle || account.popupShortcut ||
          account.shortcuts?.alwaysForAux || Object.keys(account.shortcuts?.overrides ?? {}).length ||
          Object.keys(account.themePresets ?? {}).length)
      : remote.spaces.length > 0;
    status.hasRemoteData = state.hasRemoteData;
    const remoteState = mergeOrganization(remote);
    // The bar, Other and Mobile of a group whose home here is kept sync as another Space's (rootHomes); the browser's own
    // export is seen through that, and the last accepted export through what the last pass used; plans are made in the
    // browser's terms (inBrowser).
    const homes = scope === 'settings' ? {} : rootHomes(current, kept,
      mergeOrganization({accounts: [...documents(base).accounts, ...remote.accounts]}).account.bookmarkHome);
    const seen = withRootHomes(current, homes);
    let stampingExport = seen, seed;
    const alive = (from, group) => Object.entries(from.spaces)
      .filter(([id, space]) => space.groupKey === group && from.account.spaces[id]?.alive?.v !== false)
      .sort((a, b) => (a[1].order?.v ?? '').localeCompare(b[1].order?.v ?? ''));
    const blank = space => Array.isArray(space.entries) && !space.entries.length && Array.isArray(space.bookmarks) && !space.bookmarks.length && !space.theme;
    // A group that started again shows one new empty Space where its Spaces were. Those are restored, and
    // the placeholder goes once they are back, exactly as the seed of a first restore does.
    const resets = scope === 'settings' || !state.lastExport ? new Map() : resetGroups(current, state.resets);
    const placeholders = [];
    for (const group of resets.keys()) {
      const shown = current.spaces.filter(space => space.groupKey === group);
      const candidate = shown.length === 1 ? shown[0] : null;
      if (candidate && blank(candidate) && !remoteState.spaces[candidate.spaceId] && !state.base.spaces[candidate.spaceId] &&
          (alive(remoteState, group).length || alive(state.base, group).length))
        placeholders.push({spaceId: candidate.spaceId, group});
    }
    if (placeholders.length) stampingExport = {...seen, spaces: seen.spaces.filter(space => !placeholders.some(p => p.spaceId === space.spaceId))};
    const remoteDefault = Object.entries(remoteState.spaces).filter(([id, space]) => space.groupKey === 'default' && remoteState.account.spaces[id]?.alive?.v !== false)
      .sort((a, b) => (a[1].order?.v ?? '').localeCompare(b[1].order?.v ?? ''));
    if (scope !== 'settings' && !state.lastExport && remoteDefault.length) {
      const defaults = current.spaces.filter(space => space.groupKey === 'default');
      const candidate = defaults.length === 1 ? defaults[0] : null;
      if (candidate && !remoteState.spaces[candidate.spaceId] && Array.isArray(candidate.entries) && !candidate.entries.length && Array.isArray(candidate.bookmarks) && !candidate.bookmarks.length && !candidate.theme) {
        seed = candidate.spaceId;
        stampingExport = {...seen, spaces: seen.spaces.filter(space => space.spaceId !== seed)};
      }
    }
    let before = withRootHomes(forgetResetGroups(state.lastExport, resets), state.rootHomes);
    if (scope === 'settings') {
      if (before) { before = settingsExport(before); stampingExport = settingsExport(current); }
      else ({before, current: stampingExport} = restoreSettings(current, remoteState.account));
    }
    const local = stampOrganizationExport(state.lastExport ? base : mergeOrganization({accounts: [...documents(base).accounts, ...remote.accounts],
      spaces: [...documents(base).spaces, ...remote.spaces], roots: [...documents(base).roots, ...remote.roots]}), before, stampingExport, clock);
    const mine = documents(local);
    // The Spaces where this Mac changed a bookmark that hasn't gone up yet: those stamped in an earlier pass whose file
    // didn't reach the account with its bookmarks (`unsentBookmarks`, kept across passes and restarts), and those just now.
    // A state file from before `unsentBookmarks` (757 and older) has the Spaces whose upload failed in `pending`: their
    // files may hold edits that never went up.
    const earlier = state.unsentBookmarks ?? Object.keys(state.pending ?? {}).map(spaceOfPath).filter(Boolean);
    const unsent = new Set([...earlier, ...Object.entries(local.bookmarks)
      .filter(([id, rec]) => !state.lastExport || !isDeepStrictEqual(rec, base.bookmarks[id]))
      .flatMap(([id, rec]) => [rec.pos?.v.spaceId, base.bookmarks[id]?.pos?.v.spaceId]).filter(Boolean)]);
    let merged = mergeOrganization({accounts: [...mine.accounts, ...remote.accounts],
      spaces: [...mine.spaces, ...remote.spaces], roots: [...mine.roots, ...remote.roots]});
    if (scope !== 'settings') stampSpaceSync(merged, before, current, new Set(current.spaces.map(space => space.spaceId)), clock);
    if (kept.size) merged = keepLocal(merged, forgetKeptGone(local, kept, {shown: current, base: state.base, resets, clock}), kept);
    if (scope !== 'settings') {
      // The account's home of such a group is the Space that holds its roots, over a home that names a kept Space or one
      // that is gone. A home this Mac hasn't received yet stands.
      for (const [group, {to}] of Object.entries(homes)) {
        if (to === rootsSpaceId(group)) continue;
        const named = merged.account.bookmarkHome[group]?.v;
        if (named !== to && (!named || kept.has(named) || merged.account.spaces[named]?.alive?.v === false))
          merged.account.bookmarkHome[group] = register(to, clock);
      }
      settleSpaceSync(merged, {held: new Set(current.spaces.map(space => space.spaceId)), choices: current.spaceSync, dropped, nowMs: now(), clock});
    }
    // A Space whose file is a stub, or that is kept, has no account copy to be missing from: its absence deletes nothing.
    // Nor does that of a record whose Space was deleted with a kept successor: the record went there, out of the account
    // (the bookmarks bar, Other and Mobile of a group none of whose Spaces syncs any more among them).
    const keptHere = id => {
      for (const seen = new Set(); id && !seen.has(id);) {
        if (kept.has(id) || isKeptStub(files[spacePath(id)]?.doc)) return true;
        seen.add(id);
        const alive = merged.account.spaces[id]?.alive;
        id = alive?.v === false ? alive.successorSpaceId : null;
      }
      return false;
    };
    // An absent record after tombstone expiry is dead unless this pass edited it. A file that went up without its
    // bookmarks (too large, `bookmarksOmitted`) says nothing of them: while one does, no bookmark is read as deleted.
    const holders = rootsIds(merged);
    const bookmarksUnknown = Object.values(files).some(file => file.doc.bookmarksOmitted);
    if (scope !== 'settings' && state.lastExport && !protectedPaths.size) {
      for (const kind of ['entries', 'bookmarks']) {
        if (kind === 'bookmarks' && bookmarksUnknown) continue;
        for (const [id, old] of Object.entries(state.base[kind])) {
          // A tombstone gone from the account has expired: it is not deleted again.
          if (old.alive?.v === false || keptHere(old.pos?.v.spaceId)) continue;
          const at = old.pos?.v.spaceId, acknowledged = state.files[holders.has(at) ? rootsPath(at) : spacePath(at)]?.doc?.[kind]?.[id];
          if (acknowledged && isDeepStrictEqual(acknowledged, old) && !remoteState[kind][id] && isDeepStrictEqual(old, local[kind][id]) && merged[kind][id])
            merged[kind][id].alive = {...register(false, clock), deletedAtMs: now()};
        }
      }
    }
    if (scope !== 'settings' && state.lastExport && !protectedPaths.size) {
      for (const [id, old] of Object.entries(state.base.spaces)) {
        if (keptHere(id)) continue;
        const acknowledged = state.files[spacePath(id)]?.doc?.space;
        if (acknowledged && isDeepStrictEqual(acknowledged, old) && !remoteState.spaces[id] &&
            !remoteState.account.spaces[id]?.alive && isDeepStrictEqual(old, local.spaces[id]))
          merged.account.spaces[id] = {alive: {...register(false, clock), deletedAtMs: now(), successorSpaceId: null}};
      }
    }
    if (scope !== 'settings') merged = normalizeOrganization(merged).state;
    // What the browser refused for good stays out of the plan until a Mac changes it (its revision moves) or it is gone,
    // and is tried again once in each run of this engine, when the person asks to sync, and after six hours.
    if (reason === 'manual') confirmed.clear();
    const aside = Object.fromEntries(Object.entries(state.setAside ?? {}).filter(([key, entry]) =>
      confirmed.has(key) && revisionOf(merged, key) === entry.revision && now() - entry.at < SET_ASIDE_RETRY_MS));
    const plan = shown => {
      // Planned as the browser holds it: the roots of a group whose home here is kept are in that home (inBrowser).
      const planning = planningState(inBrowser(merged, homes), aside, shown);
      return {excluded: planning.excluded, ops: planOrganizationOps(planning.state, shown).ops
        .filter(op => (scope === 'all' || isSettingsOp(op) === (scope === 'settings')) && isSent(op, aside, planning.excluded))};
    };
    let {ops, excluded} = plan(current);
    if (seed) ops.push({op: 'removeSpace', spaceId: seed, successorSpaceId: remoteDefault[0][0]});
    for (const placeholder of placeholders) {
      const successor = alive(merged, placeholder.group)[0]?.[0];
      if (successor) ops.push({op: 'removeSpace', spaceId: placeholder.spaceId, successorSpaceId: successor});
    }
    ops = ops.filter(op => isSent(op, aside, excluded));
    status.restore = {completed: 0, total: ops.length};
    if (ops.length) status.status = 'syncing';
    let revision = current.exportRevision, deferred = 0, done = 0, call = 0, unsettled = false;
    const operationId = randomUUID();
    // What the browser took in this pass (applied, unchanged, or queued for a group it hasn't loaded): a later round
    // does not send it again, so a queued op is neither queued twice nor counted twice.
    const taken = new Set(), waitingSpaces = new Set();
    try {
      for (let round = 1; ops.length; round++) {
        const refused = new Map();
        let added = false, missingSpace = null;
        for (let offset = 0; offset < ops.length; offset += 512) {
          const sent = ops.slice(offset, offset + 512);
          const result = await io(expected, () => native.apply({baseExportRevision: revision, operationId: `${operationId}/${call++}`, ops: sent}));
          // Native goes on past a refused op, so the rest of the call has applied whatever it refused.
          if (Number.isFinite(result.exportRevision)) revision = result.exportRevision;
          for (const row of result.results) if (row.status !== 'rejected') taken.add(JSON.stringify(sent[row.index]));
          const {setAside, later} = readRefusals(sent, result.results, refused);
          for (const {key, op, code} of setAside) {
            aside[key] = {revision: revisionOf(merged, key), op: op.op, code, at: now()};
            confirmed.add(key);
            added = true;
            log('Organization sync set aside what the browser refused', {scope, object: key, op: op.op, code});
          }
          if (later && ['upsertBookmark', 'setBookmarkHome'].includes(later.op.op) &&
              ['GROUP_NOT_LOADED', 'BOOKMARKS_NOT_LOADED'].includes(later.code)) {
            missingSpace = later;
            break;
          }
          if (later) throw Object.assign(Error(`Native organization apply rejected ${later.op.op} (${later.code})`), {code: APPLY_REJECTED});
          deferred += result.results.filter(row => row.status === 'deferred').length;
          status.restore.completed = done + Math.min(offset + 512, ops.length) - deferred;
        }
        if (missingSpace) {
          const {op, code} = missingSpace;
          const shown = carryLoadedContent(await io(expected, () => native.export()), current);
          if (shown.exportRevision !== revision) throw Object.assign(Error('Native state changed during apply'), {code: 'STALE_BASE'});
          const space = shown.spaces.find(row => row.spaceId === op.spaceId);
          const ready = shown.groups.find(row => row.groupKey === space?.groupKey)?.contentLoaded;
          trace('Bookmark destination pending', {operationId, call, round, revision, code, directory: !!space, loaded: !!ready, root: op.root ?? 'home'});
          // Replan against the actual directory once, including a missing
          // Space even when its earlier upsert was acknowledged. Never
          // redirect the bookmark into another group or upload a partial
          // export as a deletion. Further retries follow readiness or poll.
          if (round === 1) {
            ({ops, excluded} = plan(shown));
            ops = ops.filter(item => !taken.has(JSON.stringify(item)) ||
              (!space && item.op === 'upsertSpace' && item.spaceId === op.spaceId));
            status.restore.total = status.restore.completed + ops.length;
            done = status.restore.completed;
            continue;
          }
          // A partial restore must not publish an affected document or its
          // shared index. Other Spaces can still publish their local edits.
          // Include later batches and both ends of moves between documents.
          for (const item of ops) {
            if (taken.has(JSON.stringify(item))) continue;
            if (item.spaceId) waitingSpaces.add(item.spaceId);
            if (item.successorSpaceId) waitingSpaces.add(item.successorSpaceId);
            const source = base.bookmarks[item.uuid]?.pos?.v.spaceId ?? base.entries[item.entryId]?.pos?.v.spaceId;
            if (source) waitingSpaces.add(source);
          }
          waitingSpaces.add(op.spaceId);
          for (const {from, to} of Object.values(homes)) if (waitingSpaces.has(from)) waitingSpaces.add(to);
          break;
        }
        done += ops.length;
        if (!added) break;
        if (round === MAX_ROUNDS) { unsettled = true; break; }
        const shown = carryLoadedContent(await io(expected, () => native.export()), current);
        if (shown.exportRevision !== revision) throw Object.assign(Error('Native state changed during apply'), {code: 'STALE_BASE'});
        ({ops, excluded} = plan(shown));
        ops = ops.filter(op => !taken.has(JSON.stringify(op)));
        status.restore.total += ops.length;
      }
      // The choices this pass stamped, not the ones the browser's last export read: a choice made meanwhile is stamped next.
      const accepted = {...carryLoadedContent(await io(expected, () => native.export()), current), spaceSync: current.spaceSync};
      if (accepted.exportRevision !== revision) throw Object.assign(Error('Native state changed during apply'), {code: 'STALE_BASE'});
      const output = organizationFiles(merged, {nowMs: now(), deviceId: state.deviceId, writerT: state.lastSeenT});
      for (const id of kept) output.spaces.delete(id);
      output.account = withoutKept(output.account, kept, merged, remoteState.account);
      // An isolated group the account doesn't register (only kept Spaces use it) uploads nothing: its roots stay here.
      for (const [id, doc] of output.roots) if (doc.groupKey !== 'default' && !output.account.groups?.[doc.groupKey]) output.roots.delete(id);
      const keptNow = keptSpaces(merged.account);
      const pending = {};
      if (waitingSpaces.size) pending['bookmark-destination'] = {reason: 'bookmark-destination'};
      for (const path of protectedPaths) pending[path] = {reason: 'protected'};
      const reportedPending = accepted.pendingOperations ?? 0;
      if (!Number.isSafeInteger(reportedPending) || reportedPending < 0) throw Error('Invalid native organization pending count');
      const nativePending = scope === 'settings' ? 0 : Math.max(deferred, reportedPending);
      if (nativePending) {
        pending['native-inbox'] = {reason: 'native-inbox', count: nativePending};
        status.restore.total += Math.max(0, nativePending - deferred);
      }
      const selected = (scope === 'settings' ? [] : [...output.spaces]).sort((a, b) => {
        const ak = a[1].space.order?.v ?? '', bk = b[1].space.order?.v ?? '';
        return ak < bk ? -1 : ak > bk ? 1 : a[0].localeCompare(b[0]);
      });
      for (const [id] of selected.slice(200)) pending[spacePath(id)] = {reason: 'space-limit'};
      // A kept Space that has a file in the account gets a stub in its place (KEPT_FORMAT), once the account file says it
      // is kept: a Mac that sees the stub then knows why the Space's content is gone, and deletes nothing.
      const stubs = scope === 'settings' ? [] : [...keptNow].filter(id => files[spacePath(id)] && !isKeptStub(files[spacePath(id)].doc))
        .map(id => [spacePath(id), keptSpaceDoc(id), id]);
      const roots = scope === 'settings' ? [] : [...output.roots].map(([id, doc]) => [rootsPath(id), doc]);
      const writes = [[ACCOUNT, output.account], ...selected.slice(0, 200).map(([id, doc]) => [spacePath(id), doc]), ...roots, ...stubs];
      for (const [path, generated, stubOf] of writes) {
        if (waitingSpaces.size && (generated.format !== SPACE_FORMAT || waitingSpaces.has(generated.spaceId))) {
          pending[path] = {reason: 'bookmark-destination'};
          continue;
        }
        if (stubOf && !keptSpaces(files[ACCOUNT]?.doc).has(stubOf)) continue;
        const doc = stubOf ? generated : preserveUnknownFields(files[path]?.doc, path === ACCOUNT ? preserveOtherCategory(files[path]?.doc, generated, scope) : generated);
        // A Space file that went up without its bookmarks stays so until this Mac edits one of them: a Mac whose copy fits
        // would otherwise write its bookmarks back over it, and the one whose copy doesn't would omit them again, forever.
        if (doc.format === SPACE_FORMAT && files[path]?.doc.bookmarksOmitted && !unsent.has(doc.spaceId)) {
          doc.bookmarks = {}; doc.bookmarksOmitted = true;
        }
        if (protectedPaths.has(path)) { pending[path] = {reason: 'protected'}; continue; }
        // Writer timestamps alone never cause uploads.
        const previous = files[path];
        if (previous && isDeepStrictEqual({...previous.doc, writer: null}, {...doc, writer: null})) continue;
        const last = state.pending[path];
        const lastWrite = state.files[path]?.writtenAt;
        if (lastWrite && now() - lastWrite < 10000) {
          pending[path] = {reason: 'rate', retryAt: lastWrite + 10000}; continue;
        }
        if (last?.retryAt > now() && state.headRevision === head.revision) { pending[path] = last; continue; }
        let bytes;
        try { bytes = encodeOrganizationFile(doc, {maxBytes: maxFileBytes}); }
        catch (error) {
          if (error.code !== 'AUX_ORG_TOO_LARGE') throw error;
          // The roots file is all bookmarks: one too large waits here, and the roots stay on the Macs that have them.
          if (doc.format === ROOTS_FORMAT) { pending[path] = {reason: 'too-large'}; continue; }
          if (!doc.spaceId) throw error;
          doc.bookmarks = {}; doc.bookmarksOmitted = true;
          // Without its bookmarks it may be what the account has already.
          if (previous && isDeepStrictEqual({...previous.doc, writer: null}, {...doc, writer: null})) continue;
          try { bytes = encodeOrganizationFile(doc, {maxBytes: maxFileBytes}); }
          catch (error) { if (error.code !== 'AUX_ORG_TOO_LARGE') throw error; pending[path] = {reason: 'too-large'}; continue; }
        }
        status.status = 'syncing';
        try {
          await io(expected, () => drive.put(path, bytes, previous?.sha256));
          files[path] = {sha256: hash(bytes), doc, writtenAt: now()};
        } catch (error) {
          check(expected);
          if (isStale(error)) throw error;
          if (error.status !== 413 && error.status !== 429 && error.status !== 507) throw error;
          pending[path] = {reason: 'quota', retryAt: now() + 3600000};
        }
      }
      // Tombstone acknowledgement precedes removal. Never delete unknown or unreadable files, nor a kept Space's stub: older
      // builds protect it, which is all that keeps them from uploading their copy of the Space again; a Space that syncs
      // again is written over it. Nor the file of a Space kept here or in the account, whose stub is not written yet.
      if (scope !== 'settings' && !pending[ACCOUNT] && !protectedPaths.has(ACCOUNT)) {
        // A roots file goes once each of its bookmarks is in a Space's file that went up with its bookmarks: until the
        // Space that takes the roots is written whole, the roots file is what the account has of them.
        const placed = new Set(Object.values(files).filter(file => file.doc.format !== ROOTS_FORMAT && !file.doc.bookmarksOmitted)
          .flatMap(file => Object.keys(file.doc.bookmarks ?? {})));
        const rootsPlaced = doc => Object.entries(doc.bookmarks ?? {}).every(([id, rec]) => rec.alive?.v === false || placed.has(id));
        for (const [path, file] of Object.entries(files)) {
          const gone = file.doc.format === ROOTS_FORMAT ? !output.roots.has(file.doc.rootsId) && rootsPlaced(file.doc)
            : file.doc.spaceId && !isKeptStub(file.doc) && !kept.has(file.doc.spaceId) && !keptNow.has(file.doc.spaceId) && !output.spaces.has(file.doc.spaceId);
          if (gone) {
            await io(expected, () => drive.delete(path, file.sha256));
            delete files[path];
          }
        }
      }
      // A Space's bookmark edits are sent once its file is in the account with its bookmarks; a Space that left it has none.
      const unsentBookmarks = scope === 'settings' ? state.unsentBookmarks : [...unsent].filter(id => output.spaces.has(id) &&
        (pending[spacePath(id)] || files[spacePath(id)]?.doc.bookmarksOmitted !== false));
      state = withSetAside({...state, base: merged, lastExport: accepted, rootHomes: homes, files, pending, headRevision: head.revision, unsentBookmarks,
        ...(resets.size ? {resets: {...state.resets, ...Object.fromEntries(resets)}} : {})}, aside);
      await persist(expected);
      // The choices made here that are done with leave the choices file (only those, as they were read).
      const spent = scope === 'settings' || waitingSpaces.size ? {} : spentChoices(current.spaceSync, {shown: current, merged, dropped});
      if (Object.keys(spent).length && native.forgetChoices) {
        try { await io(expected, () => native.forgetChoices(spent)); }
        catch (error) {
          if (error.code === 'ACCOUNT_CHANGED') throw error;
          log('Organization sync couldn’t drop spent Space choices', {scope, code: error.code ?? null, error: error.message});
        }
      }
      dirty = unsettled || waitingSpaces.size > 0;
      lastFullPass = now();
      // One line per full pass, so the log shows that an idle account runs none.
      trace('Organization sync pass', {scope, reason, ops: ops.length, pending: Object.keys(pending).length});
      const setAside = Object.keys(aside).length || (waitingSpaces.size ? undefined : 0);
      const notes = [protectedPaths.size ? PROTECTED_TEXT : '', setAside ? setAsideText(setAside) : '',
        waitingSpaces.size ? 'Some bookmarks haven’t synced yet. Aux will try again.' : '',
        nativePending ? 'Some changes are waiting for their Space to load.' : ''].filter(Boolean).join(' ');
      // Work left past the last round: still syncing, and the next pass follows at once; nothing has settled.
      if (unsettled) {
        status = {...status, status: 'syncing', setAside, pending, error: notes || null};
        return 'continue';
      }
      status = {...status, status: Object.keys(pending).length ? 'pending' : 'synced', setAside,
        lastSynced: Object.keys(pending).length || protectedPaths.size ? status.lastSynced : now(), pending, error: notes || null};
      return Object.keys(pending).length ? 'pending' : 'synced';
    } catch (error) {
      state = withSetAside(state, aside);
      if (revision !== current.exportRevision) await checkpoint(expected, merged, current, revision, homes, unsent).catch(() => {});
      throw error;
    }
  }
  /** A pass, for `reason`: `poll` (the minute timer, which may skip), `inbox` (the browser applied queued
   * operations, which may skip too), `change` (a local edit), `ready` (the browser connected), `retry` (a
   * pending write is due), or a caller's own (start, Sync now). */
  function trigger(reason = 'manual') {
    const expected = token();
    const run = async () => {
      if (!identity()?.enabled) {
        move('disabled');
        status.status = 'off';
        return;
      }
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const outcome = await pass(expected, reason);
            waits = 0;
            signInSince = null;
            if (outcome === 'skip') move('skip');
            else if (outcome === 'continue') {
              move('pending');
              schedule('retry', 0, 'continue');
            } else {
              move(outcome);
              onSettled();
            }
            return;
          } catch (error) {
            if ((isStale(error)) && attempt < 3) continue;
            throw error;
          }
        }
      } catch (error) {
        dirty = true;
        // Stopped meanwhile: the pass is void. A pass that failed before it read anything still began.
        if (phase === 'off') throw error;
        if (phase !== 'syncing') move('pass');
        if (isNotReady(error) && expected === token()) {
          // Still syncing, as far as anyone looking can tell; try again soon, backing off to the poll. A profile that has
          // not shown the sign-in for longer than the browser takes to apply one needs the person: it says so.
          const forSignIn = /\bsign-in\b/.test(error.message);
          signInSince = forSignIn ? signInSince ?? now() : null;
          const needsSignIn = forSignIn && now() - signInSince >= SIGN_IN_PATIENCE_MS;
          status = {...status, status: 'syncing', waiting: true, error: needsSignIn ? SIGN_IN_TEXT : null};
          move('not-ready');
          return;
        }
        log('Organization sync pass failed', {scope, reason, code: error.code ?? null, error: error.message});
        status = {...status, status: 'error', waiting: false, error: PERSON_TEXT[error.code] ?? error.code ?? error.message};
        move('failed');
        onSettled();
        throw error;
      }
    };
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  }
  return {
    trigger,
    /** Runs `action` between passes, never during one: what it changes in the browser and the choices file is seen whole by
     * the next pass (Settings' Spaces import). */
    exclusive(action) {
      const result = queue.then(action);
      queue = result.catch(() => {});
      return result;
    },
    status: () => structuredClone(status),
    phase: () => phase,
    changed(event) {
      // What the browser applies from its inbox arrives as a remote change: worth a look only while this
      // engine waits on that inbox, so it is synced soon after the last operation instead of at the next poll.
      if (event.origin !== 'local' && !status.pending['native-inbox'] && !status.pending['bookmark-destination']) return;
      if (event.origin === 'local') dirty = true;
      clearTimeout(timer); timer = setTimeout(() => void trigger(dirty ? 'change' : 'inbox').catch(() => {}), 2000); timer.unref?.();
    },
    start() {
      move('start');
      if (!poll) { poll = setInterval(() => void trigger('poll').catch(() => {}), POLL_MS); poll.unref?.(); }
      return trigger('start');
    },
    stop() { epoch++; move('stop'); clearInterval(poll); poll = null; incarnation = null; waits = 0; },
  };
}
