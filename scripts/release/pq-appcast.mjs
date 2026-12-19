import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {verifyReleaseBundle} from './pq-manifest.mjs';

// Release tooling already installs the daemon's pinned XML parser.
const require = createRequire(new URL('../../apps/daemon/package.json', import.meta.url));
const {DOMParser} = require('linkedom');
const TRAILER = '<!-- sparkle-signatures:\n';
const SPARKLE_NAMESPACE = 'http://www.andymatuschak.org/xml-namespaces/sparkle';

function signedFeed(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new Error('Expected appcast bytes');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error('Invalid appcast UTF-8');
  const marker = text.lastIndexOf(TRAILER);
  const ending = text.endsWith('-->\n') ? '\n' : '';
  if (marker < 0 || !text.slice(0, text.length - ending.length).endsWith('-->')) throw new Error('Missing Sparkle feed signature trailer');
  const body = text.slice(0, marker);
  const trailer = text.slice(marker, text.length - ending.length);
  const lines = trailer.slice(TRAILER.length, -3).split('\n');
  if (lines.some(line => line.startsWith('auxPqBundle:'))) throw new Error('Feed already has a post-quantum bundle');
  if (lines.length !== 3 || !lines[0].startsWith('edSignature: ') ||
      !lines[1].startsWith('length: ') || lines[2] !== '') throw new Error('Invalid Sparkle feed signature trailer');
  const signature = Buffer.from(lines[0].slice(13), 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== lines[0].slice(13)) throw new Error('Invalid Sparkle feed signature');
  if (lines[1].slice(8) !== String(Buffer.byteLength(body))) throw new Error('Sparkle feed length mismatch');
  return {body, trailer, ending};
}

/** The exact XML bytes Sparkle parses and the post-quantum feed bundle signs. */
export function sparkleFeedBody(sparkleSignedFeed) {
  return Buffer.from(signedFeed(sparkleSignedFeed).body, 'utf8');
}

function releaseDocument(body) {
  if (body.includes('<!DOCTYPE') || body.includes('<!ENTITY')) throw new Error('Appcast DTD is not supported');
  const document = new DOMParser().parseFromString(body, 'text/xml');
  const root = document.documentElement;
  if (!root || root.tagName !== 'rss' || root.getAttribute('xmlns:sparkle') !== SPARKLE_NAMESPACE) {
    throw new Error('Invalid Aux appcast root');
  }
  return document;
}

function itemField(enclosure, tag) {
  let item = enclosure.parentNode;
  while (item && item.tagName !== 'item') item = item.parentNode;
  if (!item) throw new Error('Enclosure has no item');
  const fields = Array.from(item.childNodes).filter(node => node.nodeType === 1 && node.tagName === tag);
  if (fields.length !== 1) throw new Error(`Invalid appcast ${tag}`);
  return fields[0].textContent;
}

function itemBuild(enclosure) {
  const text = itemField(enclosure, 'sparkle:version');
  if (!/^[1-9][0-9]*$/.test(text)) throw new Error('Invalid appcast item build');
  const build = Number(text);
  if (!Number.isSafeInteger(build)) throw new Error('Invalid appcast item build');
  return build;
}

function artifactName(enclosure, origin) {
  const url = new URL(enclosure.getAttribute('url'));
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) throw new Error('Unexpected appcast download URL');
  const name = url.pathname.split('/').at(-1);
  if (!name || decodeURIComponent(name) !== name) throw new Error('Invalid appcast artifact URL');
  return name;
}

/** The `<enclosure` tags in document order, as written: the bundles are spliced into the exact
 * generate_appcast text instead of re-serializing XML that older Sparkle builds must still parse. */
function enclosureTags(body, document) {
  const tags = [...body.matchAll(/<enclosure\b[^>]*>/g)];
  const parsed = Array.from(document.getElementsByTagName('enclosure'));
  const urls = tags.map(tag => /\surl="([^"&<]*)"/.exec(tag[0])?.[1]);
  if (tags.length !== parsed.length || urls.some((url, index) => url !== parsed[index].getAttribute('url'))) {
    throw new Error('Appcast enclosures are not in their plain generated form');
  }
  return tags.map((tag, index) => ({at: tag.index + '<enclosure'.length, enclosure: parsed[index]}));
}

/** Stage 1: add independently signed bundles to each full and delta enclosure.
 * The returned XML body must be signed again by Sparkle's Ed25519 sign_update. */
export function embedArchiveBundles(sparkleSignedFeed, bundlesByName, trustedKeys, policy, downloadOrigin) {
  const {body} = signedFeed(sparkleSignedFeed);
  const document = releaseDocument(body);
  if (document.getElementsByTagName('item').length !== 1) throw new Error('Expected one Aux release item');
  const seen = new Set();
  const tags = enclosureTags(body, document);
  if (tags.length === 0) throw new Error('Appcast has no enclosures');
  let cohort;
  for (const {enclosure} of tags) {
    if (enclosure.hasAttribute('sparkle:auxPqBundle')) throw new Error('Appcast already has a post-quantum bundle');
    const name = artifactName(enclosure, downloadOrigin);
    if (seen.has(name)) throw new Error('Duplicate appcast artifact');
    seen.add(name);
    const bundle = bundlesByName.get(name);
    if (!bundle) throw new Error(`Missing signed archive bundle: ${name}`);
    const manifest = verifyReleaseBundle(bundle, trustedKeys, policy);
    const release = [manifest.keyId, manifest.sequence, manifest.version, manifest.build].join('\0');
    if (cohort && cohort !== release) throw new Error('Archive bundles are from different releases');
    cohort = release;
    if (manifest.build !== itemBuild(enclosure) || manifest.version !== itemField(enclosure, 'sparkle:shortVersionString') ||
        manifest.artifacts.length !== 1 || manifest.artifacts[0].name !== name ||
        enclosure.getAttribute('length') !== String(manifest.artifacts[0].size)) {
      throw new Error(`Archive bundle does not match appcast item: ${name}`);
    }
  }
  if (seen.size !== bundlesByName.size) throw new Error('Unused signed archive bundle');
  let text = body;
  for (const {at, enclosure} of tags.reverse()) {
    const encoded = bundlesByName.get(artifactName(enclosure, downloadOrigin)).toString('base64');
    text = `${text.slice(0, at)} sparkle:auxPqBundle="${encoded}"${text.slice(at)}`;
  }
  return Buffer.from(text, 'utf8');
}

/** Stage 2: append a signed bundle for the exact Ed25519-signed XML body.
 * It remains in Sparkle's unsigned trailer, which the source-pinned PQ fork must verify before XML parsing. */
export function attachFeedBundle(edSignedFeed, feedBundle, trustedKeys, policy, downloadOrigin) {
  const {body, trailer, ending} = signedFeed(edSignedFeed);
  const manifest = verifyReleaseBundle(feedBundle, trustedKeys, policy);
  const item = manifest.artifacts.length === 1 ? manifest.artifacts[0] : undefined;
  if (!item || item.name !== 'appcast.xml' || item.size !== Buffer.byteLength(body) ||
      item.sha256 !== createHash('sha256').update(body).digest('hex')) throw new Error('Feed bundle does not match signed XML');
  const document = releaseDocument(body);
  if (document.getElementsByTagName('item').length !== 1) throw new Error('Expected one Aux release item');
  const enclosures = Array.from(document.getElementsByTagName('enclosure'));
  if (!enclosures.length) throw new Error('Appcast has no enclosures');
  for (const enclosure of enclosures) {
    const encoded = enclosure.getAttribute('sparkle:auxPqBundle');
    if (!encoded) throw new Error('Appcast has an unsigned archive');
    const bundle = Buffer.from(encoded, 'base64');
    if (bundle.toString('base64') !== encoded) throw new Error('Invalid embedded archive bundle');
    const archive = verifyReleaseBundle(bundle, trustedKeys, policy);
    if (archive.keyId !== manifest.keyId || archive.sequence !== manifest.sequence ||
        archive.version !== manifest.version || archive.build !== manifest.build ||
        itemBuild(enclosure) !== manifest.build || itemField(enclosure, 'sparkle:shortVersionString') !== manifest.version ||
        archive.artifacts.length !== 1 ||
        archive.artifacts[0].name !== artifactName(enclosure, downloadOrigin) ||
        enclosure.getAttribute('length') !== String(archive.artifacts[0].size)) {
      throw new Error('Embedded archive does not match appcast item');
    }
  }
  return Buffer.from(body + trailer.slice(0, -3) + `auxPqBundle: ${feedBundle.toString('base64')}\n-->${ending}`, 'utf8');
}
