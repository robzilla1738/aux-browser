import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {NEW_CHAT_ENTRY} from './sections.ts';
import {actionAddress, agentLine, buildOf, FOR_GOOD, releaseNotesAddress, whatsNew, isAtMost, isSigningRefusal, isVideo, needsFetch, nudgeToShow, showsBanner, staysHere, suggestedAgent, type ChangelogEntry} from './page-rules.ts';

const THEME = readFileSync(new URL('../../public/aux/newtab-theme.js', import.meta.url), 'utf8');

/** The root element's classes and attributes after the theme script ran in a page like this. */
function themed(page: {storage?: Record<string, string>; search?: string; isIncognito?: boolean; prefersDark?: boolean; storageThrows?: boolean}) {
  const classes: string[] = [];
  const attributes: Record<string, string> = {};
  vm.runInNewContext(THEME, {
    document: {documentElement: {classList: {add: (name: string) => void classes.push(name)}, setAttribute: (name: string, value: string) => void (attributes[name] = value)}},
    localStorage: {getItem: (key: string) => (page.storageThrows ? (() => { throw new Error('denied'); })() : (page.storage?.[key] ?? null))},
    location: {search: page.search ?? ''},
    matchMedia: () => ({matches: page.prefersDark ?? false}),
    chrome: {extension: {inIncognitoContext: page.isIncognito ?? false}},
    URLSearchParams,
  });
  return {classes, attributes};
}

test('the theme script draws the first frame in the stored theme and mode, the address’s mode first', () => {
  assert.deepEqual(themed({}), {classes: ['light'], attributes: {'data-aux-scheme': 'light', 'data-new-tab-mode': 'search'}});
  assert.deepEqual(themed({prefersDark: true, storage: {'aux.new-tab.omnibox-mode.v2': 'ask'}}), {classes: ['dark'], attributes: {'data-aux-scheme': 'dark', 'data-new-tab-mode': 'ask'}});
  assert.deepEqual(themed({prefersDark: true, storage: {theme: 'light', 'aux.new-tab.omnibox-mode.v2': 'ask'}, search: '?mode=search'}).attributes['data-new-tab-mode'], 'search');
  assert.deepEqual(themed({storage: {theme: 'dark', 'aux.new-tab.omnibox-mode.v2': 'nonsense'}, search: '?mode=other'}), {classes: ['dark'], attributes: {'data-aux-scheme': 'dark', 'data-new-tab-mode': 'search'}});
  assert.deepEqual(themed({storageThrows: true}).classes, ['light'], 'a profile that refuses storage still gets a frame');
});

/** What the theme script leaves on the root for a page opened on a history entry with this state. */
function opened(state: unknown) {
  const attributes: Record<string, string> = {};
  const style: Record<string, string> = {};
  vm.runInNewContext(THEME, {
    document: {documentElement: {classList: {add() {}}, setAttribute: (name: string, value: string) => void (attributes[name] = value), style: {setProperty: (name: string, value: string) => void (style[name] = value)}}},
    localStorage: {getItem: () => null},
    history: {state},
    location: {search: ''},
    matchMedia: () => ({matches: false}),
    URLSearchParams,
  });
  return {isNewChat: 'data-nt-new' in attributes, reveal: style['--aux-nt-reveal']};
}

test('opened on New chat\'s history entry, the first frame shows New chat with Home below the window; any other entry, Home', () => {
  assert.deepEqual(opened(NEW_CHAT_ENTRY), {isNewChat: true, reveal: '-1'});
  assert.deepEqual([opened(null), opened({auxNewTab: 'home'}), opened(undefined)].map(page => page.isNewChat), [false, false, false]);
});

test('the theme script localizes document.title before first paint when chrome.i18n provides New Tab', () => {
  const doc = {
    title: 'New Tab',
    documentElement: {classList: {add() {}}, setAttribute() {}},
  };
  vm.runInNewContext(THEME, {
    document: doc,
    localStorage: {getItem: () => null},
    location: {search: ''},
    matchMedia: () => ({matches: false}),
    chrome: {i18n: {getUILanguage: () => 'ja', getMessage: (name: string) => (name === 'own@b2f8fd6392' ? '新しいタブ' : '')}},
    URLSearchParams,
  });
  assert.equal(doc.title, '新しいタブ');
});

test('incognito is dark whatever is stored; a saved web sidebar reserves no space', () => {
  const open = {'aux:web-sidebar-state': 'open', 'aux.browserTabStyle.v2': 'horizontal'};
  assert.deepEqual(themed({isIncognito: true, storage: {theme: 'light', ...open}}), {classes: ['dark'], attributes: {'data-new-tab-incognito': '', 'data-aux-scheme': 'dark', 'data-new-tab-mode': 'search'}});
  assert.equal(themed({storage: open}).attributes['data-new-tab-sidebar'], undefined);
  assert.deepEqual([themed({storage: {...open, 'aux.browserTabStyle.v2': 'vertical'}}), themed({storage: {...open, 'aux:web-sidebar-state': 'closed'}})].map(page => 'data-new-tab-sidebar' in page.attributes), [false, false]);
});

test('the theme script preserves a native Space tint applied before first paint, syncs live scheme switches, and sets RTL direction', () => {
  function runWithDom(options: {initialClasses?: string[]; initialColorScheme?: string; storage?: Record<string, string>; prefersDark?: boolean; isIncognito?: boolean; uiLang?: string; bidiDir?: string}) {
    const classes = new Set<string>(options.initialClasses ?? []);
    const attributes: Record<string, string> = {};
    const style = {colorScheme: options.initialColorScheme ?? '', setProperty() {}};
    let onClassChange: (() => void) | undefined;
    const root: Record<string, unknown> = {
      lang: '',
      dir: '',
      style,
      classList: {
        add: (name: string) => void classes.add(name),
        remove: (name: string) => void classes.delete(name),
        contains: (name: string) => classes.has(name),
      },
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => void (attributes[name] = value),
    };
    vm.runInNewContext(THEME, {
      document: {documentElement: root},
      localStorage: {getItem: (key: string) => options.storage?.[key] ?? null},
      location: {search: ''},
      matchMedia: () => ({matches: options.prefersDark ?? false}),
      chrome: {
        extension: {inIncognitoContext: options.isIncognito ?? false},
        ...(options.uiLang || options.bidiDir
          ? {i18n: {getUILanguage: () => options.uiLang ?? 'en', getMessage: (k: string) => (k === '@@bidi_dir' ? (options.bidiDir ?? 'ltr') : '')}}
          : {}),
      },
      MutationObserver: class {
        constructor(cb: () => void) { onClassChange = cb; }
        observe(_target: unknown, opts: {attributeFilter?: string[]}) {
          assert.deepEqual([...(opts.attributeFilter ?? [])], ['class']);
        }
      },
      URLSearchParams,
    });
    return {
      classes: () => [...classes],
      attributes,
      root,
      style,
      /** Simulates aux_page_tint.cc switching the Space scheme live. */
      applyNativeTint(dark: boolean) {
        classes.delete(dark ? 'light' : 'dark');
        classes.add(dark ? 'dark' : 'light');
        style.colorScheme = dark ? 'dark' : 'light';
        onClassChange?.();
      },
    };
  }

  // Light Space on Dark macOS/localStorage: native tint wins from frame 1 without adding .dark.
  const lightSpace = runWithDom({initialClasses: ['light'], initialColorScheme: 'light', storage: {theme: 'dark'}, prefersDark: true});
  assert.deepEqual([lightSpace.classes(), lightSpace.attributes['data-aux-scheme']], [['light'], 'light']);

  // Live Space switch from Light Space to Dark Space (e.g. Tide dark in Main or Little Aux): data-aux-scheme follows.
  lightSpace.applyNativeTint(true);
  assert.deepEqual([lightSpace.classes(), lightSpace.attributes['data-aux-scheme']], [['dark'], 'dark']);

  // Dark Space on Light macOS/localStorage: native tint wins from frame 1 without adding .light.
  const darkSpace = runWithDom({initialClasses: ['dark'], initialColorScheme: 'dark', storage: {theme: 'light'}, prefersDark: false});
  assert.deepEqual([darkSpace.classes(), darkSpace.attributes['data-aux-scheme']], [['dark'], 'dark']);

  // Live switch back to Light Space keeps data-aux-scheme synced.
  darkSpace.applyNativeTint(false);
  assert.deepEqual([darkSpace.classes(), darkSpace.attributes['data-aux-scheme']], [['light'], 'light']);

  // Incognito still forces dark even if light was somehow set.
  const incognito = runWithDom({initialClasses: ['light'], isIncognito: true, prefersDark: false});
  assert.deepEqual([incognito.classes(), incognito.attributes['data-aux-scheme']], [['dark'], 'dark']);

  // RTL locales set dir="rtl" and normalized lang.
  const ar = runWithDom({uiLang: 'ar', bidiDir: 'rtl'});
  assert.deepEqual([ar.root.lang, ar.root.dir], ['ar', 'rtl']);
  const he = runWithDom({uiLang: 'iw_IL', bidiDir: 'rtl'});
  assert.deepEqual([he.root.lang, he.root.dir], ['he-IL', 'rtl']);
});

test('the agent line: nothing for 1.5 s, then "getting ready", then failed after 60 s or at once on a signing refusal', () => {
  const line = (waitedMs: number, more: {hasAccount?: boolean; isSigningRefused?: boolean} = {}) => agentLine({hasAccount: false, isSigningRefused: false, waitedMs, ...more});
  assert.deepEqual([line(0), line(1_499), line(1_500), line(59_999), line(60_000), line(100, {isSigningRefused: true}), line(90_000, {hasAccount: true})], ['nothing', 'nothing', 'preparing', 'preparing', 'failed', 'failed', 'chips']);
});

test('a hash route other than none or /new-tab hands the page over; a signing refusal is read from the failure or its causes', () => {
  assert.deepEqual(['', '#', '#/new-tab', '#/new-tab/', '#/new-tab?mode=ask', '#/u/4/settings', '#/u/4/tasks/c1/?x=1'].map(staysHere), [true, true, true, true, true, false, false]);
  const deep = (depth: number): Error => (depth === 0 ? new Error('Installation signing is unavailable') : new Error('request failed', {cause: deep(depth - 1)}));
  assert.deepEqual([isSigningRefusal(new Error('Failed to sign daemon auth challenge')), isSigningRefusal(deep(5)), isSigningRefusal(deep(6)), isSigningRefusal(new Error('sign in first')), isSigningRefusal(undefined)], [true, true, false, false, false]);
});

test('one nudge at a time: the coding agent’s for a provider that has one, else the default browser’s', () => {
  const state = {now: 1_000, codingAgentDismissedUntil: 0, defaultBrowserDismissedUntil: 0, areSettingsLoaded: true, defaultProvider: 'claude-code' as string | undefined, defaultBrowser: {isDefault: false, canSet: true, policyDisabled: false}};
  assert.deepEqual([suggestedAgent('aux'), suggestedAgent('openai-codex'), suggestedAgent('claude-code'), suggestedAgent('other'), suggestedAgent(undefined)], ['codex', 'codex', 'claude-code', undefined, 'codex']);
  // While the settings load, no nudge shows: the default browser's does not flash in first.
  assert.deepEqual([nudgeToShow({...state, areSettingsLoaded: false}), nudgeToShow({...state, areSettingsLoaded: false, defaultProvider: 'other'}), nudgeToShow({...state, defaultProvider: undefined})], [undefined, undefined, 'coding-agent']);
  assert.equal(nudgeToShow(state), 'coding-agent');
  assert.equal(nudgeToShow({...state, codingAgentDismissedUntil: FOR_GOOD}), 'default-browser');
  assert.equal(nudgeToShow({...state, defaultProvider: 'other'}), 'default-browser');
  const quiet = {...state, defaultProvider: 'other'};
  assert.deepEqual([nudgeToShow({...quiet, defaultBrowserDismissedUntil: 2_000}), nudgeToShow({...quiet, defaultBrowser: {isDefault: true, canSet: true, policyDisabled: false}}), nudgeToShow({...quiet, defaultBrowser: {isDefault: false, canSet: false, policyDisabled: true}}), nudgeToShow({...quiet, defaultBrowser: undefined})], [undefined, undefined, undefined, undefined]);
});

const DAY = 86_400_000;
const entry = (more: Partial<ChangelogEntry> = {}): ChangelogEntry => ({version: '1.2.0', date: new Date(10 * DAY).toISOString(), content: {title: 'New', description: 'Things'}, ...more});

test('versions compare number by number; one that is not dotted numbers matches only itself', () => {
  assert.deepEqual([isAtMost('1.2.0', '1.2.0'), isAtMost('1.2', '1.2.0'), isAtMost('1.10.0', '1.9.9'), isAtMost('1.9.9', '1.10.0'), isAtMost('2', '1.99'), isAtMost('1.0.0-577', '1.0.0-577'), isAtMost('1.0.0-577', '1.0.0')], [true, true, false, true, false, true, false]);
});

test('the update banner shows only inside its version and seven-day rules, and stays dismissed per version', () => {
  const context = {browserVersion: '1.2.0', manifestVersion: '3.0.0', now: 12 * DAY, dismissedVersion: undefined as string | undefined};
  assert.equal(showsBanner(entry(), context), true);
  assert.deepEqual(
    [showsBanner(entry(), {...context, dismissedVersion: '1.2.0'}), showsBanner(entry(), {...context, browserVersion: '1.1.9'}), showsBanner(entry({minVersion: '1.1.0'}), {...context, browserVersion: '1.1.9'}), showsBanner(entry({minBackgroundServiceVersion: '3.1.0'}), context), showsBanner(entry(), {...context, now: 17 * DAY + 1}), showsBanner(entry(), {...context, now: 17 * DAY}), showsBanner(undefined, context), showsBanner(entry(), {...context, browserVersion: undefined})],
    [false, false, true, false, false, true, false, false],
  );
  assert.deepEqual([needsFetch(undefined, 0), needsFetch({requestedAt: 0}, 3 * 3_600_000 - 1), needsFetch({requestedAt: 0}, 3 * 3_600_000)], [true, false, true]);
  assert.deepEqual([isVideo('https://x.y/a.MP4?v=1'), isVideo('https://x.y/a.webm'), isVideo('https://x.y/a.png'), isVideo('https://x.y/mp4')], [true, true, false, false]);
  assert.deepEqual([actionAddress(entry({content: {title: '', description: '', actionHref: 'main.html#/u/{accountId}/settings/model'}}), 4, 'settings'), actionAddress(entry(), 4, 'main.html#/u/{accountId}/settings')], ['main.html#/u/4/settings/model', 'main.html#/u/4/settings']);
});

test('What’s new shows once per build after an update, never on a new profile or an older build', () => {
  assert.equal(buildOf('1.0.0 (765)'), 765);
  assert.equal(buildOf('1.0.0'), undefined);
  assert.equal(whatsNew(765, 764, false), 'show');
  assert.equal(whatsNew(765, undefined, false), 'show'); // a profile from before the card
  assert.equal(whatsNew(765, 765, false), 'none');
  assert.equal(whatsNew(764, 765, false), 'none'); // an older build put back
  assert.equal(whatsNew(765, undefined, true), 'start'); // Aux 101 is due: it starts on this build
  assert.equal(whatsNew(765, 764, true), 'start');
  assert.equal(whatsNew(undefined, 764, false), 'none');
  assert.equal(releaseNotesAddress(765), 'https://withaux.com/download#build-765');
});
