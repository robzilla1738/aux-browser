import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const {createSandbox} = await (await loadBundle()).loadRepl();

test('each live REPL sandbox allocates its own WebAssembly memory', async t => {
  const memories = new Set();
  const readBuffer = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer').get;
  t.mock.getter(WebAssembly.Memory.prototype, 'buffer', function () {
    memories.add(this);
    return readBuffer.call(this);
  });
  const sandboxes = [];
  try {
    for (let i = 0; i < 2; ++i) sandboxes.push(await createSandbox());
    assert.equal(memories.size, sandboxes.length);
  } finally {
    for (const sandbox of sandboxes) sandbox.dispose();
  }
});

test('host constructors and prototype accessors cannot enter the daemon realm; ordinary guest functions still work', async () => {
  const sandbox = await createSandbox();
  try {
    for (const code of [
      'Buffer.constructor("return typeof process")()',
      'URL.constructor("return typeof process")()',
      'new URL("https://example.test").constructor.constructor("return typeof process")()',
      'Buffer.from.constructor("return typeof process")()',
      'Buffer.__lookupGetter__("__proto__").call(Buffer)',
      'TextEncoder.prototype',
    ]) {
      const step = await sandbox.run(code);
      assert.match(step.error, /Host implementation property/, code);
      assert.equal(step.output, '');
    }
    assert.equal((await sandbox.run('console.log(Object.getPrototypeOf(Buffer).constructor("return typeof process")(), typeof fetch)')).output, 'undefined undefined');
    // The bridge itself is the prelude's own: a step can neither call it nor find it among the globals.
    assert.equal((await sandbox.run('console.log(typeof __aux_get, typeof __aux_wrap, Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith("__aux")).length)')).output, 'undefined undefined 0');
    assert.equal((await sandbox.run('console.log([1, 2].map(x => x * 2).join(","))')).output, '2,4');
  } finally {
    sandbox.dispose();
  }
});

test('shared platform objects and functions are read-only; instance properties remain usable', async () => {
  const first = await createSandbox(), second = await createSandbox();
  try {
    for (const code of ['Buffer.from = null', 'URL.canParse = null', 'Intl.NumberFormat = null', 'performance.now = null']) {
      assert.match((await first.run(code)).error, /read-only/, code);
    }
    const result = await second.run('var address = new URL("https://example.test/old"); address.pathname = "/new"; console.log(address.href, Buffer.from("ok").toString(), typeof performance.now(), typeof performance.getEntries)');
    assert.equal(result.error, undefined);
    assert.equal(result.output, 'https://example.test/new ok number undefined');
  } finally {
    first.dispose(); second.dispose();
  }
});

test('binary views expose only their admitted bytes, including asynchronous results, and retain local aliasing', async () => {
  const backing = Buffer.from('PRIVATE|public|HIDDEN'), visible = backing.subarray(8, 14);
  const words = new Uint16Array([0x1122, 0x3344, 0x5566]);
  const sandbox = await createSandbox({globals: {visible, word: words.subarray(1, 2), later: async () => visible}});
  try {
    const result = await sandbox.run(`console.log(Buffer.from(visible.buffer).toString(), visible.byteOffset, visible.buffer.byteLength);
console.log(Buffer.from((await later()).buffer).toString());
console.log(word.byteOffset, word.buffer.byteLength);
var local = Buffer.from("abc"), tail = local.subarray(1); tail.fill(90); console.log(local.toString());`);
    assert.equal(result.error, undefined);
    assert.equal(result.output, 'public 0 6\npublic\n0 2\naZZ');
    assert.equal(backing.toString(), 'PRIVATE|public|HIDDEN');
  } finally {
    sandbox.dispose();
  }
});

test('unsafe and legacy Buffer allocation paths return zeroed storage', async () => {
  const sandbox = await createSandbox();
  try {
    const result = await sandbox.run(`for (const bytes of [Buffer.allocUnsafe(32), Buffer.allocUnsafeSlow(32), Buffer(32), new Buffer(32), Buffer.bind(null, 32)()]) console.log(bytes.toString('hex'));`);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.output.split('\n'), Array(5).fill('00'.repeat(32)));
  } finally {
    sandbox.dispose();
  }
});

test('reading or writing a host property checks the current session before touching it', async () => {
  let current = true;
  class Box {value = 'original';}
  const box = new Box(), sandbox = await createSandbox({globals: {box}, api: new Map([[Box, ['value']]]), admit() {if (!current) throw Error('The selected session changed.');}});
  try {
    assert.equal((await sandbox.run('console.log(box.value)')).output, 'original');
    current = false;
    for (const code of ['console.log(box.value)', 'box.value = "changed"', 'console.log("value" in box)']) {
      const step = await sandbox.run(code);
      assert.match(step.error, /selected session changed/);
      assert.equal(step.output, '');
    }
    assert.equal(box.value, 'original');
  } finally {
    current = true;
    sandbox.dispose();
  }
});
