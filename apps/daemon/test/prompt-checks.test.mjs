// A chat's cached system prompt, kept or rebuilt when the chat loads: an incognito chat or the
// setup conversation whose prompt mentions the memory folder is rebuilt without it; any other chat keeps its prompt; a
// setup chat's own prompt never mentions the folder, so it is not rebuilt on every load; and a prompt with the older
// '## Context Awareness' section is rebuilt into one without it.
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const server = await startTestDaemon();
after(() => server.close());
mkdirSync(path.join(server.home, 'control/u/0'), {recursive: true});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({}), db = server.running.daemon.data.stateSqlite(0);
const A = {accountId: 0}, MODEL = {provider: 'fixture', modelId: 'fixture-model', thinkingLevel: 'off', fastMode: false};
const memoryDir = path.join(server.home, 'task/u/0/memory'), CACHED = `A prompt kept from before. Your memory is in ${memoryDir}.`;

/** A chat made, warmed, given a cached prompt (and its kind), then loaded again: the prompt it ends up with. */
async function reloaded({incognito = false, trigger = null, cached = CACHED} = {}) {
  const chat = await caller.sessions.create({...A, title: 'Prompt check', model: MODEL, permissionMode: 'full-access'});
  const prompt = async () => (await caller.sessions.get({...A, sessionId: chat.id})).systemPrompt;
  for (const started = Date.now(); !await prompt() && Date.now() - started < 5000;) await new Promise(resolve => setTimeout(resolve, 20));
  db.prepare('UPDATE sessions SET system_prompt = ?, incognito = ?, "trigger" = ? WHERE id = ?').run(cached, incognito ? 1 : 0, trigger && JSON.stringify(trigger), chat.id);
  // A permission change reloads a loaded chat and warms it again.
  await caller.sessions.update({...A, sessionId: chat.id, permissionMode: 'guard'});
  for (const started = Date.now(); await prompt() === cached && Date.now() - started < 3000;) await new Promise(resolve => setTimeout(resolve, 20));
  return prompt();
}

test('an ordinary chat keeps its cached prompt, even one that mentions the memory folder', async () => {
  assert.equal(await reloaded(), CACHED);
});

test('a private chat keeps its cached prompt that mentions the memory folder, as any chat does (it reads memory)', async () => {
  assert.equal(await reloaded({incognito: true}), CACHED);
});

test('the setup conversation\'s is rebuilt without the memory folder, and its own prompt never mentions it', async () => {
  const prompt = await reloaded({trigger: {type: 'onboarding'}});
  assert.notEqual(prompt, CACHED);
  assert.ok(!prompt.includes(memoryDir), 'so the check does not rebuild it on every load');
});

test('a prompt with the older \'## Context Awareness\' section is rebuilt, and the new one has no such section', async () => {
  const old = 'You are Aux.\n\n## Context Awareness\n\nWhat the user saw recently.';
  const prompt = await reloaded({cached: old});
  assert.notEqual(prompt, old);
  assert.ok(!prompt.includes('## Context Awareness'), 'so it is not rebuilt again');
});
