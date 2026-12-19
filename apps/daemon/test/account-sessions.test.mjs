// Where a signed-in account's tokens are kept (src/data/accounts.ts): the move from accounts.json and its backups to the
// Keychain, what a refused Keychain leaves (new tokens held in memory, never written to a file), a second start, and that
// no file is written a token afterwards. The store is a stand-in that takes only the native's key families; nothing here
// touches a real Keychain or home. `open(undefined)` is a daemon outside Aux: plain custody, chosen by name.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {createAccountRegistry, PLAIN_SESSIONS, sessionCustody, sessionItem} = await import(new URL('../src/data/accounts.ts', import.meta.url).href);
const {createPaths} = await import(new URL('../src/data/paths.ts', import.meta.url).href);
const {assertSecureKey} = await import(new URL('../src/secure-families.ts', import.meta.url).href);

// NEW is what a refresh stores: the tokens and the session's attempt key, carried on.
const OLD = {accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: 1_000}, NEW = {accessToken: 'access-new', refreshToken: 'refresh-new', expiresAt: 2_000, attemptKey: 'k'.repeat(43)};
const MARKER = {custody: 'keychain', version: 1};
const account = (id, extra = {}) => ({id, name: 'a@example.com', provider: 'email', mode: 'cloud', authStatus: 'active', analyticsId: `analytics-${id}`, createdAt: id + 1, incarnationId: `incarnation-${id}`, userId: `user-${id}`, ...extra});

/** A secure store in memory: the native's families only, and switches that make it fail as the native does. */
function memoryStore() {
  const items = new Map(), store = {
    items, failSave: false, failRead: false, calls: [],
    read(key) {
      assertSecureKey(key);
      store.calls.push(`read ${key}`);
      if (store.failRead) throw new Error('Secure storage operation failed');
      return items.get(key);
    },
    save(key, data) {
      assertSecureKey(key);
      store.calls.push(`save ${key}`);
      if (store.failSave) throw new Error('Secure storage operation failed');
      items.set(key, data);
    },
    clear(key) {
      assertSecureKey(key);
      store.calls.push(`clear ${key}`);
      items.delete(key);
    },
  };
  return store;
}

/** A home whose accounts.json holds account 0's tokens, as every build before this one wrote them, and two backups that do too. */
function oldHome(t, sessions = {0: OLD}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-account-sessions-')), paths = createPaths({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const state = {version: 1, currentAccountId: 0, installationAccountId: 0, accounts: [account(0), account(1, {mode: 'local', userId: undefined})], sessions, profileBindings: {}, profileAccountBindings: {}, localBootstraps: {}, keptAsItIs: {a: 1}};
  const backups = path.join(paths.controlHome, 'backups', 'accounts');
  mkdirSync(backups, {recursive: true});
  writeFileSync(paths.accountsJson, JSON.stringify(state, null, 2), {mode: 0o600});
  writeFileSync(path.join(backups, '2026-01-01T00-00-00.000Z_session-removed_account-0.json'), JSON.stringify({...state, sessions: {0: {accessToken: 'access-older', refreshToken: 'refresh-older', expiresAt: 1}, 7: OLD}}, null, 2), {mode: 0o600});
  writeFileSync(path.join(backups, '2026-01-02T00-00-00.000Z_account-removed_account-7.json'), JSON.stringify({...state, sessions: {}}, null, 2), {mode: 0o600});
  const events = [], open = store => createAccountRegistry(paths, {custody: store ? sessionCustody(store) : PLAIN_SESSIONS, onEvent: (message, fields) => events.push({message, fields}), now: () => clock.at});
  const clock = {at: Date.parse('2026-11-18T12:00:00Z')};
  const everyFile = () => [paths.accountsJson, ...readdirSync(backups).map(name => path.join(backups, name))].map(file => readFileSync(file, 'utf8'));
  return {paths, backups, events, open, clock, everyFile, file: () => JSON.parse(readFileSync(paths.accountsJson, 'utf8'))};
}
const noTokenIn = texts => assert.ok(texts.every(text => !/access-|refresh-|accessToken|refreshToken/.test(text)), 'no file holds a token');

test('the first start moves the tokens to the Keychain, verifies them, and removes them from the file and every backup', t => {
  const home = oldHome(t), store = memoryStore(), accounts = home.open(store);
  accounts.ensureInitial();
  assert.deepEqual(JSON.parse(store.items.get(sessionItem(0))), {version: 1, incarnationId: 'incarnation-0', ...OLD});
  assert.deepEqual(store.calls, ['read aux.session.v1_0', 'save aux.session.v1_0', 'read aux.session.v1_0'], 'looked for a later copy, saved, read back');
  assert.deepEqual(home.file().sessions, {0: MARKER});
  assert.deepEqual(home.file().keptAsItIs, {a: 1}, 'keys this code does not know are kept');
  noTokenIn(home.everyFile());
  const backup = JSON.parse(readFileSync(path.join(home.backups, '2026-01-01T00-00-00.000Z_session-removed_account-0.json'), 'utf8'));
  assert.deepEqual(backup.sessions, {0: MARKER, 7: MARKER});
  assert.equal(backup.accounts.length, 2, 'the rest of a backup is as it was');
  for (const name of readdirSync(home.backups)) assert.equal(statSync(path.join(home.backups, name)).mode & 0o777, 0o600);
  // Still signed in, with the same tokens, and clients still see only that there is a session.
  assert.deepEqual(accounts.getSession(0), OLD);
  assert.equal(accounts.getSession(1), undefined);
  assert.deepEqual(accounts.getAll().sessions, {0: {}});
});

test('a Keychain that refuses the write leaves the file and its backups as they were, and the account signed in', t => {
  const home = oldHome(t), store = memoryStore(), before = home.everyFile();
  store.failSave = true;
  const accounts = home.open(store);
  accounts.ensureInitial();
  assert.deepEqual(home.everyFile(), before, 'not a byte changed');
  assert.equal(store.items.size, 0);
  assert.deepEqual(accounts.getSession(0), OLD);
  assert.ok(home.events.some(event => event.message.includes('stays in accounts.json') && event.fields.accountId === 0));
  // A refresh in that state gives the entry its successor (the file already held this session's tokens), so a restart
  // presents the live token, never the spent one; the successor is still offered to the Keychain.
  assert.equal(accounts.setSession(0, NEW), false, 'not saved to the Keychain');
  assert.deepEqual(home.file().sessions, {0: NEW});
  assert.deepEqual(accounts.getSession(0), NEW);
  const restarted = home.open(store);
  restarted.ensureInitial();
  assert.deepEqual(restarted.getSession(0), NEW, 'a restart that still cannot reach the Keychain presents the successor');
  // 30 s later the Keychain takes it: the entry becomes the marker, and the next start reads it from the Keychain.
  store.failSave = false;
  home.clock.at += 30_000;
  assert.deepEqual(accounts.getSession(0), NEW);
  assert.deepEqual(home.file().sessions, {0: MARKER});
  const again = home.open(store);
  again.ensureInitial();
  noTokenIn(home.everyFile());
  assert.deepEqual(again.getSession(0), NEW);
});

test('a first sign-in the Keychain refuses writes nothing, is held and used, reads as signed out after a restart, and is saved once it is taken', t => {
  const home = oldHome(t, {}), store = memoryStore(), accounts = home.open(store);
  accounts.ensureInitial();
  store.failSave = true;
  assert.equal(accounts.setSession(0, NEW), false);
  assert.deepEqual(home.file().sessions, {}, 'no marker for tokens that are not in the Keychain');
  noTokenIn(home.everyFile());
  assert.deepEqual(accounts.getSession(0), NEW, 'usable in this daemon');
  assert.deepEqual(accounts.getAll().sessions, {0: {}}, 'and it reads as signed in here');
  assert.ok(home.events.some(event => event.message.includes('held in memory, never written to a file') && event.fields.accountId === 0));
  assert.equal(home.open(store).getSession(0), undefined, 'a restart now reads as signed out, not as a marker with no item');
  store.failSave = false;
  home.clock.at += 30_000;
  accounts.getSession(0);
  assert.deepEqual(JSON.parse(store.items.get(sessionItem(0))), {version: 1, incarnationId: 'incarnation-0', ...NEW});
  assert.deepEqual(home.file().sessions, {0: MARKER});
  assert.deepEqual(home.open(store).getSession(0), NEW);
  noTokenIn(home.everyFile());
  // Signing out a held first sign-in forgets it.
  const other = oldHome(t, {}), items = memoryStore(), registry = other.open(items);
  items.failSave = true;
  registry.setSession(0, NEW);
  registry.removeSession(0);
  assert.equal(registry.getSession(0), undefined);
  assert.deepEqual(registry.getAll().sessions, {});
  // A registry is never made without its custody chosen.
  assert.throws(() => createAccountRegistry(home.paths, {}), /PLAIN_SESSIONS/);
});

test('a held rotation gives way to a later one another daemon of the home stored', t => {
  const home = oldHome(t), store = memoryStore(), first = home.open(store);
  first.ensureInitial();
  store.failSave = true;
  first.setSession(0, NEW);
  // Another daemon rotates again and its save is taken.
  const LATER = {accessToken: 'access-later', refreshToken: 'refresh-later', expiresAt: 3_000, attemptKey: 'l'.repeat(43)};
  store.failSave = false;
  sessionCustody(store).save(0, 'incarnation-0', LATER);
  home.clock.at += 30_000;
  assert.deepEqual(first.getSession(0), LATER, 'the later rotation stands');
  assert.deepEqual(JSON.parse(store.items.get(sessionItem(0))), {version: 1, incarnationId: 'incarnation-0', ...LATER}, 'never overwritten by the held one');
});

test('a read-back that is not what was saved is a failed move', t => {
  const home = oldHome(t), store = memoryStore(), before = home.everyFile(), save = store.save;
  store.save = (key, data) => save(key, data.replace('access-old', 'access-other'));
  const accounts = home.open(store);
  accounts.ensureInitial();
  assert.deepEqual(home.everyFile(), before);
  assert.deepEqual(accounts.getSession(0), OLD);
});

test('a second start writes nothing, reads the session from the Keychain, and a refresh or a sign-out never puts a token in a file', t => {
  const home = oldHome(t), store = memoryStore();
  home.open(store).ensureInitial();
  const settled = home.everyFile(), written = statSync(home.paths.accountsJson).mtimeMs;
  store.calls.length = 0;
  const accounts = home.open(store);
  accounts.ensureInitial();
  assert.deepEqual(home.everyFile(), settled);
  assert.equal(statSync(home.paths.accountsJson).mtimeMs, written);
  assert.deepEqual(store.calls, [], 'the Keychain is not read until a session is asked for');
  assert.deepEqual(accounts.getSession(0), OLD);
  assert.deepEqual(accounts.getSession(0), OLD);
  assert.deepEqual(store.calls, ['read aux.session.v1_0'], 'read once and held');

  const changes = [];
  accounts.onChange(ids => changes.push(ids));
  accounts.setSession(0, NEW);
  assert.deepEqual(changes, [[0]]);
  assert.deepEqual(accounts.getSession(0), NEW);
  assert.deepEqual(JSON.parse(store.items.get(sessionItem(0))), {version: 1, incarnationId: 'incarnation-0', ...NEW});
  assert.deepEqual(home.everyFile(), settled, 'a refresh changes no file');

  // A first sign-in of another account goes straight to the Keychain.
  accounts.editAccount(1, row => Object.assign(row, {mode: 'cloud', userId: 'user-1'}));
  accounts.setSession(1, OLD);
  assert.deepEqual(home.file().sessions, {0: MARKER, 1: MARKER});
  noTokenIn(home.everyFile());

  accounts.removeSession(0);
  assert.equal(accounts.getSession(0), undefined);
  assert.equal(store.items.has(sessionItem(0)), false);
  assert.deepEqual(home.file().sessions, {1: MARKER});
  assert.equal(readdirSync(home.backups).length, 3);
  noTokenIn(home.everyFile());
  accounts.removeAccount(1);
  assert.equal(store.items.size, 0);
  noTokenIn(home.everyFile());
});

test('a move cut short after a refresh keeps the Keychain\'s later tokens, not the file\'s', t => {
  const home = oldHome(t), store = memoryStore();
  sessionCustody(store).save(0, 'incarnation-0', NEW);
  const accounts = home.open(store);
  accounts.ensureInitial();
  assert.deepEqual(accounts.getSession(0), NEW);
  assert.deepEqual(home.file().sessions, {0: MARKER});
  // An item of an account that had this id before is not this account's session.
  const other = oldHome(t), kept = memoryStore();
  sessionCustody(kept).save(0, 'incarnation-of-another', NEW);
  const registry = other.open(kept);
  registry.ensureInitial();
  assert.deepEqual(registry.getSession(0), OLD);
});

test('once kept, a refused save holds the new tokens in memory and offers them again; a Keychain that cannot be read never signs the account out', t => {
  const home = oldHome(t), store = memoryStore(), accounts = home.open(store);
  accounts.ensureInitial();
  const settled = home.everyFile();
  store.failSave = true;
  accounts.setSession(0, NEW);
  assert.deepEqual(accounts.getSession(0), NEW);
  accounts.reload();
  assert.deepEqual(accounts.getSession(0), NEW, 'not replaced by the Keychain\'s older copy');
  assert.deepEqual(home.everyFile(), settled, 'and never written to a file');
  store.failSave = false;
  home.clock.at += 30_000;
  assert.deepEqual(accounts.getSession(0), NEW);
  assert.deepEqual(JSON.parse(store.items.get(sessionItem(0))), {version: 1, incarnationId: 'incarnation-0', ...NEW});

  const again = home.open(store);
  store.failRead = true;
  assert.throws(() => again.getSession(0), {code: 'INTERNAL_SERVER_ERROR'});
  store.failRead = false;
  assert.deepEqual(again.getSession(0), NEW);
  // A daemon with no Keychain refuses too, where answering "no session" would pause the account.
  assert.throws(() => home.open(undefined).getSession(0), {code: 'INTERNAL_SERVER_ERROR'});
});

test('outside Aux there is no Keychain and the file holds the session, as it did', t => {
  const home = oldHome(t), before = home.everyFile(), accounts = home.open(undefined);
  accounts.ensureInitial();
  assert.deepEqual(home.everyFile(), before);
  accounts.setSession(0, NEW);
  assert.deepEqual(home.file().sessions, {0: NEW});
  assert.deepEqual(accounts.getSession(0), NEW);
  accounts.removeSession(0);
  // A backup is the one file made new here, and it carries no token even so.
  const made = readdirSync(home.backups).find(name => name.includes('2026-11-18'));
  assert.deepEqual(JSON.parse(readFileSync(path.join(home.backups, made), 'utf8')).sessions, {0: MARKER});
});

test('a stored session gets a refresh attempt key in its Keychain item, a refresh keeps it, and a malformed one is replaced', t => {
  const home = oldHome(t), store = memoryStore(), first = home.open(store);
  first.ensureInitial();
  // A session from before 702 has none; storing one (a sign-in) makes it.
  assert.equal(first.getSession(0).attemptKey, undefined);
  const {attemptKey: _none, ...signedIn} = NEW;
  first.setSession(0, signedIn);
  const key = JSON.parse(store.items.get(sessionItem(0))).attemptKey;
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  // Another daemon of the home reads it with the tokens, and a refresh that carries it keeps it.
  const second = home.open(store);
  assert.deepEqual(second.getSession(0), {...signedIn, attemptKey: key});
  second.setSession(0, {...OLD, attemptKey: key});
  first.reload();
  assert.deepEqual(first.getSession(0), {...OLD, attemptKey: key});
  noTokenIn(home.everyFile());
  // A malformed key is not one: it is not read, and the next store makes a new one.
  store.items.set(sessionItem(0), JSON.stringify({...JSON.parse(store.items.get(sessionItem(0))), attemptKey: 'short'}));
  const third = home.open(store);
  assert.equal(third.getSession(0).attemptKey, undefined);
  third.setSession(0, {...NEW, attemptKey: 'short'});
  assert.ok(![key, 'short'].includes(third.getSession(0).attemptKey));
  // Without a Keychain the key is in the file beside the tokens, as they are.
  const plain = oldHome(t), outside = plain.open(undefined);
  outside.setSession(0, signedIn);
  assert.match(plain.file().sessions[0].attemptKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(plain.open(undefined).getSession(0).attemptKey, plain.file().sessions[0].attemptKey);
});

test('a session stored without a key keeps the one another daemon stored with these same tokens; a refused save that is offered again gives way to it', t => {
  const home = oldHome(t), store = memoryStore(), first = home.open(store), second = home.open(store);
  first.ensureInitial();
  const {attemptKey: _none, ...rotated} = NEW, next = {accessToken: 'access-next', refreshToken: 'refresh-next', expiresAt: 3_000};
  // Both rotated the same token and got the same reply; the second to store it keeps the first one's key.
  first.setSession(0, rotated);
  const key = JSON.parse(store.items.get(sessionItem(0))).attemptKey;
  second.setSession(0, rotated);
  assert.equal(JSON.parse(store.items.get(sessionItem(0))).attemptKey, key);
  // Other tokens get a key of their own, never one made from them.
  second.setSession(0, next);
  assert.ok(![key, undefined].includes(JSON.parse(store.items.get(sessionItem(0))).attemptKey));
  // A daemon whose save was refused holds its tokens and offers them again; when another daemon has saved the same
  // rotation meanwhile, the saved item stands, key and all.
  const third = oldHome(t), items = memoryStore(), refused = third.open(items), other = third.open(items);
  refused.ensureInitial();
  items.failSave = true;
  refused.setSession(0, rotated);
  items.failSave = false;
  other.setSession(0, rotated);
  const saved = JSON.parse(items.items.get(sessionItem(0))).attemptKey;
  assert.notEqual(refused.getSession(0).attemptKey, saved, 'its own key until it offers them again');
  third.clock.at += 30_000;
  assert.equal(refused.getSession(0).attemptKey, saved);
  assert.equal(JSON.parse(items.items.get(sessionItem(0))).attemptKey, saved, 'not overwritten');
  // Without a Keychain the file is read the same way, under its lock.
  const plain = oldHome(t), one = plain.open(undefined), two = plain.open(undefined);
  one.setSession(0, rotated);
  two.setSession(0, rotated);
  assert.equal(plain.file().sessions[0].attemptKey, one.getSession(0).attemptKey);
});
