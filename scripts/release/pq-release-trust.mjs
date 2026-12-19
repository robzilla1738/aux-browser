import {createPublicKey} from 'node:crypto';
import {verifyReleaseBundle} from './pq-manifest.mjs';

const REGISTRY_FORMAT = 'aux-pq-release-roots-v1';
const FLOOR_FORMAT = 'aux-pq-release-floor-v1';
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const registries = new WeakMap();
const decisions = new WeakSet();
// An ML-DSA-65 public key as every Node with ML-DSA (24.6 and later) exports it: this SPKI header, then the 1952-byte key.
// (`raw-public` export came later, in Node 24.15; the CLI runs on 24.7 and later.)
const ML_DSA_65_SPKI = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const ML_DSA_65_PUBLIC_BYTES = 1952;

function mlDsa65Raw(key) {
  const der = key.export({format: 'der', type: 'spki'});
  if (key.asymmetricKeyType !== 'ml-dsa-65' || der.length !== ML_DSA_65_SPKI.length + ML_DSA_65_PUBLIC_BYTES ||
      !der.subarray(0, ML_DSA_65_SPKI.length).equals(ML_DSA_65_SPKI)) throw new Error('Release root must be ML-DSA-65');
  return der.subarray(ML_DSA_65_SPKI.length);
}

function positive(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${label}`);
  return value;
}

function exactKeys(value, names, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('\0') !== [...names].sort().join('\0')) {
    throw new Error(`Invalid ${label}`);
  }
}

function target(kind, channel) {
  if ((kind !== 'mac' && kind !== 'cli') || (channel !== 'stable' && channel !== 'beta')) {
    throw new Error('Invalid release target');
  }
}

function rootKey(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
      Buffer.from(encoded, 'base64').toString('base64') !== encoded) throw new Error('Invalid release root');
  const key = createPublicKey({key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki'});
  mlDsa65Raw(key);
  return key;
}

/** Parse a registry embedded in the installed client, never one supplied by a release bundle. */
export function parseInstalledReleaseRoots(value) {
  exactKeys(value, ['format', 'generation', 'kind', 'channel', 'minimumSequence', 'minimumBuild', 'minimumEpoch', 'roots'], 'release root registry');
  if (value.format !== REGISTRY_FORMAT) throw new Error('Unknown release root registry format');
  target(value.kind, value.channel);
  const generation = positive(value.generation, 'registry generation');
  const minimumSequence = positive(value.minimumSequence, 'minimum release sequence');
  const minimumBuild = positive(value.minimumBuild, 'minimum build');
  const minimumEpoch = positive(value.minimumEpoch, 'minimum root epoch');
  if (!Array.isArray(value.roots) || value.roots.length === 0) throw new Error('Missing release roots');
  const keys = new Map();
  const publicKeys = new Set();
  const roots = value.roots.map((entry, index) => {
    exactKeys(entry, ['id', 'epoch', 'fromSequence', 'throughSequence', 'spki'], 'release root entry');
    if (typeof entry.id !== 'string' || !TOKEN.test(entry.id) || keys.has(entry.id)) throw new Error('Invalid release root ID');
    const epoch = positive(entry.epoch, 'root epoch');
    const fromSequence = positive(entry.fromSequence, 'root first sequence');
    const throughSequence = entry.throughSequence === null ? null : positive(entry.throughSequence, 'root last sequence');
    if (throughSequence !== null && throughSequence < fromSequence) throw new Error('Invalid root sequence window');
    if (index === 0 && epoch !== 1) throw new Error('First root epoch must be one');
    if (index > 0) {
      const previous = value.roots[index - 1];
      if (epoch !== previous.epoch + 1 || previous.throughSequence === null ||
          fromSequence <= previous.fromSequence || fromSequence > previous.throughSequence ||
          (throughSequence !== null && throughSequence <= previous.throughSequence)) {
        throw new Error('Release roots must overlap in increasing epochs');
      }
    }
    const key = rootKey(entry.spki);
    const identity = key.export({format: 'der', type: 'spki'}).toString('hex');
    if (publicKeys.has(identity)) throw new Error('Release roots must use distinct keys');
    publicKeys.add(identity);
    keys.set(entry.id, key);
    return Object.freeze({id: entry.id, epoch, fromSequence, throughSequence});
  });
  if (generation !== roots.at(-1).epoch || minimumEpoch > generation ||
      roots[0].fromSequence > minimumSequence || roots.at(-1).throughSequence !== null) {
    throw new Error('Invalid release root registry bounds');
  }
  const registry = Object.freeze({format: REGISTRY_FORMAT, generation, kind: value.kind, channel: value.channel,
    minimumSequence, minimumBuild, minimumEpoch, roots: Object.freeze(roots)});
  registries.set(registry, keys);
  return registry;
}

/** Public build material for the native bridge; never supplied by a downloaded bundle. */
export function installedReleaseRootMaterial(registry) {
  const keys = registries.get(registry);
  if (!keys) throw new Error('Unverified installed release roots');
  return registry.roots.map(root => ({...root,
    rawPublicKey: Buffer.from(mlDsa65Raw(keys.get(root.id)))}));
}

function floorRecord(value, registry) {
  exactKeys(value, ['format', 'kind', 'channel', 'sequence', 'build', 'epoch'], 'release floor record');
  if (value.format !== FLOOR_FORMAT || value.kind !== registry.kind || value.channel !== registry.channel) {
    throw new Error('Wrong release floor record');
  }
  return {sequence: positive(value.sequence, 'floor sequence'), build: positive(value.build, 'floor build'),
    epoch: positive(value.epoch, 'floor epoch')};
}

/** Every stored record contributes a maximum; records are never edited or removed. */
export function effectiveReleaseFloor(registry, records) {
  if (!registries.has(registry) || !Array.isArray(records)) throw new Error('Invalid release floor input');
  const floor = {sequence: registry.minimumSequence, build: registry.minimumBuild, epoch: registry.minimumEpoch};
  for (const value of records) {
    const record = floorRecord(value, registry);
    if (record.epoch > registry.generation) throw new Error('Installed release roots are older than the floor');
    floor.sequence = Math.max(floor.sequence, record.sequence);
    floor.build = Math.max(floor.build, record.build);
    floor.epoch = Math.max(floor.epoch, record.epoch);
  }
  return Object.freeze(floor);
}

/** `store.readAll` must return all durable, access-controlled append-only records. */
export async function verifyReleaseWithInstalledRoots(bundle, registry, store) {
  const floor = effectiveReleaseFloor(registry, await store.readAll());
  const keys = registries.get(registry);
  const manifest = verifyReleaseBundle(bundle, keys, {kind: registry.kind, channel: registry.channel,
    minimumSequence: floor.sequence, minimumBuild: floor.build});
  const root = registry.roots.find(entry => entry.id === manifest.keyId);
  if (!root || root.epoch < floor.epoch || manifest.sequence < root.fromSequence ||
      (root.throughSequence !== null && manifest.sequence > root.throughSequence)) {
    throw new Error('Release root is outside its installed trust window');
  }
  const decision = Object.freeze({manifest, registry, rootEpoch: root.epoch, floor,
    nextFloor: Object.freeze({sequence: Math.max(floor.sequence, manifest.sequence),
      build: Math.max(floor.build, manifest.build), epoch: Math.max(floor.epoch, root.epoch)})});
  decisions.add(decision);
  return decision;
}

/** Call only after the selected artifact's bytes are verified and before consuming them.
 * `appendIfCurrent` must run the callback and append under one exclusive, durable transaction.
 * An append failure aborts the update. */
export async function recordAcceptedReleaseFloor(store, decision) {
  if (!decisions.has(decision)) throw new Error('Release decision was not verified');
  const record = Object.freeze({format: FLOOR_FORMAT, kind: decision.registry.kind,
    channel: decision.registry.channel, sequence: decision.nextFloor.sequence,
    build: decision.nextFloor.build, epoch: decision.nextFloor.epoch});
  await store.appendIfCurrent(record, records => {
    const current = effectiveReleaseFloor(decision.registry, records);
    if (decision.rootEpoch < current.epoch || decision.manifest.sequence < current.sequence ||
        decision.manifest.build < current.build) throw new Error('Release decision is stale');
  });
  const visible = effectiveReleaseFloor(decision.registry, await store.readAll());
  if (visible.sequence < record.sequence || visible.build < record.build || visible.epoch < record.epoch) {
    throw new Error('Release floor was not durably recorded');
  }
  return visible;
}
