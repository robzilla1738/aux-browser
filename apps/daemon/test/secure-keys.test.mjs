import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const {createModelManagers} = await (await loadBundle()).loadModels();
const home = () => mkdtempSync(path.join(os.tmpdir(), 'aux-keys-'));
const items = () => {
  const values = new Map(), warnings = [];
  return {values, warnings, keychain: (accountId, item) => ({
    read: () => values.get(`aux.${item}_${accountId}`) ?? null,
    write: json => void values.set(`aux.${item}_${accountId}`, json),
    warn: text => void warnings.push(text),
  })};
};
const managersFor = (dir, keychain) => createModelManagers({
  modelsJsonPath: () => path.join(dir, 'models.json'), credentialsJsonPath: () => path.join(dir, 'credentials.json'),
  settings: () => ({get: () => undefined, set: () => {}, async setAsync() {}}), providerCli: async () => ({}), credentialsChanged() {}, inventoryChanged() {},
  runCommand: async () => ({exitCode: 0, stdout: ''}), keychain,
});


test('runtime credential and models.json writes use the async write admission path', async () => {
  const dir = home(), syncWrites = [], asyncWrites = [];
  const models = await createModelManagers({
    modelsJsonPath: () => path.join(dir, 'models.json'), credentialsJsonPath: () => path.join(dir, 'credentials.json'),
    settings: () => ({get: () => undefined, set: () => {}, async setAsync() {}}), providerCli: async () => ({}), credentialsChanged() {}, inventoryChanged() {},
    runCommand: async () => ({exitCode: 0, stdout: ''}), keychain: 'plain',
    write: work => (syncWrites.push('sync'), work()), writeAsync: async work => (asyncWrites.push('async'), await work()),
  });
  await models(0).credentials.setAsync('openai', {type: 'api_key', key: 'sk-async'});
  await models(0).setModelsJsonProvider('proxy', {baseUrl: 'http://proxy.invalid/v1', api: 'openai-completions', models: [{id: 'p-1'}]});
  assert.equal(syncWrites.length, 0, 'runtime writes never use the event-loop-blocking admission path');
  assert.ok(asyncWrites.length >= 2, 'both files were replaced through async admission');
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'credentials.json'), 'utf8')).openai.key, 'sk-async');
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'models.json'), 'utf8')).providers.proxy.models[0].id, 'p-1');
});

test('provider keys: a plain file moves to the Keychain item and keeps only the marker; a missing item reads empty with a warning', async () => {
  const dir = home(), chain = items(), file = path.join(dir, 'credentials.json');
  writeFileSync(file, JSON.stringify({openai: {type: 'api_key', key: 'sk-test'}}));
  const models = await managersFor(dir, chain.keychain);
  assert.deepEqual(models(0).credentials.get('openai'), {type: 'api_key', key: 'sk-test'});
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {format: 'aux.credentials.v2', revision: 1});
  assert.deepEqual(JSON.parse(chain.values.get('aux.credentials_0')), {openai: {type: 'api_key', key: 'sk-test'}});
  models(0).credentials.set('anthropic', {type: 'api_key', key: 'sk-ant'});
  assert.deepEqual(models(0).credentials.list().sort(), ['anthropic', 'openai']);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 2);
  // A home moved to another Mac: its this-device-only item is not there.
  const elsewhere = await managersFor(dir, items().keychain);
  assert.deepEqual(elsewhere(0).credentials.getAll(), {});
  // Without a Keychain (not Aux on macOS, chosen by name) the file stays plain.
  const plainDir = home(), plain = await managersFor(plainDir, 'plain');
  plain(0).credentials.set('openai', {type: 'api_key', key: 'sk-plain'});
  assert.deepEqual(JSON.parse(readFileSync(path.join(plainDir, 'credentials.json'), 'utf8')), {openai: {type: 'api_key', key: 'sk-plain'}});
});

test('custom provider secrets: a plain models.json is sealed when read, merged back for the provider, and written without them', async () => {
  const dir = home(), chain = items(), file = path.join(dir, 'models.json');
  writeFileSync(file, JSON.stringify({providers: {proxy: {baseUrl: 'http://proxy.invalid/v1', api: 'openai-completions', apiKey: 'sk-proxy', models: [{id: 'p-1'}]}}}));
  const models = await managersFor(dir, chain.keychain);
  assert.equal(models(0).modelsJson.provider('proxy').apiKey, 'sk-proxy');
  const sealed = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([sealed.providers.proxy.apiKey, sealed.auxSecrets], [undefined, {format: 'aux.models.v2', revision: 1}]);
  assert.deepEqual(JSON.parse(chain.values.get('aux.models_0')), [[['providers', 'proxy', 'apiKey'], 'sk-proxy']]);
  // A later write leaves the item alone when the secrets did not change, and the marker stays.
  models(0).modelsJson.setProviderModelConfigs('proxy', [{id: 'p-1'}, {id: 'p-2'}]);
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([after.providers.proxy.models.length, after.auxSecrets, models(0).modelsJson.provider('proxy').apiKey], [2, {format: 'aux.models.v2', revision: 1}, 'sk-proxy']);
});

test('a key the Keychain refuses is used but written to neither file, the change says it was not saved, and a later change saves it', async () => {
  const dir = home(), chain = items(), credentials = path.join(dir, 'credentials.json'), modelsFile = path.join(dir, 'models.json');
  let refuse = true;
  const keychain = (accountId, item) => ({...chain.keychain(accountId, item), write: json => { if (refuse) throw Error('Secure storage operation failed'); chain.values.set(`aux.${item}_${accountId}`, json); }});
  const models = await managersFor(dir, keychain), manager = models(0);
  await assert.rejects(manager.credentials.setAsync('openai', {type: 'api_key', key: 'sk-held'}), {appCode: 'AUX_SECRET_NOT_SAVED'});
  assert.deepEqual(manager.credentials.get('openai'), {type: 'api_key', key: 'sk-held'}, 'held and used');
  await assert.rejects(manager.setModelsJsonProvider('proxy', {baseUrl: 'http://proxy.invalid/v1', api: 'openai-completions', apiKey: 'sk-proxy-held', models: [{id: 'p-1'}]}), {appCode: 'AUX_SECRET_NOT_SAVED'});
  assert.equal(manager.modelsJson.provider('proxy').apiKey, 'sk-proxy-held');
  const onDisk = () => [credentials, modelsFile].map(file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } }).join('\n');
  assert.ok(!onDisk().includes('sk-held') && !onDisk().includes('sk-proxy-held'), 'no new secret bytes on disk');
  assert.equal(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.proxy.models[0].id, 'p-1', 'the rest of the provider is saved');
  // The Keychain is back: the next change saves what was held with it.
  refuse = false;
  await manager.credentials.setAsync('anthropic', {type: 'api_key', key: 'sk-ant'});
  assert.deepEqual(JSON.parse(chain.values.get('aux.credentials_0')), {openai: {type: 'api_key', key: 'sk-held'}, anthropic: {type: 'api_key', key: 'sk-ant'}});
  assert.deepEqual(JSON.parse(readFileSync(credentials, 'utf8')), {format: 'aux.credentials.v2', revision: 1});
  await manager.setModelsJsonProvider('proxy', {...manager.modelsJson.provider('proxy'), name: 'Proxy'});
  assert.deepEqual(JSON.parse(chain.values.get('aux.models_0')), [[['providers', 'proxy', 'apiKey'], 'sk-proxy-held']]);
  assert.ok(!onDisk().includes('sk-'));
  const restarted = await managersFor(dir, chain.keychain);
  assert.deepEqual([restarted(0).credentials.get('openai').key, restarted(0).modelsJson.provider('proxy').apiKey], ['sk-held', 'sk-proxy-held']);
});

test('a held custom provider key is offered to the Keychain again by a read 30 s later, though models.json has not changed', async () => {
  const dir = home(), chain = items(), realNow = Date.now;
  let refuse = true, offset = 0;
  const keychain = (accountId, item) => ({...chain.keychain(accountId, item), write: json => { if (refuse) throw Error('Secure storage operation failed'); chain.values.set(`aux.${item}_${accountId}`, json); }});
  Date.now = () => realNow() + offset;
  try {
    const manager = (await managersFor(dir, keychain))(0);
    await assert.rejects(manager.setModelsJsonProvider('proxy', {baseUrl: 'http://proxy.invalid/v1', api: 'openai-completions', apiKey: 'sk-later', models: [{id: 'p-1'}]}), {appCode: 'AUX_SECRET_NOT_SAVED'});
    assert.equal(manager.modelsJson.provider('proxy').apiKey, 'sk-later');
    refuse = false;
    assert.equal(manager.modelsJson.provider('proxy').apiKey, 'sk-later');
    assert.equal(chain.values.get('aux.models_0'), undefined, 'not offered again before 30 s');
    offset = 30_000;
    assert.equal(manager.modelsJson.provider('proxy').apiKey, 'sk-later');
    assert.deepEqual(JSON.parse(chain.values.get('aux.models_0')), [[['providers', 'proxy', 'apiKey'], 'sk-later']]);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'models.json'), 'utf8')).auxSecrets, {format: 'aux.models.v2', revision: 1});
  } finally {
    Date.now = realNow;
  }
});
