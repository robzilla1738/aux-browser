import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {attachFeedBundle, embedArchiveBundles, sparkleFeedBody} from './pq-appcast.mjs';
import {encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest} from './pq-manifest.mjs';

const {privateKey, publicKey} = generateKeyPairSync('ml-dsa-65');
const trust = new Map([['fixture-root', publicKey]]);
const policy = {kind: 'mac', channel: 'stable', minimumSequence: 759, minimumBuild: 759};
const origin = 'https://withaux.com';
const body = '<?xml version="1.0"?><rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><item><sparkle:version>759</sparkle:version><sparkle:shortVersionString>1.0.0</sparkle:shortVersionString><enclosure url="https://withaux.com/downloads/Aux-759.zip" length="4"/><sparkle:deltas><enclosure url="https://withaux.com/downloads/Aux759-757.delta" length="5"/></sparkle:deltas></item></channel></rss>';
const edSigned = xml => Buffer.from(xml + `<!-- sparkle-signatures:\nedSignature: ${Buffer.alloc(64).toString('base64')}\nlength: ${Buffer.byteLength(xml)}\n-->`);
const bundle = (name, payload, overrides = {}) => {
  const bytes = encodeReleaseManifest({
    keyId: 'fixture-root', sequence: 759, kind: 'mac', channel: 'stable', version: '1.0.0', build: 759,
    artifacts: [{name, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex')}],
    ...overrides,
  });
  return encodeReleaseBundle(bytes, signReleaseManifest(bytes, privateKey));
};
const archives = new Map([
  ['Aux-759.zip', bundle('Aux-759.zip', Buffer.from('full'))],
  ['Aux759-757.delta', bundle('Aux759-757.delta', Buffer.from('delta'))],
]);

test('full and delta bundles are embedded before Ed signing, then the exact XML body gets a PQ feed bundle', () => {
  const xml = embedArchiveBundles(edSigned(body), archives, trust, policy, origin);
  const text = xml.toString('utf8');
  assert.match(text, /sparkle:auxPqBundle=/);
  assert.equal((text.match(/sparkle:auxPqBundle=/g) ?? []).length, 2);
  const feed = bundle('appcast.xml', xml);
  assert.deepEqual(sparkleFeedBody(edSigned(text)), xml);
  const completed = attachFeedBundle(edSigned(text), feed, trust, policy, origin);
  assert.equal(completed.subarray(0, xml.length).toString(), text);
  assert.match(completed.toString(), /\nauxPqBundle: [A-Za-z0-9+/=]+\n-->$/);
  assert.match(attachFeedBundle(Buffer.concat([edSigned(text), Buffer.from('\n')]), feed, trust, policy, origin).toString(), /\nauxPqBundle: [A-Za-z0-9+/=]+\n-->\n$/);
  assert.throws(() => attachFeedBundle(completed, feed, trust, policy, origin), /already/);
});

test('missing, substituted and mismatched archive bundles fail before creating an XML body', () => {
  assert.throws(() => embedArchiveBundles(edSigned(body), new Map(), trust, policy, origin), /Missing signed archive bundle/);
  const altered = new Map(archives);
  altered.set('Aux-759.zip', Buffer.alloc(archives.get('Aux-759.zip').length));
  assert.throws(() => embedArchiveBundles(edSigned(body), altered, trust, policy, origin));
  assert.throws(() => embedArchiveBundles(edSigned(body.replace('length="4"', 'length="3"')), archives, trust, policy, origin), /does not match/);
  const wrongRelease = new Map(archives);
  wrongRelease.set('Aux759-757.delta', bundle('Aux759-757.delta', Buffer.from('delta'), {sequence: 760}));
  assert.throws(() => embedArchiveBundles(edSigned(body), wrongRelease, trust, policy, origin), /different releases/);
  assert.throws(() => embedArchiveBundles(edSigned(body.replace('shortVersionString>1.0.0', 'shortVersionString>1.0.1')), archives, trust, policy, origin), /does not match/);
  assert.throws(() => embedArchiveBundles(edSigned(body.replace('https:\/\/withaux.com', 'https://other.example')), archives, trust, policy, origin), /Unexpected appcast download URL/);
});

test('feed bundle binds exactly the Ed-signed XML, never the unsigned trailer', () => {
  const xml = embedArchiveBundles(edSigned(body), archives, trust, policy, origin).toString();
  const feed = bundle('appcast.xml', Buffer.from(xml));
  assert.throws(() => attachFeedBundle(edSigned(xml.replace('Aux-759.zip', 'Aux-760.zip')), feed, trust, policy, origin), /Feed bundle does not match/);
  assert.throws(() => attachFeedBundle(edSigned(xml.replace('sparkle:auxPqBundle=', 'sparkle:other=')), bundle('appcast.xml', Buffer.from(xml.replace('sparkle:auxPqBundle=', 'sparkle:other='))), trust, policy, origin), /unsigned archive/);
  assert.throws(() => embedArchiveBundles(Buffer.from(body), archives, trust, policy, origin), /Missing Sparkle feed signature/);
});
