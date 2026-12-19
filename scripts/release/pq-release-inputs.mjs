// The one build input that names Aux's post-quantum release roots. Every client registry
// (the Mac updater and broker, the portable CLI) is derived from this file; nothing downloaded adds a root.
// No paths or entry point here: the portable CLI bundles this module (apps/remote-cli/build-sea.sh).
import {generateKeyPairSync} from 'node:crypto';
import {readFileSync} from 'node:fs';
import PRODUCTION from './pq-release-roots.json' with {type: 'json'};
import {parseInstalledReleaseRoots} from './pq-release-trust.mjs';

/** scripts/release/pq-release-roots.json, as built into this module. */
export const PRODUCTION_INPUTS = Object.freeze(PRODUCTION);
const FORMAT = 'aux-pq-release-inputs-v1';
const PURPOSES = new Set(['production', 'synthetic-fixture']);

/** The portable CLI has no build number; its semantic version orders releases the same way. */
export function cliReleaseNumber(version) {
  const match = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/.exec(version);
  if (!match) throw new Error('Portable CLI version must be MAJOR.MINOR.PATCH below 1000 each');
  const [major, minor, patch] = match.slice(1).map(Number);
  return major * 1_000_000 + minor * 1_000 + patch;
}

/** The aux-pq-release-roots-v1 registry a client of `kind` pins, in canonical key order. */
export function releaseRegistry(inputs, kind) {
  if (inputs?.format !== FORMAT || !PURPOSES.has(inputs.purpose)) throw new Error('Invalid release root inputs');
  const target = inputs.targets?.[kind];
  if (!target || !Array.isArray(target.roots) || !target.roots.length) throw new Error(`No ${kind} release roots`);
  const roots = target.roots.map(({id, epoch, fromSequence, throughSequence}) => {
    const spki = inputs.keys?.[id];
    if (typeof spki !== 'string' || !spki.startsWith('MI')) {
      throw new Error(`Release root ${id} has no public key: set it in scripts/release/pq-release-roots.json (see pq-release-trust.md)`);
    }
    return {id, epoch, fromSequence, throughSequence, spki};
  });
  const registry = {format: 'aux-pq-release-roots-v1', generation: roots.at(-1).epoch, kind,
    channel: target.channel, minimumSequence: target.minimumSequence, minimumBuild: target.minimumBuild,
    minimumEpoch: target.minimumEpoch, roots};
  parseInstalledReleaseRoots(registry);
  return registry;
}

/** The production inputs, or a fixture's inputs file. */
export function readReleaseInputs(path) {
  return path === undefined ? structuredClone(PRODUCTION) : JSON.parse(readFileSync(path, 'utf8'));
}

/** The exact registry bytes every build receipt hashes. */
export function registryText(inputs, kind) {
  return `${JSON.stringify(releaseRegistry(inputs, kind), null, 2)}\n`;
}

/** A clearly synthetic root and its private key, for tests and disposable fixtures only. */
export function syntheticFixtureInputs({mac = 768, cli = cliReleaseNumber('1.4.0')} = {}) {
  const {publicKey, privateKey} = generateKeyPairSync('ml-dsa-65');
  const window = from => ({minimumSequence: from, minimumBuild: from, minimumEpoch: 1,
    roots: [{id: 'synthetic-fixture-root', epoch: 1, fromSequence: from, throughSequence: null}]});
  return {
    inputs: {format: FORMAT, purpose: 'synthetic-fixture',
      keys: {'synthetic-fixture-root': publicKey.export({format: 'der', type: 'spki'}).toString('base64')},
      targets: {mac: {channel: 'stable', ...window(mac)}, cli: {channel: 'stable', ...window(cli)}}},
    privateKeyPem: privateKey.export({format: 'pem', type: 'pkcs8'}),
  };
}
