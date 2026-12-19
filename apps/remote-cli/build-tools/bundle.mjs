import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {isBuiltin} from 'node:module';
import {isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import lock from './package-lock.json' with {type: 'json'};

const [esbuild, workspace] = process.argv.slice(2);
assert.ok(esbuild && workspace, 'usage: node bundle.mjs ESBUILD WORKSPACE');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const target = resolve(workspace);
const run = args => execFileSync(resolve(esbuild), args, {cwd: root, encoding: 'utf8'});
assert.equal(run(['--version']).trim(), lock.packages['node_modules/esbuild'].version);
const sources = new Set();
for (const [format, entry, output] of [
  ['esm', 'apps/remote-cli/aux.mjs', 'aux.mjs'],
  ['cjs', 'apps/remote-cli/build-tools/entry.mjs', 'aux.cjs'],
]) {
  const metadata = join(target, `${format}.json`);
  const flags = format === 'cjs' ? ['--define:import.meta.url=undefined'] : [];
  run([entry, '--bundle', '--platform=node', '--target=node24', `--format=${format}`,
    ...flags, '--log-level=warning', '--legal-comments=eof', `--metafile=${metadata}`, `--outfile=${join(target, output)}`]);
  const {inputs, outputs} = JSON.parse(readFileSync(metadata, 'utf8'));
  for (const file of Object.keys(inputs)) {
    assert.ok(!isAbsolute(file) && !file.split('/').includes('..') && !file.includes('node_modules/'), `unexpected CLI input ${file}`);
    sources.add(file);
  }
  for (const item of Object.values(outputs)) {
    for (const dependency of item.imports) {
      assert.ok(isBuiltin(dependency.path), `non-builtin CLI dependency ${dependency.path}`);
    }
  }
}
writeFileSync(join(target, 'sources.json'), JSON.stringify([...sources].sort()));
writeFileSync(join(target, 'sea.json'), JSON.stringify({
  main: 'aux.cjs', output: 'sea.blob', disableExperimentalSEAWarning: true, useCodeCache: false,
}));
