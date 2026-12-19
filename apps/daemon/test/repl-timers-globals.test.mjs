// QuickJS REPL timers, standard Web globals, lifecycle teardown, structured error details, and D36/D55 invariants.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSandbox} from '../src/repl/sandbox.ts';
import {createReplSession} from '../src/repl/session.ts';

test('setTimeout, clearTimeout, setInterval, clearInterval, and queueMicrotask run in order and clean up on step end', async () => {
  const sandbox = await createSandbox();
  try {
    const basic = await sandbox.run(`
      const order = [];
      queueMicrotask(() => order.push('micro'));
      const cancelled = setTimeout(() => order.push('cancelled'), 10);
      clearTimeout(cancelled);
      await new Promise(resolve => setTimeout((a, b) => { order.push('timeout:' + a + ':' + b); resolve(); }, 20, 'x', 7));
      let ticks = 0;
      await new Promise(resolve => {
        const id = setInterval(() => {
          ticks++;
          order.push('tick:' + ticks);
          if (ticks === 2) { clearInterval(id); resolve(); }
        }, 15);
      });
      ({order, cancelledType: typeof cancelled})
    `, {timeoutMs: 5000, completion: true});
    assert.equal(basic.error, undefined, basic.error);
    assert.deepEqual(basic.value, {order: ['micro', 'timeout:x:7', 'tick:1', 'tick:2'], cancelledType: 'number'});

    // Timers left pending when a step finishes are cleared and never fire into a subsequent step.
    const orphan = await sandbox.run(`
      globalThis.__leaked = 0;
      setTimeout(() => { globalThis.__leaked += 1; }, 15);
      setInterval(() => { globalThis.__leaked += 10; }, 15);
      'armed'
    `, {timeoutMs: 5000, completion: true});
    assert.equal(orphan.value, 'armed');
    await new Promise(resolve => setTimeout(resolve, 60));
    const check = await sandbox.run('globalThis.__leaked', {timeoutMs: 5000, completion: true});
    assert.equal(check.value, 0, 'timers from an earlier step never fire after step exit');
  } finally {
    sandbox.dispose();
  }
});

test('a tight infinite loop inside a setTimeout callback is stopped by step timeout without hanging', async () => {
  const sandbox = await createSandbox();
  try {
    const result = await sandbox.run(`
      await new Promise(() => {
        setTimeout(() => { while (true) {} }, 10);
      });
    `, {timeoutMs: 120});
    assert.match(result.error ?? '', /Timed out after 120ms/);
    assert.equal(sandbox.interrupted(), true);
  } finally {
    sandbox.dispose();
  }
});

test('Web globals: AbortController/AbortSignal, DOMException, crypto, structuredClone, console.{warn,error,info,dir,assert}, URL/atob/TextEncoder', async () => {
  const sandbox = await createSandbox();
  try {
    const result = await sandbox.run(`
      // DOMException
      const domErr = new DOMException('aborted op', 'AbortError');
      if (!(domErr instanceof Error) || domErr.name !== 'AbortError' || domErr.message !== 'aborted op') throw new Error('DOMException bad');

      // AbortController + AbortSignal + AbortSignal.any + AbortSignal.timeout
      const ac = new AbortController();
      let fired = 0;
      ac.signal.addEventListener('abort', () => { fired++; }, {once: true});
      const combined = AbortSignal.any([ac.signal, new AbortController().signal]);
      ac.abort('stop-now');
      if (!ac.signal.aborted || ac.signal.reason !== 'stop-now' || fired !== 1) throw new Error('AbortController bad');
      if (!combined.aborted || combined.reason !== 'stop-now') throw new Error('AbortSignal.any bad');
      const already = AbortSignal.abort('preset');
      if (!already.aborted || already.reason !== 'preset') throw new Error('AbortSignal.abort bad');
      const timed = AbortSignal.timeout(20);
      await new Promise(resolve => timed.addEventListener('abort', resolve, {once: true}));
      if (!timed.aborted || timed.reason?.name !== 'TimeoutError') throw new Error('AbortSignal.timeout bad');

      // crypto.randomUUID + crypto.getRandomValues
      const id1 = crypto.randomUUID(), id2 = crypto.randomUUID();
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(id1) || !uuidRe.test(id2) || id1 === id2) throw new Error('randomUUID bad');
      const buf = new Uint8Array(16);
      const returned = crypto.getRandomValues(buf);
      if (returned !== buf || buf.every(b => b === 0)) throw new Error('getRandomValues bad');

      // structuredClone preserving Date, RegExp, Map, Set, Uint8Array, and circular references
      const orig = {
        date: new Date('2026-12-07T00:00:00.000Z'),
        re: /abc/gi,
        map: new Map([['k', 42]]),
        set: new Set([1, 2]),
        bytes: new Uint8Array([3, 4, 5]),
      };
      orig.self = orig;
      const copy = structuredClone(orig);
      if (copy === orig || copy.self !== copy) throw new Error('cycle clone bad');
      if (!(copy.date instanceof Date) || copy.date.toISOString() !== '2026-12-07T00:00:00.000Z') throw new Error('Date clone bad');
      if (!(copy.re instanceof RegExp) || copy.re.source !== 'abc' || copy.re.flags !== 'gi') throw new Error('RegExp clone bad');
      if (!(copy.map instanceof Map) || copy.map.get('k') !== 42) throw new Error('Map clone bad');
      if (!(copy.set instanceof Set) || !copy.set.has(2)) throw new Error('Set clone bad');
      if (!(copy.bytes instanceof Uint8Array) || copy.bytes[1] !== 4) throw new Error('Uint8Array clone bad');

      // URL, URLSearchParams, atob, btoa, TextEncoder, TextDecoder
      const u = new URL('https://example.com/a?x=1');
      u.searchParams.set('y', '2');
      const encoded = btoa('aux');
      const decoded = atob(encoded);
      const utf8 = new TextDecoder().decode(new TextEncoder().encode('hello'));

      // console.{warn,error,info,dir,assert}
      console.info('i-msg');
      console.warn('w-msg');
      console.error('e-msg');
      console.dir({d: 1});
      console.assert(true, 'should-not-log');
      console.assert(false, 'failed-assert');

      ({url: u.href, encoded, decoded, utf8})
    `, {timeoutMs: 5000, completion: true});
    assert.equal(result.error, undefined, result.error);
    assert.deepEqual(result.value, {url: 'https://example.com/a?x=1&y=2', encoded: 'YXV4', decoded: 'aux', utf8: 'hello'});
    assert.ok(result.output.includes('i-msg'));
    assert.ok(result.output.includes('w-msg'));
    assert.ok(result.output.includes('e-msg'));
    assert.ok(result.output.includes('failed-assert'));
    assert.ok(!result.output.includes('should-not-log'));
  } finally {
    sandbox.dispose();
  }
});

test('D36/D55 invariant: no raw CDP send/hasSession/sendInSession, no Node host prototypes, no leaked bridge globals', async () => {
  const {Page, GUEST_API} = await import('../src/browser/world.ts');
  const pageAllow = GUEST_API.get(Page);
  assert.ok(pageAllow, 'Page has explicit GUEST_API allowlist');
  assert.equal(pageAllow.includes('send'), false, 'raw CDP page.send is never in GUEST_API');
  assert.equal(pageAllow.includes('hasSession'), false, 'host-only page.hasSession is never in GUEST_API');
  assert.equal(pageAllow.includes('sendInSession'), false, 'host-only page.sendInSession is never in GUEST_API');

  const sandbox = await createSandbox();
  try {
    const check = await sandbox.run(`
      const leaked = [
        typeof globalThis.__aux_random_uuid,
        typeof globalThis.__aux_random_hex,
        typeof globalThis.process,
        typeof globalThis.require,
      ];
      const cryptoFrozen = Object.isFrozen(crypto);
      const timerId = setTimeout(() => {}, 5000);
      clearTimeout(timerId);
      const timerIsNumber = typeof timerId === 'number';
      let mutated = false;
      try { crypto.evil = 1; mutated = crypto.evil === 1; } catch { mutated = false; }
      const summary = {leaked, cryptoFrozen, timerIsNumber, mutated};
      summary;
    `, {timeoutMs: 5000, completion: true});
    assert.equal(check.error, undefined, check.error);
    assert.deepEqual(check.value, {
      leaked: ['undefined', 'undefined', 'undefined', 'undefined'],
      cryptoFrozen: true,
      timerIsNumber: true,
      mutated: false,
    });
  } finally {
    sandbox.dispose();
  }
});

test('REPL session exposes structured details.{error,errorName,output,notes,elapsedMs} while keeping content[0].text backward-compatible', async () => {
  const session = await createReplSession({timeoutMs: 5000, naturalInput: false});
  try {
    const failed = await session.run(`
      console.log('before boom');
      throw new TypeError('bad selector');
    `);
    assert.equal(failed.isError, true);
    assert.equal(failed.details.errorName, 'TypeError');
    assert.equal(failed.details.error, 'TypeError: bad selector');
    assert.equal(failed.details.output, 'before boom');
    assert.equal(typeof failed.details.elapsedMs, 'number');
    assert.equal(failed.content[0].text, 'Error: TypeError: bad selector\nbefore boom');

    const ok = await session.run(`console.log('clean'); 1 + 1`);
    assert.equal(ok.isError, undefined);
    assert.equal(ok.details.error, undefined);
    assert.equal(ok.details.output, 'clean');
  } finally {
    await session.dispose();
  }
});

test('REPL user globals dirty-tracking skips redundant stateStore.save writes on unchanged steps and forgetReplSeen clears session snapshots', async () => {
  const {forgetReplSeen} = await import('../src/repl/session.ts');
  const saves = [];
  let saved = null;
  const stateStore = {
    load: () => saved,
    save: (sessionId, cellIndex, bindings) => {
      saves.push({sessionId, cellIndex, bindings});
      saved = {cellIndex, bindings};
    },
  };
  const session = await createReplSession({timeoutMs: 5000, naturalInput: false, stateStore, stateSessionId: '0:chat-dirty'});
  try {
    // Pure read step with zero user globals skips stateStore.save completely.
    await session.run(`1 + 1`);
    assert.equal(saves.length, 0, 'no write when zero user globals exist');
    // Creating a user global persists once.
    await session.run(`const count = 1;`);
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].bindings, {count: 1});
    // Unchanged steps skip redundant SQLite writes.
    await session.run(`console.log(count);`);
    await session.run(`count + 10;`);
    assert.equal(saves.length, 1, 'unchanged steps do not rewrite stateStore');
    // Modifying the global persists immediately.
    await session.run(`count = 2;`);
    assert.equal(saves.length, 2);
    assert.deepEqual(saves[1].bindings, {count: 2});
    // forgetReplSeen is callable safely for registered sessions (rewind/compaction hook).
    assert.doesNotThrow(() => forgetReplSeen(0, 'chat-dirty'));
  } finally {
    await session.dispose();
  }
});
