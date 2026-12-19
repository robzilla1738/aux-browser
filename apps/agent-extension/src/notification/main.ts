import {SOUNDS} from '../platform/sounds.ts';
import {attach, type Runtime} from './page.ts';

declare const chrome: {runtime: Runtime};

attach(chrome.runtime, {
  Notification,
  packagedSound: async name => (await import('../platform/alert-sound.ts')).packagedSound(SOUNDS[name]),
  systemSound: async sound => {
    const {systemSound, decodeAudio} = await import('../platform/alert-sound.ts');
    return systemSound(sound, decodeAudio);
  },
  sendMessage: message => chrome.runtime.sendMessage(message),
  warn: (message, failure) => console.warn(message, failure),
  localStorage,
});
