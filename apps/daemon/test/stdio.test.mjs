import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {test} from 'node:test';

const stdio = new URL('../src/stdio.ts', import.meta.url).href;
const {processHandlers} = await import(stdio);

/** A child whose stderr reader closes before it writes; it ends with "done" when nothing escaped. */
const child = body => new Promise(resolve => {
  const made = spawn(process.execPath, ['--input-type=module', '-e', `${body}\nawait new Promise(resolve => setTimeout(resolve, 300)); console.log('done');`],
    {stdio: ['ignore', 'pipe', 'pipe']});
  let out = '';
  made.stdout.on('data', chunk => { out += chunk; });
  made.stderr.destroy();
  made.on('close', code => resolve({code, out: out.trim()}));
});

test('a write to a closed stderr is heard, and the console stops there; without it, it is an uncaught exception', async () => {
  const writes = `await new Promise(resolve => setTimeout(resolve, 200)); for (let i = 0; i < 50; i++) consoleWrite(process.stderr, 'stage line ' + i + '\\n');`;
  assert.deepEqual(await child(`const {quietStdio, consoleWrite} = await import(${JSON.stringify(stdio)}); quietStdio();
    process.on('uncaughtException', error => { console.log('uncaught ' + error.code); process.exit(3); }); ${writes}`), {code: 0, out: 'done'});
  const bare = await child(`const consoleWrite = (stream, text) => stream.write(text);
    process.on('uncaughtException', error => { console.log('uncaught ' + error.code); process.exit(3); }); ${writes}`);
  assert.equal(bare.code, 3, 'without it the write is an uncaught exception (EPIPE)');
});

test('the uncaught-exception handler: exits 1, or while shutting down logs and goes on, bounded; a log that throws or a re-entry never loops', () => {
  const exits = [], alerts = [], daemon = {shuttingDown: false, logger: {alert: message => alerts.push(message)}};
  processHandlers(daemon, {exit: status => exits.push(status)}).exception(new Error('x'));
  assert.deepEqual([exits, alerts], [[1], ['uncaught exception']], 'running: logged, exit 1');
  // Shutting down: logged and the stop goes on, up to the limit, then the process exits rather than log without end.
  const closing = {shuttingDown: true, logger: {alert: message => alerts.push(message)}}, out = [];
  const handlers = processHandlers(closing, {exit: status => out.push(status), limit: 5});
  for (let i = 0; i < 8; i++) handlers.exception(new Error(`EPIPE ${i}`));
  assert.deepEqual(out, [1, 1, 1], 'past the limit each one exits');
  assert.equal(alerts.filter(message => message === 'uncaught exception').length, 1 + 5, 'at most `limit` lines while shutting down');
  // A log that throws (its sink gone) does not escape the handler.
  const failing = processHandlers({shuttingDown: true, logger: {alert() { throw Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}); }}}, {exit: () => {}});
  assert.doesNotThrow(() => failing.exception(new Error('first')));
  // An exception raised while one is being handled exits at once.
  const nested = [];
  let inner;
  const reentrant = processHandlers({shuttingDown: true, logger: {alert() { inner.exception(new Error('again')); }}}, {exit: status => nested.push(status)});
  inner = reentrant;
  reentrant.exception(new Error('first'));
  assert.deepEqual(nested, [1], 'the second entry exits');
});
