// Going back with no lock-in for a chat begun in Aux: its resume command names the session Aux made,
// hand back lets it go, and the turns the person then makes in Claude Code itself come back to the chat (Follow).
import assert from 'node:assert/strict';
import {appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from '../helpers.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-ns-hand-back-')));
const home = path.join(scratch, 'home'), bin = path.join(scratch, 'bin');
const fixture = path.resolve(import.meta.dirname, '../provider-cli/fixtures/fake-cli.mjs');
mkdirSync(bin, {recursive: true});
mkdirSync(path.join(home, '.claude'), {recursive: true});
writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" claude "$@"\n`, {mode: 0o700});

const realHome = process.env.HOME;
process.env.HOME = home;
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude')}]})}});
test.after(async () => { await server.close(); process.env.HOME = realHome; rmSync(scratch, {recursive: true, force: true}); });
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined, remoteAddress: undefined});
const account = {accountId: 0}, ns = caller.nativeSessions;

test('a chat begun in Aux hands back to Claude Code, and the turns made there come back', async () => {
  const chat = await caller.sessions.createAndPrompt({...account, title: 'Begun in Aux', model: {provider: 'claude-code', modelId: 'default', thinkingLevel: 'off', fastMode: false},
    message: {role: 'user', content: [{type: 'text', text: 'Begin'}], timestamp: Date.now()}});
  const chatId = chat.id ?? chat.session?.id ?? chat.sessionId;
  await server.running.daemon.lifecycle.waitForIdle(0, chatId);
  const resume = await ns.resumeCommand({...account, chatId});
  assert.deepEqual([resume.tool, resume.nativeId, resume.command], ['claude', 'session-1', 'claude --resume session-1']);

  // Claude Code's own file of that session, in the chat's run folder; Aux's own sessions stay out of the list.
  const file = path.join(home, '.claude', 'projects', resume.cwd.replace(/[^A-Za-z0-9-]/g, '-'), 'session-1.jsonl');
  const record = (uuid, parentUuid, type, message, at) => JSON.stringify({uuid, parentUuid, sessionId: 'session-1', cwd: resume.cwd, entrypoint: 'sdk-cli', type,
    timestamp: new Date(at).toISOString(), message}) + '\n';
  mkdirSync(path.dirname(file), {recursive: true});
  const earlier = Date.now() - 60_000;
  writeFileSync(file, record('u1', null, 'user', {role: 'user', content: 'Begin'}, earlier)
    + record('a1', 'u1', 'assistant', {id: 'm1', model: 'claude-sonnet-5', role: 'assistant', content: [{type: 'text', text: 'Hello world'}]}, earlier + 1000));
  let scanned = await ns.scan({...account, refresh: true});
  while (scanned.state !== 'ready') { await new Promise(resolve => setTimeout(resolve, 50)); scanned = await ns.scan(account); }
  assert.equal((await ns.list(account)).sessions.length, 0);

  assert.deepEqual(await ns.handBack({...account, chatId, open: 'none'}), resume);
  const before = await caller.sessions.messages({...account, sessionId: chatId});
  const now = Date.now();
  appendFileSync(file, record('u2', 'a1', 'user', {role: 'user', content: 'Done in the terminal'}, now)
    + record('a2', 'u2', 'assistant', {id: 'm2', model: 'claude-sonnet-5', role: 'assistant', content: [{type: 'text', text: 'Back in Aux too.'}]}, now + 1000));
  let rows = before;
  for (const deadline = Date.now() + 20_000; rows.length < before.length + 2 && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 100));
    rows = await caller.sessions.messages({...account, sessionId: chatId});
  }
  assert.deepEqual(rows.slice(before.length).map(row => [row.role, row.content[0].text]), [['user', 'Done in the terminal'], ['assistant', 'Back in Aux too.']]);
});
