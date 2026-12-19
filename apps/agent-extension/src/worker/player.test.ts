import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPlayer, isFromCard, LIMITS, type PlayerDeps} from './player/player.ts';
import type {CaptureTones} from '../chat/live-view/capture-tones.ts';
import {fakeClock, settle} from './testing/fakes.ts';

function playing(options: {analyzeTopTone?: boolean; draws?: boolean; mediaFails?: boolean; delayMedia?: boolean; tones?: CaptureTones; fitViewport?: boolean} = {}) {
  const clock = fakeClock(0);
  const card: object[] = [];
  const port: object[] = [];
  const stopped: string[] = [];
  let toPlayer = (_: unknown) => {};
  let disconnected = () => {};
  let isDocumentVisible = true;
  let frame = Promise.withResolvers<void>();
  const acquiring = Promise.withResolvers<void>();
  const tracks = new Map<string, EventTarget>();
  let isPainted = false;
  const deps: PlayerDeps = {
    options: {parentOrigin: 'chrome://tab-preview', targetId: 'target-2', title: 'Preview', analyzeTopTone: options.analyzeTopTone ?? false, fitViewport: options.fitViewport ?? false},
    toCard: message => void card.push(message),
    connect: () => ({post: message => void port.push(message), onMessage: listener => void (toPlayer = listener), onDisconnect: listener => void (disconnected = listener)}),
    async media(streamId) {
      if (options.mediaFails) throw new Error('NotAllowedError');
      if (options.delayMedia) await acquiring.promise;
      const track = new EventTarget();
      tracks.set(streamId, track);
      return {
        stop: () => void stopped.push(streamId),
        onEnded: (listener, signal) => track.addEventListener('ended', listener, {once: true, signal}),
      };
    },
    async show() {
      if (options.draws === false) await new Promise(() => {});
      await frame.promise;
      isPainted = true;
      if (options.fitViewport) return {width: 720, height: 512};
    },
    hide: keepFrame => !!keepFrame && isPainted,
    captureTones: () => options.tones ?? {},
    isDocumentVisible: () => isDocumentVisible,
    timer: clock.timer,
  };
  const player = createPlayer(deps);
  return {
    player, card, port, stopped, clock,
    worker: (message: object) => toPlayer(message),
    drawFirstFrame: () => frame.resolve(),
    endCapture: (streamId: string) => tracks.get(streamId)?.dispatchEvent(new Event('ended')),
    acquireMedia: () => acquiring.resolve(),
    newFrame: () => void (frame = Promise.withResolvers<void>()),
    hideDocument: () => ((isDocumentVisible = false), player.documentVisibilityChanged()),
    disconnect: () => disconnected(),
  };
}

test('on load: subscribe for the target, say not visible yet, tell the card it is ready', () => {
  const run = playing();
  run.player.start();
  assert.deepEqual(run.port, [{type: 'subscribe', targetId: 'target-2', visible: false}]);
  assert.deepEqual(run.card, [{type: 'aux.tab-preview.ready'}]);
});

test('live from the card: the worker hears visible; a stream id is played, and the card told once a frame is drawn', async () => {
  const run = playing();
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  assert.deepEqual(run.port.slice(1), [{type: 'visibility', visible: true}], 'only changes are sent');
  run.worker({type: 'stream-id', streamId: 's1', tabViewport: {width: 1280, height: 800}});
  await settle();
  assert.equal(run.card.length, 1, 'nothing drawn yet');
  run.drawFirstFrame();
  await settle();
  assert.deepEqual(run.card.at(-1), {type: 'aux.tab-preview.render-state', visible: true, topTone: null});
});

test('not live, or its own document hidden: it stops streaming and says so', async () => {
  const run = playing();
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 's1'});
  run.drawFirstFrame();
  await settle();
  run.hideDocument();
  assert.deepEqual(run.port.at(-1), {type: 'visibility', visible: false});
  run.worker({type: 'stream-id', streamId: 'late'});
  await settle();
  assert.deepEqual(run.stopped, ['s1']);
  assert.deepEqual(run.card.at(-1), {type: 'aux.tab-preview.render-state', visible: false, topTone: null});
});

test('a stream that draws nothing within 5 s is dropped and asked for again 2 s later', async () => {
  const run = playing({draws: false});
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 's1'});
  await run.clock.advance(LIMITS.firstFrameMs);
  assert.deepEqual(run.stopped, ['s1']);
  await run.clock.advance(LIMITS.retryMs);
  assert.deepEqual(run.port.at(-1), {type: 'retry'});
});

test('an unresponsive capture request times out and a late stream is stopped', async () => {
  const run = playing({delayMedia: true});
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 'late'});
  await run.clock.advance(LIMITS.firstFrameMs + LIMITS.retryMs);
  assert.deepEqual(run.port.at(-1), {type: 'retry'});
  run.acquireMedia();
  await settle();
  assert.deepEqual(run.stopped, ['late']);
});

test('a painted stream that ends is retried; an old stream cannot end its replacement', async () => {
  const run = playing({fitViewport: true});
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 'original'});
  run.drawFirstFrame();
  await settle();
  run.endCapture('original');
  assert.deepEqual(run.stopped, ['original']);
  assert.equal((run.card.at(-1) as {visible?: boolean}).visible, true, 'the last frame stays in place during recovery');
  await run.clock.advance(LIMITS.retryMs);
  assert.deepEqual(run.port.at(-1), {type: 'retry'});

  run.worker({type: 'stream-id', streamId: 'replacement'});
  await settle();
  run.worker({type: 'stream-id', streamId: 'current'});
  await settle();
  const requests = run.port.length;
  run.endCapture('replacement');
  await run.clock.advance(LIMITS.retryMs);
  assert.equal(run.port.length, requests, 'an ended event from a stopped track cannot restart the current stream');
  assert.deepEqual(run.stopped, ['original', 'replacement']);
});

test('a fallback stops; a closed tab is final but a missing target or media failure is retried', async () => {
  const refused = playing();
  refused.player.start();
  refused.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  refused.worker({type: 'fallback', reason: 'closed'});
  await refused.clock.advance(5_000);
  assert.equal(refused.port.some(message => (message as {type: string}).type === 'retry'), false);
  refused.worker({type: 'fallback', reason: 'no-tab'});
  await refused.clock.advance(LIMITS.retryMs);
  assert.deepEqual(refused.port.at(-1), {type: 'retry'});
  const requests = refused.port.length;
  refused.worker({type: 'fallback', reason: 'target-unavailable'});
  await refused.clock.advance(LIMITS.retryMs);
  assert.equal(refused.port.length, requests, 'the worker has run out of missing-target lookups');

  const failing = playing({mediaFails: true});
  failing.player.start();
  failing.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  failing.worker({type: 'stream-id', streamId: 's1'});
  await settle();
  await failing.clock.advance(LIMITS.retryMs);
  assert.deepEqual(failing.port.at(-1), {type: 'retry'});
});

test('the tone at each edge follows the image and remains with the stopped frame', async () => {
  const run = playing({analyzeTopTone: true, tones: {top: 'light', bottom: 'dark'}, fitViewport: true});
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 's1'});
  run.drawFirstFrame();
  await settle();
  await run.clock.advance(LIMITS.toneEveryMs);
  const last = {type: 'aux.tab-preview.render-state', visible: true, topTone: 'light', bottomTone: 'dark', frame: {width: 720, height: 512}};
  assert.deepEqual(run.card.at(-1), last);
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: false});
  assert.deepEqual(run.card.at(-1), last);
});

test('only the card may talk to the player: its window and its origin', () => {
  const card = {window: {}, origin: 'chrome://tab-preview'};
  assert.equal(isFromCard({source: card.window, origin: card.origin, data: {type: 'x'}}, card), true);
  assert.equal(isFromCard({source: {}, origin: card.origin, data: {}}, card), false);
  assert.equal(isFromCard({source: card.window, origin: 'https://evil.example', data: {}}, card), false);
});

test('the worker going away stops the stream and reconnects when the preview is still visible', async () => {
  const run = playing();
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 's1'});
  run.drawFirstFrame();
  await settle();
  run.disconnect();
  assert.deepEqual(run.stopped, ['s1']);
  await run.clock.advance(LIMITS.retryMs);
  assert.deepEqual(run.port.at(-1), {type: 'subscribe', targetId: 'target-2', visible: true});
});


test('the chat card freezes the last frame and stops streaming when a run ends', async () => {
  const run = playing({fitViewport: true});
  run.player.start();
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: true});
  run.worker({type: 'stream-id', streamId: 's1'});
  run.drawFirstFrame();
  await settle();
  run.player.frameSizeChanged({width: 560, height: 512});
  run.player.cardSays({type: 'aux.tab-preview.visibility', live: false});
  assert.deepEqual(run.stopped, ['s1']);
  assert.deepEqual(run.port.at(-1), {type: 'visibility', visible: false});
  assert.deepEqual(run.card.at(-1), {type: 'aux.tab-preview.render-state', visible: true, topTone: null, frame: {width: 560, height: 512}});
});

test('a closed or target-unavailable fallback notifies the card immediately with aux.tab-preview.closed', () => {
  const closed = playing();
  closed.player.start();
  closed.worker({type: 'fallback', reason: 'closed'});
  assert.deepEqual(closed.card.at(-1), {type: 'aux.tab-preview.closed', targetId: 'target-2'});

  const unavailable = playing();
  unavailable.player.start();
  unavailable.worker({type: 'fallback', reason: 'target-unavailable'});
  assert.deepEqual(unavailable.card.at(-1), {type: 'aux.tab-preview.closed', targetId: 'target-2'});
});
