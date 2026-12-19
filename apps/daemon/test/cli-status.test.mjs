/* See THIRD_PARTY.md for applicable source credits. */
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const fixture = path.resolve(import.meta.dirname, 'provider-cli/fixtures/fake-cli.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-cli-status-'));
const bin = path.join(scratch, 'bin'), executable = path.join(bin, 'opencode');
mkdirSync(bin, {recursive: true});
writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" opencode "$@"\n`, {mode: 0o700});
chmodSync(executable, 0o700);
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [bin], providers: [
  {id: 'opencode', state: 'ready', path: executable, models: [{id: 'anthropic/sonnet', name: 'Sonnet'}]},
]})}});
test.after(async () => { await server.close(); rmSync(scratch, {recursive: true, force: true}); });

test('a CLI turn\'s retry, title and context reach the chat\'s socket, chats.cliStatus and a page that opens later', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const chat = await caller.sessions.create({accountId: 0, title: 'CLI status', model: {provider: 'opencode-cli', modelId: 'anthropic/sonnet', thinkingLevel: 'off', fastMode: false}});
  const token = await server.token();
  const open = () => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/agents/chat/${chat.id}?accountId=0`, `aux.daemon.auth.${token}`), frames = [], waits = new Set();
    const heard = () => JSON.stringify(frames.map(frame => frame.event?.message?.errorMessage ?? frame.event?.type ?? frame.op));
    socket.onmessage = event => (frames.push(JSON.parse(String(event.data))), waits.forEach(check => check()));
    socket.onclose = () => waits.forEach(check => check());
    const until = (predicate, what) => new Promise((resolve, reject) => {
      const check = () => {
        if (frames.some(predicate)) resolve();
        else if (socket.readyState === WebSocket.CLOSED) reject(new Error(`${what}: the socket closed first; it got ${heard()}`));
        else return;
        waits.delete(check);
      };
      waits.add(check);
      check();
    });
    return {socket, frames, until};
  };
  const live = open();
  const statuses = () => live.frames.filter(frame => frame.op === 'cliStatus');
  try {
    await live.until(frame => frame.op === 'ready', 'ready');
    live.socket.send(JSON.stringify({op: 'command', commandId: 'p1', command: {type: 'prompt', message: {role: 'user', content: [{type: 'text', text: 'Fix the tests'}], timestamp: Date.now()}}}));
    await live.until(frame => frame.op === 'cliStatus' && frame.status.context, 'the CLI\'s context arrived');
    const retrying = statuses().find(frame => frame.status.retry);
    assert.ok(retrying, 'the CLI retry reached the live chat');
    assert.deepEqual([retrying.protocolVersion, retrying.sessionId, retrying.status.provider, retrying.status.retry.attempt, retrying.status.retry.message],
      [1, chat.id, 'opencode-cli', 2, 'Overloaded']);
    assert.ok(Date.parse(retrying.status.retry.retryAt) > 0, 'the retry says when');
    const latest = statuses().at(-1).status;
    assert.deepEqual([latest.retry, latest.title, latest.context], [null, 'Fix the tests', {used: 1200, size: 200000, modelId: 'anthropic/sonnet'}]);
    assert.deepEqual(await caller.chats.cliStatus({accountId: 0, sessionId: chat.id}), latest);

    const later = open();
    try {
      await later.until(frame => frame.op === 'cliStatus', 'a page that opens later gets the status');
      assert.deepEqual(later.frames.slice(0, 2).map(frame => frame.op), ['ready', 'cliStatus']);
      assert.deepEqual(later.frames[1].status, latest);
    } finally {
      later.socket.close();
    }
  } finally {
    live.socket.send(JSON.stringify({op: 'command', commandId: 's1', command: {type: 'interrupt'}}));
    await live.until(frame => frame.op === 'ack' && frame.commandId === 's1', 'the turn stopped');
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    live.socket.close();
  }
});
