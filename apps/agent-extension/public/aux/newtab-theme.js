(function () {
  var root = document.documentElement;
  var i18n = typeof chrome !== 'undefined' && chrome.i18n;
  var lang = (i18n && i18n.getUILanguage && i18n.getUILanguage()) || (typeof navigator !== 'undefined' ? navigator.language : '') || '';
  var norm = lang.trim().replace(/_/g, '-');
  if (norm) {
    var parts = norm.split('-').filter(Boolean);
    if (parts.length) {
      var p0 = parts[0].toLowerCase();
      parts[0] = p0 === 'iw' ? 'he' : p0 === 'in' ? 'id' : p0;
      root.lang = parts.join('-');
    }
  }
  var bidi = i18n && i18n.getMessage && i18n.getMessage('@@bidi_dir');
  root.dir = bidi === 'rtl' || bidi === 'ltr' ? bidi : /^(ar|ckb|dv|fa|he|iw|ps|sd|ug|ur|yi)(?:[-_]|$)/i.test(lang) ? 'rtl' : 'ltr';
  // Match own.b2f8fd6392 ("New Tab") before first paint so the tab title never flashes English in non-English locales.
  var newTabTitle = i18n && i18n.getMessage && i18n.getMessage('own@b2f8fd6392');
  if (newTabTitle) document.title = newTabTitle;
  var stored = function (key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  };
  var isIncognito = typeof chrome !== 'undefined' && !!(chrome.extension && chrome.extension.inIncognitoContext);
  if (isIncognito) root.setAttribute('data-new-tab-incognito', '');
  // Keep the centred field still between HTML and the first measured chips row.
  if (!isIncognito && root.style && root.style.setProperty) {
    var height = stored('aux.new-tab.suggestions-hidden') === '1' ? 0 : 32;
    var heightFor = function (key, fallback) {
      try {
        var size = JSON.parse(stored(key));
        if (Array.isArray(size) && size[0] === window.innerWidth && Number.isSafeInteger(size[1]) && size[1] >= 0) return size[1];
      } catch (_) {}
      return fallback;
    };
    height = heightFor('aux.new-tab.chips-size.v1', height);
    var notice = heightFor('aux.new-tab.notice-size.v1', 0);
    if (notice) root.style.setProperty('--aux-nt-first-notice', notice + 'px');
    if (height) {
      root.style.setProperty('--aux-nt-first-display', 'block');
      root.style.setProperty('--aux-nt-first-height', height + 'px');
    }
  }
  var hasClass = !!(root.classList && typeof root.classList.contains === 'function');
  var tintedScheme = function () {
    var cs = root.style && root.style.colorScheme;
    if (cs === 'dark' || cs === 'light') return cs;
    if (hasClass && root.classList.contains('dark')) return 'dark';
    if (hasClass && root.classList.contains('light')) return 'light';
    return '';
  };
  var tinted = isIncognito ? '' : tintedScheme();
  var theme = stored('theme');
  var isDark = isIncognito || (tinted ? tinted === 'dark' : theme === 'dark' ? true : theme === 'light' ? false : matchMedia('(prefers-color-scheme: dark)').matches);
  var scheme = isDark ? 'dark' : 'light';
  if (!tinted || isIncognito) {
    if (isIncognito && root.classList && typeof root.classList.remove === 'function') root.classList.remove('light');
    root.classList.add(scheme);
  }
  root.setAttribute('data-aux-scheme', scheme);
  // Keep data-aux-scheme aligned when native page tint updates root.classList after first paint
  // (e.g. prerender activation into another Space, or live Space switching in Main / Little Aux).
  if (!isIncognito && hasClass && typeof MutationObserver === 'function') {
    new MutationObserver(function () {
      var next = tintedScheme();
      if (next && root.getAttribute && root.getAttribute('data-aux-scheme') !== next) root.setAttribute('data-aux-scheme', next);
    }).observe(root, {attributes: true, attributeFilter: ['class']});
  }
  var asked = new URLSearchParams(location.search).get('mode');
  var saved = stored('aux.new-tab.omnibox-mode.v2');
  var mode = asked === 'ask' || asked === 'search' ? asked : saved === 'ask' || saved === 'search' ? saved : 'search';
  root.setAttribute('data-new-tab-mode', mode);
  // Opened on New chat's own history entry (a reload, Back or Forward from another page, a reopened tab): New chat is in
  // view from the first frame and Home waits below the window (first-frame.css). The state is NEW_CHAT_ENTRY in
  // src/newtab/sections.ts.
  try {
    if (history.state && history.state.auxNewTab === 'new-chat') {
      root.setAttribute('data-nt-new', '');
      root.style.setProperty('--aux-nt-reveal', '-1');
    }
  } catch (_) {}
})();
