import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {agentPromptHooks, agentPromptStale, agentStamp, IDENTITY_OPENING, isAgentPrompt, recordStamp, STAMP_MAX_AGE_MS, SUPPLIED_OPENER} from '../src/agent/identity.ts';
import {buildSystemPrompt} from '../src/prompts/index.ts';
import {SAMPLE_AGENT} from '../src/prompts/inventory.ts';

const folders = [];
after(() => { for (const folder of folders) rmSync(folder, {recursive: true, force: true}); });

test('Aux\'s own prompt opens with Aux, and so is the agent\'s; other prompts never are', () => {
  assert.equal(IDENTITY_OPENING, "You are Aux, the user's personal agent, built into the Aux browser.");
  assert.ok(isAgentPrompt(`${SUPPLIED_OPENER}\n…`), 'the supplied opener');
  assert.ok(isAgentPrompt(`${IDENTITY_OPENING} Aux is your name.`));
  assert.ok(isAgentPrompt("You are Robin, the user's personal agent, built into the Aux browser."), 'one built while the agent had a name');
  assert.ok(!isAgentPrompt('You are a coding agent at work in a project folder.'));
  assert.ok(!isAgentPrompt('Summarize this window.'));
});

test('a prompt built under an old name, a changed record or instructions, or six hours, makes a frozen prompt stale; never a prompt not the agent\'s', () => {
  const now = Date.parse('2026-11-13T12:00:00Z'), stamp = agentStamp(3, 'soul', 'agents'), prompt = `${IDENTITY_OPENING} …`;
  assert.equal(agentPromptStale(prompt, {stamp, recorded: {stamp, at: now - 1000}, now}), false, 'current');
  assert.equal(agentPromptStale("You are Robin, the user's personal agent, built into the Aux browser. …", {stamp, recorded: {stamp, at: now}, now}), true, 'built while it had another name');
  assert.equal(agentPromptStale(prompt, {stamp: agentStamp(4, 'soul', 'agents'), recorded: {stamp, at: now}, now}), true, 'a setting changed (the revision)');
  assert.equal(agentPromptStale(prompt, {stamp: agentStamp(3, 'soul, edited', 'agents'), recorded: {stamp, at: now}, now}), true, 'SOUL.md changed');
  assert.equal(agentPromptStale(prompt, {stamp, recorded: {stamp, at: now - STAMP_MAX_AGE_MS}, now}), true, 'six hours old');
  assert.equal(agentPromptStale(prompt, {stamp, now}), true, 'never stamped');
  assert.equal(agentPromptStale(`${SUPPLIED_OPENER} …`, {stamp, recorded: {stamp, at: now}, now}), true, 'the supplied opener is replaced');
  assert.equal(agentPromptStale('You are an agent at work on a task you were given.', {stamp, now}), false, 'not the agent\'s: left alone');
  assert.match(agentStamp(1, '', ''), /^[0-9a-f]{16}$/);
});

test('at most 64 stamps, the oldest dropped', () => {
  let stamps = {};
  for (let at = 0; at < 70; at++) stamps = recordStamp(stamps, `chat${at}`, 'abc', at);
  assert.equal(Object.keys(stamps).length, 64);
  assert.ok(!('chat0' in stamps) && 'chat69' in stamps);
});

test('the hooks: a stored rebuild is stamped in the account\'s file through the boundary, keeping its other fields; the chat is then current', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-identity-'));
  folders.push(root);
  const accountFile = path.join(root, 'control/agent/agent.json'), taskRoot = root;
  writeFileSync(path.join(root, 'SOUL.md'), 'Be kind.');
  let writes = 0, clock = 1000, revision = 2;
  const hooks = agentPromptHooks({accountFile, taskRoot, read: () => ({revision}), write: work => (writes++, work()), now: () => clock});
  const prompt = buildSystemPrompt({...SAMPLE_AGENT, agent: {}});
  assert.ok(prompt.startsWith(IDENTITY_OPENING), 'Aux\'s prompt opens with the identity the check looks for');
  const chat = {id: 'chat1', systemPrompt: prompt};
  assert.equal(hooks.stale(chat), true, 'never stamped: rebuilt once');
  hooks.stored(chat, prompt);
  assert.equal(writes, 1);
  assert.equal(statSync(accountFile).mode & 0o777, 0o600);
  assert.equal(hooks.stale(chat), false, 'then kept');
  writeFileSync(accountFile, JSON.stringify({...JSON.parse(readFileSync(accountFile, 'utf8')), name: 'Robin', homeSessionId: 'chatHome'}));
  hooks.stored({id: 'chat2'}, prompt);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(accountFile, 'utf8')).promptStamps).sort(), ['chat1', 'chat2']);
  assert.equal(JSON.parse(readFileSync(accountFile, 'utf8')).homeSessionId, 'chatHome', 'the record\'s other fields are kept');
  writeFileSync(path.join(root, 'AGENTS.md'), 'Use metric units.');
  assert.equal(hooks.stale(chat), true, 'instructions changed: every chat rebuilds');
  hooks.stored(chat, "You are Robin, the user's personal agent, built into the Aux browser. …");
  assert.equal(writes, 2, 'a prompt that does not open with the current identity is not stamped');
});
