import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {create} from './namespaces/projects.mjs';

/** tRPC as far as the routes use it: schemas accept anything, middleware runs in order. */
const any = new Proxy(function () {}, {get: (_, key) => key === 'shape' ? {icon: any, color: any} : any, apply: () => any});
const procedure = (middleware = []) => ({input() { return this; }, use: fn => procedure([...middleware, fn]), query: fn => run(middleware, fn), mutation: fn => run(middleware, fn)});
const run = (middleware, fn) => ({ctx, input}) => {
  const step = index => ({ctx: next}) => index < middleware.length ? middleware[index]({ctx: next, input, next: step(index + 1)}) : fn({ctx: next, input});
  return step(0)({ctx});
};
class TRPCError extends Error { constructor({code, message}) { super(message); this.code = code; } }
const assertWithinDirectory = (directory, file) => {
  const relative = path.relative(directory, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new TRPCError({code: 'BAD_REQUEST', message: 'Path escape'});
};

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-projects-'))), workspace = path.join(root, 'workspace');
test.after(() => rmSync(root, {recursive: true, force: true}));
const agentFileChanges = [];
const routes = create({accountProcedure: procedure(), z: any, TRPCError, stateDb: any, skills: new Proxy({assertWithinDirectory}, {get: (target, key) => target[key] ?? any}),
  projects: {projectSchema: any, getAccountTaskRoot: () => root, notifyAgentFileChange: accountId => agentFileChanges.push(accountId), ProjectStore: {get: () => ({workspacePath: workspace})}}});
const ctx = {accountId: 0};

test('listSkillFiles lists a skill folder recursively and refuses a path outside the skills folder', async () => {
  mkdirSync(path.join(root, 'skills/user/care/notes'), {recursive: true});
  writeFileSync(path.join(root, 'skills/user/care/SKILL.md'), '');
  writeFileSync(path.join(root, 'skills/user/care/notes/a.md'), '');
  const list = skillName => routes.listSkillFiles({ctx, input: {projectId: null, skillName}});
  assert.deepEqual((await list('user/care')).sort(), ['SKILL.md', 'notes/a.md']);
  assert.deepEqual(await list('user/missing'), []);
  assert.deepEqual(await list('user/care/SKILL.md'), [], 'a file is not a folder');
  for (const escape of ['..', '../..', '/etc']) await assert.rejects(list(escape), {code: 'BAD_REQUEST', message: 'Path escape'}, escape);
});

test('importFiles writes each file, renames clashes, and refuses one over the composer limit', async () => {
  const importFiles = files => routes.importFiles({ctx, input: {projectId: 'p', files}});
  const data = text => Buffer.from(text).toString('base64');
  assert.deepEqual(await importFiles([{name: 'plan.txt', data: data('one')}, {name: 'nested/plan.txt', data: data('two')}]), {imported: ['plan.txt', 'plan (1).txt']});
  const large = Buffer.alloc(100 * 1024 * 1024 + 1).toString('base64');
  await assert.rejects(importFiles([{name: 'big.bin', data: large}]), {code: 'PAYLOAD_TOO_LARGE'});
  assert.deepEqual(await importFiles([{name: 'limit.bin', data: Buffer.alloc(100 * 1024 * 1024).toString('base64')}]), {imported: ['limit.bin']});
  assert.deepEqual(readdirSync(workspace).sort(), ['limit.bin', 'plan (1).txt', 'plan.txt']);
});


test('editing Project instructions schedules agent sync after writing the configured root', async () => {
  const input = {projectId: 'p', fileName: 'AGENTS.md', content: 'Project guidance'};
  assert.deepEqual(await routes.writeFile({ctx, input}), {success: true});
  assert.deepEqual(await routes.readFile({ctx, input}), {content: input.content});
  assert.deepEqual(agentFileChanges, [ctx.accountId]);
});
