#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {build, transformSync} from 'esbuild';
import {cloudOrigins} from '../../scripts/lib/cloud-profile.mjs';
import {auxPorts, isDevelopmentBuild} from '../../scripts/lib/aux-ports.mjs';
import {borrowedIdentities} from './build/borrowed-identities.mjs';

const HERE = import.meta.dirname;
const assemblyOutput = process.env.AUX_DAEMON_BUILD_DIR;
const team = process.env.AUX_SIGNING_TEAM;
if ((team || assemblyOutput) && !/^[A-Z0-9]{10}$/.test(team ?? '')) {
  throw new Error('Set AUX_SIGNING_TEAM to the signing team for this assembly');
}
const DIST = assemblyOutput ? path.resolve(assemblyOutput) : path.join(HERE, 'dist');
const outputDirectory = path.relative(HERE, DIST);
const entryOutput = path.join(outputDirectory, 'aux-daemon.mjs');
const {version} = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8'));
const productVersion = process.env.AUX_PRODUCT_VERSION
  ?? JSON.parse(readFileSync(path.join(HERE, '../../package.json'), 'utf8')).version;
const origins = cloudOrigins();

/** The package a bundled node_modules file belongs to: the nearest folder above it whose package.json has a name. */
function packageOf(file) {
  for (let folder = path.dirname(file); folder !== HERE; folder = path.dirname(folder)) {
    const manifest = path.join(folder, 'package.json');
    if (!existsSync(manifest)) continue;
    const {name, version, license} = JSON.parse(readFileSync(manifest, 'utf8'));
    if (name && version) return {name, version, license, folder};
  }
  throw new Error(`${file}: no package.json above it`);
}

/** A package's licence text: the file it ships, or the one kept in notices/ for a package that ships none. */
function licenceText({name, folder, license}) {
  const file = readdirSync(folder).find(entry => /^(licen[cs]e|copying)(\.|-|$)/i.test(entry));
  if (file) {
    const text = readFileSync(path.join(folder, file), 'utf8').trim();
    // Some packages refer to a repository-root license absent from the npm tarball.
    if (license === 'Apache-2.0' && !text.includes('END OF TERMS AND CONDITIONS')) {
      return text + '\n\n' + readFileSync(path.join(HERE, '../../LICENSE'), 'utf8').trim();
    }
    return text;
  }
  const kept = path.join(HERE, 'notices', `${name.replace('/', '__')}.txt`);
  if (existsSync(kept)) return readFileSync(kept, 'utf8').trim();
  missingNotices.push(name);
  return '';
}
const missingNotices = [];

if (assemblyOutput) {
  mkdirSync(DIST);
} else {
  rmSync(DIST, {recursive: true, force: true});
}
const common = {absWorkingDir: HERE, outdir: DIST, outExtension: {'.js': '.mjs'}, bundle: true, format: 'esm', platform: 'node', target: 'node26',
  legalComments: 'none', metafile: true, logLevel: 'warning', minify: process.env.AUX_DAEMON_MINIFY !== '0', keepNames: false,
  // The daemon reports the app's component version, as the extension's version_name says it (Settings compares them).
  define: {
    AUX_SIGNING_TEAM: team ? JSON.stringify(team) : 'undefined',
    AUX_DEVELOPMENT_BUILD: JSON.stringify(isDevelopmentBuild()),
    AUX_DAEMON_PORT: JSON.stringify(auxPorts().daemon),
    AUX_BROWSER_CDP_PORT: JSON.stringify(auxPorts().browserCdp),
    AUX_DAEMON_VERSION: JSON.stringify(productVersion),
    AUX_QUICKJS_WASM: JSON.stringify('emscripten-module.wasm'),
    AUX_SERVICE_API: JSON.stringify(origins.api),
    AUX_SERVICE_APP: JSON.stringify(origins.app),
    AUX_SERVICE_SHARE: JSON.stringify(origins.share),
    // Cursor's SDK accepts environment overrides for its auth and inference endpoint.
    // A release accepts only the publisher's endpoint for the user's stored SDK key.
    'process.env.CURSOR_BACKEND_URL': JSON.stringify('https://api2.cursor.sh'),
    'process.env.CURSOR_API_BASE_URL': JSON.stringify('https://api2.cursor.sh'),
  },
  // Packages written as CommonJS call require() for Node's own modules; an ESM bundle has to provide it.
  banner: {js: "import {createRequire as __auxCreateRequire} from 'node:module';\nconst require = __auxCreateRequire(import.meta.url);"}};
const VENDOR = path.join(HERE, '../../vendor/');
const oneCopy = {name: 'one-copy-of-each-library', setup(builder) {
  builder.onResolve({filter: /own-layer\/packages\/[a-z]+\.mjs$/}, args => ({path: path.join(path.dirname(args.importer), args.path).replace(/own-layer[\\/]packages[\\/]/, 'own-layer/sources/')}));
  builder.onResolve({filter: /prompt-set\/runtime\.mjs$/}, args => args.importer.startsWith(VENDOR) ? {path: path.join(HERE, 'src/prompts/prompt-for.ts')} : undefined);
  builder.onResolve({filter: /^[^./]/}, async args => {
    if (!args.importer.startsWith(VENDOR) || args.pluginData?.fromHere) return undefined;
    const found = await builder.resolve(args.path, {kind: args.kind, resolveDir: HERE, pluginData: {fromHere: true}});
    return found.errors.length ? undefined : found;
  });
}};
// Cursor's publisher bundle discovers its numeric JS chunks via webpack's dynamic
// `import("./" + fn.u(id))` glob, which otherwise causes esbuild to emit 200+ split
// chunks (including empty stubs for every `.d.ts`, `.d.ts.map`, and `.LICENSE.txt`).
// Rewriting that lookup to the exact numeric `*.js` chunks collapses `@cursor/sdk`
// into one lazy chunk while preserving lazy per-module initialization.
const cursorSdkChunks = {name: 'cursor-sdk-runtime-chunks', setup(builder) {
  builder.onLoad({filter: /[\\/]@cursor[\\/]sdk[\\/]dist[\\/]esm[\\/](?:index|sqlite)\.js$/}, args => {
    const dir = path.dirname(args.path);
    const numeric = readdirSync(dir).filter(name => /^\d+\.js$/.test(name)).sort();
    const cases = numeric.map(name => `case ${JSON.stringify(name.slice(0, -3))}:return Promise.resolve(require(${JSON.stringify(`./${name}`)}));`).join('');
    const helper = `\nfunction __auxCursorChunk(id){switch(String(id)){${cases}default:return Promise.reject(new Error("Unknown Cursor SDK chunk: "+id));}}\n`;
    const source = readFileSync(args.path, 'utf8');
    const rewritten = source.replace(/import\("\.\/"\+[A-Za-z_$][\w$]*\.u\(([A-Za-z_$][\w$]*)\)\)/g, '__auxCursorChunk($1)');
    return {contents: rewritten === source ? source : `${helper}${rewritten}`, loader: 'js', resolveDir: dir};
  });
  builder.onLoad({filter: /[\\/]@cursor[\\/]sdk[\\/]dist[\\/].*\.d\.ts(?:\.map)?$/}, () => ({contents: '', loader: 'empty'}));
  // Both backends are in the publisher bundle. The SDK selects Node's loader
  // here and never imports Bun's alternate SQLite module.
  builder.onResolve({filter: /^bun:sqlite$/}, args => args.importer.includes('/@cursor/sdk/') ? {external: true} : undefined);
}};

// Coalesce internal dynamic imports into coarse subsystem bundles (~300-800 KB each) while keeping
// `beforeReady` minimal (`aux-daemon.mjs`, < 224 KB) and heavy/contract-required boundaries separate.
// Keeping each coarse bundle moderate in size avoids V8 parser-arena RSS spikes while cutting file
// count by ~85% (714 -> ~100) and startup chunk loads by ~10x. Each coalesced module loads through
// `require()` inside an `async` switch so esbuild preserves strict lazy `__esm()` initialization,
// rejected-promise error semantics, and singleton sharing.
const REPO_ROOT = path.resolve(HERE, '../..');
const SRC_ROOT = path.join(HERE, 'src');
const VENDOR_DAEMON = path.join(REPO_ROOT, 'vendor/aux-daemon');
const KEEP_SEPARATE = new Set([
  path.join(SRC_ROOT, 'health-report.mjs'),          // built.test.mjs requires chunks/health-report-*
  path.join(SRC_ROOT, 'namespaces/launcher.ts'),     // launcher.test.mjs imports chunks/launcher-* directly
  path.join(SRC_ROOT, 'provider-cli/cursor-sdk.mjs'),// ~6.5 MB @cursor/sdk, loaded only on Cursor use
  path.join(SRC_ROOT, 'aux-modules.ts'),             // 67-export vendor barrel; avoid pulling unused vendor modules into startup chunks
  path.join(SRC_ROOT, 'startup/computer-use.ts'),    // tiny macOS start check fired before bootstrap; must not pull core before ready
]);
const inOwnedSource = file => file.startsWith(`${SRC_ROOT}${path.sep}`) || file.startsWith(`${VENDOR_DAEMON}${path.sep}`);
const BOOT_MODULES = new Set([
  'trpc/api.ts', 'trpc/core.ts', 'bindings.ts', 'namespaces/settings.ts',
  'namespaces/chat-stores.ts', 'lifecycle/index.ts', 'data/orm.ts',
  'data/drive-state.ts', 'schemas/bound.ts', 'agent/profile.ts', 'agent/completion-sound.ts',
  'browser/installation-signer.ts', 'launcher.ts', 'provider-cli/process.mjs', 'startup/routine-device.ts',
  'startup/run-log.ts', 'startup/compile-cache.ts',
  'memory/after-turn.ts', 'memory/prepare.ts', 'memory/seed.ts',
]);
const CHAT_MODULES = new Set(['namespaces/sessions.ts', 'namespaces/chats.ts']);
const REWRITE_BARREL_MODULES = new Set([
  ...BOOT_MODULES, ...CHAT_MODULES,
  'namespaces/models.ts', 'namespaces/sync.ts', 'namespaces/routines.ts',
  'namespaces/remote-control.ts', 'namespaces/ui-attention.ts',
  'namespaces/meta.ts', 'namespaces/projects.ts', 'namespaces/code.ts',
  'namespaces/mcp.ts', 'namespaces/agent-server.ts', 'namespaces/channels.ts',
  'context-awareness/stores.ts', 'sync/organization.ts',
]);
function coarseGroupFor(targetAbs, originalSpec) {
  if (KEEP_SEPARATE.has(targetAbs)) return null;
  if (targetAbs === path.join(SRC_ROOT, 'html-markdown.ts') || targetAbs === path.join(SRC_ROOT, 'readable-markdown.ts')
      || targetAbs === path.join(SRC_ROOT, 'live-folders/feed.ts')
      || originalSpec === 'defuddle/node' || originalSpec === 'linkedom' || originalSpec === 'mathml-to-latex') return 'html';
  if (targetAbs === path.join(SRC_ROOT, 'repl/sandbox.ts')
      || originalSpec === 'quickjs-emscripten-core' || originalSpec === '@jitl/quickjs-wasmfile-release-sync') return 'repl';
  if (originalSpec.startsWith('@modelcontextprotocol/sdk/')) return 'tools';
  if (originalSpec === 'zod' || originalSpec === 'hono') return 'boot';
  if (originalSpec === 'ws') return 'core';
  if (originalSpec === '@earendil-works/pi-ai') return 'agent';
  if (!inOwnedSource(targetAbs)) return null;
  const rel = path.relative(SRC_ROOT, targetAbs).replaceAll(path.sep, '/');
  if (BOOT_MODULES.has(rel)) return 'boot';
  if (CHAT_MODULES.has(rel)) return 'chat';
  if (rel.startsWith('provider-cli/') || rel === 'namespaces/models.ts') return 'cli';
  if (rel.startsWith('engine/') || rel.startsWith('models/') || rel.startsWith('prompts/')
      || rel.startsWith('smart-paste/') || rel === 'namespaces/smart-paste.ts'
      || rel === 'memory/curation.ts'
      || (rel.startsWith('agent/') && !['agent/profile.ts', 'agent/record.ts', 'agent/completion-sound.ts'].includes(rel))
      || rel === 'namespaces/agent-server.ts') return 'agent';
  if (rel.startsWith('tools/') || rel.startsWith('browser/') || rel.startsWith('browse/')
      || rel.startsWith('computer/') || rel.startsWith('mcp/') || rel.startsWith('skills/')
      || rel.startsWith('code/') || rel.startsWith('ssh/') || rel === 'memory/tools.ts'
      || rel === 'lifecycle/restart-when-idle.ts' || rel === 'lifecycle/background-policy.ts'
      || rel === 'routes/agent-mcp.ts'
      || rel === 'namespaces/mcp.ts' || rel === 'namespaces/code.ts' || rel === 'namespaces/playbooks.ts'
      || rel.startsWith('audio-brain/') || rel === 'namespaces/audio-brain.ts'
      || rel === 'namespaces/agent-runtime.ts') return 'tools';
  // Keep widget refresh and inventory readers with their namespace. The
  // XML parser and model providers still load independently on first use.
  if (rel.startsWith('widgets/') || rel === 'data/local-sessions.ts') return 'features';
  if (rel.startsWith('routes/') || rel.startsWith('neural-filter/')
      || (rel.startsWith('namespaces/')
        && !['namespaces/settings.ts', 'namespaces/sessions.ts', 'namespaces/chats.ts', 'namespaces/chat-stores.ts',
             'namespaces/sync.ts', 'namespaces/routines.ts', 'namespaces/remote-control.ts',
             'namespaces/collections.ts', 'namespaces/live-folders.ts', 'namespaces/channels.ts'].includes(rel))) return 'features';
  return 'core';
}

// Parse src/aux-modules.ts re-export barrel so static named imports resolve directly to their exact
// vendor targets at build time (leaving src/aux-modules.ts as the sole source-level vendor manifest
// and avoiding pulling all 66 exports / ~1.4 MB into boot/core chunks).
const AUX_MODULES_ABS = path.join(SRC_ROOT, 'aux-modules.ts');
const auxModuleExports = new Map();
for (const line of readFileSync(AUX_MODULES_ABS, 'utf8').split('\n')) {
  const trimmed = line.trim();
  const nsMatch = /^export\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?$/.exec(trimmed);
  if (nsMatch) {
    auxModuleExports.set(nsMatch[1], {ns: true, target: path.resolve(SRC_ROOT, nsMatch[2])});
    continue;
  }
  const namedMatch = /^export\s*\{([^}]+)\}\s*from\s+['"]([^'"]+)['"]\s*;?$/.exec(trimmed);
  if (namedMatch) {
    const target = path.resolve(SRC_ROOT, namedMatch[2]);
    for (const part of namedMatch[1].split(',')) {
      const piece = part.trim();
      if (!piece) continue;
      const [local, , exported] = piece.split(/\s+/);
      auxModuleExports.set(exported ?? local, {ns: false, local, target});
    }
  }
}
function rewriteAuxModuleNamedImports(code, importerAbs) {
  if (!code.includes('aux-modules')) return code;
  const dir = path.dirname(importerAbs);
  return code.replace(/^import\s*\{([^}]+)\}\s*from\s*(['"])([^'"]*aux-modules(?:\.ts)?)\2\s*;/gm, (full, specs, _q, relSpec) => {
    const resolved = path.resolve(dir, relSpec.endsWith('.ts') ? relSpec : `${relSpec}.ts`);
    if (resolved !== AUX_MODULES_ABS) return full;
    const byTarget = new Map();
    const lines = [];
    for (const raw of specs.split(',')) {
      const item = raw.trim();
      if (!item) continue;
      const parts = item.split(/\s+/);
      const imported = parts[0];
      const localAlias = parts[1] === 'as' ? parts[2] : imported;
      const entry = auxModuleExports.get(imported);
      if (!entry) return full;
      if (entry.ns) {
        lines.push(`import * as ${localAlias} from ${JSON.stringify(entry.target)};`);
      } else {
        let list = byTarget.get(entry.target);
        if (!list) byTarget.set(entry.target, list = []);
        list.push(entry.local === localAlias ? entry.local : `${entry.local} as ${localAlias}`);
      }
    }
    for (const [target, list] of byTarget) lines.push(`import {${list.join(', ')}} from ${JSON.stringify(target)};`);
    return lines.join('\n');
  });
}

/** Token-aware rewriter for literal dynamic `import("...")` on comment-free JS (output of transformSync). */
function rewriteDynamicImports(code, specToTarget) {
  const out = [];
  const matched = new Set();
  const usedGroups = new Set();
  const isIdent = ch => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
  const prevNonWs = idx => {
    for (let j = idx - 1; j >= 0; j--) if (!/\s/.test(code[j])) return j;
    return -1;
  };
  const regexAllowedBefore = idx => {
    const p = prevNonWs(idx);
    if (p < 0) return true;
    const ch = code[p];
    if ('([{,;:!&|?+-*%^~=<>\n'.includes(ch)) return true;
    if (ch === '}') return true;
    if (isIdent(ch)) {
      let start = p;
      while (start > 0 && isIdent(code[start - 1])) start--;
      return /^(?:return|case|throw|in|of|typeof|void|delete|new|yield|await|else|do)$/.test(code.slice(start, p + 1));
    }
    return false;
  };
  let last = 0, i = 0;
  const tplDepth = [];
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i++;
      while (i < code.length && code[i] !== q) i += code[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < code.length) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '`') { i++; break; }
        if (code[i] === '$' && code[i + 1] === '{') { tplDepth.push(0); i += 2; break; }
        i++;
      }
      continue;
    }
    if (tplDepth.length && ch === '{') { tplDepth[tplDepth.length - 1]++; i++; continue; }
    if (tplDepth.length && ch === '}') {
      if (tplDepth[tplDepth.length - 1] === 0) {
        tplDepth.pop();
        i++;
        while (i < code.length) {
          if (code[i] === '\\') { i += 2; continue; }
          if (code[i] === '`') { i++; break; }
          if (code[i] === '$' && code[i + 1] === '{') { tplDepth.push(0); i += 2; break; }
          i++;
        }
        continue;
      }
      tplDepth[tplDepth.length - 1]--;
      i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; continue; }
    if (ch === '/' && code[i + 1] === '*') { i = code.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    if (ch === '/' && regexAllowedBefore(i)) {
      i++;
      let inClass = false;
      while (i < code.length) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '[') inClass = true;
        else if (code[i] === ']') inClass = false;
        else if (code[i] === '/' && !inClass) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === 'i' && code.startsWith('import', i) && (i === 0 || !isIdent(code[i - 1])) && !isIdent(code[i + 6])) {
      const prev = prevNonWs(i);
      if (prev < 0 || code[prev] !== '.') {
        let j = i + 6;
        while (j < code.length && /\s/.test(code[j])) j++;
        if (code[j] === '(') {
          j++;
          while (j < code.length && /\s/.test(code[j])) j++;
          const q = code[j];
          if (q === '\'' || q === '"') {
            const specStart = j + 1;
            j++;
            while (j < code.length && code[j] !== q) j += code[j] === '\\' ? 2 : 1;
            const spec = code.slice(specStart, j);
            j++;
            while (j < code.length && /\s/.test(code[j])) j++;
            if (code[j] === ')' && specToTarget.has(spec)) {
              const {group, id} = specToTarget.get(spec);
              matched.add(spec);
              usedGroups.add(group);
              out.push(code.slice(last, i), `__auxL(${JSON.stringify(group)},${id})`);
              i = j + 1;
              last = i;
              continue;
            }
          }
        }
      }
    }
    i++;
  }
  out.push(code.slice(last));
  return {code: usedGroups.size ? `import {l as __auxL} from "aux-coarse-loader";\n${out.join('')}` : out.join(''), matched};
}

common.plugins = [oneCopy, borrowedIdentities, cursorSdkChunks];
// The page script is injected into each frame, where nothing of the daemon exists: it is built on its own, as one
// self-contained script with no helpers from the bundle, and its text is given to the daemon as a constant.
const pageScript = await build({entryPoints: ['src/browser/page-script.ts'], absWorkingDir: HERE, bundle: true, write: false, format: 'iife', globalName: 'auxPage', platform: 'browser', target: 'es2022',
  minify: true, legalComments: 'none', logLevel: 'warning'});
common.define = {...common.define, AUX_PAGE_SCRIPT: JSON.stringify(`(()=>{${pageScript.outputFiles[0].text};return auxPage.auxPageScript({document,getComputedStyle:element=>getComputedStyle(element)})})()`)};

// Pass 1: discover exact reachable dynamic imports from esbuild's real module graph.
const discovery = await build({...common, entryPoints: {'aux-daemon': 'src/entry.ts'}, chunkNames: 'chunks/[name]-[hash]', splitting: true, minify: false, write: false});
const groupTargets = new Map();
const rawRewritesByFile = new Map();
for (const [inputRel, info] of Object.entries(discovery.metafile.inputs)) {
  const inputAbs = path.resolve(HERE, inputRel);
  if (!inOwnedSource(inputAbs)) continue;
  for (const imp of info.imports) {
    if (imp.kind !== 'dynamic-import' || imp.external || !imp.original || !imp.path) continue;
    const targetAbs = path.resolve(HERE, imp.path);
    const group = coarseGroupFor(targetAbs, imp.original);
    if (!group) continue;
    const key = path.relative(REPO_ROOT, targetAbs).replaceAll(path.sep, '/');
    let targets = groupTargets.get(group);
    if (!targets) groupTargets.set(group, targets = new Map());
    targets.set(key, targetAbs);
    let specs = rawRewritesByFile.get(inputAbs);
    if (!specs) rawRewritesByFile.set(inputAbs, specs = new Map());
    specs.set(imp.original, {group, key});
  }
}
// Assign deterministic sorted integer IDs per coarse group so call sites stay compact (`__auxL_core(12)`).
const groupIndex = new Map();
for (const [group, targets] of groupTargets) {
  const sorted = [...targets.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
  groupIndex.set(group, {entries: sorted, ids: new Map(sorted.map(([key], idx) => [key, idx]))});
}
const rewritesByFile = new Map();
for (const [inputAbs, specs] of rawRewritesByFile) {
  const mapped = new Map();
  for (const [spec, {group, key}] of specs) mapped.set(spec, {group, id: groupIndex.get(group).ids.get(key)});
  rewritesByFile.set(inputAbs, mapped);
}

// Modules already statically loaded before ready (src/entry.ts static closure). Referencing the same
// shared before-ready modules from both `boot` and `core` lets esbuild keep them consolidated into <= 10
// before-ready files instead of splitting tiny per-group micro-chunks, with 0 extra runtime load cost.
const beforeReadyInputs = new Set();
{
  const queue = ['src/entry.ts'];
  while (queue.length) {
    const cur = queue.shift();
    if (beforeReadyInputs.has(cur)) continue;
    beforeReadyInputs.add(cur);
    for (const imp of discovery.metafile.inputs[cur]?.imports ?? []) {
      if (imp.kind === 'import-statement' && !imp.external && imp.path && !beforeReadyInputs.has(imp.path)) queue.push(imp.path);
    }
  }
}
const beforeReadyShared = [...beforeReadyInputs]
  .filter(rel => rel !== 'src/entry.ts' && rel !== 'src/main.ts' && rel !== 'src/start.ts' && !rel.endsWith('.json') && !rel.includes('node_modules/'))
  .map(rel => path.resolve(HERE, rel))
  .sort();

const coalesceDynamicImports = {name: 'coalesce-dynamic-imports', setup(builder) {
  builder.onResolve({filter: /^aux-coarse-loader$/}, () => ({path: 'loader', namespace: 'aux-coarse-loader'}));
  builder.onLoad({filter: /.*/, namespace: 'aux-coarse-loader'}, () => {
    const groups = [...groupIndex.keys()].sort();
    const loaders = groups.map(g => `${JSON.stringify(g)}:()=>import(${JSON.stringify(`aux-coarse:${g}`)})`).join(',');
    return {
      contents: `const c=new Map(),f={${loaders}};export function l(g,i){const m=c.get(g);return m?m.load(i):f[g]().then(mod=>(c.set(g,mod),mod.load(i)));}`,
      loader: 'js',
      resolveDir: HERE,
    };
  });
  builder.onResolve({filter: /^aux-coarse:/}, args => ({path: args.path.slice('aux-coarse:'.length), namespace: 'aux-coarse'}));
  builder.onLoad({filter: /.*/, namespace: 'aux-coarse'}, args => {
    const group = groupIndex.get(args.path);
    if (!group) throw new Error(`Unknown coarse chunk group: ${args.path}`);
    const alignBeforeReady = `${beforeReadyShared.map(abs => `import ${JSON.stringify(abs)};`).join('\n')}\n`;
    const cases = group.entries.map(([, abs], id) => `case ${id}:return require(${JSON.stringify(abs)});`).join('\n');
    return {
      contents: `${alignBeforeReady}export async function load(id){\nswitch(id){\n${cases}\ndefault:throw new Error("Unknown daemon module "+${JSON.stringify(args.path)}+":"+id);\n}\n}`,
      loader: 'js',
      resolveDir: HERE,
    };
  });
  builder.onLoad({filter: /\.(?:ts|mts|js|mjs)$/}, args => {
    const specs = rewritesByFile.get(args.path);
    const rel = args.path.startsWith(`${SRC_ROOT}${path.sep}`) ? path.relative(SRC_ROOT, args.path).replaceAll(path.sep, '/') : '';
    const mayRewriteBarrel = REWRITE_BARREL_MODULES.has(rel);
    if (!specs && !mayRewriteBarrel) return undefined;
    const raw = readFileSync(args.path, 'utf8');
    if (!specs && !raw.includes('aux-modules')) return undefined;
    const ext = path.extname(args.path);
    const loader = ext === '.ts' || ext === '.mts' ? 'ts' : 'js';
    let stripped = transformSync(raw, {loader, legalComments: 'none'}).code;
    if (mayRewriteBarrel) stripped = rewriteAuxModuleNamedImports(stripped, args.path);
    if (!specs) return {contents: stripped, loader: 'js', resolveDir: path.dirname(args.path)};
    const {code, matched} = rewriteDynamicImports(stripped, specs);
    const missed = [...specs.keys()].filter(spec => !matched.has(spec));
    if (missed.length) throw new Error(`coalesce-dynamic-imports missed ${missed.join(', ')} in ${args.path}`);
    return {contents: code, loader: 'js', resolveDir: path.dirname(args.path)};
  });
}};

const {metafile} = await build({...common, plugins: [...common.plugins, coalesceDynamicImports], entryPoints: {'aux-daemon': 'src/entry.ts'}, chunkNames: 'chunks/[name]-[hash]', splitting: true});
const prompts = await build({...common, banner: {}, minify: false, keepNames: false, entryPoints: {'aux-prompts': 'src/prompts/index.ts'}});
// Local daemon builds can run without a bundled model. The packaged daemon embeds the
// complete record generated alongside its model and signed helper.
const seedFile = process.env.AUX_MEMORY_SEED;
const SEED = seedFile ? JSON.stringify(JSON.parse(readFileSync(seedFile, 'utf8'))) : '{}';
{
  const entryFile = path.join(DIST, 'aux-daemon.mjs'), text = readFileSync(entryFile, 'utf8'), afterBanner = text.indexOf('\n', text.indexOf('const require = ')) + 1;
  if (afterBanner === 0) throw new Error('The entry has no banner to put the memory seed after');
  const seeded = `${text.slice(0, afterBanner)}const AUX_MEMORY_V2_SEED=${SEED};\nglobalThis[Symbol.for('aux.memorySeed')]=AUX_MEMORY_V2_SEED;\n${text.slice(afterBanner)}`;
  writeFileSync(entryFile, seeded);
  metafile.outputs[entryOutput].bytes = Buffer.byteLength(seeded);
}
const outputs = {...metafile.outputs, ...prompts.metafile.outputs};
// The REPL compiler and the pinned QuickJS loader resolve their WebAssembly asset beside their chunks.
copyFileSync(createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm'), path.join(DIST, 'chunks', 'emscripten-module.wasm'));
// Aux's setup guides, served at /help/<file> (src/routes/help.ts): beside the chunks, as `help/`.
mkdirSync(path.join(DIST, 'help'), {recursive: true});
for (const guide of readdirSync(path.join(HERE, 'resources/help')).filter(name => name.endsWith('.md'))) copyFileSync(path.join(HERE, 'resources/help', guide), path.join(DIST, 'help', guide));

const packages = new Map(), byFolder = new Map();
const found = input => {
  if (!input.includes('node_modules/')) return undefined;
  const folder = path.dirname(path.join(HERE, input));
  let entry = byFolder.get(folder);
  if (!entry) byFolder.set(folder, entry = packageOf(path.join(HERE, input)));
  packages.set(`${entry.name}@${entry.version}`, entry);
  return `${entry.name}@${entry.version}`;
};

const relative = output => path.relative(outputDirectory, output);
const files = {};
for (const [output, {inputs, bytes}] of Object.entries(outputs)) {
  // A package counts for a file when some of its code is in the file, not when the bundler only looked at it.
  const taken = Object.entries(inputs).filter(([, input]) => input.bytesInOutput > 0).map(([input]) => found(input)).filter(Boolean);
  const imported = kind => outputs[output].imports.filter(found => found.kind === kind && !found.external).map(found => relative(found.path)).sort();
  files[relative(output)] = {bytes, sha256: createHash('sha256').update(readFileSync(path.join(HERE, output))).digest('hex'), packages: [...new Set(taken)].sort(),
    imports: imported('import-statement'), loadsOnDemand: imported('dynamic-import')};
}

// QuickJS's WebAssembly is a file its loader reads on demand: recorded with the chunk that holds the loader, so the record
// check and the assembly place it as they place every chunk (an own-daemon assembly carried none without this).
{
  const wasm = 'chunks/emscripten-module.wasm', bytes = readFileSync(path.join(DIST, wasm));
  // Each chunk that names the file resolves it beside itself.
  const loaders = Object.keys(outputs).filter(output => output.endsWith('.mjs') && readFileSync(path.join(HERE, output), 'utf8').includes('emscripten-module.wasm')).map(relative);
  if (!loaders.length || loaders.some(file => path.dirname(file) !== 'chunks')) {
    throw new Error(`QuickJS needs loaders beside its WebAssembly file: ${loaders.join(', ')}`);
  }
  for (const loader of loaders) files[loader].loadsOnDemand = [...files[loader].loadsOnDemand, wasm].sort();
  files[wasm] = {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), packages: ['@jitl/quickjs-wasmfile-release-sync@' + packageOf(createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')).version], imports: [], loadsOnDemand: []};
}

// What Node loads before the daemon can answer: the entry and every file it imports statically, followed through.
const beforeReady = new Set();
const follow = output => {
  if (beforeReady.has(output)) return;
  beforeReady.add(output);
  for (const imported of outputs[output].imports) if (imported.kind === 'import-statement' && !imported.external) follow(imported.path);
};
follow(entryOutput);
const startFiles = [...beforeReady].map(relative).sort();

const taken = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const sourceNotices = ['../../vendor/aux-daemon/namespaces/OPENCODE-LICENSE.txt', '../../vendor/aux-daemon/namespaces/HERMES-LICENSE.txt', '../../vendor/aux-daemon/own-layer/packages/THIRD-PARTY-NOTICES.txt', '../../vendor/aux-daemon/models/THIRD-PARTY-NOTICES.txt', 'src/provider-cli/THIRD-PARTY-NOTICES.txt', 'src/speech/THIRD-PARTY-NOTICES.txt', '../memory-helper/THIRD-PARTY-NOTICES.txt']
  .map(file => readFileSync(path.join(HERE, file), 'utf8').trim()).join(`\n\n${'-'.repeat(80)}\n\n`);
writeFileSync(
  path.join(DIST, 'THIRD-PARTY-NOTICES.txt'),
  `${taken.map(entry => `${entry.name} ${entry.version} (${entry.license})\n\n${licenceText(entry)}`).join(`\n\n${'-'.repeat(80)}\n\n`)}\n\n${'-'.repeat(80)}\n\n${sourceNotices}\n`,
);

if (missingNotices.length) throw new Error(`These packages ship no licence file; add each one's notice, from its publisher, as notices/<name with / as __>.txt: ${missingNotices.join(', ')}`);

const sorted = Object.fromEntries(Object.keys(files).sort().map(file => [file, files[file]]));
// Where the build came from: the commit, and whether the daemon's inputs had no change beside it. A shipped daemon
// must come from committed code; a trial may not.
const git = (...args) => {
  try {
    return execFileSync('git', ['-C', path.join(HERE, '../..'), ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
  } catch {
    return undefined;
  }
};
const commit = git('rev-parse', 'HEAD'), changed = commit === undefined ? undefined : git('status', '--porcelain', '--', 'apps/daemon', 'apps/shared', 'packages/service-channel', 'vendor/aux-daemon');
const record = {
  entry: 'aux-daemon.mjs',
  version,
  source: {commit: commit ?? null, clean: changed === undefined ? null : changed === ''},
  beforeReady: {files: startFiles, bytes: startFiles.reduce((sum, file) => sum + files[file].bytes, 0), packages: [...new Set(startFiles.flatMap(file => files[file].packages))].sort()},
  files: sorted,
  packages: taken.map(({name, version, license}) => ({name, version, license})),
  processModule: Object.entries(outputs).filter(([, output]) => Object.keys(output.inputs ?? {}).some(input => input.endsWith('src/provider-cli/process.mjs')))
    .map(([name]) => relative(name)).sort(),
};
writeFileSync(path.join(DIST, 'bundle.json'), `${JSON.stringify(record, null, 2)}\n`);
const total = Object.values(files).reduce((sum, file) => sum + file.bytes, 0);
console.log(`ok: ${Object.keys(files).length} files, ${(total / 1e6).toFixed(2)} MB; before ready ${startFiles.length} files, ${(record.beforeReady.bytes / 1e3).toFixed(0)} KB (${record.beforeReady.packages.join(', ') || 'no packages'}); ${taken.length} packages`);
