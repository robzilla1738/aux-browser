import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {API, createAuxProviderCli} from '../src/provider-cli/aux-daemon.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-steering-requeue-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));

const model = {
  id: 'claude-sonnet-5',
  name: 'Claude Sonnet 5',
  api: API,
  provider: 'claude-code',
  baseUrl: '',
  reasoning: true,
  input: ['text'],
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
  contextWindow: 200000,
  maxTokens: 32000,
};

function makeCli(run) {
  const cli = createAuxProviderCli({
    detect: async () => ({
      directories: [],
      providers: [{id: 'claude', state: 'ready', path: '/bin/claude', models: ['claude-sonnet-5']}],
    }),
    run,
    log: {warn() {}},
  });
  cli.start({runRoot: scratch});
  return cli;
}

const textOf = msg => (Array.isArray(msg.content) ? msg.content.map(p => p.text ?? '').join('') : String(msg.content ?? ''));

test('D3: rejected multi-message CLI steer preserves FIFO order ahead of newer arrivals with a single persist', async () => {
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const persisted = [];

  const {store, state} = memoryChatStore();
  const origSetQueues = store.setQueues;
  store.setQueues = queues => {
    persisted.push(queues.steeringMessages.map(textOf));
    origSetQueues(queues);
  };

  let onSteerTriggered, offers = 0;
  const cli = makeCli(async function* (request) {
    Object.assign(request.control, {
      native: () => true,
      steer: async () => {
        // Simulate a newer steer arriving while native steer is in flight and then rejected.
        offers++;
        onSteerTriggered?.();
        return false;
      },
    });
    ready.resolve();
    await finish.promise;
    yield {type: 'text', delta: 'done'};
    yield {type: 'done', reason: 'end'};
  });

  try {
    const session = new ChatSession({
      model,
      systemPrompt: () => 'sys',
      tools: [],
      store,
      disableCacheWarmer: true,
      cli: {sessionId: 'chat-d3-reject', folders: () => [], cwd: () => scratch},
      streamFn: (m, ctx, opts) => cli.stream(m, ctx, opts, createAssistantMessageEventStream),
    });

    const runPromise = session.prompt({role: 'user', content: [{type: 'text', text: 'start'}], timestamp: 1});
    await ready.promise;

    // Queue two steering messages together before native steer rejects; a third arrives while steer() is awaited.
    const m1 = {role: 'user', content: [{type: 'text', text: 'first'}], timestamp: 10};
    const m2 = {role: 'user', content: [{type: 'text', text: 'second'}], timestamp: 11};
    const m3 = {role: 'user', content: [{type: 'text', text: 'third'}], timestamp: 12};

    let addedThird = false;
    onSteerTriggered = () => {
      if (addedThird) return;
      addedThird = true;
      // Enqueue m3 while [m1, m2] are in flight in steer()
      void session.steer(m3);
    };

    await session.steer([m1, m2]);
    // Wait for async steering watcher + rejection requeue to settle.
    await new Promise(resolve => setTimeout(resolve, 40));

    // Order must be [first, second, third] — NOT reversed [second, first, third]!
    assert.equal(offers, 1, 'a declined batch stays in its original position without a second native offer');
    const texts = session.steeringMessages.map(textOf);
    assert.deepEqual(texts, ['first', 'second', 'third']);
    assert.deepEqual(state.queues.steeringMessages.map(textOf), ['first', 'second', 'third']);
    // Atomic batch requeue must never write an intermediate reversed/partial state like ['second', ...]
    assert.ok(!persisted.some(snapshot => snapshot[0] === 'second'), `unexpected intermediate persist: ${JSON.stringify(persisted)}`);

    finish.resolve();
    await runPromise;
    await session.dispose();
  } finally {
    await cli.stop();
  }
});

test('D3: pre-acceptance throw in render() or control.steer() requeues messages in order', async () => {
  for (const failStage of ['render', 'steer']) {
    const ready = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const requeuedBatches = [];
    const queue = [
      {role: 'user', content: [{type: 'text', text: 'alpha'}], timestamp: 1},
      {role: 'user', content: [{type: 'text', text: 'beta'}], timestamp: 2},
    ];
    let notify;

    const cli = makeCli(async function* (request) {
      Object.assign(request.control, {
        native: () => true,
        steer: async () => {
          if (failStage === 'steer') throw new Error('transport broke');
          return true;
        },
      });
      ready.resolve();
      await finish.promise;
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    });

    try {
      const scope = {
        tools: () => [],
        emit: () => {},
        steering: {
          watch: fn => { notify = fn; return () => { notify = undefined; }; },
          take: async () => queue.splice(0),
          render: async msgs => {
            if (failStage === 'render') throw new Error('attachment read failed');
            return msgs;
          },
          requeueBatch: msgs => {
            requeuedBatches.push(msgs.map(textOf));
            queue.unshift(...msgs);
          },
          requeue: () => assert.fail('should use atomic requeueBatch when available'),
        },
      };

      const stream = cli.stream(model, {messages: [{role: 'user', content: 'go'}]}, {sessionId: `d3-${failStage}`, auxProviderCli: scope}, createAssistantMessageEventStream);
      await ready.promise;
      notify();
      await new Promise(resolve => setTimeout(resolve, 30));
      finish.resolve();
      await stream.result();

      assert.deepEqual(requeuedBatches, [['alpha', 'beta']], `${failStage} throw must requeue atomically in original order`);
      assert.deepEqual(queue.map(textOf), ['alpha', 'beta']);
    } finally {
      await cli.stop();
    }
  }
});

test('D3: post-acceptance emit error never requeues accepted steering messages', async () => {
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const requeued = [];
  const queue = [{role: 'user', content: [{type: 'text', text: 'keep going'}], timestamp: 1}];
  let notify;

  const cli = makeCli(async function* (request) {
    Object.assign(request.control, {
      native: () => true,
      steer: async () => true,
    });
    ready.resolve();
    await finish.promise;
    yield {type: 'text', delta: 'ok'};
    yield {type: 'done', reason: 'end'};
  });

  try {
    const scope = {
      tools: () => [],
      emit: () => { throw new Error('emit boom'); },
      steering: {
        watch: fn => { notify = fn; return () => { notify = undefined; }; },
        take: async () => queue.splice(0),
        requeueBatch: msgs => requeued.push(...msgs),
        requeue: msg => requeued.push(msg),
      },
    };

    const stream = cli.stream(model, {messages: [{role: 'user', content: 'go'}]}, {sessionId: 'd3-post-accept', auxProviderCli: scope}, createAssistantMessageEventStream);
    await ready.promise;
    notify();
    await new Promise(resolve => setTimeout(resolve, 30));
    finish.resolve();
    await stream.result();

    assert.equal(requeued.length, 0, 'accepted steer must not be requeued if post-acceptance emit fails');
    assert.equal(queue.length, 0);
  } finally {
    await cli.stop();
  }
});

test('a steer during CLI startup reaches the first live turn once and remains durable through the native offer', {timeout: 10000}, async () => {
  const preparing = Promise.withResolvers(), start = Promise.withResolvers(), offer = Promise.withResolvers();
  const accepted = Promise.withResolvers(), finish = Promise.withResolvers(), offered = [];
  const {store, state} = memoryChatStore();
  const cli = makeCli(async function* (request) {
    let running = false;
    Object.assign(request.control, {
      native: () => true,
      readyToSteer: () => running,
      steer: async ({prompt}) => {
        offered.push(prompt);
        offer.resolve();
        return accepted.promise;
      },
    });
    await start.promise;
    running = true;
    request.control.onSteerReady?.();
    await finish.promise;
    yield {type: 'text', delta: 'done'};
    yield {type: 'done', reason: 'end'};
  });
  const delivered = Promise.withResolvers();
  const session = new ChatSession({
    model, systemPrompt: () => 'sys', tools: [], store, disableCacheWarmer: true,
    cli: {sessionId: 'early-steer', folders: () => [], cwd: () => scratch},
    streamFn: async (m, ctx, opts) => {
      preparing.resolve();
      await boot.promise;
      return cli.stream(m, ctx, opts, createAssistantMessageEventStream);
    },
  });
  const boot = Promise.withResolvers();
  session.subscribe(event => {
    if (event.type === 'message_end' && event.message.role === 'user' && event.message.timestamp === 2) delivered.resolve();
  });
  const run = session.prompt({role: 'user', content: 'start', timestamp: 1});
  try {
    await preparing.promise;
    await session.steer({role: 'user', content: 'while connecting', timestamp: 2});
    boot.resolve();
    await new Promise(resolve => setImmediate(resolve));
    start.resolve();
    await offer.promise;
    assert.equal(offered.length, 1);
    assert.match(offered[0], /while connecting/);
    assert.deepEqual(state.queues.steeringMessages.map(textOf), ['while connecting']);
    accepted.resolve(true);
    await delivered.promise;
    assert.deepEqual(state.queues.steeringMessages, []);
    finish.resolve();
    await run;
    assert.deepEqual(state.rows.filter(row => row.role === 'user').map(textOf), ['start', 'while connecting']);
    assert.equal(offered.length, 1);
  } finally {
    boot.resolve();
    start.resolve();
    accepted.resolve(false);
    finish.resolve();
    await session.dispose();
    await cli.stop();
  }
});

for (const stop of [false, true]) for (const accept of [false, true]) {
  test(`CLI steer answered ${accept ? 'yes' : 'no'} after ${stop ? 'Stop' : 'turn end'} is delivered once`, {timeout: 10000}, async () => {
    const ready = Promise.withResolvers(), offered = Promise.withResolvers(), finish = Promise.withResolvers();
    const receipt = Promise.withResolvers(), ended = Promise.withResolvers(), prompts = [], offers = [];
    const {store, state} = memoryChatStore();
    const cli = makeCli(async function* (request) {
      prompts.push(request.prompt);
      if (prompts.length === 1) {
        Object.assign(request.control, {
          native: () => true,
          steer: async ({prompt}) => { offers.push(prompt); offered.resolve(); return receipt.promise; },
        });
        ready.resolve();
        await finish.promise;
        try {
          yield {type: 'text', delta: 'first'};
          yield {type: 'done', reason: stop ? 'cancelled' : 'end'};
        } finally { ended.resolve(); }
      } else {
        yield {type: 'text', delta: 'second'};
        yield {type: 'done', reason: 'end'};
      }
    });
    const session = new ChatSession({
      model, systemPrompt: () => 'sys', tools: [], store, disableCacheWarmer: true,
      cli: {sessionId: 'late-steer', folders: () => [], cwd: () => scratch},
      streamFn: (m, ctx, opts) => cli.stream(m, ctx, opts, createAssistantMessageEventStream),
    });
    const run = session.prompt({role: 'user', content: 'start', timestamp: 1});
    try {
      await ready.promise;
      await session.steer({role: 'user', content: 'next', timestamp: 2});
      await offered.promise;
      if (stop) session.interrupt();
      finish.resolve();
      await ended.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(prompts.length, 1);
      assert.deepEqual(state.queues.steeringMessages.map(textOf), ['next']);
      receipt.resolve(accept);
      await run;
      if (stop) {
        assert.equal(session.status, 'interrupted');
        assert.deepEqual(state.queues.steeringMessages.map(textOf), accept ? [] : ['next']);
        if (!accept) await session.continue();
      }
      assert.deepEqual(offers, ['next']);
      assert.equal(prompts.length, accept ? 1 : 2);
      assert.deepEqual(state.rows.filter(row => row.role === 'user').map(textOf), ['start', 'next']);
      assert.deepEqual(state.queues.steeringMessages, []);
    } finally {
      receipt.resolve(false);
      finish.resolve();
      await session.dispose();
      await cli.stop();
    }
  });
}

test('an approval reply retained during a late native receipt is neither lost nor offered twice', {timeout: 10000}, async () => {
  const receipt = Promise.withResolvers(), ended = Promise.withResolvers(), queued = [], attempts = [], accepted = [];
  const scope = {
    tools: () => [], access: () => 'guard',
    beforeToolCall: async () => ({block: true, decision: 'reply', message: 'Check the other page.'}),
    steering: {
      watch: () => () => {},
      enqueue: message => queued.push(message),
      pending: () => [...queued],
      accepted: messages => { accepted.push(...messages); queued.splice(0, messages.length); },
    },
  };
  const cli = makeCli(async function* (request) {
    Object.assign(request.control, {
      native: () => true,
      steer: ({prompt}) => { attempts.push(prompt); return receipt.promise; },
    });
    await request.approve({kind: 'command', command: 'npm test'});
    try { yield {type: 'done', reason: 'end'}; }
    finally { ended.resolve(); }
  });
  try {
    const stream = cli.stream(model, {messages: [{role: 'user', content: 'go'}]}, {sessionId: 'late-reply', auxProviderCli: scope}, createAssistantMessageEventStream);
    await ended.promise;
    assert.deepEqual(queued.map(textOf), ['Check the other page.']);
    receipt.resolve(true);
    await stream.result();
    assert.deepEqual(attempts, ['Check the other page.']);
    assert.deepEqual(accepted.map(textOf), attempts);
    assert.deepEqual(queued, []);
  } finally {
    receipt.resolve(false);
    await cli.stop();
  }
});

for (const action of ['steer', 'steerQueued', 'interruptSteer']) {
  test(`${action}: a steering write that outlives its turn starts once on success and respects Stop`, {timeout: 15000}, async () => {
    for (const ending of ['finish', 'stop', 'abort', 'replaced']) {
      const {store, state} = memoryChatStore(), append = store.appendMessage;
      const writing = Promise.withResolvers(), written = Promise.withResolvers();
      store.appendMessage = async row => {
        if (row.role === 'steering') {
          writing.resolve();
          await written.promise;
        }
        return append(row);
      };
      const ready = Promise.withResolvers(), finish = Promise.withResolvers(), newer = Promise.withResolvers(), resume = Promise.withResolvers();
      const starts = [], requests = [];
      const cli = makeCli(async function* (request) {
        requests.push(request);
        if (requests.length === 1) {
          ready.resolve();
          await finish.promise;
        } else if (requests.length === 2 && ending === 'replaced') {
          newer.resolve();
          await resume.promise;
        }
        yield {type: 'text', delta: 'reply'};
        yield {type: 'done', reason: request.signal.aborted ? 'cancelled' : 'end'};
      });
      const session = new ChatSession({
        model, systemPrompt: () => 'sys', tools: [], store, disableCacheWarmer: true, onRunBegun: run => starts.push(run),
        cli: {sessionId: `late-${action}-${ending}`, folders: () => [], cwd: () => scratch},
        streamFn: (m, ctx, opts) => cli.stream(m, ctx, opts, createAssistantMessageEventStream),
      });
      try {
        const first = session.prompt({role: 'user', content: 'start', timestamp: 1});
        await ready.promise;
        const message = {role: 'user', content: 'later', timestamp: 2};
        if (action === 'steerQueued') session.followUp(message);
        const sending = session[action](action === 'steerQueued' ? 2 : message);
        await writing.promise;
        if (ending === 'stop') session.interrupt();
        const abort = ending === 'abort' && session.abort();
        finish.resolve();
        await first;
        await abort;
        const second = ending === 'replaced' && session.prompt({role: 'user', content: 'replacement', timestamp: 3});
        if (second) await newer.promise;
        written.resolve();
        await sending;
        if (second) {
          assert.equal(requests[1].signal.aborted, false, 'the late interrupt must not cancel another run');
          resume.resolve();
          await second;
        }
        if (ending === 'stop' || ending === 'abort') {
          assert.equal(session.status, ending === 'stop' ? 'interrupted' : 'aborted');
          assert.deepEqual(state.queues.steeringMessages.map(textOf), ['later']);
          assert.equal(requests.length, 1);
          await session.continue();
        }
        await Promise.all(starts);
        assert.equal(starts.length, ending === 'finish' ? 1 : 0, ending);
        assert.equal(requests.length, second ? 3 : 2, ending);
        assert.equal(state.rows.filter(row => row.role === 'steering').length, 1);
        assert.equal(state.rows.filter(row => row.role === 'user' && textOf(row) === 'later').length, 1);
        assert.deepEqual(state.queues, {steeringMessages: [], queuedMessages: []});
      } finally {
        finish.resolve();
        written.resolve();
        resume.resolve();
        await session.dispose();
        await cli.stop();
      }
    }
  });
}
