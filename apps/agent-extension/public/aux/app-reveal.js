// The browser captures the incoming composer before starting the transition. A render-blocking module
// draws that composer and the first message before capture, only when New Tab created the chat.
(() => {
  const root = document.documentElement;
  const i18n = typeof chrome !== 'undefined' && chrome.i18n;
  const lang = (i18n && i18n.getUILanguage && i18n.getUILanguage()) || (typeof navigator !== 'undefined' ? navigator.language : '') || '';
  const norm = lang.trim().replace(/_/g, '-');
  if (norm) {
    const parts = norm.split('-').filter(Boolean);
    if (parts.length) {
      const p0 = parts[0].toLowerCase();
      parts[0] = p0 === 'iw' ? 'he' : p0 === 'in' ? 'id' : p0;
      root.lang = parts.join('-');
    }
  }
  const bidi = i18n && i18n.getMessage && i18n.getMessage('@@bidi_dir');
  root.dir = bidi === 'rtl' || bidi === 'ltr' ? bidi : /^(ar|ckb|dv|fa|he|iw|ps|sd|ug|ur|yi)(?:[-_]|$)/i.test(lang) ? 'rtl' : 'ltr';
  if (new URLSearchParams(location.search).get('opening') !== 'chat') return;
  const {chatEntry, chatStyles, chatPreloads} = document.currentScript.dataset;
  root.setAttribute('data-chat-opening', '');
  for (const href of (chatPreloads ?? '').split(' ').filter(Boolean)) {
    const preload = document.createElement('link');
    preload.rel = 'modulepreload';
    preload.href = href;
    document.head.append(preload);
  }
  for (const href of (chatStyles ?? '').split(' ').filter(Boolean)) {
    const sheet = document.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = href;
    sheet.blocking.add('render');
    document.head.append(sheet);
  }
  const script = document.createElement('script');
  script.type = 'module';
  script.src = chatEntry;
  script.blocking.add('render');
  script.addEventListener('error', () => {
    root.removeAttribute('data-chat-opening');
    dispatchEvent(new Event('aux-chat-opening-failed'));
  }, {once: true});
  document.head.append(script);
})();
