// Copyright 2026 Aux Authors.
// Only the isolated world has a native message handler. Treat every page
// event as untrusted data. A command belongs to exactly one frame document.
(() => {
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  globalThis.auxMediaCommand = (documentId, action) => {
    if (documentId === id) dispatchEvent(new CustomEvent('aux-media-command', {detail: action}));
  };
  addEventListener('aux-media-state', event => {
    if (typeof event.detail !== 'string') return;
    let value;
    try { value = JSON.parse(event.detail); } catch { return; }
    if (typeof value?.title !== 'string') return;
    webkit.messageHandlers.media.postMessage({
      id, title: value.title, active: value.active === true, playing: value.playing === true,
      muted: value.muted === true, previous: value.previous === true, next: value.next === true,
      pip: value.pip === true,
    });
  });
})();
