// The CLI turn machine as a table: allowed moves, refused moves, and the sequences that broke.
import assert from 'node:assert/strict';
import test from 'node:test';
import {CAUSES, DEFAULTS, FAILURES, MOVES, PHASES, createTurnMachine, exitFailure, failureClass, failureOf, initialState, next, redactFailure, signedOut} from '../../src/provider-cli/turn.mjs';

const limits = {idleMs: 100, toolIdleMs: 1000, cancelGraceMs: 10, settleMs: 5};
/** Runs events from the start; returns the state and every effect, in order. */
function play(...events) {
  let state = initialState();
  const effects = [];
  for (const event of events) {
    const result = next(state, event, limits);
    assert.ok(!result.illegal, `${state.phase} refuses ${event.type}`);
    state = result.state;
    effects.push(...result.effects);
  }
  return {state, effects, types: effects.map(effect => effect.type)};
}
const live = [{type: 'spawned', attempt: 1}, {type: 'output', attempt: 1, progress: true}];

test('the table: every phase has a row, ended is the only terminal phase and moves only to itself', () => {
  assert.deepEqual(Object.keys(MOVES), PHASES);
  for (const [phase, row] of Object.entries(MOVES)) for (const target of Object.values(row)) assert.ok(PHASES.includes(target), `${phase} → ${target}`);
  assert.ok(Object.values(MOVES.ended).every(target => target === 'ended'));
  assert.ok(PHASES.filter(phase => phase !== 'ended').every(phase => Object.values(MOVES[phase]).some(target => target !== phase)), 'every other phase can move on');
  assert.deepEqual(CAUSES, ['done', 'cancelled', 'failed', 'stalled', 'steered']);
  assert.ok(Object.isFrozen(MOVES) && Object.values(MOVES).every(Object.isFrozen));
});

test('allowed moves', () => {
  for (const [events, phase] of [
    [[{type: 'spawned', attempt: 1}], 'initializing'],
    [[{type: 'spawned', attempt: 1}, {type: 'ready', attempt: 1}], 'streaming'],
    [live, 'streaming'],
    [[...live, {type: 'hold', approvals: 1, running: 0}], 'awaiting-approval'],
    [[...live, {type: 'hold', approvals: 1, running: 0}, {type: 'hold', approvals: 0, running: 0}], 'streaming'],
    [[...live, {type: 'cancel'}], 'cancelling'],
    [[{type: 'spawned', attempt: 1}, {type: 'resume-lost', attempt: 1}], 'retrying'],
    [[{type: 'spawned', attempt: 1}, {type: 'resume-lost', attempt: 1}, {type: 'spawned', attempt: 2}], 'initializing'],
    [[...live, {type: 'done', attempt: 1, event: {type: 'done', reason: 'end'}}], 'ended'],
    [[...live, {type: 'fail', attempt: 1, error: {type: 'error', code: 'x', message: 'x'}}], 'ended'],
    [[...live, {type: 'exit', attempt: 1}], 'ended'],
    // Late facts after the end change nothing.
    [[...live, {type: 'exit', attempt: 1}, {type: 'output', attempt: 1}, {type: 'cancel'}, {type: 'hold', approvals: 1}], 'ended'],
  ]) assert.equal(play(...events).state.phase, phase, events.map(event => event.type).join(' → '));
});

test('refused moves throw in tests and are held, logged once, in production', () => {
  for (const [events, refused] of [
    [[], {type: 'output', attempt: 1}],
    [live, {type: 'spawned', attempt: 1}],
    [[...live, {type: 'exit', attempt: 1}], {type: 'spawned', attempt: 1}],
    [[{type: 'spawned', attempt: 1}, {type: 'resume-lost', attempt: 1}], {type: 'ready', attempt: 2}],
  ]) assert.equal(next(play(...events).state, refused, limits).illegal, true, `${refused.type} after ${events.map(event => event.type).join(' → ') || 'start'}`);
  assert.throws(() => createTurnMachine({limits, strict: true}).dispatch({type: 'output', attempt: 1}), /Illegal CLI turn move: spawning:output/);
  const warned = [], machine = createTurnMachine({limits, log: {warn: (...args) => warned.push(args)}});
  assert.deepEqual([machine.dispatch({type: 'output', attempt: 1}), machine.dispatch({type: 'output', attempt: 1})], [[], []]);
  assert.equal(machine.state.phase, 'spawning');
  assert.equal(warned.length, 1);
});

test('a lost session is retried fresh once, never after a Stop, an error or output', () => {
  const retried = play({type: 'spawned', attempt: 1}, {type: 'output', attempt: 1}, {type: 'resume-lost', attempt: 1, error: {type: 'error', code: 'resume'}});
  assert.deepEqual([retried.state.phase, retried.state.attempt], ['retrying', 2]);
  assert.deepEqual(retried.effects.filter(effect => ['terminate', 'respawn'].includes(effect.type)), [{type: 'terminate', attempt: 1}, {type: 'respawn', attempt: 2}]);
  const stopped = play({type: 'spawned', attempt: 1}, {type: 'cancel'}, {type: 'resume-lost', attempt: 1});
  assert.deepEqual([stopped.state.phase, stopped.state.cause, stopped.types.includes('respawn')], ['ended', 'cancelled', false]);
  const limited = play({type: 'spawned', attempt: 1}, {type: 'fail', attempt: 1, error: {type: 'error', code: 'rate_limit', message: 'Rate limited'}});
  assert.deepEqual([limited.state.cause, limited.types.includes('respawn')], ['failed', false]);
  const shown = play(...live, {type: 'resume-lost', attempt: 1, error: {type: 'error', code: 'resume', message: 'gone'}});
  assert.deepEqual([shown.state.cause, shown.state.event.message], ['failed', 'gone'], 'text already shown: no second answer');
});

test('a Stop before the CLI starts ends the turn; one during it asks the CLI first, then forces', () => {
  const early = play({type: 'cancel'});
  assert.deepEqual([early.state.phase, early.state.event], ['ended', {type: 'done', reason: 'cancelled'}]);
  const during = play({type: 'spawned', attempt: 1}, {type: 'cancel'});
  assert.deepEqual(during.effects.slice(-2), [{type: 'interrupt', attempt: 1}, {type: 'arm', generation: during.state.generation, ms: limits.cancelGraceMs}]);
  // Output can't keep extending the grace; when it runs out the group is forced down.
  const streaming = next(during.state, {type: 'output', attempt: 1}, limits);
  assert.deepEqual(streaming.effects, []);
  const forced = next(streaming.state, {type: 'idle', generation: during.state.generation}, limits);
  assert.deepEqual([forced.state.phase, forced.effects], ['cancelling', [{type: 'terminate', attempt: 1}]]);
  assert.equal(next(forced.state, {type: 'exit', attempt: 1}, limits).state.cause, 'cancelled');
  assert.equal(play(...live, {type: 'done', attempt: 1, event: {type: 'done', reason: 'cancelled'}}).state.cause, 'cancelled');
});

test('silence limits follow what holds the turn', () => {
  const arms = result => result.effects.filter(effect => effect.type === 'arm' || effect.type === 'disarm').at(-1);
  assert.equal(arms(play(...live)).ms, limits.idleMs);
  assert.equal(arms(play(...live, {type: 'tool', attempt: 1, open: true})).ms, limits.toolIdleMs, 'a CLI tool runs: the longer cap');
  assert.equal(arms(play(...live, {type: 'tool', attempt: 1, open: true}, {type: 'tool', attempt: 1, open: false})).ms, limits.idleMs);
  assert.deepEqual(arms(play(...live, {type: 'hold', approvals: 0, running: 1})), {type: 'disarm'}, 'an Aux tool runs: no limit');
  const held = play(...live);
  const fired = next(held.state, {type: 'idle', generation: held.state.generation, held: true}, limits);
  assert.deepEqual([fired.state.phase, fired.effects.map(effect => effect.type)], ['streaming', ['arm']], 'held when the timer fired: wait again');
  const stalled = next(held.state, {type: 'idle', generation: held.state.generation}, limits);
  assert.deepEqual([stalled.state.cause, stalled.state.event.code, stalled.effects[0]], ['stalled', 'stalled', {type: 'terminate', attempt: 1}]);
  // By default a CLI tool that runs has no limit (a build may say nothing for long; Stop ends it), and silence otherwise is 10 minutes.
  assert.deepEqual([DEFAULTS.toolIdleMs, DEFAULTS.idleMs], [null, 600000]);
  assert.deepEqual(arms(next(play(...live).state, {type: 'tool', attempt: 1, open: true}, DEFAULTS)), {type: 'disarm'});
});

test('results from an older attempt or timer are dropped', () => {
  const retry = play({type: 'spawned', attempt: 1}, {type: 'resume-lost', attempt: 1}, {type: 'spawned', attempt: 2});
  for (const late of [{type: 'done', attempt: 1, event: {type: 'done'}}, {type: 'exit', attempt: 1}, {type: 'output', attempt: 1}]) {
    const result = next(retry.state, late, limits);
    assert.deepEqual([result.stale, result.state], [true, retry.state], late.type);
  }
  assert.equal(next(retry.state, {type: 'idle', generation: retry.state.generation - 1}, limits).stale, true);
});

test('failure classes and shown text', () => {
  assert.equal(failureClass({type: 'error', code: 'exit', message: 'Invalid API key · Please run /login'}), 'auth');
  assert.equal(failureClass({type: 'error', code: 'x', rpcCode: -32000, message: 'Authentication required'}), 'auth');
  assert.equal(failureClass({type: 'error', code: 'exit', message: 'MCP server aux: 401 Unauthorized'}), 'exit', "Aux's own 401 is not a sign-out");
  assert.equal(signedOut('Error: unauthorized'), false);
  assert.equal(failureClass({type: 'error', code: 'resume', message: 'x'}), 'resume');
  assert.equal(failureClass({type: 'done', reason: 'cancelled'}), 'cancelled');
  assert.equal(redactFailure('failed: Bearer abc.def at https://u:p@host.example/x?token=1 api_key=sk-1234567890abcdefghij\u0007'),
    'failed: Bearer [REDACTED] at https://host.example/x api_key=[REDACTED]');
  assert.equal(redactFailure('x'.repeat(5000)).length, 4096);
});

test('a steer restart ends as steered; a result a steer may have outrun settles; a provider retry holds the turn', () => {
  const restarted = play(...live, {type: 'cancel', steer: true}, {type: 'exit', attempt: 1});
  assert.deepEqual([restarted.state.cause, restarted.state.event], ['steered', {type: 'done', reason: 'steered'}]);
  assert.equal(play(...live, {type: 'cancel', steer: true}, {type: 'cancel'}, {type: 'exit', attempt: 1}).state.cause, 'cancelled', 'a Stop after it still stops');
  assert.equal(play({type: 'cancel', steer: true}).state.cause, 'steered');
  const done = {type: 'done', reason: 'end'};
  const settling = play(...live, {type: 'settle', attempt: 1, event: done});
  assert.deepEqual([settling.state.phase, settling.effects.at(-1)], ['streaming', {type: 'arm', generation: settling.state.generation, ms: limits.settleMs}]);
  assert.deepEqual(next(settling.state, {type: 'idle', generation: settling.state.generation}, limits).state.event, done, 'nothing followed: it was the end');
  const followed = next(settling.state, {type: 'output', attempt: 1, progress: true}, limits).state;
  assert.deepEqual([followed.settling, followed.phase], [null, 'streaming'], "the steer's turn went on");
  assert.equal(next(settling.state, {type: 'output', attempt: 1}, limits).state.settling, done, 'a lifecycle frame settles nothing');
  const retrying = play(...live, {type: 'retry', attempt: 1, waitMs: 5000});
  assert.equal(retrying.effects.at(-1).ms, 5000 + limits.idleMs, 'no idle kill before the retry time');
  assert.equal(next(retrying.state, {type: 'output', attempt: 1, progress: true}, limits).state.retryWaitMs, null, 'output after the retry clears it');
  assert.equal(next(retrying.state, {type: 'retry', attempt: 1, cleared: true}, limits).state.retryWaitMs, null);
  assert.equal(next(settling.state, {type: 'retry', attempt: 1, waitMs: 1000}, limits).state.settling, null, 'a retry after a result: it was not the end (Pi)');
});

test('the failure contract on a turn\'s end', () => {
  assert.deepEqual(failureOf({type: 'error', code: 'exit', message: 'Claude AI usage limit reached|1800000000'}), {class: 'usage_limit', retryable: true, resetAt: '2027-01-15T08:00:00.000Z'});
  assert.deepEqual(failureOf({type: 'error', code: 'exit', message: 'Invalid API key · Please run /login'}), {class: 'signed_out', retryable: false});
  assert.deepEqual(failureOf(undefined, {notInstalled: true}), {class: 'not_installed', retryable: false});
  assert.deepEqual(failureOf({type: 'error', code: 'resume', message: 'gone'}), {class: 'resume_failed', retryable: true});
  assert.deepEqual(failureOf({type: 'error', code: 'stalled', message: 'x'}), {class: 'transport', retryable: true});
  assert.deepEqual(failureOf({type: 'error', code: 'failed', message: 'Bad request'}), {class: 'provider', retryable: false});
  assert.deepEqual(failureOf({type: 'error', message: 'odd'}), {class: 'unknown', retryable: false});
  const given = {class: 'usage_limit', retryable: true};
  assert.equal(failureOf({type: 'error', code: 'codex', message: 'x', failure: given}), given, "a parser's own class stands");
  assert.deepEqual(FAILURES, ['usage_limit', 'signed_out', 'not_installed', 'resume_failed', 'transport', 'provider', 'unknown']);
});

test('a CLI that dies before it answers says how, and what to do', () => {
  const said = info => exitFailure(info, 'Claude Code');
  assert.equal(said({exitCode: -1, error: Object.assign(Error('spawn ENOENT'), {code: 'ENOENT'})}).message, 'Claude Code couldn\'t start: its program is missing. Install it again, then check again in Settings › Models.');
  assert.deepEqual(failureOf(said({exitCode: 127})), {class: 'not_installed', retryable: false});
  assert.match(said({exitCode: 126}).message, /^Claude Code couldn't start: macOS wouldn't run its program/);
  assert.equal(said({exitCode: 1, stderr: "Error: EPERM: operation not permitted, scandir '/Users/x/Documents/app'"}).message,
    'macOS didn\'t let Claude Code open a file or folder. Allow Aux in System Settings › Privacy & Security › Files and Folders, or under Full Disk Access, then try again.');
  assert.match(said({exitCode: 1, stderr: 'Sandbox: node(42) deny(1) file-read-data /Users/x/Library/Caches/Aux'}).message, /^Claude Code stopped: Aux's sandbox blocked it/);
  assert.equal(said({exitCode: 137}).message, 'Claude Code was stopped by SIGKILL, often because the Mac was low on memory. Try again.');
  assert.equal(said({exitCode: 128, signal: 'SIGSEGV'}).message, 'Claude Code was stopped by SIGSEGV. Try again.');
  assert.deepEqual(failureOf(said({exitCode: 1, stderr: 'EPERM'})), {class: 'transport', retryable: true});
  // An expired sign-in, a clean end and a plain bad exit keep their own words (the sign-in path, the parser's end).
  assert.equal(said({exitCode: 1, stderr: 'Not logged in · Please run /login'}), undefined);
  assert.equal(said({exitCode: 0}), undefined);
  assert.equal(said({exitCode: 2, stderr: 'boom'}), undefined);
});
