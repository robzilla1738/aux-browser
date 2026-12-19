// SSH Projects, round 2: Settings › Skills for a Project on a host (ssh/remote-skills.ts) lists,
// reads and changes its `.agents/skills` there by the rules of a folder here (skills/settings.ts). The host is this Mac's
// `/bin/sh` (localShell, no sshd) in a temp folder; HOME is a temp folder too.
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-ssh-skills-')));
after(() => rmSync(scratch, {recursive: true, force: true}));
process.env.HOME = path.join(scratch, 'home');
process.env.SHELL = '/bin/sh';
mkdirSync(process.env.HOME);

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const {createHostSkills} = await import(new URL('../src/ssh/remote-skills.ts', import.meta.url).href);
const settings = await import(new URL('../src/skills/settings.ts', import.meta.url).href);

const project = path.join(scratch, 'project'), skillsDir = path.join(project, '.agents', 'skills');
const put = (relative, text) => {
  mkdirSync(path.dirname(path.join(skillsDir, relative)), {recursive: true});
  writeFileSync(path.join(skillsDir, relative), text);
};
put('deploy/SKILL.md', '---\nname: deploy\ndescription: Ship it\n---\nRun the deploy.\n');
put('deploy/scripts/run.sh', 'echo deploy\n');
put('deploy/.cache', 'hidden');
put('notes.md', '---\nname: notes\ndescription: Loose notes\n---\nBody\n');
put('.hidden/SKILL.md', '---\nname: hidden\ndescription: Dot folder\n---\nx\n');
put('builtin/review/SKILL.md', '---\nname: review\ndescription: Built in\n---\nx\n');
const workspace = remote.createRemoteWorkspace({shell: remote.localShell(), folder: project, label: 'devbox', hostId: 'devbox'});
const host = createHostSkills(workspace.access, skillsDir);

test('the host\'s skills list as a folder here lists them, dot folders only for a chat', async () => {
  const strip = skills => skills.map(({lastUpdatedAt, ...skill}) => ({...skill, recent: lastUpdatedAt && Math.abs(Date.parse(lastUpdatedAt) - Date.now()) < 120_000}));
  assert.deepEqual(strip(await host.list()), strip(settings.collectSkillsForSettings(skillsDir)));
  assert.deepEqual(strip(await host.list({hidden: true})), strip(settings.collectImmediateSkills(skillsDir)));
  assert.deepEqual((await host.list()).map(skill => [skill.path, skill.creator, skill.files]),
    [['builtin/review', 'builtin', ['SKILL.md']], ['deploy', 'user', ['SKILL.md', 'scripts/run.sh']], ['notes.md', 'user', ['notes.md']]]);
  assert.deepEqual(await host.files('deploy'), ['.cache', 'SKILL.md', 'scripts/run.sh']);
  const read = await host.readFile('notes.md');
  assert.equal(read.content, '---\nname: notes\ndescription: Loose notes\n---\nBody\n');
  assert.equal(read.metadata.description, 'Loose notes');
  assert.deepEqual(await host.readFile('missing.md'), {content: '', lastUpdatedAt: null, metadata: null});
  await assert.rejects(host.readFile('../../secret'), /Path escape/);
});

test('Settings makes, edits, switches, copies, imports and deletes a skill there', async () => {
  const made = await host.create({name: 'Lint all', description: 'Runs the linters', body: 'Run pnpm lint.', keywords: ['lint']});
  assert.deepEqual(made, {path: 'user/lint-all', definitionPath: 'user/lint-all/SKILL.md', name: 'Lint all', overridesBuiltin: false, overriddenSkillPath: undefined});
  const file = path.join(skillsDir, 'user/lint-all/SKILL.md');
  assert.match(readFileSync(file, 'utf8'), /name: Lint all[\s\S]*keywords:\n\s+- lint[\s\S]*Run pnpm lint\.\n$/);
  await assert.rejects(host.create({name: 'Lint all', description: 'Again', body: 'x'}), /User skill already exists: Lint all/);

  const edited = await host.update({skillPath: 'user/lint-all', name: 'Lint all', description: 'Runs every linter', body: 'Run pnpm lint --fix.'});
  assert.equal(edited.name, 'Lint all');
  assert.match(readFileSync(file, 'utf8'), /description: Runs every linter[\s\S]*Run pnpm lint --fix\.\n$/);
  await assert.rejects(host.update({skillPath: 'deploy', name: 'x', description: 'x', body: 'x'}), /Path escape/, 'only user skills change');

  await host.setEnabled('user/lint-all', false);
  assert.match(readFileSync(file, 'utf8'), /disabled: true/);
  await host.setEnabled('user/lint-all', true);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /disabled/);
  await host.setAgents('builtin/review', ['aux']);
  assert.match(readFileSync(path.join(skillsDir, 'builtin/review/SKILL.md'), 'utf8'), /agents:\n\s+- aux/);

  // A built-in copied to customize: a user skill of its name, which overrides it.
  assert.deepEqual(await host.copy('builtin/review'), {path: 'user/review', definitionPath: 'user/review/SKILL.md', name: 'review', overridesBuiltin: true, overriddenSkillPath: 'builtin/review'});
  assert.equal((await host.forSettings()).find(skill => skill.path === 'builtin/review').overriddenBy, 'user/review');
  await assert.rejects(host.copy('builtin/review'), /User skill already exists: review|Skill folder already exists: review/);

  // A folder picked on this Mac, copied there whole.
  const picked = path.join(scratch, 'picked', 'triage');
  mkdirSync(path.join(picked, 'refs'), {recursive: true});
  writeFileSync(path.join(picked, 'SKILL.md'), '---\nname: Triage\ndescription: Sorts issues\n---\nTriage.\n');
  writeFileSync(path.join(picked, 'refs', 'labels.md'), 'bug\n');
  writeFileSync(path.join(picked, 'run.sh'), 'echo triage\n', {mode: 0o755});
  symlinkSync('refs/labels.md', path.join(picked, 'labels.md'));
  assert.deepEqual(await host.importFolder(picked), {path: 'user/triage', name: 'Triage'});
  assert.equal(readFileSync(path.join(skillsDir, 'user/triage/refs/labels.md'), 'utf8'), 'bug\n');
  assert.ok(statSync(path.join(skillsDir, 'user/triage/run.sh')).mode & 0o100, 'what runs still runs');
  assert.equal(readlinkSync(path.join(skillsDir, 'user/triage/labels.md')), 'refs/labels.md', 'a link stays a link');
  await assert.rejects(host.importFolder(picked), /Skill folder already exists: triage/);

  assert.deepEqual(await host.remove('user/triage'), {success: true});
  assert.equal(existsSync(path.join(skillsDir, 'user/triage')), false);
  await assert.rejects(host.remove('user/triage'), /Skill not found/);
  await assert.rejects(host.remove('user'), /Invalid skill path/);
});

test('a host that can\'t be reached says so in ssh\'s words', async () => {
  const down = remote.createRemoteWorkspace({folder: project, label: 'far', hostId: 'far',
    shell: {...remote.localShell(), argv: () => ({file: '/bin/sh', args: ['-c', `printf '%s\\n' 'ssh: connect to host far port 22: Connection refused' >&2; exit 255`]})}});
  await assert.rejects(createHostSkills(down.access, skillsDir).list(), /Connection refused/);
});
