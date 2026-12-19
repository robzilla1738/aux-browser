#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';

const HERE = import.meta.dirname, REPO = path.resolve(HERE, '../../..'), DAEMON = path.join(REPO, 'apps/daemon');
const HEADER = '/* eslint-disable */\n// Built by vendor/aux-daemon/own-layer/build.mjs from published packages; do not edit. Licences: THIRD-PARTY-NOTICES.txt beside this file.\n';
/** Files built from Aux's own source (`aux*.mjs`), each with the most it may weigh: a name in one that brings much more
 * with it belongs in a file of its own. */
const AUX_BUDGETS = Object.freeze({'aux.mjs': 16_384});
const ownSource = source => source.startsWith('aux');
/** Package → the own-layer file that holds it. Aux's own names (aux.mjs) import packages from these files instead of
 * carrying a copy, so each package is in the layer once and the report can class every file as Aux's or a library's. */
export const PACKAGE_FILES = Object.freeze({emittery: 'emittery.mjs', zod: 'zod.mjs', '@trpc/server': 'trpc.mjs', typebox: 'typebox.mjs'});
const packageName = specifier => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
/** For a file built from Aux's source: a package import resolves to its own-layer file, left as an import; a package without one is refused. */
const packagesApart = {name: 'own-layer packages', setup(build) {
  build.onResolve({filter: /^[^./]/}, ({path: specifier}) => {
    if (specifier.startsWith('node:')) return {path: specifier, external: true};
    const file = PACKAGE_FILES[packageName(specifier)];
    if (!file) throw Error(`Aux's source imports ${specifier}: add the package as sources/<name>.mjs and to PACKAGE_FILES`);
    if (specifier !== packageName(specifier)) throw Error(`Aux's source imports ${specifier}: only a package's main entry can come from its own-layer file`);
    return {path: `./${file}`, external: true};
  });
}};
const hash = text => createHash('sha256').update(text).digest('hex');

/** The package a bundled file belongs to: the nearest package.json above it that has a name and a version. */
function packageOf(file) {
  for (let folder = path.dirname(file); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    const manifest = path.join(folder, 'package.json');
    if (!existsSync(manifest)) continue;
    const {name, version, license} = JSON.parse(readFileSync(manifest, 'utf8'));
    if (name && version) return {name, version, license, folder};
  }
  throw Error(`${file}: no package.json above it`);
}
const licenceOf = ({name, folder}) => {
  const file = readdirSync(folder).find(entry => /^(licen[cs]e|copying)(\.|-|$)/i.test(entry));
  const kept = path.join(DAEMON, 'notices', `${name.replace('/', '__')}.txt`);
  if (file) return readFileSync(path.join(folder, file), 'utf8').trim();
  if (existsSync(kept)) return readFileSync(kept, 'utf8').trim();
  throw Error(`${name} ships no licence file and apps/daemon/notices has none`);
};

export async function build() {
  // esbuild and the packages are apps/daemon's: one lockfile decides every version.
  const {build: bundle} = await import(createRequire(path.join(DAEMON, 'package.json')).resolve('esbuild'));
  const files = {}, record = {}, taken = new Map();
  for (const source of readdirSync(path.join(HERE, 'sources')).filter(name => name.endsWith('.mjs')).sort()) {
    const result = await bundle({absWorkingDir: DAEMON, entryPoints: [path.join(HERE, 'sources', source)], nodePaths: [path.join(DAEMON, 'node_modules')], bundle: true, write: false,
      format: 'esm', platform: 'node', target: 'node26', legalComments: 'none', minify: true, keepNames: true, metafile: true, logLevel: 'warning', plugins: ownSource(source) ? [packagesApart] : [],
      banner: {js: "import {createRequire as __auxCreateRequire} from 'node:module';\nconst require = __auxCreateRequire(import.meta.url);"}});
    const text = HEADER + result.outputFiles[0].text, packages = new Map();
    for (const [input, {bytesInOutput}] of Object.entries(Object.values(result.metafile.outputs)[0].inputs)) {
      if (!bytesInOutput || !input.includes('node_modules/')) continue;
      const found = packageOf(path.resolve(DAEMON, input));
      packages.set(`${found.name}@${found.version}`, found);
      taken.set(`${found.name}@${found.version}`, found);
    }
    // Aux's own names come from modules that bring little with them; one that drags in a large part of the daemon belongs elsewhere.
    if (ownSource(source) && !(source in AUX_BUDGETS)) throw Error(`${source}: give it a budget in AUX_BUDGETS`);
    if (ownSource(source) && Buffer.byteLength(text) > AUX_BUDGETS[source]) throw Error(`${source} is ${Buffer.byteLength(text)} bytes, over ${AUX_BUDGETS[source]}: a name in it comes from a module that brings too much`);
    files[`packages/${source}`] = text;
    // Every input that is not a package (the source file, Aux's own modules), by its path from the repository, so a
    // test can tell the file is stale without esbuild.
    const inputs = Object.fromEntries(Object.keys(result.metafile.inputs).filter(input => !input.includes('node_modules/')).map(input => path.relative(REPO, path.resolve(DAEMON, input)))
      .sort().map(input => [input, hash(readFileSync(path.join(REPO, input)))]));
    record[source] = {bytes: Buffer.byteLength(text), sha256: hash(text), inputs, packages: [...packages.keys()].sort()};
  }
  const notices = [...taken.values()].sort((a, b) => a.name.localeCompare(b.name));
  files['packages/THIRD-PARTY-NOTICES.txt'] = `${notices.map(entry => `${entry.name} ${entry.version} (${entry.license})\n\n${licenceOf(entry)}`).join(`\n\n${'-'.repeat(80)}\n\n`)}\n`;
  files['packages.json'] = `${JSON.stringify(record, null, 2)}\n`;
  return files;
}

if (import.meta.main) {
  const files = await build(), check = process.argv.includes('--check');
  const stale = Object.entries(files).filter(([name, text]) => !existsSync(path.join(HERE, name)) || readFileSync(path.join(HERE, name), 'utf8') !== text).map(([name]) => name);
  if (check) {
    if (stale.length) { console.error(`stale: ${stale.join(', ')}. Run node vendor/aux-daemon/own-layer/build.mjs`); process.exit(1); }
    console.log(`ok: ${Object.keys(files).length} files are current`);
  } else {
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(HERE, name), text);
    const record = JSON.parse(files['packages.json']);
    for (const [name, entry] of Object.entries(record)) console.log(`${name}: ${entry.bytes} bytes, ${entry.packages.join(', ')}`);
  }
}
