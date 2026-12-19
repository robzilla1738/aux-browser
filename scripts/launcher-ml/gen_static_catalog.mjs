#!/usr/bin/env node
// Builds the launcher's static semantic catalog with the real on-device Bekko embedder.
//   node scripts/launcher-ml/gen_static_catalog.mjs [--helper PATH] [DISTRIBUTION]
// DISTRIBUTION is the output directory of scripts/memory-helper/check-development.sh or
// build-distribution.py (default out/memory-test); the helper defaults to the development
// build that check-development.sh makes.
import {spawn} from 'node:child_process';
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {PAGES} from '../../apps/agent-extension/src/settings/pages/definitions.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const generated = path.join(root, 'apps/agent-extension/src/search/static-catalog.gen.json');

function modelDirectory(distribution) {
  const models = path.join(distribution, 'memory-distribution/models');
  const key = readdirSync(models, {withFileTypes: true}).find(entry => entry.isDirectory())?.name;
  if (!key) throw new Error(`No memory model in ${models}. Run scripts/memory-helper/check-development.sh first.`);
  const generation = readdirSync(path.join(models, key), {withFileTypes: true}).find(entry => entry.isDirectory() && !entry.name.startsWith('.'))?.name;
  if (!generation) throw new Error('The built memory model has no generation directory.');
  return path.join(models, key, generation);
}

const commands = [
  ['command:split-side-by-side', 'command', 'Split side by side command browser tabs'],
  ['command:split-stacked', 'command', 'Split stacked command browser tabs'],
  ['command:new-incognito-window', 'command', 'New Incognito Window private browsing'],
  ['command:clear-browsing-data', 'command', 'Clear Browsing Data cookies cache history'],
  ['command:mute-site-audio', 'command', 'Mute Site Audio tab sound'],
  ['command:pin-current-tab', 'command', 'Pin Current Tab'],
  ['command:hard-reload-page', 'command', 'Hard Reload Page force refresh bypass cache'],
  ['command:screenshot', 'command', 'Screenshot capture page'],
  ['command:developer-tools', 'command', 'Developer tools inspect element web console'],
  ['command:picture-in-picture', 'command', 'Picture in picture floating video'],
  ['command:manage-extensions', 'command', 'Manage extensions browser extensions'],
  ['command:recent-files', 'command', 'Recent files downloads'],
  ['command:new-blank-tab', 'command', 'New blank tab'],
  ['command:tidy-tabs', 'command', 'Tidy tabs organize tab cleanup'],
  ['command:submit-feedback', 'command', 'Submit feedback report a problem'],
  ['command:downloads', 'command', 'Downloads downloaded files recent downloads'],
  ['command:bookmarks', 'command', 'Bookmarks favorites saved sites'],
  ['command:history', 'command', 'History browsing history'],
  ['command:reopen-closed-tab', 'command', 'Reopen closed tab recently closed restore tab'],
  ['command:close-tab', 'command', 'Close current tab'],
  ['command:new-tab', 'command', 'New tab open tab create tab'],
  ['command:import-browser', 'settings', 'Import from another browser bookmarks history Chrome Arc Safari'],
];

const textOf = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const utf8Limit = value => {
  const encoded = new TextEncoder().encode(value);
  return encoded.length <= 1800 ? value : new TextDecoder().decode(encoded.slice(0, 1800));
};
/** The catalog's entries in order, before embedding. */
export function catalogEntries() {
const entries = commands.map(([id, kind, text]) => ({id: id === 'command:import-browser' ? 'aux-settings:import' : id.replace(/^command:/, 'aux-command:'), kind, text}));
for (const page of PAGES) {
  const parts = [textOf(page.title), ...page.sections.flatMap(section => [textOf(section.title), ...section.fields.flatMap(field => [textOf(field.title), textOf(field.description)])])].filter(Boolean);
  entries.push({id: `aux-settings:${page.page}`, kind: 'settings', text: [...new Set(parts)].join(' ')});
}

const skillRoot = path.join(root, 'vendor/aux-skills/builtin');
for (const folder of readdirSync(skillRoot, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
  const file = path.join(skillRoot, folder, 'SKILL.md');
  let markdown = '';
  try { markdown = readFileSync(file, 'utf8'); } catch { continue; }
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(markdown)?.[1] ?? '';
  const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.replace(/^['"]|['"]$/g, '').trim() ?? '';
  const name = /^name:\s*(.+)$/m.exec(frontmatter)?.[1]?.replace(/^['"]|['"]$/g, '').trim() ?? folder;
  entries.push({id: `skill:${folder}`, kind: 'skill', text: `${name} skill ${description}`.trim()});
}
return entries;
}

function helperClient(helper, modelDir) {
  const child = spawn(helper, [modelDir, ''], {stdio: ['pipe', 'pipe', 'pipe'], env: {PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp'}});
  child.stderr.on('data', chunk => console.error('helper:', String(chunk).trim()));
  child.on('exit', (code, signal) => console.error('helper exit', code, signal));
  child.on('error', error => console.error('helper spawn error', error));
  let buffer = '', nextId = 1;
  const pending = new Map();
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const reply = JSON.parse(line);
      const request = pending.get(reply.id);
      if (!request) continue;
      pending.delete(reply.id);
      reply.error === undefined ? request.resolve(reply.result) : request.reject(new Error(String(reply.error)));
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {resolve, reject});
    child.stdin.write(JSON.stringify({id, method, params}) + '\n');
  });
  return {call, close: async () => { try { await call('shutdown', {}); } catch {} child.stdin.end(); child.kill(); }};
}

async function main() {
const {values, positionals} = parseArgs({options: {helper: {type: 'string'}}, allowPositionals: true});
const helper = path.resolve(values.helper ?? path.join(root, 'apps/memory-helper/.build/aux-memory-development'));
const modelDir = modelDirectory(path.resolve(positionals[0] ?? path.join(root, 'out/memory-test')));
const entries = catalogEntries();
const client = helperClient(helper, modelDir);
try {
  const embedded = [];
  for (let at = 0; at < entries.length; at += 32) {
    const batch = entries.slice(at, at + 32);
    const reply = await client.call('embed_batch', {texts: batch.map(entry => utf8Limit(entry.text))});
    if (!Array.isArray(reply) || reply.length !== batch.length) throw new Error('The memory helper returned an invalid embedding batch.');
    embedded.push(...batch.map((entry, index) => ({...entry, vectorSq8: reply[index].vectorSq8, scale: reply[index].scale})));
  }
  const model = JSON.parse(readFileSync(path.join(modelDir, 'model.json'), 'utf8'));
  writeFileSync(generated, JSON.stringify({modelId: model.id, dimensions: 384, entries: embedded}) + '\n');
  console.log(`wrote ${embedded.length} entries to ${path.relative(root, generated)} using ${path.relative(root, modelDir)}`);
} finally {
  await client.close();
}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
