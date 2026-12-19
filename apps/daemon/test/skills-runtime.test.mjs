import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const skills = await (await loadBundle()).loadSkills(), tools = await (await loadBundle()).loadTools();
const made = tempHome('aux-daemon-skills-runtime-');
after(made.remove);
const write = (file, text) => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, text); };
const skillFile = (name, extra = '') => `---\nname: ${name}\ndescription: About ${name}\n${extra}---\nBody of ${name}.\n`;

test('Settings: each skill with its group, creator and files; the built-in a user skill overrides; one per name', () => {
  const dir = path.join(made.home, 'skills');
  write(path.join(dir, 'builtin/research/SKILL.md'), skillFile('research', 'autoInject:\n  keywords: [study]\n'));
  write(path.join(dir, 'builtin/research/scripts/run.sh'), 'echo');
  write(path.join(dir, 'builtin/gmail/SKILL.md'), skillFile('gmail', 'siteSpecific: true\n'));
  write(path.join(dir, 'user/research/SKILL.md'), skillFile('research'));
  write(path.join(dir, 'user/off/SKILL.md'), skillFile('off', 'disabled: true\nagents: [aux-code]\n'));
  write(path.join(dir, '.bootstrap-manifest.json'), JSON.stringify({files: {'builtin/gmail/SKILL.md': 'a', 'builtin/research/SKILL.md': 'b', 'builtin/research/scripts/run.sh': 'c'}}));
  assert.deepEqual([...skills.getBuiltinSkillPaths(path.join(made.home, 'no-skills'))], []);
  const builtins = skills.getBuiltinSkillPaths(dir), listed = skills.markOverriddenSkills(skills.collectSkillsForSettings(dir, builtins));
  assert.deepEqual([...builtins].sort(), ['builtin/gmail/SKILL.md', 'builtin/research/SKILL.md', 'builtin/research/scripts/run.sh']);
  assert.deepEqual(listed.map(skill => [skill.path, skill.creator, skill.group, skill.enabled, skill.overriddenBy ?? null]), [
    ['builtin/gmail', 'builtin', 'builtin-site-specific', true, null], ['builtin/research', 'builtin', 'builtin', true, 'user/research'], ['user/off', 'user', 'user', false, null], ['user/research', 'user', 'user', true, null]]);
  const research = listed.find(skill => skill.path === 'builtin/research');
  assert.deepEqual([research.definitionPath, research.files, typeof research.lastUpdatedAt, research.metadata.autoInject], ['builtin/research/SKILL.md', ['SKILL.md', 'scripts/run.sh'], 'string', {keywords: ['study']}], JSON.stringify(research));
  assert.deepEqual(skills.dedupeSkillsByRuntimePriority(listed).map(skill => skill.path).sort(), ['builtin/gmail', 'user/off', 'user/research']);
  assert.deepEqual([skills.isAuxSkill({}), skills.isAuxSkill({agents: ['aux-code']}), skills.isAuxSkill({agents: ['aux', 'aux-code']})], [true, false, true]);
  assert.deepEqual(Object.keys(skills.toListedSkill(research)), ['name', 'description', 'enabled', 'path', 'absolutePath', 'creator', 'lastUpdatedAt', 'metadata', 'files']);
  // Shapes as bindings.json recorded them.
  for (const [name] of [['assertWithinDirectory', 2], ['collectImmediateSkills', 2], ['collectSkillsForSettings', 2], ['createUserSkillSource', 0], ['dedupeSkillsByRuntimePriority', 1],
    ['getBuiltinSkillPaths', 1], ['getLastUpdatedAt', 1], ['getSkillDefinitionFile', 2], ['getUserSkillTarget', 2], ['isAuxSkill', 1], ['markOverriddenSkills', 1], ['parseSkillFrontmatter', 2], ['toListedSkill', 1]])
    assert.equal(typeof skills[name], 'function', name);
});

test('Settings: a skill file from the form keeps the fields the form does not edit; paths outside the folder or a built-in are refused', () => {
  const dir = path.join(made.home, 'skills');
  const created = skills.createUserSkillSource({name: 'Weekly review', description: 'The week', body: 'Do it.\n', enabled: false, keywords: ['weekly'], urlPatterns: ['sheets.example.com/**']});
  // URL patterns make it site-specific; the reader adds `disabled` and `siteSpecific` as booleans.
  assert.deepEqual(skills.parseSkillFrontmatter(created), {name: 'Weekly review', description: 'The week', disabled: true, siteSpecific: true, autoInject: {keywords: ['weekly'], url: ['sheets.example.com/**']}});
  assert.equal(skills.skillBody(created), 'Do it.\n');
  const updated = skills.createUserSkillSource({name: 'Weekly', description: 'New', body: 'B', enabled: true}, {name: 'Old', description: 'x', disabled: true, siteSpecific: true, icon: 'table', agents: ['aux'], autoInject: {keywords: ['a'], extra: 1}});
  assert.deepEqual(skills.parseSkillFrontmatter(updated), {name: 'Weekly', description: 'New', icon: 'table', agents: ['aux'], autoInject: {extra: 1}, disabled: false, siteSpecific: false});
  // No description, or front matter that does not parse: not a skill.
  assert.deepEqual([skills.parseSkillFrontmatter('---\nname: x\n---\n'), skills.parseSkillDefinition('---\nname: x\n---\n', 'x/SKILL.md', 'x')], [null, null]);
  assert.equal(skills.parseSkillFrontmatter('---\nname: x\ndescription: >\n  folded text\n---\n').description, 'folded text');
  assert.ok(skills.parseSkillDefinition(updated, 'x/SKILL.md', 'x'));
  assert.throws(() => skills.assertWithinDirectory(dir, path.join(dir, '../elsewhere')), {code: 'BAD_REQUEST'});
  skills.assertWithinDirectory(dir, path.join(dir, 'user/not-yet/SKILL.md'));
  // Naming SKILL.md targets the file, so a delete removes only it (today's; test/skill-paths.test.mjs runs the delete).
  assert.deepEqual(skills.getUserSkillTarget(dir, 'user/research/SKILL.md'), {targetPath: path.join(dir, 'user/research/SKILL.md'), skillFilePath: path.join(dir, 'user/research/SKILL.md'), definitionPath: 'user/research/SKILL.md'});
  assert.equal(skills.getUserSkillTarget(dir, 'user/research').targetPath, path.join(dir, 'user/research'));
  assert.throws(() => skills.getUserSkillTarget(dir, 'builtin/research'), {code: 'BAD_REQUEST'});
  assert.throws(() => skills.getUserSkillTarget(dir, 'user/missing'), {code: 'NOT_FOUND'});
  assert.equal(skills.getSkillDefinitionFile(dir, 'builtin/research'), path.join(dir, 'builtin/research/SKILL.md'));
  assert.equal(skills.getLastUpdatedAt(path.join(dir, 'nothing')), null);
  // A change clears every skill set's cache.
  const set = new skills.Skills([dir], {platform: 'mac'});
  return set.list().then(async before => {
    write(path.join(dir, 'user/new-one/SKILL.md'), skillFile('new-one'));
    assert.equal((await set.list()).length, before.length, 'the cache was not used');
    skills.Skills.clearSharedCache(dir);
    assert.equal((await set.list()).length, before.length + 1);
  });
});

test('the agent runtime: verified, never downloaded; a missing one says to reinstall; a cut-short replacement is recovered', async () => {
  const dir = path.join(made.home, 'runtime'), runtime = skills.createAgentRuntime({runtimeDir: dir, bundledVersion: '3'});
  assert.deepEqual(runtime.status(), {installed: false, latestVersion: '3', updateAvailable: false});
  assert.deepEqual(runtime.install({force: false}), {state: 'failed', error: skills.RUNTIME_MISSING, status: {installed: false, latestVersion: '3', updateAvailable: false}});
  for (const file of skills.RUNTIME_REQUIRED_FILES) { write(path.join(dir, file), '#!/bin/sh\n'); chmodSync(path.join(dir, file), 0o755); }
  write(path.join(dir, 'version.txt'), '3\n');
  assert.deepEqual(runtime.install({force: true}).state, 'succeeded');
  assert.deepEqual(runtime.status(), {installed: true, version: '3', latestVersion: '3', updateAvailable: false});
  // A replacement waits for the use in progress.
  const release = runtime.acquireUse(), order = [];
  const replacing = runtime.replace(() => { order.push('replaced'); for (const file of skills.RUNTIME_REQUIRED_FILES) { write(path.join(dir, file), '#!/bin/sh\n'); chmodSync(path.join(dir, file), 0o755); } });
  await new Promise(resolve => setImmediate(resolve));
  order.push('use ended');
  release();
  await replacing;
  assert.deepEqual(order, ['use ended', 'replaced']);
  // Interrupted mid-replacement: the old copy is in .backup and the new one is incomplete.
  renameSync(dir, `${dir}.backup`);
  write(path.join(dir, 'bin/node'), 'partial');
  assert.equal(runtime.status().installed, true, 'the backup was not put back');
  assert.equal(existsSync(`${dir}.backup`), false);
});

test('the sandbox: writes only in writable roots, reads denied paths never, a denied path\'s parent cannot be moved, network only when allowed', async () => {
  const base = path.join(made.home, 'sandbox'), work = path.join(base, 'work'), outside = path.join(base, 'outside'), secret = path.join(base, 'home/control');
  for (const folder of [work, outside, secret]) mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(secret, 'token'), 'secret');
  writeFileSync(path.join(outside, 'readme'), 'hello');
  assert.deepEqual(tools.dedupeRoots([work, path.join(work, 'sub'), work + '-other']), [tools.realPath(work), tools.realPath(work) + '-other']);
  const {profile, params} = tools.sandboxProfile({writable: [work], denied: [secret]});
  assert.ok(!profile.includes(work) && !profile.includes(secret), 'a path was spliced into the policy text');
  assert.ok(Object.values(params).includes(tools.realPath(work)) && Object.values(params).includes(tools.realPath(secret)));
  const run = (script, policy) => {
    const command = tools.sandboxedCommand('/bin/sh', ['-c', script], policy);
    return spawnSync(command.file, command.args, {cwd: work, encoding: 'utf8'}).status;
  };
  // The command's own temporary folder, so the rest of the system's temporary area is outside its roots.
  const tmpDir = path.join(base, 'tmp');
  mkdirSync(tmpDir);
  const policy = {writable: [work], readable: [outside], denied: [secret], tmpDir};
  assert.equal(run(`echo ok > "${work}/made"`, policy), 0, 'cannot write in the working folder');
  assert.equal(readFileSync(path.join(work, 'made'), 'utf8'), 'ok\n');
  assert.notEqual(run(`echo no > "${outside}/made"`, policy), 0, 'wrote outside the writable roots');
  assert.equal(run(`cat "${outside}/readme"`, policy), 0, 'cannot read a readable root');
  assert.notEqual(run(`cat "${secret}/token"`, policy), 0, 'read a denied path');
  assert.notEqual(run(`mv "${path.dirname(secret)}" "${base}/moved"`, {...policy, writable: [base]}), 0, 'moved a denied path\'s parent');
  assert.ok(existsSync(path.join(secret, 'token')));
  const server = createServer(socket => socket.end()).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const connect = `exec "${process.execPath}" -e "require('net').connect(${server.address().port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(3))"`;
  try {
    assert.notEqual(run(connect, policy), 0, 'connected with network off');
    assert.equal(run(connect, {...policy, network: true}), 0, 'cannot connect with network on');
  } finally {
    server.close();
  }
});


test('Settings: a folder change counts even when all files are older', () => {
  const folder = path.join(made.home, 'modification-times'), file = path.join(folder, 'file.md');
  write(file, 'older content');
  utimesSync(file, 1_000_000_000, 1_000_000_000);
  utimesSync(folder, 1_200_000_000, 1_200_000_000);
  assert.equal(skills.getLastUpdatedAt(folder), new Date(1_200_000_000_000).toISOString());
  const nested = path.join(folder, 'empty');
  mkdirSync(nested);
  utimesSync(nested, 1_300_000_000, 1_300_000_000);
  utimesSync(folder, 1_200_000_000, 1_200_000_000);
  assert.equal(skills.getLastUpdatedAt(folder), new Date(1_300_000_000_000).toISOString());
});

test('the sandbox: a guarded folder under a writable root takes no write from a command, but for a root granted inside it', () => {
  const base = path.join(made.home, 'guarded'), account = path.join(base, 'account'), skills = path.join(account, 'skills'), granted = path.join(skills, 'user/trip'), tmpDir = path.join(base, 'tmp');
  for (const folder of [granted, path.join(skills, 'user/other'), tmpDir]) mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(skills, 'user/other/SKILL.md'), 'kept\n');
  const run = (script, policy) => {
    const command = tools.sandboxedCommand('/bin/sh', ['-c', script], policy);
    return spawnSync(command.file, command.args, {cwd: account, encoding: 'utf8'}).status;
  };
  // Auto in the account's own folder: the folder is a writable root, the skills folder inside it is guarded.
  const policy = {writable: [account], guarded: [skills], tmpDir};
  assert.equal(run(`echo ok > "${account}/notes.txt"`, policy), 0);
  assert.notEqual(run(`echo planted > "${skills}/user/other/SKILL.md"`, policy), 0, 'a command rewrote a skill');
  assert.notEqual(run(`mkdir "${skills}/new"`, policy), 0, 'a command made a skill');
  assert.notEqual(run(`mv "${skills}" "${account}/elsewhere"`, policy), 0, 'a command moved the skills folder aside');
  assert.equal(run(`cat "${skills}/user/other/SKILL.md"`, policy), 0, 'skills stay readable');
  assert.equal(readFileSync(path.join(skills, 'user/other/SKILL.md'), 'utf8'), 'kept\n');
  // "Always" on one skill's folder is a root inside the guarded folder: that folder is written, its neighbours are not.
  const withGrant = {...policy, writable: [account, granted]};
  assert.equal(run(`echo mine > "${granted}/SKILL.md"`, withGrant), 0, 'the granted folder is not writable');
  assert.notEqual(run(`echo planted > "${skills}/user/other/SKILL.md"`, withGrant), 0);
  // Full access has no guarded folder.
  assert.equal(run(`echo any > "${skills}/user/other/SKILL.md"`, {writable: [account], tmpDir}), 0);
});
