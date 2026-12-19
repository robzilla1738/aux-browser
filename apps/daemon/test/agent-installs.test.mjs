import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {agentTarget, allTargets, installToast, writeSkill, generalSkills, RECORD_FILE, BACKUP_FILE} = await import(new URL('../src/skills/agent-installs.ts', import.meta.url).href);
const SKILL = '---\nname: aux-browser\nversion: 5\n---\n\nUse aux.\n';
const homes = [];
after(() => homes.forEach(home => {
  try { chmodSync(path.join(home, 'locked'), 0o755); } catch {}
  rmSync(home, {recursive: true, force: true});
}));
const freshHome = () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-agents-'));
  homes.push(home);
  return home;
};
const install = async (env, {general = true, id} = {}) => {
  const results = await Promise.all((general ? allTargets(env) : [agentTarget(env, id)]).map(target => writeSkill(target, SKILL)));
  return {results, toast: installToast(results, {general, sharedFolder: generalSkills(env)})};
};
const skillAt = folder => path.join(folder, 'aux-browser', 'SKILL.md');

test('no coding agent installed: the shared folder gets the skill, and the toast says no agents were found', async () => {
  const HOME = freshHome(), {results, toast} = await install({HOME});
  assert.deepEqual(results.map(result => [result.id, result.outcome]), [['general', 'installed']]);
  assert.equal(readFileSync(skillAt(path.join(HOME, '.agents/skills')), 'utf8'), SKILL);
  assert.deepEqual(toast, {kind: 'success', title: 'Skill installed to the shared skills folder.',
    description: `No coding agents were found, so the skill is in the shared skills folder (${path.join(HOME, '.agents/skills')}), which agents can read.`});
  assert.equal(agentTarget({HOME}, 'cursor'), null, 'a tool that is not installed is no target');
});

test('some installed: each installed tool\'s folder and the shared folder, each once; Codex reads the shared one', async () => {
  const HOME = freshHome();
  for (const folder of ['.claude', '.cursor', '.codex']) mkdirSync(path.join(HOME, folder));
  const {results, toast} = await install({HOME});
  assert.deepEqual(results.map(result => [result.id, result.path]), [['codex', skillAt(path.join(HOME, '.agents/skills'))], ['claude-code', skillAt(path.join(HOME, '.claude/skills'))],
    ['cursor', skillAt(path.join(HOME, '.cursor/skills'))]]);
  assert.deepEqual(toast, {kind: 'success', title: 'Skill installed to Codex, Claude Code and Cursor.'});
  assert.ok(!existsSync(path.join(HOME, '.config/opencode')), 'nothing is made for a tool that is not installed');
});

test('custom folders: CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME and CODEX_HOME are followed', async () => {
  const HOME = freshHome(), claude = path.join(HOME, 'dotfiles/claude'), xdg = path.join(HOME, 'xdg'), codex = path.join(HOME, 'tools/codex');
  for (const folder of [claude, path.join(xdg, 'opencode'), codex]) mkdirSync(folder, {recursive: true});
  const {results} = await install({HOME, CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: xdg, CODEX_HOME: codex});
  assert.deepEqual(results.map(result => [result.id, result.path, result.outcome]), [['codex', skillAt(path.join(HOME, '.agents/skills')), 'installed'],
    ['claude-code', skillAt(path.join(claude, 'skills')), 'installed'], ['opencode', skillAt(path.join(xdg, 'opencode/skills')), 'installed']]);
});

test('a copy that already says the same is left alone, and the toast says it was up to date', async () => {
  const HOME = freshHome();
  await install({HOME});
  const {results, toast} = await install({HOME});
  assert.deepEqual(results.map(result => result.outcome), ['unchanged']);
  assert.deepEqual(toast, {kind: 'success', title: 'The shared skills folder already has the latest skill.',
    description: `No coding agents were found, so the skill is in the shared skills folder (${path.join(HOME, '.agents/skills')}), which agents can read.`});
  mkdirSync(path.join(HOME, '.cursor'));
  assert.deepEqual((await install({HOME})).toast, {kind: 'success', title: 'Skill installed to Cursor.', description: 'The shared skills folder already had the latest skill.'});
});

test('an older copy Aux wrote is updated in place; an older copy from before Aux kept a record is saved first', async () => {
  const HOME = freshHome(), shared = path.join(HOME, '.agents/skills/aux-browser');
  mkdirSync(shared, {recursive: true});
  const old = '---\nname: aux-browser\nversion: 4\n---\n\nOld.\n';
  writeFileSync(path.join(shared, 'SKILL.md'), old);
  writeFileSync(path.join(shared, RECORD_FILE), JSON.stringify({sha256: (await import('node:crypto')).createHash('sha256').update(old).digest('hex')}));
  const ours = (await install({HOME})).results[0];
  assert.deepEqual([ours.outcome, ours.backup], ['updated', undefined]);
  assert.ok(!existsSync(path.join(shared, BACKUP_FILE)));

  const before = '---\nname: aux-browser\nversion: 3\n---\n\nFrom an earlier Aux.\n';
  writeFileSync(path.join(shared, 'SKILL.md'), before);
  rmSync(path.join(shared, RECORD_FILE));
  const {results, toast} = await install({HOME});
  assert.deepEqual([results[0].outcome, results[0].backup], ['updated', path.join(shared, BACKUP_FILE)]);
  assert.equal(readFileSync(path.join(shared, BACKUP_FILE), 'utf8'), before);
  assert.equal(readFileSync(path.join(shared, 'SKILL.md'), 'utf8'), SKILL);
  assert.match(toast.description, /had a different copy; it is saved as .*SKILL\.md\.backup\./);
});

test('the user\'s own edit: an install saves it before writing (a second backup does not replace the first); a refresh keeps it', async () => {
  const HOME = freshHome(), shared = path.join(HOME, '.agents/skills/aux-browser');
  await install({HOME});
  const edited = `${SKILL}\nMy own note.\n`;
  writeFileSync(path.join(shared, 'SKILL.md'), edited);
  const target = allTargets({HOME})[0];
  assert.deepEqual((await writeSkill(target, SKILL, {refresh: true})).outcome, 'kept');
  assert.equal(readFileSync(path.join(shared, 'SKILL.md'), 'utf8'), edited, 'a refresh never replaces the user\'s edit');
  writeFileSync(path.join(shared, BACKUP_FILE), 'an earlier backup');
  const result = await writeSkill(target, SKILL);
  assert.deepEqual([result.outcome, result.backup], ['updated', path.join(shared, `${BACKUP_FILE}-2`)]);
  assert.equal(readFileSync(result.backup, 'utf8'), edited);
  assert.equal(readFileSync(path.join(shared, BACKUP_FILE), 'utf8'), 'an earlier backup');
});

test('folders that do not exist are made; one that cannot be written is reported while the others go ahead', async () => {
  const HOME = freshHome(), locked = path.join(HOME, 'locked');
  mkdirSync(path.join(HOME, '.cursor'));
  mkdirSync(locked);
  chmodSync(locked, 0o555);
  const {results, toast} = await install({HOME, CLAUDE_CONFIG_DIR: locked});
  assert.deepEqual(results.map(result => [result.id, result.outcome]), [['claude-code', 'failed'], ['cursor', 'installed'], ['general', 'installed']]);
  assert.equal(results[0].error, 'no permission to write there');
  assert.equal(toast.kind, 'warning');
  assert.equal(toast.title, 'Skill installed to Cursor and the shared skills folder.');
  assert.equal(toast.description, `Could not write to Claude Code (${path.join(locked, 'skills/aux-browser')}): no permission to write there.`);
});

test('a file in the way of the folder fails that target; when every target fails the toast is an error', async () => {
  const HOME = freshHome();
  mkdirSync(path.join(HOME, '.agents'));
  writeFileSync(path.join(HOME, '.agents/skills'), 'not a folder');
  const {results, toast} = await install({HOME});
  assert.deepEqual(results.map(result => [result.outcome, result.error]), [['failed', 'a file is in the way of the folder']]);
  assert.deepEqual([toast.kind, toast.title], ['error', 'Could not install the skill.']);
  assert.equal(readFileSync(path.join(HOME, '.agents/skills'), 'utf8'), 'not a folder', 'the user\'s file is untouched');
});
