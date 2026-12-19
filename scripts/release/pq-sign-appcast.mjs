#!/usr/bin/env node
// Sign one Aux release's Sparkle feed, full ZIP and deltas with the ML-DSA-65 release root.
// package.py and local-update-feed.py run this after generate_appcast; the private key arrives on stdin.
import {createHash, createPrivateKey, createPublicKey} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {constants, readFileSync} from 'node:fs';
import {open, readFile, rename, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {attachFeedBundle, embedArchiveBundles, sparkleFeedBody} from './pq-appcast.mjs';
import {encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest, verifyReleaseBundle} from './pq-manifest.mjs';
import {parseInstalledReleaseRoots} from './pq-release-trust.mjs';

const SPARKLE = 'http://www.andymatuschak.org/xml-namespaces/sparkle';

async function artifactRecord(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({bigint: true});
    if (!before.isFile()) throw new Error(`Not a regular artifact: ${path}`);
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose: false})) hash.update(chunk);
    const after = await handle.stat({bigint: true});
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs) throw new Error(`Artifact changed while hashing: ${path}`);
    return {name: basename(path), size: Number(after.size), sha256: hash.digest('hex')};
  } finally { await handle.close(); }
}

/** The installed trust a client of this registry applies, and the root ID the private key signs as. */
export function signingTrust(registryValue, privateKeyPem) {
  parseInstalledReleaseRoots(registryValue);
  const privateKey = createPrivateKey(privateKeyPem);
  const spki = createPublicKey(privateKey).export({format: 'der', type: 'spki'}).toString('base64');
  const root = registryValue.roots.find(entry => entry.spki === spki);
  if (!root) throw new Error('The release key is not a root this client pins');
  const trustedKeys = new Map(registryValue.roots.map(entry =>
    [entry.id, createPublicKey({key: Buffer.from(entry.spki, 'base64'), format: 'der', type: 'spki'})]));
  const policy = {kind: registryValue.kind, channel: registryValue.channel,
    minimumSequence: registryValue.minimumSequence, minimumBuild: registryValue.minimumBuild};
  return {privateKey, keyId: root.id, trustedKeys, policy};
}

function releaseItem(text) {
  const field = tag => {
    const values = [...text.matchAll(new RegExp(`<sparkle:${tag}>([^<]*)</sparkle:${tag}>`, 'g'))];
    if (values.length !== 1) throw new Error(`Expected one appcast sparkle:${tag}`);
    return values[0][1];
  };
  const build = field('version');
  if (!/^[1-9][0-9]*$/.test(build)) throw new Error('Invalid appcast build');
  return {build: Number(build), version: field('shortVersionString')};
}

function sign(trust, sequence, release, artifacts) {
  const bytes = encodeReleaseManifest({keyId: trust.keyId, sequence, kind: trust.policy.kind,
    channel: trust.policy.channel, ...release, artifacts});
  return encodeReleaseBundle(bytes, signReleaseManifest(bytes, trust.privateKey));
}

async function replace(path, bytes) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(temporary, bytes, {flag: 'wx'});
  await rename(temporary, path);
}

/** Embed a bundle per archive, have Sparkle Ed-sign that exact XML again, then add the feed bundle.
 * `edSign(path)` is Sparkle's sign_update over the feed file. Returns the final feed bytes. */
export async function signAppcast({appcast, archives, registry, privateKeyPem, origin, edSign}) {
  const trust = signingTrust(registry, privateKeyPem);
  if (!(await readFile(appcast, 'utf8')).includes(`xmlns:sparkle="${SPARKLE}"`)) throw new Error('Not a Sparkle appcast');
  const release = releaseItem(await readFile(appcast, 'utf8'));
  const records = await Promise.all(archives.map(artifactRecord));
  const bundles = new Map(records.map(record => [record.name, sign(trust, release.build, release, [record])]));
  await replace(appcast, embedArchiveBundles(await readFile(appcast), bundles, trust.trustedKeys, trust.policy, origin));
  await edSign(appcast);
  const edSigned = await readFile(appcast);
  const body = sparkleFeedBody(edSigned);
  const feed = sign(trust, release.build, release, [{name: 'appcast.xml', size: body.length,
    sha256: createHash('sha256').update(body).digest('hex')}]);
  const completed = attachFeedBundle(edSigned, feed, trust.trustedKeys, trust.policy, origin);
  await replace(appcast, completed);
  await verifySignedAppcast({appcast, archives, registry, origin});
  return completed;
}

/** What a pinned client checks, plus each archive's bytes: the feed bundle and every enclosure. */
export async function verifySignedAppcast({appcast, archives, registry, origin}) {
  parseInstalledReleaseRoots(registry);
  const trustedKeys = new Map(registry.roots.map(entry =>
    [entry.id, createPublicKey({key: Buffer.from(entry.spki, 'base64'), format: 'der', type: 'spki'})]));
  const policy = {kind: registry.kind, channel: registry.channel,
    minimumSequence: registry.minimumSequence, minimumBuild: registry.minimumBuild};
  const text = await readFile(appcast, 'utf8');
  const encoded = [...text.matchAll(/\nauxPqBundle: ([A-Za-z0-9+/=]+)\n-->\n?$/g)];
  if (encoded.length !== 1) throw new Error('The appcast has no post-quantum feed bundle');
  const stripped = text.replace(/auxPqBundle: [A-Za-z0-9+/=]+\n(-->\n?)$/, '$1');
  // attachFeedBundle refuses a mismatched body, root, release or enclosure; reattaching proves the stored bundle.
  attachFeedBundle(Buffer.from(stripped), Buffer.from(encoded[0][1], 'base64'), trustedKeys, policy, origin);
  const embedded = new Map([...text.matchAll(/<enclosure\b[^>]*\burl="([^"]*)"[^>]*>/g)].map(([tag, url]) => {
    const bundle = /\ssparkle:auxPqBundle="([^"]*)"/.exec(tag)?.[1];
    return [new URL(url).pathname.split('/').at(-1), bundle && Buffer.from(bundle, 'base64')];
  }));
  for (const path of archives) {
    const record = await artifactRecord(path);
    const manifest = verifyReleaseBundle(embedded.get(record.name) ?? Buffer.alloc(0), trustedKeys, policy);
    const signed = manifest.artifacts[0];
    if (signed.size !== record.size || signed.sha256 !== record.sha256) throw new Error(`Signed archive differs: ${record.name}`);
  }
  if (embedded.size !== archives.length) throw new Error('The appcast offers an archive that was not checked');
}

function options(argv) {
  const result = {archives: []};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (['--appcast', '--registry', '--origin', '--sign-update', '--account', '--ed-key-file'].includes(flag)) {
      result[flag.slice(2)] = argv[++index];
    } else if (flag === '--verify') result.verify = true;
    else result.archives.push(argv[index]);
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = options(process.argv.slice(2));
  try {
    if (!args.appcast || !args.registry || !args.origin || !args.archives.length) {
      throw new Error('usage: pq-sign-appcast.mjs --appcast FEED --registry ROOTS --origin ORIGIN ' +
        '(--verify | --sign-update BIN (--account NAME | --ed-key-file FILE)) ARCHIVE... < release-key.pem');
    }
    const registry = JSON.parse(await readFile(args.registry, 'utf8'));
    const common = {appcast: args.appcast, archives: args.archives, registry, origin: args.origin};
    if (args.verify) await verifySignedAppcast(common);
    else {
      if (!args['sign-update'] || !(args.account || args['ed-key-file'])) throw new Error('Sparkle Ed signing is required');
      const edKey = args.account ? ['--account', args.account] : ['--ed-key-file', args['ed-key-file']];
      const privateKeyPem = readFileSync(0, 'utf8');
      await signAppcast({...common, privateKeyPem,
        edSign: async path => { execFileSync(args['sign-update'], [...edKey, path], {stdio: ['ignore', 'ignore', 'inherit']}); }});
    }
  } catch (error) {
    console.error(`Aux post-quantum appcast: ${error.message}`);
    process.exitCode = 1;
  }
}
