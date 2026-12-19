import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import {createSandbox} from '../src/repl/sandbox.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const settle = async () => {
  for (let round = 0; round < 4; round++) {
    gc();
    await new Promise(resolve => setImmediate(resolve));
  }
};
const SHOT = 4 * 1024 * 1024;

class Thing {
  name() { return 'thing'; }
}

test('promise handlers on a browser URL preserve semicolon-free steps and read the receiver once', async t => {
  let reads = 0;
  class Page {
    url() { reads++; return 'https://example.test/'; }
  }
  const sandbox = await createSandbox({api: new Map([[Page, ['url']]]), globals: {page: new Page()}});
  t.after(() => sandbox.dispose());
  const step = await sandbox.run(`
    const before = 1
    page.url().then(value => console.log(before, value))
    let count = 0
    const tabs = {get chosen() { count++; return page }}
    console.log(await tabs.chosen.url().catch(() => 'failed'), count)
    console.log(await page?.url().finally(() => {}), typeof page.url())
    const absent = null
    console.log(absent?.url().catch(() => 'failed'))
  `);
  assert.equal(step.error, undefined, step.error);
  assert.equal(step.output, '1 https://example.test/\nhttps://example.test/ 1\nhttps://example.test/ string\nundefined');
  assert.equal(reads, 4);
  const result = await sandbox.run('page.url().catch(() => "failed")', {completion: true});
  assert.equal(result.value, 'https://example.test/', result.error);
  assert.equal(reads, 5);
});

test('local URL methods and callable proxies own their chains without extra property reads', async t => {
  const sandbox = await createSandbox();
  t.after(() => sandbox.dispose());
  const step = await sandbox.run(`
    const local = new Proxy(function () {}, {get(_target, key) {
      if (key !== 'url') throw Error('unexpected ' + key)
      return function () { return {catch: () => this === local ? 'custom' : 'wrong receiver'} }
    }})
    console.log(local.url().catch())
    const obj = {child: {url: () => ({then: () => 'local'})}}
    console.log(obj.child.url().then())
  `);
  assert.equal(step.error, undefined, step.error);
  assert.equal(step.output, 'custom\nlocal');
  const callback = await sandbox.run(`
    String(() => {
      const local = {url: () => ({then: () => 'outside'})};
      return local.url().then();
    })
  `, {completion: true});
  assert.equal(callback.error, undefined, callback.error);
  assert.equal(runInNewContext(`(${callback.value})()`), 'outside');
});

test('twenty screenshot steps leave no bytes, locators or methods behind; a global keeps its own', async () => {
  const freed = new Set(), registry = new FinalizationRegistry(id => freed.add(id));
  let made = 0;
  const sandbox = await createSandbox({api: new Map([[Thing, ['name']]]), globals: {
    shot: async () => new Uint8Array(SHOT).fill(7),
    thing: () => {
      const made_ = new Thing();
      registry.register(made_, ++made);
      return made_;
    },
  }});
  try {
    await settle();
    const before = process.memoryUsage().arrayBuffers;
    for (let step = 0; step < 20; step++) {
      const result = await sandbox.run('const bytes = await shot()\nconst one = thing()\nconsole.log(bytes.length, one.name(), bytes[0])');
      assert.equal(result.output, `${SHOT} thing 7`, result.error);
    }
    const kept = await sandbox.run('globalThis.kept = await shot()\nglobalThis.mine = thing()');
    assert.equal(kept.error, undefined);
    await settle();
    // The last step's own `bytes` and the global's are still reachable: two screenshots at most, not twenty-one.
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.ok(grown < 3 * SHOT, `${Math.round(grown / 1024 / 1024)} MB of bytes retained`);
    assert.ok(freed.size >= 19, `${freed.size} of ${made} things let go`);
    assert.ok(!freed.has(made), 'the global still holds its own');
    const again = await sandbox.run('console.log(kept.length, mine.name())');
    assert.equal(again.output, `${SHOT} thing`);
  } finally {
    sandbox.dispose();
  }
});
