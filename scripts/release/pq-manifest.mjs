import { createHash, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';

const DOMAIN = Buffer.from('Aux release manifest v1\0', 'utf8');
const HEADER = 'aux-release-manifest-v1';
const HEX = /^[0-9a-f]{64}$/;
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const BUNDLE_MAGIC = Buffer.from('AUX-PQ-RELEASE-BUNDLE-V1\0', 'ascii');
const verifiedManifests = new WeakSet();

function integer(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value;
}

function token(value, label) {
  if (typeof value !== 'string' || !TOKEN.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function artifact(value) {
  const name = value.name;
  if (typeof name !== 'string' || !ARTIFACT_NAME.test(name) || basename(name) !== name || name === '.' || name === '..') {
    throw new Error('Invalid artifact name');
  }
  const size = integer(value.size, 'artifact size');
  if (typeof value.sha256 !== 'string' || !HEX.test(value.sha256)) throw new Error('Invalid artifact digest');
  return { name, size, sha256: value.sha256 };
}

export function encodeReleaseManifest(value) {
  const keyId = token(value.keyId, 'key ID');
  const sequence = integer(value.sequence, 'release sequence');
  const build = integer(value.build, 'build');
  if (sequence === 0 || build === 0) throw new Error('Release sequence and build must be positive');
  if (value.kind !== 'mac' && value.kind !== 'cli') throw new Error('Invalid release kind');
  if (value.channel !== 'stable' && value.channel !== 'beta') throw new Error('Invalid release channel');
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw new Error('Invalid release version');
  if (!Array.isArray(value.artifacts) || value.artifacts.length === 0) throw new Error('Missing artifacts');
  const artifacts = value.artifacts.map(artifact).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (let i = 1; i < artifacts.length; i++) {
    if (artifacts[i - 1].name === artifacts[i].name) throw new Error('Duplicate artifact');
  }
  return Buffer.from([
    HEADER,
    `key-id\t${keyId}`,
    `sequence\t${sequence}`,
    `kind\t${value.kind}`,
    `channel\t${value.channel}`,
    `version\t${value.version}`,
    `build\t${build}`,
    ...artifacts.map(item => `artifact\t${item.name}\t${item.size}\t${item.sha256}`),
    'end',
    '',
  ].join('\n'), 'utf8');
}

export function parseReleaseManifest(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 65536) throw new Error('Invalid manifest bytes');
  const lines = bytes.toString('utf8').split('\n');
  if (lines[0] !== HEADER || lines.at(-2) !== 'end' || lines.at(-1) !== '') throw new Error('Invalid manifest format');
  const field = (index, name) => {
    const parts = lines[index]?.split('\t');
    if (parts?.length !== 2 || parts[0] !== name) throw new Error(`Invalid manifest ${name}`);
    return parts[1];
  };
  const number = (index, name) => {
    const value = field(index, name);
    if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`Invalid manifest ${name}`);
    return Number(value);
  };
  const artifacts = lines.slice(7, -2).map(line => {
    const parts = line.split('\t');
    if (parts.length !== 4 || parts[0] !== 'artifact' || !/^(0|[1-9][0-9]*)$/.test(parts[2])) throw new Error('Invalid artifact record');
    return { name: parts[1], size: Number(parts[2]), sha256: parts[3] };
  });
  const value = {
    keyId: field(1, 'key-id'),
    sequence: number(2, 'sequence'),
    kind: field(3, 'kind'),
    channel: field(4, 'channel'),
    version: field(5, 'version'),
    build: number(6, 'build'),
    artifacts,
  };
  if (!encodeReleaseManifest(value).equals(bytes)) throw new Error('Noncanonical release manifest');
  return value;
}

export function signReleaseManifest(bytes, privateKey) {
  parseReleaseManifest(bytes);
  if (privateKey.asymmetricKeyType !== 'ml-dsa-65') throw new Error('Release signing requires ML-DSA-65');
  return sign(null, Buffer.concat([DOMAIN, bytes]), privateKey);
}

export function encodeReleaseBundle(bytes, signature) {
  parseReleaseManifest(bytes);
  if (!Buffer.isBuffer(signature) || signature.length !== 3309) throw new Error('Invalid release signature');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([BUNDLE_MAGIC, length, bytes, signature]);
}

export function verifyReleaseBundle(bundle, trustedKeys, policy) {
  if (!Buffer.isBuffer(bundle) || bundle.length < BUNDLE_MAGIC.length + 4 + 3309 ||
      !bundle.subarray(0, BUNDLE_MAGIC.length).equals(BUNDLE_MAGIC)) throw new Error('Invalid release bundle');
  const length = bundle.readUInt32BE(BUNDLE_MAGIC.length);
  const start = BUNDLE_MAGIC.length + 4;
  if (length > 65536 || bundle.length !== start + length + 3309) throw new Error('Invalid release bundle length');
  return verifyReleaseManifest(bundle.subarray(start, start + length), bundle.subarray(start + length), trustedKeys, policy);
}

export function verifyReleaseManifest(bytes, signature, trustedKeys, policy) {
  const manifest = parseReleaseManifest(bytes);
  if (manifest.kind !== policy.kind || manifest.channel !== policy.channel) throw new Error('Wrong release target');
  if (manifest.sequence < integer(policy.minimumSequence, 'minimum release sequence') ||
      manifest.build < integer(policy.minimumBuild, 'minimum build')) throw new Error('Release rollback');
  const key = trustedKeys.get(manifest.keyId);
  if (key?.type !== 'public' || key.asymmetricKeyType !== 'ml-dsa-65') throw new Error('Untrusted release key');
  if (!Buffer.isBuffer(signature) || signature.length !== 3309 || !verify(null, Buffer.concat([DOMAIN, bytes]), key, signature)) {
    throw new Error('Invalid release signature');
  }
  manifest.artifacts.forEach(Object.freeze);
  Object.freeze(manifest.artifacts);
  Object.freeze(manifest);
  verifiedManifests.add(manifest);
  return manifest;
}

/** Return the same open descriptor that was hashed, preventing a pathname swap. A separate
 * installer must also prevent writes to this inode until extraction completes. */
export async function openVerifiedReleaseArtifact(manifest, name, path) {
  if (!verifiedManifests.has(manifest)) throw new Error('Release manifest was not verified');
  const entry = manifest.artifacts.find(item => item.name === name);
  if (!entry) throw new Error('Artifact absent from release manifest');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(entry.size)) throw new Error('Artifact size mismatch');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    while (size < entry.size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, entry.size - size), size);
      if (bytesRead === 0) throw new Error('Artifact size mismatch');
      hash.update(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('Artifact changed while hashing');
    }
    if (hash.digest('hex') !== entry.sha256) throw new Error('Artifact digest mismatch');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Useful for a check only; installation needs a protected snapshot and an extraction-boundary check. */
export async function verifyReleaseArtifact(manifest, name, path) {
  const handle = await openVerifiedReleaseArtifact(manifest, name, path);
  await handle.close();
}
