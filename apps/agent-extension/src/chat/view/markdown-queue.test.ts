import assert from 'node:assert/strict';
import {test} from 'node:test';
import {handleMarkdownWorkerRequest, type MarkdownWorkerRequest} from './markdown.worker.ts';
import {getCachedHighlight, highlightCodeInWorker, IDLE_WORKER_TTL_MS, projectMarkdownInWorker, releaseCodeCheckpoint, releaseMarkdownStream, SUPERSEDED, terminateMarkdownWorker} from './markdown-worker-client.ts';

test('large replies paint in flight and send only the newest pending revision per stream', async t => {
  const original = globalThis.Worker;
  const sent: {kind: string; id: number; streamId: string; text: string; isStreaming: boolean}[] = [];
  class FakeWorker extends EventTarget {
    postMessage(request: typeof sent[number]) { sent.push(request); }
    terminate() {}
  }
  const worker = new FakeWorker();
  globalThis.Worker = class { constructor() { return worker; } } as unknown as typeof Worker;
  t.after(() => { terminateMarkdownWorker(); globalThis.Worker = original; });
  const finish = async (index: number) => {
    const data = await handleMarkdownWorkerRequest(sent[index] as MarkdownWorkerRequest);
    worker.dispatchEvent(new MessageEvent('message', {data: structuredClone(data)}));
  };
  const start = 'a'.repeat(100_000);
  const paint = projectMarkdownInWorker('a', start, true);
  const replaced = Array.from({length: 60}, (_, i) =>
    assert.rejects(projectMarkdownInWorker('a', start + i, true), e => e === SUPERSEDED));
  const final = projectMarkdownInWorker('a', start + 'done', false);
  const other = projectMarkdownInWorker('b', 'another reply', true);
  assert.deepEqual(sent.map(r => r.streamId), ['a', 'b']);
  await finish(0);
  assert.equal((await paint)?.projection.blocks[0]?.raw, start);
  assert.equal(sent[2]?.text, 'done');
  assert.equal(sent[2]?.isStreaming, false);
  await finish(2);
  assert.equal((await final)?.projection.blocks[0]?.raw, start + 'done');
  await Promise.all(replaced);
  const discarded = projectMarkdownInWorker('b', 'newer', false);
  releaseMarkdownStream('b');
  await Promise.all([other, discarded].map(request => assert.rejects(request, e => e === SUPERSEDED)));
  await finish(1);
  assert.deepEqual(sent.map(r => r.kind), ['project', 'project', 'project', 'release']);
});

test('real projections transfer only acknowledged suffixes and resync after eviction, correction or restart', async t => {
  const original = globalThis.Worker;
  const sent: MarkdownWorkerRequest[] = [];
  let returnedBytes = 0, crash = false;
  class Loopback extends EventTarget {
    postMessage(request: MarkdownWorkerRequest) {
      sent.push(request);
      if (crash && request.kind === 'project') {
        crash = false;
        void handleMarkdownWorkerRequest({kind: 'release', streamId: request.streamId, id: 0});
        this.dispatchEvent(new Event('error'));
        return;
      }
      void handleMarkdownWorkerRequest(structuredClone(request)).then(response => {
        if (!response) return;
        returnedBytes += JSON.stringify(response).length;
        this.dispatchEvent(new MessageEvent('message', {data: structuredClone(response)}));
      });
    }
    terminate() {}
  }
  globalThis.Worker = Loopback as unknown as typeof Worker;
  t.after(() => { terminateMarkdownWorker(); globalThis.Worker = original; });
  let fullBytes = 0;
  const check = async (text: string, isStreaming = true) => {
    const actual = await projectMarkdownInWorker('live', text, isStreaming);
    const full = await handleMarkdownWorkerRequest({kind: 'project', id: 0, streamId: 'full', text, isStreaming});
    assert.ok(full?.kind === 'project');
    fullBytes += JSON.stringify(full).length;
    assert.deepEqual(actual, {projection: full.projection, htmlByBlockId: full.htmlByBlockId});
    return actual!.projection.blocks[0];
  };
  const chunk = ('x'.repeat(98) + '\n\n').repeat(50);
  const first = await check(chunk);
  for (let i = 2; i <= 20; i++) assert.equal(await check(chunk.repeat(i), i < 20), first);
  const characters = sent.reduce((n, item) => n + (item.kind === 'project' ? item.text.length : 0), 0);
  assert.equal(characters, 100_000);
  assert.ok(returnedBytes < fullBytes / 2);
  t.diagnostic(JSON.stringify({characters, returnedBytes, fullBytes}));

  const code = 'One[^1].\n\n[ref][late]\n\n~~~ts\nconst a = 1';
  await check(code);
  await check(code + ';\n~~~\n\n[^1]: One');
  await check(code + ';\n~~~\n\n[^1]: One\n\n[late]: https://example.com');
  await check('rewritten\n\n~~~mermaid\ngraph TD');
  await handleMarkdownWorkerRequest({kind: 'release', streamId: 'live', id: 0});
  await check('rewritten\n\n~~~mermaid\ngraph TD\nA-->B');
  crash = true;
  await check('rewritten\n\n~~~mermaid\ngraph TD\nA-->B\n~~~', false);
});

test('streaming code highlights transfer only delta suffixes, keep settled line references, deduplicate assets, and resync on restart', async t => {
  const original = globalThis.Worker;
  const sent: Extract<MarkdownWorkerRequest, {kind: 'highlight'}>[] = [];
  let crashNext = false;
  class Loopback extends EventTarget {
    postMessage(request: MarkdownWorkerRequest) {
      if (request.kind === 'highlight') sent.push(request);
      if (crashNext && request.kind === 'highlight') {
        crashNext = false;
        void handleMarkdownWorkerRequest({kind: 'releaseCheckpoint', blockKey: request.blockKey ?? '', id: 0});
        this.dispatchEvent(new Event('error'));
        return;
      }
      void handleMarkdownWorkerRequest(structuredClone(request)).then(response => {
        if (response) this.dispatchEvent(new MessageEvent('message', {data: structuredClone(response)}));
      });
    }
    terminate() {}
  }
  globalThis.Worker = Loopback as unknown as typeof Worker;
  t.after(() => { terminateMarkdownWorker(); globalThis.Worker = original; });

  // Concurrent requests for the same language must send resolved themes and grammar at most once.
  const [c1, c2] = await Promise.all([
    highlightCodeInWorker('const x = 1;', 'typescript', {blockKey: 'c1', isIncomplete: false}),
    highlightCodeInWorker('const y = 2;', 'typescript', {blockKey: 'c2', isIncomplete: false}),
  ]);
  assert.ok(c1 && c2);
  assert.equal(sent.filter(r => r.resolvedThemes?.length).length, 1, 'themes sent once across concurrent blocks');
  assert.equal(sent.filter(r => r.resolvedLanguages?.length).length, 1, 'language grammar sent once across concurrent blocks');

  sent.length = 0;
  const lines = Array.from({length: 40}, (_, i) => `const v${i} = ${i};`);
  const frame1Code = lines.slice(0, 20).join('\n') + '\nconst cur = 1';
  const r1 = await highlightCodeInWorker(frame1Code, 'typescript', {blockKey: 'stream-code', isIncomplete: true});
  assert.ok(r1 && r1.tokens.length === 21);
  const frame2Code = lines.slice(0, 30).join('\n') + '\nconst cur = 2';
  const r2 = await highlightCodeInWorker(frame2Code, 'typescript', {blockKey: 'stream-code', isIncomplete: true});
  assert.ok(r2 && r2.tokens.length === 31);
  // Delta request sent only the suffix after frame1's settled lines, and preserved exact line array references.
  assert.ok(sent[1]!.base !== undefined && sent[1]!.code.length < frame2Code.length / 2);
  assert.equal(r2.tokens[0], r1.tokens[0], 'settled line reference identity preserved across delta');
  assert.equal(r2.tokens[19], r1.tokens[19], 'all prior settled lines keep reference identity');

  // Crash during a delta request triggers clean resync and final completion matches full highlight.
  crashNext = true;
  const finalCode = lines.join('\n');
  const r3 = await highlightCodeInWorker(finalCode, 'typescript', {blockKey: 'stream-code', isIncomplete: false});
  const full = await handleMarkdownWorkerRequest({id: 0, kind: 'highlight', code: finalCode, language: 'typescript', isIncomplete: false});
  assert.ok(r3 && full?.kind === 'highlight');
  assert.deepEqual(r3, full.result);
  releaseCodeCheckpoint('stream-code');
});

test('idle markdown worker terminates after TTL while keeping cached highlights and respawns cleanly on demand', async t => {
  const original = globalThis.Worker;
  let spawned = 0;
  let terminated = 0;
  const sent: Extract<MarkdownWorkerRequest, {kind: 'highlight'}>[] = [];
  class CountingLoopback extends EventTarget {
    constructor() {
      super();
      spawned += 1;
    }
    postMessage(request: MarkdownWorkerRequest) {
      if (request.kind === 'highlight') sent.push(request);
      void handleMarkdownWorkerRequest(structuredClone(request)).then(response => {
        if (response) this.dispatchEvent(new MessageEvent('message', {data: structuredClone(response)}));
      });
    }
    terminate() {
      terminated += 1;
    }
  }
  globalThis.Worker = CountingLoopback as unknown as typeof Worker;
  t.mock.timers.enable({apis: ['setTimeout']});
  t.after(() => {
    t.mock.timers.reset();
    terminateMarkdownWorker();
    globalThis.Worker = original;
  });

  const first = await highlightCodeInWorker('const alpha = 1;', 'typescript', {blockKey: 'ttl-1', isIncomplete: false});
  assert.ok(first);
  assert.equal(spawned, 1);
  assert.equal(terminated, 0);
  assert.ok(getCachedHighlight('const alpha = 1;', 'typescript'));

  // Activity before TTL resets the idle countdown.
  t.mock.timers.tick(IDLE_WORKER_TTL_MS - 1_000);
  assert.equal(terminated, 0);
  const second = await highlightCodeInWorker('const beta = 2;', 'typescript', {blockKey: 'ttl-2', isIncomplete: false});
  assert.ok(second);
  assert.equal(spawned, 1);
  t.mock.timers.tick(IDLE_WORKER_TTL_MS - 1);
  assert.equal(terminated, 0, 'idle timer reset after activity');

  // Crossing the idle TTL terminates the worker without discarding main-thread highlight cache.
  t.mock.timers.tick(1);
  assert.equal(terminated, 1);
  assert.equal(getCachedHighlight('const alpha = 1;', 'typescript'), first);

  // Next uncached request respawns a fresh worker and re-sends cached themes & grammar.
  sent.length = 0;
  const third = await highlightCodeInWorker('const gamma = 3;', 'typescript', {blockKey: 'ttl-3', isIncomplete: false});
  assert.ok(third);
  assert.equal(spawned, 2);
  assert.ok(sent[0]?.resolvedThemes?.length, 'respawned worker receives themes from main-thread cache');
  assert.ok(sent[0]?.resolvedLanguages?.length, 'respawned worker receives grammar from main-thread cache');
});
