import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createExternalPasswordManagers, withPreferenceNote} from '../src/password-managers/store.ts';

function setup(overrides = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-pwm-test-'));
  let connections = [];
  const account = {analyticsId: 'a1', mode: 'local', authStatus: 'active', hasSession: false, suspended: false};
  const host = {controlHome: home, platform: 'darwin', account: () => account, connections: () => connections, setConnections: (_id, change) => void (connections = change(connections)),
    userBriefing: () => path.join(home, 'memory', 'USER.md'), write: work => work(), ...overrides};
  // The owner's state file, and writing one as an older home left it.
  const folder = path.join(home, 'external-password-managers'), file = path.join(folder, `a1.${createHash('sha256').update('a1:local:local').digest('hex').slice(0, 16)}.json`);
  return {home, account, store: createExternalPasswordManagers(host), briefing: () => readFileSync(host.userBriefing(), 'utf8'), get connections() { return connections; },
    folder, state: () => JSON.parse(readFileSync(file, 'utf8')),
    leave: entries => (mkdirSync(folder, {recursive: true}), writeFileSync(file, JSON.stringify({version: 1, owner: 'a1:local:local', preferencesImported: false, entries, disconnected: []}))),
    done: () => rmSync(home, {recursive: true, force: true})};
}

test('the note in USER.md names the connected managers, follows connect and disconnect, and goes with the last', async () => {
  const pwm = setup();
  try {
    writeFileSync(path.join(pwm.home, 'seed'), '');
    await pwm.store.connect(0, '1password');
    assert.match(pwm.briefing(), /<!-- aux:password-manager-preference:v2:start -->[\s\S]*1Password\.[\s\S]*<!-- aux:password-manager-preference:v2:end -->/);
    await pwm.store.connect(0, 'bitwarden');
    await pwm.store.connect(0, 'nordpass');
    assert.match(pwm.briefing(), /1Password, Bitwarden, and NordPass\./);
    await pwm.store.disconnect(0, 'bitwarden');
    assert.match(pwm.briefing(), /1Password and NordPass\./);
    await pwm.store.disconnect(0, '1password');
    await pwm.store.disconnect(0, 'nordpass');
    assert.doesNotMatch(pwm.briefing(), /password-manager-preference/);
  } finally {
    pwm.done();
  }
});

test('the note keeps the rest of USER.md, and ambiguous markers leave it alone', () => {
  const start = '<!-- aux:password-manager-preference:v2:start -->', end = '<!-- aux:password-manager-preference:v2:end -->';
  const with1 = withPreferenceNote('# User Briefing\n', ['1Password']);
  assert.match(with1, /^# User Briefing\n\n<!-- aux:password-manager-preference/);
  assert.equal(withPreferenceNote(`${with1}\n## Later\n`, []), '# User Briefing\n\n## Later\n');
  assert.equal(withPreferenceNote(`${start}\n${start}\n${end}`, ['1Password']), undefined, 'two starts');
  assert.equal(withPreferenceNote(`${end}\n${start}`, ['1Password']), undefined, 'an end before a start');
  assert.equal(withPreferenceNote(`${start}\nno end`, ['1Password']), undefined, 'one of the pair missing');
});

test('who may use the store: this Mac, an active account, a cloud account with its user and a session', async () => {
  for (const [change, expected] of [[{platform: 'linux'}, 'EXTERNAL_UNSUPPORTED_HOST'], [{}, undefined]]) {
    const pwm = setup(change);
    try {
      if (expected) await assert.rejects(pwm.store.list(0), {code: expected});
      else assert.deepEqual(await pwm.store.list(0), []);
    } finally {
      pwm.done();
    }
  }
  const pwm = setup();
  try {
    for (const change of [{authStatus: 'paused'}, {suspended: true}, {mode: 'cloud', userId: 'u1', hasSession: false}]) {
      Object.assign(pwm.account, {authStatus: 'active', suspended: false, mode: 'local', hasSession: false}, change);
      await assert.rejects(pwm.store.list(0), {code: 'EXTERNAL_OWNER_UNAVAILABLE'});
    }
  } finally {
    pwm.done();
  }
});

test('a request to save an unlock password is refused and nothing is written: by save, and by a connect that carries one', async () => {
  const pwm = setup();
  try {
    await assert.rejects(pwm.store.connect(0, 'bitwarden', 'not-a-real-password'), {code: 'EXTERNAL_SAVE_REFUSED'});
    assert.deepEqual([pwm.connections, existsSync(pwm.folder), existsSync(path.join(pwm.home, 'memory'))], [[], false, false], 'nothing connected, no state file, no note');
    await pwm.store.connect(0, 'bitwarden');
    for (const provider of ['bitwarden', 'dashlane', 'apple-passwords']) await assert.rejects(pwm.store.save(0, provider, 'not-a-real-password'), {code: 'EXTERNAL_SAVE_REFUSED'});
    assert.equal(existsSync(pwm.folder), false, 'no key name is listed: there is no state file at all');
    assert.deepEqual((await pwm.store.list(0)).map(({provider, hasUnlockPassword, storageError}) => ({provider, hasUnlockPassword, storageError})), [{provider: 'bitwarden', hasUnlockPassword: false, storageError: false}]);
    await assert.rejects(pwm.store.reveal(0, 'bitwarden'), {code: 'EXTERNAL_PASSWORD_MISSING'});
  } finally {
    pwm.done();
  }
});

test('the owner\'s state file is named for the owner; another owner\'s file is refused', async () => {
  const pwm = setup();
  try {
    await pwm.store.connect(0, 'bitwarden');
    await pwm.store.disconnect(0, 'bitwarden');
    assert.match(readdirSync(pwm.folder)[0], /^a1\.[0-9a-f]{16}\.json$/);
    assert.deepEqual([pwm.state().owner, pwm.state().disconnected], ['a1:local:local', ['bitwarden']]);
    writeFileSync(path.join(pwm.folder, readdirSync(pwm.folder)[0]), JSON.stringify({...pwm.state(), owner: 'someone:else:local'}));
    await assert.rejects(pwm.store.list(0), {code: 'EXTERNAL_OWNER_MISMATCH'});
  } finally {
    pwm.done();
  }
});

test('an older home\'s entry with a listed key name lists, deletes and disconnects cleanly: the name holds no secret, so nothing is cleared', async () => {
  const pwm = setup();
  try {
    await pwm.store.connect(0, 'bitwarden');
    const id = pwm.connections[0].connectionId, name = `aux.external-pwm.v1.${id}.4b0c2a0e-0000-4000-8000-000000000001`;
    pwm.leave({[id]: {provider: 'bitwarden', keys: [name], deleted: false}});
    assert.deepEqual(await pwm.store.list(0), [{connectionId: id, provider: 'bitwarden', hasUnlockPassword: false, storageError: false}]);
    assert.deepEqual(await pwm.store.deletePassword(0, 'bitwarden'), {success: true});
    assert.deepEqual([(await pwm.store.list(0))[0].storageError, pwm.state().entries[id]], [false, {provider: 'bitwarden', keys: [], deleted: true}]);
    await pwm.store.disconnect(0, 'bitwarden');
    assert.deepEqual([pwm.connections, pwm.state().disconnected], [[], ['bitwarden']]);
    await pwm.store.connect(0, 'dashlane');
    const stuck = pwm.connections[0].connectionId;
    pwm.leave({[stuck]: {provider: 'dashlane', keys: [`aux.external-pwm.v1.${stuck}.4b0c2a0e-0000-4000-8000-000000000002`], deleted: true}});
    assert.equal((await pwm.store.list(0))[0].storageError, true);
    await pwm.store.disconnect(0, 'dashlane');
    assert.deepEqual([pwm.connections, pwm.state().entries[stuck].keys], [[], []]);
    // A name that is not this connection's own is refused, and the connection stays.
    await pwm.store.connect(0, 'nordpass');
    pwm.leave({[pwm.connections[0].connectionId]: {provider: 'nordpass', keys: ['aux.credentials_a1'], deleted: false}});
    await assert.rejects(pwm.store.disconnect(0, 'nordpass'), {code: 'EXTERNAL_INVALID_KEY'});
    assert.equal(pwm.connections.length, 1);
  } finally {
    pwm.done();
  }
});

test('a delete cancels what was queued before it; an owner that changes mid-way fails the rest', async () => {
  const pwm = setup();
  try {
    await pwm.store.connect(0, '1password');
    const earlier = pwm.store.connect(0, 'dashlane'), deleting = pwm.store.deletePassword(0, '1password'), later = pwm.store.list(0);
    await assert.rejects(earlier, {code: 'EXTERNAL_OPERATION_CANCELLED'});
    assert.deepEqual(await deleting, {success: true});
    assert.equal((await later).length, 1, 'what came after the delete runs');
    let calls = 0;
    const real = pwm.account;
    const moving = setup({account: () => (calls++ < 1 ? real : {...real, analyticsId: 'a2'})});
    try {
      await assert.rejects(moving.store.connect(0, '1password'), {code: 'EXTERNAL_OWNER_CHANGED'});
    } finally {
      moving.done();
    }
  } finally {
    pwm.done();
  }
});
