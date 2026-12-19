// The REPL's persistence rewrite (repl/persist.ts): top-level declarations land on the global object; nothing else changes.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const {persistentBody, createSandbox, BLOCKED_MESSAGE, INTERRUPTED_MESSAGE, MODULES_MESSAGE} = await (await loadBundle()).loadRepl();

test('top-level declarations become globals; nested ones, strings, templates, comments and regular expressions are left alone', () => {
  const body = persistentBody(['const a = 1, b;', 'let {x, y: z} = obj;', 'var [m, n] = arr', 'function f() { const inner = 2; return inner }', 'class C { m() { let q = 1 } }',
    'const s = "const no = 1" + `${`const t = 2`}` // const c = 3', 'const r = /const x/.test(s)', 'for (const k of [1]) {}', 'if (x) { const y = 1 }',
    'const total = items\n  .map(i => i * 2)\n  .reduce((p, q) => p + q, 0)'].join('\n'));
  assert.equal(body, ['globalThis["f"] = f;', 'a = 1, b = undefined;', ';({x, y: z} = obj);', ';([m, n] = arr)', 'function f() { const inner = 2; return inner }',
    'C = class C { m() { let q = 1 } }', 's = "const no = 1" + `${`const t = 2`}` // const c = 3', 'r = /const x/.test(s)', 'for (const k of [1]) {}', 'if (x) { const y = 1 }',
    'total = items\n  .map(i => i * 2)\n  .reduce((p, q) => p + q, 0)'].join('\n'));
});

test('a sandbox keeps what a step declared, redeclares freely and awaits at the top level', async () => {
  const sandbox = await createSandbox({globals: {wait: ms => new Promise(resolve => setTimeout(resolve, ms))}});
  try {
    assert.equal((await sandbox.run('const seeds = ["kale"]\nawait wait(5)\nfunction count() { return seeds.length }')).error, undefined);
    assert.equal((await sandbox.run('const seeds = ["kale", "leek"]\nconsole.log(count(), seeds.join(","))')).output, '2 kale,leek');
  } finally {
    sandbox.dispose();
  }
});

test('the host\'s globals are there as natives and platform objects; modules cannot load, and the source is never scanned for the words', async () => {
  const sandbox = await createSandbox();
  try {
    const step = await sandbox.run(`const bytes = new TextEncoder().encode("héllo")
console.log(bytes.length, new TextDecoder().decode(bytes), btoa("aux"), atob("YXV4"))
const url = new URL("https://seeds.example/a?b=1")
console.log(url.hostname, new URLSearchParams("x=1&y=2").get("y"), Buffer.from("aux").toString("base64"))
console.log(JSON.stringify(structuredClone({a: [1, 2]})), typeof performance.now(), new Intl.NumberFormat("en-US").format(1234.5))`);
    assert.equal(step.error, undefined, step.error);
    assert.equal(step.output, '6 héllo YXV4 aux\nseeds.example 2 YXV4\n{"a":[1,2]} number 1,234.5');
    for (const code of ['const fs = require("fs")', 'await import /* x */ ("node:fs")', 'import fs from "node:fs"']) assert.equal((await sandbox.run(code)).error, MODULES_MESSAGE, code);
    assert.equal((await sandbox.run('console.log("imported", "required")')).output, 'imported required');
    // A real syntax error is told as itself, though a line in a template reads like an import.
    assert.match((await sandbox.run('const text = `\nimport x from "y"`;\nconsole.log(text))')).error, /^SyntaxError/);
    // The source is never scanned: a string or comment that names require( or import( runs.
    const named = await sandbox.run('// require("fs") here is a comment\nconsole.log("require(x)", `import("y")`)');
    assert.deepEqual([named.error, named.output], [undefined, 'require(x) import("y")']);
  } finally {
    sandbox.dispose();
  }
});

test('a synchronous stretch that keeps the host from beating is stopped; the runtime then stays stopped', async () => {
  const sandbox = await createSandbox({blockedMs: 400});
  try {
    const started = Date.now(), looped = await sandbox.run('while (true) {}');
    assert.equal(looped.error, BLOCKED_MESSAGE);
    assert.ok(Date.now() - started < 3000, 'the loop held the thread');
    assert.equal((await sandbox.run('console.log("still here")')).error, INTERRUPTED_MESSAGE);
  } finally {
    sandbox.dispose();
  }
});


test('Stop and timeout release suspended guest results without a swallowed runtime teardown failure', () => {
  const checked = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {createSandbox} from './src/repl/sandbox.ts';
    for (const reason of ['abort', 'timeout', 'pre-aborted']) {
      const stop = new AbortController();
      let entered;
      const ready = new Promise(resolve => {entered = resolve});
      const sandbox = await createSandbox({timeoutMs: 50, globals: {wait: () => {entered(); return new Promise(() => {})}}});
      if (reason === 'pre-aborted') stop.abort();
      const run = sandbox.run('await wait(); throw Error("continued after stop")', {signal: stop.signal});
      if (reason === 'abort') {await ready; stop.abort();}
      const result = await run;
      if (!/^(The step was stopped\\.|Timed out after 50ms)$/.test(result.error ?? '')) throw Error(JSON.stringify(result));
      sandbox.dispose();
    }
  `], {cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 10_000});
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stderr, '', 'QuickJS must release every handle, including abandoned promise results');
});
