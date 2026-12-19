import assert from 'node:assert/strict';
import {test} from 'node:test';
import {attach, createNotificationPage, type Platform, type Reply} from './page.ts';

type Shown = {title: string; options: {body: string; icon: string; tag: string; requireInteraction: boolean; silent: boolean}; onclick: (() => void) | null; onclose: (() => void) | null; isClosed: boolean};
type Sound = {mimeType: string; data: string};

/** The page over recording stand-ins for the system's notifications and the worker that has the browser play a sound. */
function page(options: {failsToPlay?: boolean; failsToShow?: boolean; play?: Promise<void>; storageThrows?: boolean} = {}) {
  const shown: Shown[] = [];
  const stored: Record<string, string> = {};
  const played: Sound[] = [];
  const sent: object[] = [];
  const warnings: string[] = [];
  const platform = {
    Notification: class {
      onclick = null;
      onclose = null;
      isClosed = false;
      title: string;
      options: Shown['options'];
      constructor(title: string, given: Shown['options']) {
        if (options.failsToShow) throw new Error('Notifications are blocked');
        this.title = title;
        this.options = given;
        shown.push(this);
      }
      close() {
        this.isClosed = true;
      }
    },
    packagedSound: async (name: string) => ({mimeType: 'audio/wav', data: `packaged-${name}`}),
    // The stand-in for the decoder: a kind the system does not read comes back as WAV.
    systemSound: async (sound: Sound) => (sound.mimeType === 'audio/ogg' ? {mimeType: 'audio/wav', data: `wav-of-${sound.data}`} : sound),
    sendMessage: async (message: {type: string; sound: Sound}) => {
      if (message.type !== 'extension-notification:play-alert-sound') return void sent.push(message);
      played.push(message.sound);
      await options.play;
      return options.failsToPlay ? {ok: false, error: 'No audio device'} : {ok: true};
    },
    warn: (message: string) => void warnings.push(message),
    localStorage: {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => {
        if (options.storageThrows) throw new Error('The quota has been exceeded.');
        stored[key] = value;
      },
    },
  } as unknown as Platform;
  return {answer: createNotificationPage(platform), platform, shown, played, sent, warnings, stored};
}

const show = (more: object = {}) => ({type: 'extension-notification:show', notificationId: 'n1', title: 'Trip planned', body: 'Lisbon, three days\nFrom your chat', ...more});
const sound = (more: object = {}) => ({type: 'extension-notification:play-sound', requestId: 'r1', sound: 'success', ...more});

test('on load the page listens, then says it is ready, once', () => {
  const {platform} = page();
  const sent: object[] = [];
  let listeners = 0;
  attach({sendMessage: async message => void sent.push(message), onMessage: {addListener: () => void (sent.length === 0 && listeners++)}}, platform);
  assert.deepEqual([sent, listeners], [[{type: 'extension-notification:offscreen-ready'}], 1]);
  assert.doesNotThrow(() => attach({sendMessage: () => Promise.reject(new Error('no worker')), onMessage: {addListener() {}}}, platform));
});

test('the listener answers its own requests later and leaves every other message alone', async () => {
  const {platform} = page();
  let listener!: (message: unknown, sender: unknown, reply: (answer: Reply) => void) => boolean;
  attach({sendMessage: async () => {}, onMessage: {addListener: given => void (listener = given)}}, platform);
  const replies: Reply[] = [];
  assert.equal(listener(show(), {}, reply => void replies.push(reply)), true);
  assert.equal(listener({type: 'translate:selection'}, {}, reply => void replies.push(reply)), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies, [{notificationId: 'n1'}]);
});

test('a show request makes one notification with its title, body, tag and no icon of its own', async () => {
  const {answer, shown, played} = page();
  assert.deepEqual(await answer(show()), {notificationId: 'n1'});
  assert.deepEqual([shown.length, shown[0]?.title, played.length], [1, 'Trip planned', 0]);
  assert.deepEqual({...shown[0]?.options, icon: shown[0]?.options.icon.slice(0, 22)}, {body: 'Lisbon, three days\nFrom your chat', icon: 'data:image/gif;base64,', tag: 'n1', requireInteraction: false, silent: false});
  const {answer: second, shown: asked} = page();
  await second(show({requireInteraction: true, silent: true}));
  assert.deepEqual([asked[0]?.options.requireInteraction, asked[0]?.options.silent], [true, true]);
});

test('with a sound, the worker is handed the packaged file for the browser to play and the notification is silent', async () => {
  const {answer, shown, played} = page();
  await answer(show({sound: 'success'}));
  assert.deepEqual([played, shown[0]?.options.silent], [[{mimeType: 'audio/wav', data: 'packaged-success'}], true]);
});

test('a sound that cannot play is warned about; the notification still shows, with the system sound unless silent was asked', async () => {
  const failing = page({failsToPlay: true});
  assert.deepEqual(await failing.answer(show({sound: 'notification'})), {notificationId: 'n1'});
  assert.deepEqual([failing.shown[0]?.options.silent, failing.warnings.length], [false, 1]);
  const asked = page({failsToPlay: true});
  await asked.answer(show({sound: 'notification', silent: true}));
  assert.equal(asked.shown[0]?.options.silent, true);
});

test('a custom sound is handed over as it is, as "notification" when no name came; a kind the system does not read goes as WAV', async () => {
  const {answer, played} = page();
  await answer(show({customSound: {mimeType: 'audio/mpeg', data: 'QUJD'}}));
  await answer(sound({customSound: {mimeType: 'audio/ogg', data: 'T2dn'}}));
  assert.deepEqual(played, [{mimeType: 'audio/mpeg', data: 'QUJD'}, {mimeType: 'audio/wav', data: 'wav-of-T2dn'}]);

  const failing = page({failsToPlay: true});
  assert.deepEqual(await failing.answer(sound({customSound: {mimeType: 'audio/wav', data: 'AA=='}})), {error: 'No audio device'});
});

test('a sound request has the packaged file played and says ok; a worker that does not answer is an error', async () => {
  const {answer, played, shown, platform} = page();
  assert.deepEqual(await answer(sound({sound: 'notification'})), {ok: true});
  assert.deepEqual([played, shown.length], [[{mimeType: 'audio/wav', data: 'packaged-notification'}], 0]);
  platform.sendMessage = async () => undefined;
  assert.deepEqual(await answer(sound({requestId: 'r2'})), {error: 'The browser did not play the sound.'});
});

test('the same id again neither shows nor plays again and gets the first reply, during and after', async () => {
  let finish!: () => void;
  const {answer, shown, played} = page({play: new Promise<void>(resolve => (finish = resolve))});
  const first = answer(show({sound: 'success'}));
  const during = answer(show({sound: 'success', title: 'A retry'}));
  finish();
  assert.deepEqual([await first, await during, await answer(show()), shown.length, played.length], [{notificationId: 'n1'}, {notificationId: 'n1'}, {notificationId: 'n1'}, 1, 1]);
  assert.deepEqual([await answer(sound()), await answer(sound()), played.length], [{ok: true}, {ok: true}, 2]);
});

test('the last hundred ids of a kind are remembered, and an older one is acted on again', async () => {
  const {answer, shown} = page();
  for (let index = 0; index <= 100; index++) await answer(show({notificationId: `n${index}`}));
  await answer(show({notificationId: 'n100'}));
  await answer(show({notificationId: 'n1'}));
  assert.equal(shown.length, 101);
  await answer(show({notificationId: 'n0'}));
  assert.equal(shown.length, 102);
});

test('a click closes the notification and tells the worker only when there is somewhere to go', async () => {
  const {answer, shown, sent} = page();
  await answer(show({clickPath: '/u/0/tasks/abc', windowId: 7}));
  await answer(show({notificationId: 'n2'}));
  shown[0]?.onclick?.();
  shown[1]?.onclick?.();
  assert.deepEqual([shown.map(notification => notification.isClosed), sent], [[true, true], [{type: 'extension-notification:clicked', clickPath: '/u/0/tasks/abc', windowId: 7}]]);
});

test('a malformed request gets no reply', () => {
  const {answer, shown, played} = page();
  const malformed = [
    null,
    'extension-notification:show',
    {type: 'extension-notification:other'},
    show({title: undefined}),
    show({body: 5}),
    show({notificationId: undefined}),
    show({sound: 'ding'}),
    show({customSound: {mimeType: 'audio/wav'}}),
    show({customSound: 'data'}),
    sound({requestId: undefined}),
    sound({sound: undefined}),
    sound({sound: 'ding'}),
    sound({customSound: {data: 'AA=='}}),
  ];
  assert.deepEqual([malformed.map(message => answer(message)), shown.length, played.length], [malformed.map(() => undefined), 0, 0]);
});

test('a failure inside showing is an error reply, not a throw', async () => {
  const {answer} = page({failsToShow: true});
  assert.deepEqual(await answer(show()), {error: 'Notifications are blocked'});
});

test('a setting the shared list keeps in local storage is read and written; any other key, or a value that is not text, is not', async () => {
  const {answer, stored} = page();
  const get = (key: string) => answer({type: 'extension-page-storage:get', key});
  assert.deepEqual(await get('aux.new-tab.omnibox-mode.v2'), {value: null});
  assert.deepEqual(await answer({type: 'extension-page-storage:set', key: 'aux.new-tab.omnibox-mode.v2', value: 'ask'}), {ok: true});
  assert.deepEqual(await get('aux.new-tab.omnibox-mode.v2'), {value: 'ask'});
  assert.deepEqual(await answer({type: 'extension-page-storage:set', key: 'theme', value: 'dark'}), {error: 'theme is not a setting Aux keeps.'});
  assert.deepEqual(await get('aux.daemon-token'), {error: 'aux.daemon-token is not a setting Aux keeps.'});
  assert.equal(answer({type: 'extension-page-storage:set', key: 'aux.remember-permission-mode.v1', value: true}), undefined);
  assert.deepEqual(stored, {'aux.new-tab.omnibox-mode.v2': 'ask'});
  assert.deepEqual(await page({storageThrows: true}).answer({type: 'extension-page-storage:set', key: 'aux.chat-screen-reader.v1', value: 'steps'}), {error: 'The quota has been exceeded.'});
});

test('settings requests keep their order while the storage keys load', async () => {
  const {answer} = page();
  const key = 'aux.chat.details.time.v1';
  const get = () => answer({type: 'extension-page-storage:get', key});
  const set = (value: string) => answer({type: 'extension-page-storage:set', key, value});
  assert.deepEqual(await Promise.all([set('1'), get(), set('0'), get()]), [{ok: true}, {value: '1'}, {ok: true}, {value: '0'}]);
});

test('the settings tool reads the same width as a chat opened with a legacy preference', async () => {
  const {answer, stored} = page();
  const get = () => answer({type: 'extension-page-storage:get', key: 'aux.chat.width.v2'});
  stored['aux.chat.width.v1'] = 'wider';
  assert.deepEqual(await get(), {value: 'wider'});
  await answer({type: 'extension-page-storage:set', key: 'aux.chat.width.v2', value: 'default'});
  assert.deepEqual(await get(), {value: 'default'});
});
