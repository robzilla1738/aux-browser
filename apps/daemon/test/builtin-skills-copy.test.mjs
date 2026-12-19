import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {syncAccountBuiltinSkills} = await import(new URL('../src/skills/builtin-copy.ts', import.meta.url).href);

test('the copy adds, updates and deletes by the manifest, apple-passwords included', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-skills-')), source = path.join(root, 'bundle'), task = path.join(root, 'task');
  const put = (file, text) => { mkdirSync(path.dirname(path.join(source, file)), {recursive: true}); writeFileSync(path.join(source, file), text); };
  put('google-search/SKILL.md', 'search v1');
  put('notion/SKILL.md', 'notion');
  put('notion/scripts/run.js', 'run');
  put('apple-passwords/SKILL.md', 'passwords');
  const lines = [];
  assert.deepEqual(syncAccountBuiltinSkills(task, source, {log: line => lines.push(line)}), {added: 4, updated: 0, deleted: 0});
  const skills = path.join(task, 'skills');
  assert.equal(readFileSync(path.join(skills, 'builtin/google-search/SKILL.md'), 'utf8'), 'search v1');
  assert.equal(readFileSync(path.join(skills, 'builtin/apple-passwords/SKILL.md'), 'utf8'), 'passwords');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(skills, '.bootstrap-manifest.json'), 'utf8')).files).sort(), ['builtin/apple-passwords/SKILL.md', 'builtin/google-search/SKILL.md', 'builtin/notion/SKILL.md', 'builtin/notion/scripts/run.js']);
  assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 0, updated: 0, deleted: 0}, 'nothing changed');
  put('google-search/SKILL.md', 'search v2');
  rmSync(path.join(source, 'notion'), {recursive: true});
  assert.deepEqual(syncAccountBuiltinSkills(task, source, {log: line => lines.push(line)}), {added: 0, updated: 1, deleted: 2});
  assert.equal(readFileSync(path.join(skills, 'builtin/google-search/SKILL.md'), 'utf8'), 'search v2');
  assert.equal(existsSync(path.join(skills, 'builtin/notion')), false, 'its empty folders went with it');
  assert.deepEqual(lines, ['[Skills] Synced +4 ~0 -0 files', '[Skills] Synced +0 ~1 -2 files']);
  writeFileSync(path.join(skills, '.bootstrap-manifest.json'), '{not json');
  assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 2, updated: 0, deleted: 0});
  assert.ok(readdirSync(skills).some(name => name.startsWith('.bootstrap-manifest.json.corrupt-')));
  rmSync(root, {recursive: true, force: true});
});


test('an unchanged stamped copy is accepted from file metadata without reading every bundled skill again', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-skills-')), source = path.join(root, 'bundle'), task = path.join(root, 'task');
  const file = path.join(source, 'google-search/SKILL.md');
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, 'search v1');
  assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 1, updated: 0, deleted: 0});
  chmodSync(file, 0o000);
  try {
    assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 0, updated: 0, deleted: 0}, 'the matching build stamp answered before file contents were read');
  } finally {
    chmodSync(file, 0o600);
  }
  writeFileSync(file, 'search v2');
  assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 0, updated: 1, deleted: 0}, 'a changed build still hashes and updates');
  // Upgrading from an older manifest without `source` persists the fingerprint so the next run uses the fast path.
  const manifestPath = path.join(task, 'skills', '.bootstrap-manifest.json');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete parsed.source;
  writeFileSync(manifestPath, JSON.stringify(parsed));
  assert.deepEqual(syncAccountBuiltinSkills(task, source), {added: 0, updated: 0, deleted: 0});
  assert.equal(typeof JSON.parse(readFileSync(manifestPath, 'utf8')).source, 'string');
  rmSync(root, {recursive: true, force: true});
});

test('no built-in skills: skipped, with its log line', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-skills-')), lines = [];
  assert.deepEqual(syncAccountBuiltinSkills(path.join(root, 'task'), path.join(root, 'none'), {log: line => lines.push(line)}), {added: 0, updated: 0, deleted: 0});
  assert.deepEqual(lines, ['[Bootstrap] No builtin skills found, skipping']);
  rmSync(root, {recursive: true, force: true});
});
