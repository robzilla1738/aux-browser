import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLease} from './lease.ts';
import {createHandOffs, FIRST_MESSAGE_FRESH_MS, FIRST_MESSAGE_KEY} from './hand-offs.ts';
import {EXTENSION_ID} from './testing/fakes.ts';
import {world} from './testing/world.ts';

const PANEL = {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/aux-chat.html?frame=panel`};

async function booted() {
  const all = world();
  const life = all.boot();
  await life.worker.started;
  return {...all, life, first: (request: object, sender: object = PANEL) => life.send({type: 'aux-panel:first-message', ...request}, sender) as Promise<Record<string, unknown>>};
}

test("L6: the message typed while Aux starts is kept, taken once by that window's panel within 10 minutes, and put back after a failed queue", async () => {
  const {browser, life, first} = await booted();
  assert.deepEqual(await first({op: 'save', text: 'book the flight', windowId: 1}), {ok: true});
  assert.deepEqual(await first({op: 'save', text: '   ', windowId: 1}), {ok: false}, 'blank is not kept');
  assert.deepEqual(browser.session[FIRST_MESSAGE_KEY], {windowId: 1, text: 'book the flight', at: life.clock.now()});

  assert.deepEqual(await first({op: 'take', windowId: 2}), {ok: true}, "another window's panel finds nothing, and leaves it");
  assert.deepEqual(await first({op: 'take', windowId: 1}, {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/aux-app.html`}), {ok: false, error: 'Only the agent panel takes the first message.'});
  const [one, two] = await Promise.all([first({op: 'take', windowId: 1}), first({op: 'take', windowId: 1})]);
  assert.deepEqual([one, two], [{ok: true, text: 'book the flight'}, {ok: true}], 'never twice, even when two ask at once');
  assert.equal(FIRST_MESSAGE_KEY in browser.session, false);

  // The open chat's queue failed: kept for the next chance.
  assert.deepEqual(await first({op: 'put-back', text: 'book the flight', windowId: 1}), {ok: true});
  assert.deepEqual(await first({op: 'take', windowId: 1}, {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/sidepanel.html`}), {ok: true, text: 'book the flight'}, 'the side panel host counts as the panel too');

  await first({op: 'save', text: 'too late', windowId: 1});
  await life.clock.advance(FIRST_MESSAGE_FRESH_MS + 1);
  assert.deepEqual(await first({op: 'take', windowId: 1}), {ok: true}, 'older than 10 minutes: dropped');
  assert.equal(FIRST_MESSAGE_KEY in browser.session, false);
  assert.deepEqual(await first({op: 'take', windowId: 1}, {id: 'another-extension', url: 'https://example.com/'}), {ok: false, error: 'Only an Aux page may keep the first message.'});
});

test('questions typed while Side Chat starts remain with their own tab, including when two share a window', async () => {
  const {first} = await booted();
  await first({op: 'save', text: 'summarize the call', windowId: 1, tabId: 10});
  await first({op: 'save', text: 'view the page', windowId: 1, tabId: 11});
  assert.deepEqual(await first({op: 'take', windowId: 1, tabId: 12}), {ok: true});
  assert.deepEqual(await first({op: 'take', windowId: 1, tabId: 11}), {ok: true, text: 'view the page'});
  assert.deepEqual(await first({op: 'take', windowId: 1, tabId: 10}), {ok: true, text: 'summarize the call'});
});

test('a failed queue keeps the original prompt private when the tab changes Space', async () => {
  const storage = new Map<string, unknown>();
  let space = 'personal';
  const panel = createHandOffs({
    spaceId: async () => space,
    lease: createLease({uuid: () => crypto.randomUUID(), isServiceWorker: true}),
    now: () => 20,
    session: {
      get: async key => ({[key]: storage.get(key)}),
      set: async items => { for (const [key, value] of Object.entries(items)) storage.set(key, value); },
      remove: async key => void storage.delete(key),
    },
  });
  await panel.saveFirstMessage('travel', 1, 23, space);
  assert.deepEqual(await panel.takeFirstMessage(1, 23, space), {text: 'travel'});
  space = 'work';
  await panel.putBackFirstMessage('travel', 1, 23, 'personal');
  assert.deepEqual(await panel.takeFirstMessage(1, 23, 'work'), {});
  assert.deepEqual(await panel.takeFirstMessage(1, 23, 'personal'), {}, 'stale panel');
  space = 'personal';
  assert.deepEqual(await panel.takeFirstMessage(1, 23, space), {text: 'travel'});
});
