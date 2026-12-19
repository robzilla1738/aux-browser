// The offscreen page made again when it is gone (notify.ts): two asks that find it gone together share one making, whether
// they play a sound or reach the extension's local storage.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createNotifier, createOffscreenPage, OFFSCREEN, pageStorageThrough, READY_LIMIT_MS} from './notify.ts';

/** A page that is not there until made, answering as `answer` does; the browser refuses a second one. */
function offscreen(answer: (message: Record<string, unknown>) => unknown) {
  let made = 0, isUp = false;
  const sent: object[] = [];
  const page = createOffscreenPage({
    send: async message => (isUp ? (sent.push(message), answer(message as Record<string, unknown>)) : undefined),
    createDocument: async () => {
      if (++made > 1) throw new Error('Only a single offscreen document may be created.');
      setTimeout(() => { isUp = true; page.pageReady(); }, 5);
    },
    closeDocument: async () => {},
    // The pauses between asks pass at once; the wait for the page to say it is ready never runs out here.
    timer: (fire, ms) => (ms < READY_LIMIT_MS ? void setTimeout(fire, 0) : undefined, () => {}),
  });
  return {page, sent, made: () => made};
}

test('two requests that find the notification page gone make it once, and both are answered by it', async () => {
  const {page, sent, made} = offscreen(() => ({ok: true}));
  const notifier = createNotifier({
    page,
    createNotification: async () => assert.fail('the page plays the sounds'),
    iconUrl: 'icon.png',
    clicks: {read: async () => ({}), update: async change => change({})},
    uuid: () => 'n1',
    askSystemOnce: async () => undefined,
    warn: () => {},
  });
  const played = await Promise.all([notifier.play({sound: 'success'}), notifier.play({sound: 'needs-attention'})]);
  assert.deepEqual([played, made(), sent.length], [[{ok: true}, {ok: true}], 1, 2]);
});

test('the extension\'s local storage is reached through the same page, made on demand; a key it refuses is an error', async () => {
  const kept: Record<string, string> = {};
  const {page, sent, made} = offscreen(message => (message.type === 'extension-page-storage:set' ? ((kept[message.key as string] = message.value as string), {ok: true})
    : message.key === 'theme' ? {error: 'theme is not a setting Aux keeps.'} : {value: kept[message.key as string] ?? null}));
  const storage = pageStorageThrough(page);
  await storage.set({'aux.new-tab.omnibox-mode.v2': 'ask'});
  assert.deepEqual(await storage.get('aux.new-tab.omnibox-mode.v2'), {'aux.new-tab.omnibox-mode.v2': 'ask'});
  await assert.rejects(storage.get('theme'), /not a setting Aux keeps/);
  assert.deepEqual([made(), sent[0]], [1, {type: 'extension-page-storage:set', key: 'aux.new-tab.omnibox-mode.v2', value: 'ask'}]);
  assert.ok(OFFSCREEN.reasons.includes('LOCAL_STORAGE'));
});
