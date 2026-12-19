import assert from 'node:assert/strict';
import test from 'node:test';
import {create} from './namespaces/sessions.tabs.mjs';

test('target resolution reports a computer-use surface and an agent-opened tab only from the authenticated account tab', () => {
  const calls = [];
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  const rows = new Map([
    ['computer', {sessionId: 'chat', sessionTabId: 'computer'}],
    ['ordinary', {sessionId: 'cli', sessionTabId: 'ordinary'}],
    ['scripted', {sessionId: 'chat', sessionTabId: 'scripted'}],
  ]);
  const tabs = {
    resolveByTargetId: (account, target) => { calls.push(['resolve', account, target]); return rows.get(target) ?? null; },
    get: (account, id) => { calls.push(['get', account, id]); return {source: id === 'computer' ? 'computer-use' : id === 'scripted' ? 'open_tab' : 'browser', ownership: id === 'ordinary' ? 'borrowed' : 'owned'}; },
  };
  const route = create({accountProcedure: procedure, z, tabs}).resolveByTarget;
  const resolve = targetId => route({ctx: {accountId: 7}, input: {targetId}});
  assert.deepEqual(resolve('computer'), {sessionId: 'chat', sessionTabId: 'computer', source: 'computer-use', owned: true});
  // A tab the agent opened from its script tool is its own too; one the user attached stays theirs.
  assert.deepEqual(resolve('scripted'), {sessionId: 'chat', sessionTabId: 'scripted', owned: true});
  assert.deepEqual(resolve('ordinary'), rows.get('ordinary'));
  assert.equal(resolve('missing'), null);
  assert.ok(calls.every(call => call[1] === 7));
  assert.equal(calls.filter(call => call[0] === 'get').length, 3);
});

test("lineage answers a window's agent tabs at once: each one's chat, and those chats with their parents", () => {
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  const asked = [];
  const tabs = {
    resolveByTargetId: (account, target) => target === 'mine' ? {sessionId: 'child', sessionTabId: 'tab'} : null,
    get: () => ({source: 'computer-use', ownership: 'owned'}),
    lineage: (account, sessionIds) => { asked.push([account, [...sessionIds]]); return [{id: 'child', parentId: 'root', trigger: null}, {id: 'root', parentId: null, trigger: {type: 'user'}}]; },
  };
  const route = create({accountProcedure: procedure, z, tabs}).lineage;
  assert.deepEqual(route({ctx: {accountId: 7}, input: {targetIds: ['mine', 'theirs']}}), {
    targets: {mine: {sessionId: 'child', sessionTabId: 'tab', source: 'computer-use', owned: true}},
    sessions: [{id: 'child', parentId: 'root', trigger: null}, {id: 'root', parentId: null, trigger: {type: 'user'}}],
  });
  assert.deepEqual(asked, [[7, ['child']]]);
});
