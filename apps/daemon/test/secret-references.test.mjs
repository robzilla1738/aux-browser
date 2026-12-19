import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createSecretReferences, referenceIn, referenceProblem, SecretReferenceError} from '../src/secret-references.ts';
import {classifyMcpConnectionFailure, configureMcpHost, createTransport} from '../src/mcp/mcp.ts';
import {hiddenServer} from '../../../vendor/aux-daemon/namespaces/mcp.mjs';
import {loadBundle} from './helpers.mjs';

const REF = 'op://Dev/OpenAI/credential', VALUE = 'sk-from-1password';
const temp = () => mkdtempSync(path.join(os.tmpdir(), 'aux-references-'));
/** A folder with an executable `op` stand-in (never run: the launcher below answers for it), and what was asked of it. */
function reader({answer = () => ({stdout: VALUE, exitCode: 0}), now} = {}) {
  const folder = temp(), calls = [];
  writeFileSync(path.join(folder, 'op'), '#!/bin/sh\nexit 1\n');
  chmodSync(path.join(folder, 'op'), 0o755);
  const launcher = (file, args, {env, onStdout, onStderr}) => {
    calls.push({file, args, env});
    const {stdout = '', stderr = '', exitCode} = answer(args);
    onStdout(Buffer.from(stdout));
    onStderr(Buffer.from(stderr));
    return {done: Promise.resolve({exitCode, signal: null}), kill() {}};
  };
  return {calls, references: createSecretReferences({launcher, loginPath: async () => folder, folders: [], ...now ? {now} : {}}), folder};
}

test('the grammar: a whole reference or text then a space and one, with 2 or 3 parts after the vault', () => {
  assert.deepEqual(referenceIn(REF), {prefix: '', reference: REF});
  assert.deepEqual(referenceIn('Bearer op://Dev/GitHub token/credential'), {prefix: 'Bearer ', reference: 'op://Dev/GitHub token/credential'});
  assert.deepEqual(referenceIn('op://Dev/Stripe/keys/secret?attribute=otp'), {prefix: '', reference: 'op://Dev/Stripe/keys/secret?attribute=otp'});
  for (const plain of ['sk-abc', 'op://Dev/OpenAI', 'op://Dev//credential', 'xop://Dev/OpenAI/credential', 'Bearerop://Dev/OpenAI/credential', 'op://a/b/c/d/e', '$OPENAI_KEY', ''])
    assert.equal(referenceIn(plain), undefined, plain);
});

test('a reference is read with `op read --no-newline`, held in memory, read again for a check, and a failure answered for a moment', async () => {
  let clock = 0, fail = false;
  const {calls, references, folder} = reader({now: () => clock, answer: () => fail ? {stderr: '[ERROR] 2026/11/19 22:00:00 authorization prompt dismissed, please try again', exitCode: 1} : {stdout: VALUE, exitCode: 0}});
  const [one, two] = await Promise.all([references.resolveValue(REF), references.resolveValue(`Bearer ${REF}`)]);
  assert.deepEqual([one, two, calls.length], [VALUE, `Bearer ${VALUE}`, 1]);
  assert.deepEqual(calls[0], {file: path.join(folder, 'op'), args: ['read', '--no-newline', REF], env: {PATH: '/usr/bin:/bin', HOME: os.homedir()}});
  assert.equal(references.peek(REF), VALUE);
  assert.equal(references.peek('op://Dev/Other/credential'), undefined, 'peek never asks 1Password');
  assert.equal(references.peek('plain'), 'plain');
  fail = true;
  const denied = await references.resolve(REF, {fresh: true}).catch(error => error);
  assert.ok(denied instanceof SecretReferenceError && denied.problem === 'denied');
  assert.equal(await references.resolve(REF), VALUE, 'a check that fails leaves the value already read');
  const OTHER = 'op://Dev/Anthropic/credential';
  assert.equal((await references.resolve(OTHER).catch(error => error)).problem, 'denied');
  clock += 10_000;
  assert.equal((await references.resolve(OTHER).catch(error => error)).problem, 'denied');
  assert.equal(calls.length, 3, 'a failure is answered again for a moment, without asking');
  fail = false;
  clock += 10_000;
  assert.equal(await references.resolve(OTHER), VALUE);
  assert.equal(calls.length, 4);
});

test('forget drops a removed credential’s resolved secret and its remembered failure', async () => {
  let clock = 0, fail = false;
  const {calls, references} = reader({now: () => clock, answer: () => fail ? {stderr: 'authorization prompt dismissed, please try again', exitCode: 1} : {stdout: VALUE, exitCode: 0}});
  assert.equal(await references.resolveValue(REF), VALUE);
  references.forget(REF);
  assert.equal(references.peek(REF), undefined);
  assert.equal(await references.resolveValue(REF), VALUE);
  assert.equal(calls.length, 2, 'the next use reads it again rather than keeping the old value');
  fail = true;
  assert.equal((await references.resolve(REF, {fresh: true}).catch(error => error)).problem, 'denied');
  references.forget(REF);
  fail = false;
  assert.equal(await references.resolve(REF), VALUE, 'a removed failure does not outlive the credential either');
});

test('each failure says what to do: op missing, the app integration off, signed out, no such item, denied', async () => {
  const none = createSecretReferences({launcher: () => assert.fail('no op to start'), loginPath: async () => temp(), folders: []});
  assert.equal((await none.resolve(REF).catch(error => error)).problem, 'not-installed');
  const said = stderr => referenceProblem(REF, `[ERROR] 2026/11/19 22:00:00 ${stderr}`).problem;
  assert.equal(said(`could not read secret '${REF}': error initializing client: connecting to desktop app: read: connection reset, make sure 1Password CLI is installed correctly, then open the 1Password app, select 1Password > Settings > Developer and make sure the 'Integrate with 1Password CLI' setting is turned on`), 'app');
  assert.equal(said('You are not currently signed in. Please run `op signin --help` for instructions'), 'signed-out');
  assert.equal(said(`could not read secret '${REF}': "OpenAI" isn't an item in the "Dev" vault. Specify the item with its UUID, name, or domain.`), 'not-found');
  assert.equal(said('authorization prompt dismissed, please try again'), 'denied');
  const other = referenceProblem(REF, 'something new');
  assert.deepEqual([other.problem, other.message.includes('something new'), other.message.includes(VALUE)], ['failed', true, false]);
});

/** A model manager on a new folder, with models.dev held to say nothing (no request is made for it). */
async function managerIn(dir, more) {
  const {createModelManagers} = await (await loadBundle()).loadModels();
  writeFileSync(path.join(dir, 'models-dev.json'), JSON.stringify({version: 1, checkedAt: Date.now(), providers: {}}));
  return (await createModelManagers({modelsJsonPath: () => path.join(dir, 'models.json'), credentialsJsonPath: () => path.join(dir, 'credentials.json'), publicMetadataCachePath: path.join(dir, 'models-dev.json'),
    settings: () => ({get: () => undefined, set: () => {}, async setAsync() {}}), providerCli: async () => ({owns: () => false, decorateModels: list => list, decorateInventory: value => value}),
    credentialsChanged() {}, inventoryChanged() {}, runCommand: async () => ({exitCode: 0, stdout: ''}), keychain: 'plain', ...more}))(0);
}
const items = () => {
  const values = new Map();
  return {values, keychain: (accountId, item) => ({read: () => values.get(`aux.${item}_${accountId}`) ?? null, write: json => void values.set(`aux.${item}_${accountId}`, json), warn() {}})};
};

test('only the reference is stored and shown: the key file and Keychain item, the Settings row and a custom provider as a page sees it', async () => {
  const dir = temp(), chain = items(), {references} = reader(), manager = await managerIn(dir, {keychain: chain.keychain, references});
  manager.credentials.set('openai', {type: 'api_key', key: REF});
  await manager.setModelsJsonProvider('proxy', {api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: `Bearer ${REF}`, models: [{id: 'p-1'}]});
  const rows = (await manager.listSettingsInventory()).connectedProviders;
  assert.deepEqual([rows.find(row => row.providerId === 'openai').reference, rows.find(row => row.providerId === 'proxy').reference], [REF, `Bearer ${REF}`]);
  assert.equal(await manager.getApiKeyForProvider('openai'), VALUE);
  assert.equal(await manager.getApiKeyForProvider('proxy'), `Bearer ${VALUE}`);
  const stored = [readFileSync(path.join(dir, 'credentials.json'), 'utf8'), readFileSync(path.join(dir, 'models.json'), 'utf8'), ...chain.values.values()].join('\n');
  assert.ok(stored.includes(REF) && !stored.includes(VALUE));
  const {redactCustomProviderConfigForUi} = await import('../src/models/manager.ts');
  assert.deepEqual(redactCustomProviderConfigForUi({apiKey: REF, headers: {'x-api-key': 'sk-plain'}}), {apiKey: REF});
  assert.deepEqual(redactCustomProviderConfigForUi({apiKey: 'sk-plain'}), {});
  assert.deepEqual(hiddenServer({transport: 'stdio', command: 'x', args: [], env: {TOKEN: 'sk-plain', KEY: REF}}).env, {TOKEN: '', KEY: REF});
});

test('removing or replacing a credential forgets the secret value it used', async () => {
  const {references, calls} = reader();
  const manager = await managerIn(temp(), {references});
  manager.credentials.set('openai', {type: 'api_key', key: REF});
  assert.equal(await manager.getApiKeyForProvider('openai'), VALUE);
  await manager.removeCredential('openai');
  assert.equal(references.peek(REF), undefined);
  await manager.setModelsJsonProvider('proxy', {api: 'openai-completions', baseUrl: 'https://api.example/v1', apiKey: REF, models: [{id: 'p-1'}]});
  assert.equal(await manager.getApiKeyForProvider('proxy'), VALUE);
  await manager.setModelsJsonProvider('proxy', {api: 'openai-completions', baseUrl: 'https://api.example/v1', apiKey: `Bearer ${REF}`, models: [{id: 'p-1'}]});
  assert.equal(references.peek(REF), undefined, 'a replacement with another stored secret drops the old one');
  assert.equal(await manager.getApiKeyForProvider('proxy'), `Bearer ${VALUE}`);
  const before = calls.length;
  await manager.removeModelsJsonProvider('proxy');
  assert.equal(references.peek(REF), undefined);
  assert.equal(calls.length, before, 'forgetting never asks 1Password');
});

test('a reference that cannot be read is the provider row’s words until one is read, and background upkeep never asks', async () => {
  let reads = 0, locked = true;
  const references = {peek: () => undefined, resolveValue: async () => {
    reads++;
    if (locked) throw new SecretReferenceError('signed-out', 'Sign in to the 1Password app, then try again.');
    return VALUE;
  }};
  const manager = await managerIn(temp(), {references});
  manager.credentials.set('openai', {type: 'api_key', key: REF});
  assert.equal(await manager.getApiKeyForProvider('openai', {quiet: true}), undefined);
  assert.equal(reads, 0);
  await assert.rejects(manager.getApiKeyForProvider('openai'), {message: 'Sign in to the 1Password app, then try again.'});
  const row = () => manager.listSettingsInventory().then(inventory => inventory.connectedProviders.find(each => each.providerId === 'openai'));
  assert.equal((await row()).referenceError, 'Sign in to the 1Password app, then try again.');
  locked = false;
  assert.equal(await manager.getApiKeyForProvider('openai'), VALUE);
  assert.equal((await row()).referenceError, undefined);
});

test('an MCP server’s env and header references are read as it starts; one that cannot be read is the row’s message', async () => {
  const asked = [];
  configureMcpHost({resolveSecret: async value => (asked.push(value), value.replace(REF, VALUE)), loginShellPath: () => '/usr/bin:/bin'});
  const stdio = await createTransport('files', {enabled: true, transport: 'stdio', command: '/bin/echo', env: {KEY: REF, MODE: 'fast'}}, 0);
  assert.deepEqual([stdio._serverParams.env.KEY, stdio._serverParams.env.MODE], [VALUE, 'fast']);
  await createTransport('remote', {enabled: true, transport: 'streamable-http', url: 'https://mcp.example/mcp', auth: {type: 'headers', headers: {Authorization: `Bearer ${REF}`}}}, 0);
  assert.deepEqual(asked, [REF, `Bearer ${REF}`], 'only a value holding a reference is read');
  const failure = new SecretReferenceError('app', 'Open the 1Password app and turn on Settings › Developer › Integrate with 1Password CLI, then try again.');
  assert.deepEqual(classifyMcpConnectionFailure(failure), {type: 'invalid_server', message: failure.message});
});

test('clear wipes all cached secrets/failures and in-flight resolves before forget or clear never repopulate the cache', async () => {
  const folder = temp();
  writeFileSync(path.join(folder, 'op'), '#!/bin/sh\nexit 1\n');
  chmodSync(path.join(folder, 'op'), 0o755);
  const pending = [];
  const launcher = (_file, args, {onStdout, onStderr}) => {
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    pending.push({
      ref: args[2],
      succeed: text => { onStdout(Buffer.from(text)); finish({exitCode: 0, signal: null}); },
      fail: text => { onStderr(Buffer.from(text)); finish({exitCode: 1, signal: null}); },
    });
    return {done, kill() {}};
  };
  const references = createSecretReferences({launcher, loginPath: async () => folder, folders: []});
  const REF_A = 'op://Dev/A/credential', REF_B = 'op://Dev/B/credential';

  // 1) In-flight resolve started before forget(REF_A) must NOT repopulate cache or overwrite a newer post-forget resolve.
  const staleRead = references.resolve(REF_A);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 1);
  references.forget(REF_A);
  const freshRead = references.resolve(REF_A);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2, 'a post-forget resolve starts a fresh read instead of joining the stale one');
  pending[1].succeed('fresh-value');
  assert.equal(await freshRead, 'fresh-value');
  assert.equal(references.peek(REF_A), 'fresh-value');
  pending[0].succeed('stale-value');
  assert.equal(await staleRead, 'stale-value');
  assert.equal(references.peek(REF_A), 'fresh-value', 'stale in-flight read did not overwrite the fresh cached value');

  // 2) An in-flight failure started before forget must not poison the failure cache.
  const staleFail = references.resolve(REF_B);
  await new Promise(resolve => setImmediate(resolve));
  references.forget(REF_B);
  pending[2].fail('authorization prompt dismissed');
  await assert.rejects(staleFail, {problem: 'denied'});
  const retryB = references.resolve(REF_B);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 4, 'stale failure was not cached after forget');
  pending[3].succeed('val-b');
  assert.equal(await retryB, 'val-b');

  // 3) clear() wipes every cached secret and prevents in-flight reads started before clear() from repopulating.
  const REF_C = 'op://Dev/C/credential';
  const beforeClear = references.resolve(REF_C);
  await new Promise(resolve => setImmediate(resolve));
  references.clear();
  assert.equal(references.peek(REF_A), undefined);
  assert.equal(references.peek(REF_B), undefined);
  pending[4].succeed('pre-clear-secret');
  assert.equal(await beforeClear, 'pre-clear-secret');
  assert.equal(references.peek(REF_C), undefined, 'in-flight read started before clear() never repopulates the cache');
});

test('Credentials mutations in manager.ts forget replaced/synced API key references and signOut invokes onSignedOut', async () => {
  const {createModelManagers} = await import('../src/models/manager.ts');
  const {createCloudAccount} = await import('../src/auth/cloud-account.ts');
  const dir = temp(), REF_1 = 'op://Dev/Key1/credential', REF_2 = 'op://Dev/Key2/credential';
  const {references} = reader({answer: args => ({stdout: args[2] === REF_1 ? 'val-1' : 'val-2', exitCode: 0})});
  writeFileSync(path.join(dir, 'models-dev.json'), JSON.stringify({version: 1, checkedAt: Date.now(), providers: {}}));
  const manager = (await createModelManagers({
    modelsJsonPath: () => path.join(dir, 'models.json'), credentialsJsonPath: () => path.join(dir, 'credentials.json'),
    publicMetadataCachePath: path.join(dir, 'models-dev.json'),
    settings: () => ({get: () => undefined, set: () => {}, async setAsync() {}}),
    providerCli: async () => ({owns: () => false, decorateModels: list => list, decorateInventory: value => value}),
    credentialsChanged() {}, inventoryChanged() {}, runCommand: async () => ({exitCode: 0, stdout: ''}), keychain: 'plain', references,
  }))(0);
  await manager.credentials.setAsync('openai', {type: 'api_key', key: REF_1});
  assert.equal(await manager.getApiKeyForProvider('openai'), 'val-1');
  assert.equal(references.peek(REF_1), 'val-1');
  await manager.credentials.setAsync('openai', {type: 'api_key', key: REF_2});
  assert.equal(references.peek(REF_1), undefined, 'replacing a credential forgets the old reference');
  assert.equal(await manager.getApiKeyForProvider('openai'), 'val-2');
  await manager.credentials.replaceApiKeysAsync({});
  assert.equal(references.peek(REF_2), undefined, 'sync replacing API keys forgets removed references');

  // CloudAccount.signOut invokes onSignedOut so daemon clears secret references.
  let signedOutAccount;
  const row = {id: 0, mode: 'cloud', authStatus: 'active', name: 'A', provider: 'email', userId: 'u1', createdAt: 1, incarnationId: 'inc1'};
  let session = {accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 60_000};
  const registry = {
    allAccountIds: () => [0],
    onChange: () => () => {},
    requireAccount: () => row, getAccount: () => row, getSession: () => session,
    removeSession: () => { session = undefined; }, clearProfileBindingsForAccount: () => {},
    editAccount: (_id, edit) => { edit(row); return row; }, getAll: () => ({accounts: [row], profileAccountBindings: {}}),
  };
  const cloud = createCloudAccount({
    registry, service: {request: async () => ({})}, settings: () => ({get: () => ({}), async setAsync() {}}),
    onSignedOut: accountId => { signedOutAccount = accountId; references.clear(); },
  });
  await references.resolveValue(REF_1);
  assert.equal(references.peek(REF_1), 'val-1');
  await cloud.signOut(0);
  assert.equal(signedOutAccount, 0);
  assert.equal(references.peek(REF_1), undefined, 'sign-out clears cached secret references');

  // Daemon-level forgetSecretReference / clearSecretReferences helpers clear only an initialized reader.
  const {clearSecretReferences, forgetSecretReference, secretReferences} = await import('../src/secret-references.ts');
  const uninitializedDaemon = {};
  await forgetSecretReference(uninitializedDaemon, REF_1);
  await clearSecretReferences(uninitializedDaemon);
  const folder = temp();
  writeFileSync(path.join(folder, 'op'), '#!/bin/sh\nexit 1\n');
  chmodSync(path.join(folder, 'op'), 0o755);
  const daemon = {
    launcher: (file, args, {onStdout}) => {
      if (args.some(arg => arg.includes('__AUX_PATH_START__'))) {
        onStdout(Buffer.from(`__AUX_PATH_START__\n${folder}\n__AUX_PATH_END__`));
      } else onStdout(Buffer.from('daemon-secret'));
      return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
    },
  };
  const daemonRefs = await secretReferences(daemon);
  assert.equal(await daemonRefs.resolveValue(REF_1), 'daemon-secret');
  await forgetSecretReference(daemon, REF_1);
  assert.equal(daemonRefs.peek(REF_1), undefined);
  assert.equal(await daemonRefs.resolveValue(REF_2), 'daemon-secret');
  await clearSecretReferences(daemon);
  assert.equal(daemonRefs.peek(REF_2), undefined);
});
