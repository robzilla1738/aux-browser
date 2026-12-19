import assert from 'node:assert/strict';
import test from 'node:test';
import {FORMAT, mergeSecrets, secureModelsFile, splitSecrets} from '../src/models/secure-models.mjs';

const config = {providers: {acme: {name: 'Acme', baseUrl: 'https://acme.test', apiKey: 'sk-1', headers: {Authorization: 'Bearer x', Accept: 'json'},
  models: [{id: 'm', headers: {'x-api-key': 'k', Origin: 'o'}}], modelOverrides: {m: {headers: {'X-Auth-Token': 't'}}}}, free: {name: 'Free'}}};
const keychain = item => ({item, warnings: [], read() { return this.item; }, write(json) { this.item = json; }, warn(text) { this.warnings.push(text); }});
const file = (chain, clock = {at: 0}) => secureModelsFile({read: () => chain.read(), write: json => chain.write(json), warn: text => chain.warn(text), now: () => clock.at});

test('keys and secret headers split out at every level, and merge back exactly', () => {
  const {stripped, secrets} = splitSecrets(config);
  assert.equal(secrets.length, 4);
  assert.equal(JSON.stringify(stripped).match(/sk-1|Bearer|"k"|"t"/), null);
  assert.equal(stripped.providers.acme.headers.Accept, 'json');
  assert.equal(stripped.providers.acme.models[0].headers.Origin, 'o');
  assert.deepEqual(mergeSecrets(stripped, secrets), config);
});

test('a plain file with secrets moves; the file then holds none', () => {
  const chain = keychain(null), store = file(chain), {data, rewrite} = store.open(config);
  assert.equal(rewrite, true);
  assert.deepEqual(data, config);
  const written = store.seal(data, config).file;
  assert.deepEqual(written.auxSecrets, {format: FORMAT, revision: 1});
  assert.equal(JSON.stringify(written).includes('sk-1'), false);
  assert.deepEqual(file(chain).open(JSON.parse(JSON.stringify(written))).data, config);
});

test('a file with no secrets stays as it is', () => {
  const chain = keychain(null), store = file(chain), plain = {providers: {free: {name: 'Free'}}};
  assert.equal(store.open(plain).rewrite, false);
  assert.deepEqual(store.seal(plain, plain).file, plain);
  assert.equal(chain.item, null);
});

test('a refused save leaves the file plain', () => {
  const chain = {...keychain(null), write() { throw Error('denied key'); }}, store = file(chain);
  store.open(config);
  assert.deepEqual(store.seal(config, config), {file: config});
  assert.match(chain.warnings[0], /stay in models\.json.*denied key/);
});

// Encryption hardening A: a new or changed secret is never written plain; it is held, merged back, and saved later.
test('a new secret the Keychain refuses is not written: the file keeps its own, the secret is held, and a later save keeps it', () => {
  const clock = {at: 0}, chain = keychain(null), write = chain.write.bind(chain);
  let refuse = true;
  chain.write = json => { if (refuse) throw Error('denied key'); write(json); };
  const store = file(chain, clock), disk = JSON.parse(JSON.stringify(config)), changed = JSON.parse(JSON.stringify(config));
  store.open(disk);
  changed.providers.acme.apiKey = 'sk-new';
  changed.providers.free.apiKey = 'sk-free';
  const {file: written, notSaved} = store.seal(changed, disk);
  assert.equal(notSaved?.appCode, 'AUX_SECRET_NOT_SAVED');
  assert.ok(!JSON.stringify(written).includes('sk-new') && !JSON.stringify(written).includes('sk-free'), 'no new secret bytes in the file');
  assert.equal(written.providers.acme.apiKey, 'sk-1', 'a changed secret keeps the value the file held');
  assert.equal(written.providers.free.apiKey, undefined, 'a new one is left out');
  assert.equal(written.providers.acme.headers.Accept, 'json', 'everything else is written');
  // The file as written opens with the held secrets in place, and is not offered again until 30 s have passed.
  const opened = store.open(JSON.parse(JSON.stringify(written)));
  assert.deepEqual([opened.data.providers.acme.apiKey, opened.data.providers.free.apiKey, opened.rewrite], ['sk-new', 'sk-free', false]);
  // Offered again with nothing new: still held, no second refusal.
  assert.equal(store.seal(opened.data, written).notSaved, undefined);
  refuse = false;
  clock.at += 30_000;
  const later = store.open(JSON.parse(JSON.stringify(written)));
  assert.equal(later.rewrite, true);
  const sealed = store.seal(later.data, written).file;
  assert.deepEqual(sealed.auxSecrets, {format: FORMAT, revision: 1});
  assert.ok(!JSON.stringify(sealed).includes('sk-'));
  assert.deepEqual(file(chain).open(JSON.parse(JSON.stringify(sealed))).data.providers.free.apiKey, 'sk-free');
});

test('over a marker, a refused change keeps the marker and its saved secrets, and holds the new one', () => {
  const chain = keychain(null), store = file(chain);
  store.open(config);
  const marked = store.seal(config, config).file, changed = JSON.parse(JSON.stringify(config));
  chain.write = () => { throw Error('full'); };
  changed.providers.acme.apiKey = 'sk-2';
  const {file: written, notSaved} = store.seal(changed, marked);
  assert.equal(notSaved?.appCode, 'AUX_SECRET_NOT_SAVED');
  assert.deepEqual(written, marked);
  assert.equal(store.open(JSON.parse(JSON.stringify(written))).data.providers.acme.apiKey, 'sk-2');
  assert.equal(file(keychain(chain.item)).open(JSON.parse(JSON.stringify(written))).data.providers.acme.apiKey, 'sk-1', 'a restart reads what was saved');
});

test('an unreadable Keychain keeps the file, and refuses to overwrite it', () => {
  const chain = {...keychain(null), read() { throw Error('locked'); }}, store = file(chain);
  const {stripped} = splitSecrets(config), {data} = store.open({...stripped, auxSecrets: {format: FORMAT, revision: 2}});
  assert.equal(data.providers.acme.apiKey, undefined);
  assert.equal(data.providers.acme.baseUrl, 'https://acme.test');
  assert.throws(() => store.seal(data, data), /locked/);
});

test('a change saves once, and an unchanged save leaves the Keychain alone', () => {
  const chain = keychain(null), store = file(chain);
  store.open(config);
  store.seal(config, config);
  let writes = 0;
  const write = chain.write.bind(chain);
  chain.write = json => { writes++; write(json); };
  assert.equal(store.seal(config, config).file.auxSecrets.revision, 1);
  assert.equal(writes, 0);
  const changed = JSON.parse(JSON.stringify(config));
  changed.providers.acme.apiKey = 'sk-2';
  assert.equal(store.seal(changed, config).file.auxSecrets.revision, 2);
  assert.equal(writes, 1);
});

test('a key whose provider left the file stays out', () => {
  const {secrets} = splitSecrets(config);
  assert.equal(mergeSecrets({providers: {free: {name: 'Free'}}}, secrets).providers.acme, undefined);
});

test('a model-level secret follows its model when the list is edited by hand (XSA-24)', () => {
  const config = {providers: {proxy: {baseUrl: 'https://p.example', models: [
    {id: 'a', headers: {Authorization: 'Bearer for-a'}}, {id: 'b', headers: {Authorization: 'Bearer for-b'}}]}}};
  const {stripped, secrets} = splitSecrets(config);
  stripped.providers.proxy.models.reverse();
  const merged = mergeSecrets(stripped, secrets);
  assert.deepEqual(merged.providers.proxy.models.map(model => [model.id, model.headers.Authorization]), [['b', 'Bearer for-b'], ['a', 'Bearer for-a']]);
  stripped.providers.proxy.models.splice(0, 1);
  assert.deepEqual(mergeSecrets(stripped, secrets).providers.proxy.models, [{id: 'a', headers: {Authorization: 'Bearer for-a'}}], 'a removed model’s secret goes nowhere');
  // A path written before ids were used still lands by position.
  assert.equal(mergeSecrets({models: [{id: 'x', headers: {}}]}, [[['models', '0', 'headers', 'Authorization'], 'old']]).models[0].headers.Authorization, 'old');
});
