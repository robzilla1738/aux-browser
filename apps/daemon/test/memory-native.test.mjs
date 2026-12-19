import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHelperProcess} from '../src/memory/helper-process.ts';
import {nativeMemoryHost} from '../src/memory/native-process.ts';

const plain = members => Object.defineProperties({}, Object.fromEntries(Object.entries(members).map(([name, value]) => [name, {value, writable: false, configurable: false, enumerable: true}])));

/** A native host whose helper answers each request after `delayMs`; it records what it was asked and told. */
function host({delayMs = 0, failWith} = {}) {
  const log = [];
  const createAccountMemoryProcess = function (accountId, onEvent) {
    log.push(['create', accountId, this === binding]);
    let buffered = '';
    queueMicrotask(() => failWith ? onEvent('error', failWith) : onEvent('spawn', 4242));
    return {
      write(bytes) {
        buffered += Buffer.from(bytes).toString('utf8');
        for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
          const request = JSON.parse(buffered.slice(0, end));
          buffered = buffered.slice(end + 1);
          log.push(['request', request.method]);
          setTimeout(() => onEvent('stdout', Buffer.from(`${JSON.stringify({id: request.id, result: {method: request.method}})}\n`)), delayMs);
        }
        return Promise.resolve();
      },
      endInput: () => log.push(['endInput']),
      kill: signal => log.push(['kill', signal]),
      close() {
        log.push(['close']);
        setTimeout(() => { onEvent('stdoutEnd'); onEvent('stderrEnd'); onEvent('close', {code: 0, signal: null}); }, 5);
      },
    };
  };
  const binding = plain({supervisedTasksEnabled: false, createAccountMemoryProcess});
  return {binding, log};
}

test('the packaged path only in ordinary native mode on macOS; its refusals before the call', () => {
  const {binding} = host();
  assert.ok(nativeMemoryHost(binding, 'darwin'));
  assert.equal(nativeMemoryHost(undefined, 'darwin'), undefined, 'no binding: the helper from its files');
  assert.equal(nativeMemoryHost(binding, 'linux'), undefined);
  assert.equal(nativeMemoryHost(plain({supervisedTasksEnabled: true}), 'darwin'), undefined, 'supervised tasks on: 1.4');
  assert.equal(nativeMemoryHost({supervisedTasksEnabled: false}, 'darwin'), undefined, 'a writable flag is not the host\'s');
  const missing = nativeMemoryHost(plain({supervisedTasksEnabled: false}), 'darwin');
  assert.throws(() => missing.start(0, {onStdout() {}, onStderr() {}}), /^Error: Native memory capability unavailable$/);
  assert.throws(() => nativeMemoryHost(binding, 'darwin').start(-1, {onStdout() {}, onStderr() {}}), /^Error: Native registered memory account unavailable$/);
  const throwing = plain({supervisedTasksEnabled: false, createAccountMemoryProcess() { throw new Error('unknown account'); }});
  assert.throws(() => nativeMemoryHost(throwing, 'darwin').start(3, {onStdout() {}, onStderr() {}}), /unknown account/, 'the native refusal reaches the caller as it is');
});

test('requests go through the host; close lets answers due arrive, then ends through the host, with no shutdown request or SIGKILL', async () => {
  const {binding, log} = host({delayMs: 60}), stages = [];
  const memoryHost = nativeMemoryHost(binding, 'darwin');
  const helper = createHelperProcess({start: io => memoryHost.start(7, io), closeStage: line => stages.push(line)});
  assert.deepEqual(await helper.request('status', {directory: '/m'}), {method: 'status'});
  assert.deepEqual(log[0], ['create', 7, true], 'called with the account id and the binding as `this`');
  const due = helper.request('sync', {directory: '/m'});
  await helper.close();
  assert.deepEqual(await due, {method: 'sync'}, 'the answer in flight arrived before the host closed');
  assert.deepEqual(log.slice(1).map(([what, detail]) => detail ? `${what} ${detail}` : what), ['request status', 'request sync', 'close']);
  assert.deepEqual(stages, ['memory.native-close.start', 'memory.native-close.settled']);
  assert.equal(helper.running, false);
});

test('a helper the host could not start fails what was asked of it, and the next request starts again', async () => {
  const {binding} = host({failWith: 'helper pin mismatch'});
  const helper = createHelperProcess({start: io => nativeMemoryHost(binding, 'darwin').start(1, io)});
  await assert.rejects(helper.request('status', {directory: '/m'}), /helper pin mismatch/);
  assert.equal(helper.running, false);
});

test('the activation file and the old index\'s removal go through the boundary, ownership first', async () => {
  const {mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const {createMemoryManager} = await import('../src/memory/manager.ts'), {directLauncher} = await import('../src/tools/shell.ts');
  const run = async owned => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-memory-activation-')), calls = [];
    mkdirSync(path.join(dir, '.moss-cache'), {recursive: true});
    const boundary = {sync: work => (calls.push('sync'), work()), watcher: open => open(), assertOwner: () => { calls.push('owner'); if (!owned) throw new Error('AUX_BROKER_OWNER_CHANGED'); }};
    const manager = createMemoryManager({launcher: directLauncher, helper: nativeMemoryHost(host().binding, 'darwin'), memoryDir: () => dir, boundary});
    try {
      await manager.forAccount(0).flushIfIndexed();
      await manager.forAccount(0).startRebuild();
      for (let tries = 0; manager.forAccount(0).indexing; tries++) await new Promise(resolve => setTimeout(resolve, 5));
      return {calls, activated: existsSync(path.join(dir, '.local-memory-activation')) && readFileSync(path.join(dir, '.local-memory-activation'), 'utf8'), oldIndex: existsSync(path.join(dir, '.moss-cache'))};
    } finally {
      await manager.close();
      rmSync(dir, {recursive: true, force: true});
    }
  };
  const owned = await run(true);
  assert.equal(owned.activated, 'ready');
  assert.equal(owned.oldIndex, false, 'the old index is removed');
  assert.equal(owned.calls.filter(call => call === 'sync').length, 1, 'activation writes once through the boundary');
  assert.ok(owned.calls.some((call, at) => call === 'sync' && owned.calls[at - 1] === 'owner'), 'ownership asserted immediately before the activation write');
  const refused = await run(false);
  assert.equal(refused.activated, false, 'not written without ownership');
  assert.equal(refused.oldIndex, true, 'nor the old index removed');
});

test('async rejecting native handle.close() never triggers unhandledRejection; retired helper cannot respawn', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let starts = 0;
    const binding = plain({
      supervisedTasksEnabled: false,
      createAccountMemoryProcess(_accountId, onEvent) {
        starts++;
        queueMicrotask(() => onEvent('spawn', 4242));
        return {
          write(bytes) {
            const request = JSON.parse(Buffer.from(bytes).toString('utf8').trim());
            // Split a multi-byte UTF-8 emoji across two stdout chunks to verify StringDecoder.
            const payload = Buffer.from(`${JSON.stringify({id: request.id, result: {label: 'hello 🚀 world'}})}\n`, 'utf8');
            const emojiAt = payload.indexOf(0xf0);
            setTimeout(() => {
              onEvent('stdout', payload.subarray(0, emojiAt + 2));
              onEvent('stdout', payload.subarray(emojiAt + 2));
            }, 5);
            return Promise.resolve();
          },
          endInput() {},
          kill() {},
          close() {
            setTimeout(() => { onEvent('stdoutEnd'); onEvent('stderrEnd'); onEvent('close', {code: 0, signal: null}); }, 5);
            return Promise.reject(new Error('native close failed asynchronously'));
          },
        };
      },
    });
    const memoryHost = nativeMemoryHost(binding, 'darwin');
    const helper = createHelperProcess({start: io => memoryHost.start(9, io)});
    assert.deepEqual(await helper.request('status', {directory: '/m'}), {label: 'hello 🚀 world'});
    await helper.close();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, [], 'async handle.close() rejection must be swallowed cleanly');
    await assert.rejects(helper.request('status', {directory: '/m'}), /Memory account closed/);
    assert.equal(starts, 1, 'retired helper must not respawn after close()');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('stdin write error fails the in-flight helper request immediately without waiting for timeout', async () => {
  const {EventEmitter} = await import('node:events');
  const stdin = new EventEmitter();
  stdin.write = () => {
    queueMicrotask(() => stdin.emit('error', new Error('broken helper pipe')));
    return true;
  };
  stdin.end = () => {};
  const helper = createHelperProcess({
    timeoutsMs: {default: 30_000},
    start: () => ({stdin, done: new Promise(() => {}), kill() {}}),
  });
  const started = Date.now();
  await assert.rejects(helper.request('status', {directory: '/m'}), /broken helper pipe/);
  assert.ok(Date.now() - started < 2_000, 'must fail immediately rather than waiting for 30 s timeout');
});

test('a request arriving while idle stop is draining closing.done succeeds on the replacement helper', async () => {
  let starts = 0, finishFirstClose;
  const firstClosing = new Promise(resolve => { finishFirstClose = resolve; });
  const helper = createHelperProcess({
    idleMs: 15,
    start: io => {
      const which = ++starts;
      let finishDone;
      const done = new Promise(resolve => { finishDone = resolve; });
      return {
        done,
        kill() { finishDone({exitCode: 0, signal: null}); },
        close() {
          if (which === 1) {
            finishFirstClose(() => finishDone({exitCode: 0, signal: null}));
          } else {
            finishDone({exitCode: 0, signal: null});
          }
        },
        stdin: {
          write(line) {
            const req = JSON.parse(line);
            queueMicrotask(() => io.onStdout(Buffer.from(`${JSON.stringify({id: req.id, result: {which}})}\n`)));
            return true;
          },
          end() {},
          on() {},
        },
      };
    },
  });
  try {
    assert.deepEqual(await helper.request('status', {directory: '/m'}), {which: 1});
    const releaseFirstClose = await firstClosing;
    // Arrive while idle stopHelper(false) is awaiting closing.done on helper #1.
    const second = helper.request('status', {directory: '/m'});
    releaseFirstClose();
    assert.deepEqual(await second, {which: 2}, 'idle stop must not fail newly arrived request with Memory account closed');
  } finally {
    await helper.close();
  }
});
