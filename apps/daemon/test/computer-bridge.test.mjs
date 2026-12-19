import assert from 'node:assert/strict';
import {test} from 'node:test';

const {computerUseFactory, createComputerUseBridge, COMPUTER_USE_TEXT, OUTPUT_LIMIT_BYTES} = await import(new URL('../src/computer/bridge.ts', import.meta.url).href);

const frozen = (target, name, value) => Object.defineProperty(target, name, {value, writable: false, configurable: false, enumerable: true});
/** A binding with the strict `false` and a recording `createAccountComputerUseProcess`. */
function fakeBinding() {
  const calls = [], handles = [];
  const binding = {};
  frozen(binding, 'supervisedTasksEnabled', false);
  frozen(binding, 'createAccountComputerUseProcess', function (accountId, expected, callback, role) {
    const handle = {writes: [], ended: false, signals: [], closed: false, callback,
      write(bytes) { this.writes.push(Buffer.from(bytes).toString()); }, endInput() { this.ended = true; }, kill(signal) { this.signals.push(signal); }, close() { this.closed = true; callback('close', {code: 0, signal: null}); }};
    calls.push({accountId, expected: expected.toString(), role, args: arguments.length});
    handles.push(handle);
    return handle;
  });
  return {binding, calls, handles};
}
const registry = {
  getAccount: id => id === 0 ? {id: 0, createdAt: 100} : id === 1 ? {id: 1, createdAt: 200} : undefined,
  getAll: () => ({profileAccountBindings: {Default: {accountId: 0, profileId: 'Default', profileIndex: 0, profilePath: '/x/Default'}, 'Profile 1': {accountId: 1, profileId: 'Profile 1'}, 'Profile 2': {accountId: 1, profileId: 'Profile 2'}}}),
};
const bridgeOn = (fake, extra = {}) => createComputerUseBridge({factory: () => computerUseFactory(fake.binding, 'darwin'), accounts: registry, isInstallationAccount: id => id === 0,
  selectedIdentity: (accountId, profileId) => ({accountId, profileId}), externalOwner: () => ({suspended: false, epoch: 3}),
  guard: () => ({assert() {}, dispose() {}}), ...extra});

test('the factory: macOS, ordinary native mode, and a strict createAccountComputerUseProcess', () => {
  const fake = fakeBinding();
  assert.ok(computerUseFactory(fake.binding, 'darwin'));
  assert.equal(computerUseFactory(fake.binding, 'linux'), null);
  assert.equal(computerUseFactory(undefined, 'darwin'), null);
  const loose = {};
  frozen(loose, 'supervisedTasksEnabled', false);
  loose.createAccountComputerUseProcess = () => {};
  assert.equal(computerUseFactory(loose, 'darwin'), null, 'a writable member is refused');
});

test('the owner\'s identity: the account, exactly one profile binding, and the bytes', () => {
  const bridge = bridgeOn(fakeBinding());
  const mine = bridge.identity({id: 0, createdAt: 100});
  assert.deepEqual([mine.profileId, mine.expected.toString(), mine.identity], ['Default', '{"accountId":0,"profileId":"Default"}', JSON.stringify(['{"accountId":0,"profileId":"Default"}', 3])]);
  assert.equal(bridge.identity({id: 1, createdAt: 200, profileId: 'Profile 2'}).profileId, 'Profile 2');
  assert.throws(() => bridge.identity({id: 1, createdAt: 200}), {message: COMPUTER_USE_TEXT.oneBinding}, 'two bindings and none named');
  assert.throws(() => bridge.identity({id: 0, createdAt: 999}), {message: COMPUTER_USE_TEXT.accountChanged});
  assert.throws(() => bridgeOn(fakeBinding(), {externalOwner: () => ({suspended: true, epoch: 3})}).identity({id: 0, createdAt: 100}), {message: COMPUTER_USE_TEXT.accountChanged});
});

test('a process: the role argument, the events, stdin, the cap, the owner check and closing', async () => {
  const fake = fakeBinding(), bridge = bridgeOn(fake), owner = bridge.identity({id: 0, createdAt: 100});
  assert.throws(() => bridge.process(owner, 'driver'), {message: COMPUTER_USE_TEXT.unknownRole});
  assert.throws(() => bridge.process({...owner, identity: 'stale'}), {message: COMPUTER_USE_TEXT.unavailable});
  const observer = bridge.process(owner), actor = bridge.process(owner, 'actuator');
  assert.deepEqual(fake.calls.map(call => [call.role, call.args, call.expected]), [[undefined, 3, owner.expected.toString()], ['actuator', 4, owner.expected.toString()]]);
  // The native events.
  const handle = fake.handles[1], said = [];
  actor.stdout.on('data', chunk => said.push(String(chunk)));
  handle.callback('spawn', 4242);
  handle.callback('stdout', Buffer.from('{"ok":true}\n'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([actor.pid, said], [4242, ['{"ok":true}\n']]);
  await new Promise((resolve, reject) => actor.stdin.write('{"id":1}\n', error => error ? reject(error) : resolve()));
  assert.deepEqual(handle.writes, ['{"id":1}\n']);
  assert.throws(() => actor.auxAssertOwner({id: 1, createdAt: 200}), {message: COMPUTER_USE_TEXT.otherOwner});
  actor.auxAssertOwner({id: 0, createdAt: 100, profileId: 'Default'});
  // Over 8 MiB buffered: SIGTERM and the error.
  const errors = [];
  observer.on('error', error => errors.push(error.message));
  fake.handles[0].callback('stderr', Buffer.alloc(OUTPUT_LIMIT_BYTES + 1));
  assert.deepEqual([fake.handles[0].signals, errors], [['SIGTERM'], [COMPUTER_USE_TEXT.overflow]]);
  // Closing: every live child's native close, and none after.
  const exits = [];
  actor.on('exit', (code, signal) => exits.push([code, signal]));
  await bridge.closeAll();
  assert.deepEqual([fake.handles.map(each => each.closed), exits], [[true, true], [[0, null]]]);
  assert.throws(() => bridge.process(owner), {message: COMPUTER_USE_TEXT.unavailable});
});

test('start-up step 5: nothing at start with the factory; disabled in this build without it; no legacy refresh', async () => {
  const {prepareComputerUseHelperRuntime, SUPERVISED_TASKS_DISABLED} = await import(new URL('../src/startup/computer-use.ts', import.meta.url).href);
  const shuttingDown = () => false;
  await prepareComputerUseHelperRuntime({shuttingDown, binding: fakeBinding().binding, platform: 'darwin'});
  const ordinary = {};
  frozen(ordinary, 'supervisedTasksEnabled', false);
  await assert.rejects(prepareComputerUseHelperRuntime({shuttingDown, binding: ordinary, platform: 'darwin'}), {code: SUPERVISED_TASKS_DISABLED, message: 'Computer Use is disabled in this browser build'});
  await assert.rejects(prepareComputerUseHelperRuntime({shuttingDown: () => true, binding: undefined, platform: 'darwin'}), /shutting down/);
});

test('the installation\'s own account (the registry\'s installationAccountId) takes its Default profile among several Spaces', async () => {
  const {installationAccountId} = await import(new URL('../src/data/accounts.ts', import.meta.url).href);
  const state = {installationAccountId: 0, accounts: [{id: 0, createdAt: 100}], profileBindings: {}, profileAccountBindings: Object.fromEntries(['Default', 'Profile 2', 'Profile 3', 'Profile 4']
    .map((name, index) => [`p${index}`, {accountId: 0, profileId: `p${index}`, profileIndex: index, profilePath: `/x/${name}`}]))};
  const home = {getAccount: id => (id === 0 ? {id: 0, createdAt: 100} : undefined), getAll: () => state};
  const bridge = bridgeOn(fakeBinding(), {accounts: home, isInstallationAccount: id => installationAccountId(state) === id});
  assert.equal(bridge.identity({id: 0, createdAt: 100}).profileId, 'p0');
  assert.equal(installationAccountId({accounts: [{id: 3}], profileBindings: {}, profileAccountBindings: {}}), 3, 'the only account');
  assert.equal(installationAccountId({accounts: [{id: 3}, {id: 4}], profileBindings: {}, profileAccountBindings: {a: {accountId: 4, profileId: 'Default'}}}), 4, 'the one its Default profile claims');
});

test('a write the native input refuses is the process\'s error for whoever listens, never an uncaught exception', async () => {
  for (const listening of [true, false]) {
    const fake = fakeBinding(), bridge = bridgeOn(fake), child = bridge.process(bridge.identity({id: 0, createdAt: 100}));
    fake.handles[0].write = () => { throw new Error('Computer Use input is closed or backpressured'); };
    const heard = [];
    if (listening) child.on('error', error => heard.push(error.message));
    let uncaught;
    const onUncaught = error => { uncaught = error; };
    process.on('uncaughtException', onUncaught);
    try {
      child.stdin.write('{"command":"resume"}\n');
      await new Promise(resolve => setTimeout(resolve, 5));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    assert.equal(uncaught, undefined, listening ? 'heard' : 'unheard');
    assert.deepEqual(heard, listening ? ['Computer Use input is closed or backpressured'] : []);
  }
});

test('a native write that answers with a rejected promise is the stream\'s error, never an unhandled rejection (dev-ui-192)', async () => {
  for (const listening of [true, false]) {
    const fake = fakeBinding(), bridge = bridgeOn(fake), child = bridge.process(bridge.identity({id: 0, createdAt: 100}));
    fake.handles[0].write = () => Promise.reject(new Error('Computer Use process closed before write completion'));
    fake.handles[0].close = () => Promise.reject(new Error('already closed'));
    const heard = [];
    if (listening) child.on('error', error => heard.push(error.message));
    let unhandled;
    const onUnhandled = error => { unhandled = error; };
    process.on('unhandledRejection', onUnhandled);
    try {
      child.stdin.write('{"command":"resume"}\n');
      child.auxClose();
      await new Promise(resolve => setTimeout(resolve, 10));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.equal(unhandled, undefined, listening ? 'heard' : 'unheard');
    assert.deepEqual(heard.sort(), listening ? ['Computer Use process closed before write completion', 'already closed'] : []);
  }
});

test('stdin hands the native input one write at a time, as it takes them (HT-22, dev-ui-192)', async () => {
  const fake = fakeBinding(), bridge = bridgeOn(fake), child = bridge.process(bridge.identity({id: 0, createdAt: 100}));
  const taken = [], held = [];
  fake.handles[0].write = bytes => {
    if (held.length) throw new Error('Computer Use input is closed or backpressured');
    return new Promise(resolve => held.push(() => { taken.push(Buffer.from(bytes).toString()); resolve(); }));
  };
  const errors = [];
  child.on('error', error => errors.push(error.message));
  for (const command of ['policy', 'menu', 'resume']) child.stdin.write(`{"command":"${command}"}\n`);
  for (let at = 0; at < 3; at++) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(held.length, 1, 'one write is with the native at a time');
    held.shift()();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([taken, errors], [['{"command":"policy"}\n', '{"command":"menu"}\n', '{"command":"resume"}\n'], []]);
});
