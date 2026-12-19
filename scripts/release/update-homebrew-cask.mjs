#!/usr/bin/env node
// Point a Homebrew cask at a packaged release: its version,build pair and the DMG's SHA-256.
//   update-homebrew-cask.mjs <latest.json> [--cask packaging/homebrew/Casks/aux.rb]
// The input is the latest.json scripts/release/package.py writes ({version, build, url, sha256}).
import {randomUUID} from 'node:crypto';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {repoRoot} from '../lib/repo-root.mjs';

export function updateCask(current, release) {
  const {version, build, url, sha256} = release;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      !['number', 'string'].includes(typeof build) || !/^[1-9]\d*$/.test(String(build))) {
    throw new Error('Expected an Aux version and positive build number');
  }
  const name = `Aux-${version}-${build}.dmg`;
  if (typeof url !== 'string' || new URL(url).pathname.split('/').at(-1) !== name) {
    throw new Error(`Expected the download URL of ${name}`);
  }
  if (typeof sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(sha256)) throw new Error('Invalid DMG SHA-256');

  for (const [key, value] of [['version', `${version},${build}`], ['sha256', sha256.toLowerCase()]]) {
    const field = new RegExp(`^([ \\t]*)${key}[ \\t]+"[^"\\r\\n]+"[ \\t]*$`, 'gm');
    if (current.match(field)?.length !== 1) throw new Error(`Expected one ${key} in the cask`);
    current = current.replace(field, `$1${key} "${value}"`);
  }
  return current;
}

if (import.meta.main) {
  const {positionals, values} = parseArgs({allowPositionals: true, options: {cask: {type: 'string'}}});
  if (positionals.length !== 1) throw new Error('Usage: update-homebrew-cask.mjs <latest.json> [--cask <path>]');
  const file = values.cask ?? join(repoRoot, 'packaging/homebrew/Casks/aux.rb');
  const current = readFileSync(file, 'utf8');
  const next = updateCask(current, JSON.parse(readFileSync(positionals[0], 'utf8')));
  if (next !== current) {
    const temporary = `${file}.${randomUUID()}`;
    writeFileSync(temporary, next, {flag: 'wx'});
    renameSync(temporary, file);
  }
  console.log(next === current ? 'Already current' : 'Updated', file);
}
