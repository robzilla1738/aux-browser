#!/usr/bin/env node
// The post-quantum service roots a release pins (packages/service-channel/roots.ts). The production API and relay must
// each carry an ML-DSA-65 root, or the release would talk to them on the plain connection. Release builds refuse a
// checkout where either is unset, as they refuse an unset release root (pq-release-roots.json). Development builds
// and tests keep their synthetic or null roots. Prints the pinned roots as JSON.
import {createPublicKey} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SERVICE_TRUST} from '../../packages/service-channel/roots.ts';

export const RELEASE_SERVICE_ADDRESSES = ['https://api.withaux.com', 'https://relay.withaux.com'];

/** Each production address's root, or why a release can't be built with these records. */
export function releaseServiceRoots(records = SERVICE_TRUST) {
  const roots = {}, problems = [];
  for (const base of RELEASE_SERVICE_ADDRESSES) {
    const root = records.find(record => record.base === base)?.root;
    let key;
    try { key = root && createPublicKey({key: Buffer.from(root, 'base64url'), format: 'der', type: 'spki'}); } catch { /* reported below */ }
    if (!root) problems.push(`${base} has no post-quantum service root: set it in packages/service-channel/roots.ts before a release build`);
    else if (key?.asymmetricKeyType !== 'ml-dsa-65') problems.push(`${base}'s post-quantum service root is not an ML-DSA-65 public key`);
    else roots[base] = root;
  }
  if (problems.length) throw new Error(problems.join('; '));
  return roots;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(releaseServiceRoots())}\n`);
  } catch (error) {
    console.error(`Aux service roots: ${error.message}`);
    process.exitCode = 1;
  }
}
