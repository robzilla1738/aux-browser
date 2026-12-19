import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const {persistentBody, createSandbox} = await (await loadBundle()).loadRepl();

test('a last top-level expression is returned; a declaration, a block or a statement ending the step is not', () => {
  const returned = code => persistentBody(code, {completion: true}).split('\n').slice(1).join('\n');
  assert.equal(returned('1 + 1'), 'return (1 + 1\n)');
  assert.equal(returned('const a = 2\na * 3;'), 'a = 2\nreturn (a * 3\n);');
  assert.equal(returned('await page.title() // the title'), 'return (await page.title()\n) // the title');
  // A line that begins with what continues the line before is that statement, as JavaScript reads it.
  assert.equal(returned('const total = items\n  .map(i => i * 2)\n  .length'), 'total = items\n  .map(i => i * 2)\n  .length');
  assert.equal(returned('x = 1\n.toFixed(2)'), 'return (x = 1\n.toFixed(2)\n)');
  assert.equal(returned('x = {a: 1} + 1'), 'return (x = {a: 1} + 1\n)');
  assert.equal(returned('if (a) { b }\n"done"'), 'if (a) { b }\nreturn ("done"\n)');
  for (const code of ['const a = 1', 'let {x} = o', 'function f() {}', 'class C {}', 'if (a) b()', 'for (;;) break', '{ a }', 'label: a', 'return 5', 'f();;',
    'async function g() {}', 'try { a } catch { b }',
    // A body without braces on a line of its own is part of its statement: a `return` there would end the loop after one pass.
    'for (const x of xs)\n  total += x', 'while (i < 3)\n  i++', 'if (a)\n  b()', 'if (a) b()\nelse\n  c()', 'do\n  i++\nwhile (i < 3)',
    'for await (const x of xs)\n  log(x)', 'for (const x of xs)\n  if (x)\n    log(x)', 'with (o)\n  x']) {
    assert.equal(persistentBody(code, {completion: true}), persistentBody(code), code);
  }
  assert.equal(returned('for (const x of xs)\n  total += x\ntotal'), 'for (const x of xs)\n  total += x\nreturn (total\n)');
  assert.equal(returned('do i++; while (i < 3)\ni'), 'do i++; while (i < 3)\nreturn (i\n)');
});

test('a loop whose body is on a line of its own runs every pass', async () => {
  const sandbox = await createSandbox();
  const step = await sandbox.run('let total = 0\nfor (const x of [1, 2, 3])\n  total += x', {completion: true});
  assert.equal(step.error, undefined, step.error);
  assert.equal((await sandbox.run('total', {completion: true})).value, 6);
});

test('a step\'s value is exact: NaN, Infinity, -0, undefined, BigInt and the rest JSON cannot hold are tagged with "$aux"', async () => {
  const sandbox = await createSandbox();
  const value = async code => {
    const step = await sandbox.run(code, {completion: true});
    assert.equal(step.error, undefined, step.error);
    return step.value;
  };
  try {
    assert.equal(await value('1 + 2'), 3);
    assert.equal(await value('"text"'), 'text');
    assert.deepEqual(await value('[NaN, Infinity, -Infinity, -0, 0, undefined, null, 2n ** 70n]'), [
      {$aux: 'number', value: 'NaN'}, {$aux: 'number', value: 'Infinity'}, {$aux: 'number', value: '-Infinity'}, {$aux: 'number', value: '-0'}, 0,
      {$aux: 'undefined'}, null, {$aux: 'bigint', value: '1180591620717411303424'}]);
    assert.deepEqual(await value('undefined'), {$aux: 'undefined'});
    assert.deepEqual(await value('const kept = 1'), {$aux: 'undefined'});
    assert.deepEqual(await value('return {a: [1, {b: NaN}]}'), {a: [1, {b: {$aux: 'number', value: 'NaN'}}]});
    // Top-level await and a value awaited before it is returned.
    assert.equal(await value('await Promise.resolve()\nkept + 1'), 2);
    assert.deepEqual(await value('new Map([["k", new Set([1])]])'), {$aux: 'map', entries: [['k', {$aux: 'set', values: [1]}]]});
    assert.deepEqual(await value('[new Date(0), new Date(NaN), /a+/g, Symbol("s"), function named() {}]'), [
      {$aux: 'date', value: '1970-01-01T00:00:00.000Z'}, {$aux: 'date', value: null}, {$aux: 'regexp', source: 'a+', flags: 'g'},
      {$aux: 'symbol', description: 's'}, {$aux: 'function', name: 'named'}]);
    assert.deepEqual(await value('new Uint8Array([104, 105, 33, 255])'), {$aux: 'bytes', kind: 'Uint8Array', base64: Buffer.from([104, 105, 33, 255]).toString('base64')});
    const error = await value('new TypeError("bad")');
    assert.deepEqual([error.$aux, error.name, error.message], ['error', 'TypeError', 'bad']);
    // An object's own "$aux" never reads as a tag; a class's instance names its class; a cycle is marked.
    assert.deepEqual(await value('({$aux: "number", value: "NaN"})'), {$aux: 'object', value: {$aux: 'number', value: 'NaN'}});
    assert.deepEqual(await value('class Seed { constructor() { this.name = "kale" } }\nnew Seed()'), {$aux: 'object', class: 'Seed', value: {name: 'kale'}});
    assert.deepEqual(await value('const loop = {}; loop.self = loop; loop'), {self: {$aux: 'circular'}});
    assert.deepEqual(Object.keys(await value('JSON.parse(\'{"__proto__": 1}\')')), ['__proto__']);
    // A step that replaces JSON or Object changes no encoding.
    assert.deepEqual(await value('JSON = {stringify: () => "nope"}; Object.keys = () => []; ({a: -0})'), {a: {$aux: 'number', value: '-0'}});
    // A getter that throws leaves the value unencodable, the step itself fine.
    assert.equal((await value('({get bad() { throw new Error("no") }})')).$aux, 'unencodable');
    // A step that threw has no value; a step that only declares has undefined.
    const threw = await sandbox.run('throw new Error("boom")', {completion: true});
    assert.equal(threw.error, 'boom');
    assert.equal('value' in threw, false);
    // A step the return would no longer let parse runs as written, once, with no value: `n` then `++n`.
    assert.deepEqual(await value('globalThis.n = 1\nn\n++n'), {$aux: 'undefined'});
    assert.equal(await value('n'), 2);
    // Without completion nothing changes: no value, the last expression not returned.
    assert.equal('value' in await sandbox.run('1 + 1'), false);
  } finally {
    sandbox.dispose();
  }
});

test('console.log writes NaN, Infinity, -0 and BigInt as JavaScript does, in JSON\'s layout otherwise', async () => {
  const sandbox = await createSandbox();
  try {
    const step = await sandbox.run('console.log(NaN, -0, 10n, Infinity, "text", undefined)\nconsole.log({a: NaN, b: [1, -Infinity], c: undefined, d: 2n})\nconsole.log([], {}, null)');
    assert.equal(step.error, undefined, step.error);
    assert.equal(step.output, 'NaN -0 10n Infinity text undefined\n{\n  "a": NaN,\n  "b": [\n    1,\n    -Infinity\n  ],\n  "d": 2n\n}\n[] {} null');
    // Data JSON holds is written exactly as JSON.stringify(value, null, 2) writes it.
    const data = {list: [1, 'two', {three: true}], nested: {empty: [], none: null, date: '2026-01-01T00:00:00.000Z'}};
    assert.equal((await sandbox.run(`console.log(${JSON.stringify(data)})`)).output, JSON.stringify(data, null, 2));
    assert.equal((await sandbox.run('console.log(new Date(0))')).output, '"1970-01-01T00:00:00.000Z"');
  } finally {
    sandbox.dispose();
  }
});
