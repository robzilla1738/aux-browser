// Copyright 2026 Aux Authors.
// Run before page scripts. WebKit has no public API to invoke a site's
// Media Session handlers or resume an individual off-document Audio object.
// Keep those objects in the page. Only descriptive state leaves this world.
(() => {
  const session = navigator.mediaSession;
  const handlers = new Map();
  const watching = new WeakSet();
  const playing = new Set();
  const silenced = new WeakSet();
  let paused;
  let target;
  let muted = false;
  let hidden = false;
  let declaredPlayback = 'none';
  let last;

  function report() {
    const current = [...playing].reverse().find(
      el => (!el.muted || silenced.has(el)) && el.volume > 0 &&
        (el instanceof HTMLAudioElement || !el.audioTracks || el.audioTracks.length)
    );
    target = current || paused;
    // A site using Web Audio may publish only a controllable Media Session.
    const remote = !target && handlers.has('play') && handlers.has('pause') &&
      (declaredPlayback === 'playing' || declaredPlayback === 'paused');
    const meta = session?.metadata;
    const state = JSON.stringify({
      active: !hidden && !!(target || remote),
      playing: !!current || (remote && declaredPlayback === 'playing'),
      muted,
      title: [meta?.title, meta?.artist].filter(Boolean).join(' — '),
      previous: handlers.has('previoustrack'),
      next: handlers.has('nexttrack'),
      pip: target instanceof HTMLVideoElement && !target.disablePictureInPicture &&
        (document.pictureInPictureEnabled || !!target.webkitSupportsPresentationMode?.('picture-in-picture')),
    });
    if (state === last) return;
    last = state;
    dispatchEvent(new CustomEvent('aux-media-state', {detail: state}));
  }

  function syncMute(el) {
    if (muted && !el.muted) {
      silenced.add(el);
      el.muted = true;
    } else if (!muted && silenced.delete(el)) {
      el.muted = false;
    }
  }

  function changed(event) {
    const el = event.target;
    if (!event.isTrusted || !(el instanceof HTMLMediaElement)) return;
    watch(el);
    if (event.type === 'playing' && !el.paused) {
      syncMute(el);
      playing.add(el);
      if (el === paused || !el.muted || silenced.has(el)) paused = undefined;
    } else if (event.type === 'pause') {
      if (el === target && !el.ended && el.readyState > 0) paused = el;
      playing.delete(el);
    } else if (event.type === 'ended' || event.type === 'emptied' || event.type === 'error') {
      if (paused === el) paused = undefined;
      if (silenced.delete(el)) el.muted = false;
      playing.delete(el);
    } else if (event.type === 'volumechange' && (playing.has(el) || paused === el)) {
      syncMute(el);
    }
    report();
  }

  const events = ['playing', 'pause', 'ended', 'emptied', 'error', 'volumechange', 'loadedmetadata'];
  function watch(el) {
    if (watching.has(el)) return;
    watching.add(el);
    for (const name of events) el.addEventListener(name, changed);
  }
  for (const name of events) addEventListener(name, changed, true);

  // A detached player never bubbles events through the document. The
  // constructor also covers an autoplaying Audio without a call to play().
  window.Audio = new Proxy(Audio, {
    construct(ctor, args, type) {
      const el = Reflect.construct(ctor, args, type);
      watch(el);
      return el;
    },
  });
  const media = HTMLMediaElement.prototype;
  const play = media.play;
  media.play = function(...args) {
    if (this instanceof HTMLMediaElement) {
      watch(this);
      syncMute(this);
    }
    return play.apply(this, args);
  };

  if (session) {
    const proto = Object.getPrototypeOf(session);
    const register = proto.setActionHandler;
    proto.setActionHandler = function(action, handler) {
      const result = register.apply(this, arguments);
      if (this === session) {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
        report();
      }
      return result;
    };
    for (const field of ['metadata', 'playbackState']) {
      const property = Object.getOwnPropertyDescriptor(proto, field);
      if (!property?.configurable || !property.set) continue;
      Object.defineProperty(proto, field, {...property, set(value) {
        property.set.call(this, value);
        if (field === 'playbackState' && this === session) declaredPlayback = value;
        report();
      }});
    }
  }

  function command(action) {
    if (action === 'mute' || action === 'unmute') {
      muted = action === 'mute';
      for (const el of playing) syncMute(el);
      if (paused) syncMute(paused);
      report();
    } else if (action === 'pip' && target instanceof HTMLVideoElement) {
      if (document.pictureInPictureElement) return document.exitPictureInPicture();
      if (document.pictureInPictureEnabled) return target.requestPictureInPicture();
      target.webkitSetPresentationMode(target.webkitPresentationMode === 'picture-in-picture'
        ? 'inline' : 'picture-in-picture');
    } else if (handlers.has(action)) {
      return handlers.get(action)({action});
    } else if (action === 'play') {
      return target?.play();
    } else if (action === 'pause') {
      for (const el of playing) el.pause();
    }
  }

  addEventListener('aux-media-command', event => {
    Promise.resolve().then(() => command(event.detail)).catch(report);
  });
  addEventListener('pagehide', () => { hidden = true; report(); });
  addEventListener('pageshow', () => { hidden = false; last = undefined; report(); });
  report();
})();
