import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {withSteering} from '../src/engine/passive-wait.ts';
import {createReplSession} from '../src/repl/session.ts';

test('a real browser REPL sleep wakes for steering without running the next line', {timeout: 10_000}, async t => {
  const session = await createReplSession({timeoutMs: 30_000});
  t.after(() => session.dispose());
  await session.run('console.log("ready")');
  const controller = new AbortController();
  const pending = withSteering({name: 'repl'}, {}, undefined, controller.signal,
    signal => session.run('await sleep(20000); globalThis.dispatched = true;', {signal}));
  await delay(60);
  controller.abort();
  assert.equal((await pending).details.interruptedBySteer, true);
  const next = await session.run('console.log(globalThis.dispatched === true)');
  assert.equal(next.details.output, 'false');
});

test('mixed action batches, terminal input and a different chat keep their own lifecycle', async () => {
  const controller = new AbortController();
  const parent = new AbortController();
  const other = new AbortController();
  const gate = Promise.withResolvers();
  const execute = async signal => {
    await gate.promise;
    assert.equal(signal.aborted, false);
    return 'ok';
  };
  const pending = [
    withSteering({name: 'browser_act'}, {actions: [{type: 'wait'}, {type: 'click'}]}, parent.signal, controller.signal, execute),
    withSteering({name: 'bash_interact'}, {input: 'confirm'}, parent.signal, controller.signal, execute),
    withSteering({name: 'subagent_wait'}, {}, parent.signal, other.signal, execute),
  ];
  controller.abort();
  gate.resolve();
  assert.deepEqual(await Promise.all(pending), ['ok', 'ok', 'ok']);
});
