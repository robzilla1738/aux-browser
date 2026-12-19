// Run the bridge scripts from the binary inside separate synthetic document worlds.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const moduleBytes = readFileSync(process.argv[2]);
function embedded(file) {
  const bytes = readFileSync(new URL('../' + file, import.meta.url));
  const offset = moduleBytes.indexOf(bytes);
  assert.notEqual(offset, -1, file);
  assert.equal(moduleBytes.lastIndexOf(bytes), offset);
  return moduleBytes.subarray(offset, offset + bytes.length).toString();
}

const listeners = new Map();
function addEventListener(type, listener) {
  const handlers = listeners.get(type) ?? [];
  handlers.push(listener);
  listeners.set(type, handlers);
}
function dispatchEvent(event) {
  for (const callback of listeners.get(event.type) ?? []) callback(event);
}
const bus = {addEventListener, dispatchEvent, CustomEvent};
const states = [];
const relay = vm.createContext({
  ...bus, crypto, webkit: {messageHandlers: {media: {postMessage: state => states.push(state)}}},
});
vm.runInContext(embedded('MediaRelay.js'), relay);
for (const detail of [null, 'invalid', '{"title":1}', {title: 'ignored'}]) {
  dispatchEvent(new CustomEvent('aux-media-state', {detail}));
}
assert.equal(states.length, 0);
dispatchEvent(new CustomEvent('aux-media-state', {detail: '{"title":"test","active":1,"playing":"yes"}'}));
assert.equal(states[0].active, false);
assert.equal(states[0].playing, false);

class Session {
  setActionHandler() {}
  set playbackState(value) { this.status = value; }
  get playbackState() { return this.status; }
  set metadata(value) { this.data = value; }
  get metadata() { return this.data; }
}
class Media {
  muted = false;
  volume = 1;
  paused = true;
  readyState = 1;
  listeners = new Map();
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  signal(type) { this.listeners.get(type)?.({type, target: this, isTrusted: true}); }
  play() { this.paused = false; this.signal('playing'); }
  pause() { this.paused = true; this.signal('pause'); }
}
class Audio extends Media {}
class Video extends Media {
  requestPictureInPicture() { document.pictureInPictureElement = this; }
}
const document = {
  pictureInPictureEnabled: true,
  exitPictureInPicture() { this.pictureInPictureElement = null; },
};
const session = new Session();
const page = vm.createContext({
  ...bus, Audio, HTMLAudioElement: Audio, HTMLMediaElement: Media, HTMLVideoElement: Video,
  document, navigator: {mediaSession: session},
});
page.window = page;
vm.runInContext(embedded('Media.js'), page);
assert.equal(page.webkit, undefined);
assert.equal(page.auxMediaCommand, undefined);
const current = () => states.at(-1);
const id = current().id;
async function command(action, target = id) {
  relay.auxMediaCommand(target, action);
  await new Promise(resolve => setImmediate(resolve));
}

assert.equal(current().active, false);
session.metadata = {title: 'First', artist: 'Fixture'};
const audio = new page.Audio();
audio.play();
assert.ok(current().active && current().playing);
assert.equal(current().title, 'First — Fixture');
await command('pause', 'stale-document');
assert.ok(!audio.paused);
await command('pause');
assert.ok(audio.paused && current().active && !current().playing);
await command('play');
assert.ok(!audio.paused && current().playing);
const siteMuted = new page.Audio();
siteMuted.muted = true;
siteMuted.play();
await command('mute');
assert.ok(audio.muted && current().muted);
await command('unmute');
assert.ok(!audio.muted && siteMuted.muted);
siteMuted.signal('ended');

let next = 0;
session.setActionHandler('nexttrack', ({action}) => {
  assert.equal(action, 'nexttrack');
  next++;
});
assert.equal(current().next, true);
await command('nexttrack');
assert.equal(next, 1);
session.setActionHandler('nexttrack', null);
assert.equal(current().next, false);
dispatchEvent({type: 'pagehide'});
assert.equal(current().active, false);
dispatchEvent({type: 'pageshow'});
assert.equal(current().active, true);
audio.signal('ended');
assert.equal(current().active, false);

const video = new Video();
video.play();
assert.equal(current().pip, true);
await command('pip');
assert.equal(document.pictureInPictureElement, video);
await command('pip');
assert.equal(document.pictureInPictureElement, null);
video.signal('ended');
session.setActionHandler('play', () => { session.playbackState = 'playing'; });
session.setActionHandler('pause', () => { session.playbackState = 'paused'; });
session.playbackState = 'playing';
assert.ok(current().active && current().playing);
await command('pause');
assert.ok(current().active && !current().playing);
session.setActionHandler('play', null);
assert.equal(current().active, false);
console.log('Embedded media relay and page script passed detached audio, mute, stale command, metadata, track, visibility, video and session checks');
