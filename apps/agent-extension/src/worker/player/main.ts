// The tab preview player page over the real browser: `aux-tab-preview-player.html`.
// The card opens it with its parameters in the address: `?parentOrigin=…&targetId=…&title=…&analyzeTopTone=1`.
import {createPlayer, isFromCard, LIMITS, PORT} from './player.ts';
import {captureToneSampler} from '../../chat/live-view/capture-tones.ts';

declare const chrome: {runtime: {connect(info: {name: string}): {postMessage(message: object): void; onMessage: {addListener(listener: (message: unknown) => void): void}; onDisconnect: {addListener(listener: () => void): void}}}};

const query = new URLSearchParams(location.search);
const options = {
  parentOrigin: query.get('parentOrigin') ?? '',
  targetId: query.get('targetId') ?? '',
  title: query.get('title') || 'Browser tab preview',
  fitViewport: query.get('fit') === 'viewport',
  analyzeTopTone: query.get('analyzeTopTone') === '1' || query.get('analyzeTopTone') === 'true',
};
document.title = options.title;

const video = document.createElement('video');
video.muted = true;
video.playsInline = true;
video.setAttribute('aria-label', options.title);
video.hidden = true;
const still = document.createElement('canvas');
still.hidden = true;
still.setAttribute('aria-hidden', 'true');
document.body.append(video, still);
if (options.fitViewport) document.body.dataset.fit = 'viewport';
const frameSize = () => ({width: video.videoWidth, height: video.videoHeight});
const captureTones = captureToneSampler(options.fitViewport ? 'contain' : 'cover');

const player = createPlayer({
  options,
  // Only to the card that opened the player, never to "*".
  toCard: message => options.parentOrigin && window.parent.postMessage(message, options.parentOrigin),
  connect() {
    const port = chrome.runtime.connect({name: PORT});
    return {post: message => port.postMessage(message), onMessage: listener => port.onMessage.addListener(listener), onDisconnect: listener => port.onDisconnect.addListener(listener)};
  },
  async media(streamId) {
    // Chromium's tab capture source, by the id the worker was given for this tab.
    const media = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {mandatory: {chromeMediaSource: 'tab', chromeMediaSourceId: streamId, maxWidth: LIMITS.width, maxHeight: LIMITS.height, maxFrameRate: LIMITS.frameRate,
        // Without a minimum, Chromium's legacy tab constraint uses a fixed frame and inserts black bars.
        // Unequal min/max aspect ratios choose its adaptive resolution policy within these bounds.
        ...(options.fitViewport ? {minWidth: 16, minHeight: 16} : {}),
      }} as MediaTrackConstraints,
    });
    const [videoTrack] = media.getVideoTracks();
    return {
      media,
      stop: () => media.getTracks().forEach(track => track.stop()),
      onEnded(listener, signal) {
        if (!videoTrack || videoTrack.readyState === 'ended') listener();
        else videoTrack.addEventListener('ended', listener, {once: true, signal});
      },
    };
  },
  async show(stream, signal) {
    const {media} = stream as unknown as {media: MediaStream};
    video.srcObject = media;
    await video.play();
    if (video.srcObject !== media) return;
    // A static tab may send only its first frame. play() can resolve after that
    // frame is ready, so waiting unconditionally for the next one stalls it.
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) {
      await new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const callback = video.requestVideoFrameCallback(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        });
        function cancel() {
          video.cancelVideoFrameCallback(callback);
          reject(signal.reason);
        }
        signal.addEventListener('abort', cancel, {once: true});
      });
    }
    if (video.srcObject !== media) return;
    video.hidden = false;
    still.hidden = true;
    still.width = still.height = 0;
    return frameSize();
  },
  hide(keepFrame) {
    if (keepFrame && !video.hidden && video.videoWidth && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      const context = still.getContext('2d');
      if (context) {
        still.width = video.videoWidth;
        still.height = video.videoHeight;
        context.drawImage(video, 0, 0);
        still.hidden = false;
      }
    }
    video.hidden = true;
    video.srcObject = null;
    return !still.hidden;
  },
  captureTones: () => captureTones(video, frameSize(), {width: video.clientWidth, height: video.clientHeight}),
  isDocumentVisible: () => document.visibilityState === 'visible',
  timer(fire, ms) {
    const id = setTimeout(fire, ms);
    return () => clearTimeout(id);
  },
});

addEventListener('message', event => {
  if (isFromCard(event, {window: window.parent, origin: options.parentOrigin})) player.cardSays(event.data as {type?: unknown; live?: unknown});
});
video.addEventListener('resize', () => { if (!video.hidden) player.frameSizeChanged(frameSize()); });
document.addEventListener('visibilitychange', () => player.documentVisibilityChanged());
player.start();
