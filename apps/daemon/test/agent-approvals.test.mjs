import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SECRET_ANSWER_KEPT, answeredOnce, approvalChoices, cardBelongsToCall, cliCommandRule, isReadOnlyScope, keptAnswer, normaliseApprovalAnswer, preExecutionAnswer} from '../src/agent/approvals.ts';

test('the card\'s choice travels from the answer into the pre-execution verdict; no choice is today\'s behaviour', () => {
  const reason = 'Permission denied: the user did not allow bash.';
  assert.equal(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'allow'}), reason), undefined);
  assert.deepEqual(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'deny'}), reason), {block: true, reason});
  assert.equal(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'allow', decision: 'once'}), reason), undefined);
  assert.deepEqual(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'allow', decision: 'always-for-this-chat'}), reason), {decision: 'always-for-this-chat'});
  for (const decision of ['decline', 'cancel']) assert.deepEqual(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'allow', decision}), reason), {block: true, reason, decision}, `${decision} denies whatever the verdict said`);
  assert.deepEqual(preExecutionAnswer(normaliseApprovalAnswer({verdict: 'allow', decision: 'reply', message: 'Use the staging server instead.'}), reason),
    {block: true, reason, decision: 'reply', message: 'Use the staging server instead.'});
  assert.throws(() => normaliseApprovalAnswer({verdict: 'allow', decision: 'maybe'}), /Unknown approval decision/);
  assert.throws(() => normaliseApprovalAnswer({verdict: 'deny', decision: 'reply', message: 'x'.repeat(4001)}), /4,000/);
  assert.throws(() => normaliseApprovalAnswer({}), /verdict/);
});

test('an answer to a once-only request never grants for good, whatever the client sent', () => {
  const once = {once: true, scope: {type: 'tool', tool: 'mac_open'}};
  assert.deepEqual(answeredOnce(once, {verdict: 'allow', always: true}), {verdict: 'allow'});
  assert.deepEqual(answeredOnce(once, {verdict: 'allow', always: true, decision: 'always-for-this-chat'}), {verdict: 'allow', decision: 'once'});
  assert.deepEqual(answeredOnce(once, {verdict: 'deny'}), {verdict: 'deny'});
  const lasting = {verdict: 'allow', always: true};
  assert.equal(answeredOnce({scope: {}}, lasting), lasting);
  assert.equal(answeredOnce(null, lasting), lasting);
});

test('a secret question\'s answer is kept masked; the others as given', () => {
  const request = {questions: [{header: 'Token', question: 'API token?', options: [], secret: true}, {header: 'Region', question: 'Which?', options: []}]};
  const given = {answers: [{header: 'Token', answer: 'sk-live-123', selectedIndices: [1]}, {header: 'Region', answer: 'eu'}]};
  assert.deepEqual(keptAnswer(request, given), {answers: [{header: 'Token', answer: SECRET_ANSWER_KEPT}, {header: 'Region', answer: 'eu'}]});
  assert.equal(given.answers[0].answer, 'sk-live-123', 'the asker\'s copy is untouched');
  assert.equal(keptAnswer({questions: [{header: 'Region', question: 'Which?', options: []}]}, given), given);
});

test('choices are kept by account, chat and call, taken once, at most 256', () => {
  const choices = approvalChoices(), answer = normaliseApprovalAnswer({verdict: 'deny', decision: 'cancel'});
  choices.keep(0, 'chat', 'call1', answer);
  choices.keep(0, 'chat', 'call2', normaliseApprovalAnswer({verdict: 'allow'}));
  assert.deepEqual(choices.take(1, 'chat', 'call1'), undefined, 'another account\'s');
  assert.deepEqual(choices.take(0, 'chat', 'call1'), answer);
  assert.equal(choices.take(0, 'chat', 'call1'), undefined, 'taken once');
  assert.equal(choices.take(0, 'chat', 'call2'), undefined, 'an answer with no decision is not kept');
  for (let at = 0; at < 300; at++) choices.keep(0, 'chat', `c${at}`, answer);
  assert.equal(choices.take(0, 'chat', 'c0'), undefined, 'the oldest dropped');
  assert.ok(choices.take(0, 'chat', 'c299'));
});

test('an aborted call takes down only its own card; read-only scopes say so; a CLI\'s own command asks outside Full access', () => {
  assert.ok(cardBelongsToCall('call_7', 'call_7'));
  assert.ok(cardBelongsToCall('call_7_confirm_ab12', 'call_7'));
  assert.ok(!cardBelongsToCall('call_70', 'call_7'), 'another call whose id starts the same');
  assert.ok(isReadOnlyScope({type: 'file', path: '/x', mode: 'read'}));
  assert.ok(!isReadOnlyScope({type: 'file', path: '/x', mode: 'write'}));
  assert.ok(isReadOnlyScope({type: 'browser', action: 'read'}));
  assert.ok(!isReadOnlyScope({type: 'browser', action: 'modify'}));
  for (const tool of ['read_file', 'webfetch', 'websearch', 'get_time', 'memory_search', 'memory_read', 'history_search', 'history_read']) assert.ok(isReadOnlyScope({type: 'tool', tool}), tool);
  assert.ok(!isReadOnlyScope({type: 'tool', tool: 'bash'}));
  const command = {command: 'rm -rf build', auxApproval: {source: 'cli', kind: 'command'}};
  assert.deepEqual(cliCommandRule('bash', command, 'guard'), {type: 'tool', tool: 'bash'});
  assert.deepEqual(cliCommandRule('bash', command, 'read-only'), {type: 'tool', tool: 'bash'});
  assert.equal(cliCommandRule('bash', command, 'full-access'), undefined);
  assert.equal(cliCommandRule('bash', {command: 'ls'}, 'guard'), undefined, 'Aux\'s own bash is checked as before');
  // A CLI whose process runs under the launcher's sandbox profile: in Auto its command has Aux's own bash verdict, with no
  // extra card; Read only still asks, and a CLI that isn't confined asks in Auto.
  const confined = {command: 'npm test', auxApproval: {source: 'cli', kind: 'command', confined: true}};
  assert.equal(cliCommandRule('bash', confined, 'guard'), undefined);
  assert.deepEqual(cliCommandRule('bash', confined, 'read-only'), {type: 'tool', tool: 'bash'});
  assert.deepEqual(cliCommandRule('bash', {...confined, auxApproval: {source: 'cli', kind: 'command'}}, 'guard'), {type: 'tool', tool: 'bash'});
  assert.deepEqual(cliCommandRule('permissions (Codex)', {auxApproval: {source: 'cli', kind: 'tool', confined: true}}, 'guard'), {type: 'tool', tool: 'permissions (Codex)'}, 'an action Aux has no tool for still asks');
  // An action Aux has no tool to check as (kind "tool", under the CLI's own name for it) asks too, whatever it is called.
  const own = {permissions: {}, auxApproval: {source: 'cli', kind: 'tool'}};
  assert.deepEqual(cliCommandRule('permissions (Codex)', own, 'guard'), {type: 'tool', tool: 'permissions (Codex)'});
  assert.equal(cliCommandRule('permissions (Codex)', own, 'full-access'), undefined);
  assert.equal(cliCommandRule('read_file', {path: '/x', auxApproval: {source: 'cli', kind: 'read'}}, 'guard'), undefined, 'a file action is decided by its path');
  assert.equal(cliCommandRule('permissions (Codex)', {auxApproval: {source: 'page', kind: 'tool'}}, 'guard'), undefined);
});

test('what the model is told: the policy refusal and a plain decline as today; a cancel says to wait; a reply carries the person\'s words', async () => {
  const {denialReason} = await import('../src/agent/approvals.ts');
  assert.equal(denialReason('bash'), 'Permission denied: bash is blocked by policy.');
  assert.equal(denialReason('bash', normaliseApprovalAnswer({verdict: 'deny'})), 'Permission denied: the user did not allow bash.');
  assert.equal(denialReason('bash', normaliseApprovalAnswer({verdict: 'deny', decision: 'decline'})), 'Permission denied: the user did not allow bash.');
  assert.equal(denialReason('bash', normaliseApprovalAnswer({verdict: 'deny', decision: 'cancel'})), 'Permission denied: the user cancelled bash. Do not retry it; wait for the user.');
  assert.equal(denialReason('bash', normaliseApprovalAnswer({verdict: 'deny', decision: 'reply', message: ' Use the staging server. '})), 'Permission denied: the user did not allow bash. They replied: Use the staging server.');
});
