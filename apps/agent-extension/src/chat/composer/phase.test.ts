import assert from 'node:assert/strict';
import {test} from 'node:test';
import {answered, begun, IDLE, isStopping, nextPhase, released, STOP_RELEASE_MS, type Phase, type PhaseEvent} from './phase.ts';

const EVENTS: PhaseEvent[] = ['send', 'stop', 'sent', 'stopped', 'failed', 'ended', 'timeout'];
// The spec's table. `same`: the event is ignored; `fault`: the caller is wrong to send it.
const TABLE: Record<Exclude<Phase, 'disposed'>, (Phase | 'fault')[]> = {
  idle: ['sending', 'stopping', 'fault', 'fault', 'fault', 'idle', 'fault'],
  sending: ['sending', 'stopping', 'idle', 'fault', 'idle', 'sending', 'fault'],
  stopping: ['sending', 'stopping', 'fault', 'ending', 'idle', 'stopping', 'idle'],
  ending: ['sending', 'ending', 'fault', 'fault', 'fault', 'idle', 'idle'],
};

test('every cell of the table', () => {
  for (const [phase, row] of Object.entries(TABLE) as [Phase, (Phase | 'fault')[]][])
    EVENTS.forEach((event, column) => {
      const expected = row[column]!;
      if (expected === 'fault') assert.throws(() => nextPhase(phase, event), new RegExp(`cannot take "${event}" while ${phase}`), `${phase} + ${event}`);
      else assert.equal(nextPhase(phase, event), expected, `${phase} + ${event}`);
    });
});

test('disposed is the end: nothing moves it and nothing is a fault', () => {
  assert.deepEqual(EVENTS.map(event => nextPhase('disposed', event)), EVENTS.map(() => 'disposed'));
});

test('an answer for the latest attempt moves the phase; a failure refetches the chat', () => {
  const sending = begun(IDLE, 'send');
  assert.deepEqual([sending, answered(sending, 1, 'sent'), answered(sending, 1, 'failed')], [{phase: 'sending', attempt: 1}, {sender: {phase: 'idle', attempt: 1}, refetches: false}, {sender: {phase: 'idle', attempt: 1}, refetches: true}]);
});

test('an answer a later command superseded changes nothing but refetches the chat', () => {
  const stopping = begun(begun(IDLE, 'send'), 'stop');
  assert.deepEqual(answered(stopping, 1, 'sent'), {sender: stopping, refetches: true});
  assert.deepEqual(answered(stopping, 2, 'stopped'), {sender: {phase: 'ending', attempt: 2}, refetches: false});
});

test('a stop is busy until the run really ends, pressing again does nothing, and it frees itself after 15 seconds', () => {
  const stopping = begun(IDLE, 'stop');
  const ending = answered(stopping, 1, 'stopped').sender;
  assert.deepEqual([isStopping(stopping), isStopping(ending), begun(stopping, 'stop').phase, begun(ending, 'stop').phase], [true, true, 'stopping', 'ending']);
  assert.deepEqual([released(ending, 'ended').phase, released(stopping, 'timeout').phase, released(ending, 'timeout').phase, STOP_RELEASE_MS], ['idle', 'idle', 'idle', 15_000]);
  assert.equal(begun(ending, 'send').phase, 'sending');
  // The stop given up on: its answer arriving after the release is a superseded one and changes nothing.
  const freed = released(stopping, 'timeout');
  assert.deepEqual(answered(freed, stopping.attempt, 'stopped'), {sender: freed, refetches: true});
});
