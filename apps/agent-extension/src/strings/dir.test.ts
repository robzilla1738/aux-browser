// Document direction, locale normalization, RTL detection, and bidi isolation invariants (dir.ts, tokens.css).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {applyDocumentDirection, applyPreviewDirection, isElementRtl, isRtlLanguage, normalizeLanguageTag, uiDirection} from './dir.ts';

const readSource = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('normalizeLanguageTag canonicalizes underscores and legacy ISO 639-1 codes', () => {
  assert.equal(normalizeLanguageTag('ar_SA'), 'ar-SA');
  assert.equal(normalizeLanguageTag('iw'), 'he');
  assert.equal(normalizeLanguageTag('iw_IL'), 'he-IL');
  assert.equal(normalizeLanguageTag('in'), 'id');
  assert.equal(normalizeLanguageTag('in_ID'), 'id-ID');
  assert.equal(normalizeLanguageTag('pt_BR'), 'pt-BR');
  assert.equal(normalizeLanguageTag('es_419'), 'es-419');
  assert.equal(normalizeLanguageTag(''), undefined);
});

test('isRtlLanguage classifies RTL and all 25 supported LTR/RTL UI locales accurately', () => {
  for (const tag of ['ar', 'ar-SA', 'ar_EG', 'he', 'he-IL', 'iw', 'iw_IL', 'fa', 'fa-IR', 'ur', 'ur-PK']) {
    assert.equal(isRtlLanguage(tag), true, `expected ${tag} to be RTL`);
  }
  for (const tag of [
    'en', 'en-US', 'de', 'es', 'es-419', 'fr', 'it', 'ja', 'ko', 'pt-BR', 'pt-PT', 'zh-CN', 'zh-TW',
    'ru', 'uk', 'pl', 'tr', 'cs', 'nl', 'vi', 'id', 'in', 'sv', 'da', 'nb', 'no', 'fi', 'th', '',
  ]) {
    assert.equal(isRtlLanguage(tag), false, `expected ${tag} to be LTR`);
  }
});

test('uiDirection prefers @@bidi_dir and falls back to getUILanguage()', () => {
  assert.equal(uiDirection({getMessage: name => (name === '@@bidi_dir' ? 'rtl' : ''), getUILanguage: () => 'en'}), 'rtl');
  assert.equal(uiDirection({getMessage: name => (name === '@@bidi_dir' ? 'ltr' : ''), getUILanguage: () => 'ar'}), 'ltr');
  assert.equal(uiDirection({getMessage: () => '', getUILanguage: () => 'ar'}), 'rtl');
  assert.equal(uiDirection({getMessage: () => '', getUILanguage: () => 'he-IL'}), 'rtl');
  assert.equal(uiDirection({getMessage: () => '', getUILanguage: () => 'iw'}), 'rtl');
  assert.equal(uiDirection({getMessage: () => '', getUILanguage: () => 'th'}), 'ltr');
  assert.equal(uiDirection({getMessage: () => '', getUILanguage: () => 'ru'}), 'ltr');
  assert.equal(
    uiDirection({
      getMessage() {
        throw new Error('unavailable');
      },
      getUILanguage: () => 'ar',
    }),
    'rtl',
  );
});

test('applyDocumentDirection sets dir and canonical BCP-47 lang on the document root', () => {
  const browser = new Window();
  const root = browser.document.documentElement as unknown as HTMLElement;
  assert.equal(applyDocumentDirection(root, {i18n: {getMessage: () => '', getUILanguage: () => 'iw_IL'}}), 'rtl');
  assert.equal(root.dir, 'rtl');
  assert.equal(root.lang, 'he-IL');

  assert.equal(applyDocumentDirection(root, {i18n: {getMessage: () => 'rtl', getUILanguage: () => 'ar'}}), 'rtl');
  assert.equal(root.dir, 'rtl');
  assert.equal(root.lang, 'ar');

  assert.equal(applyDocumentDirection(root, {i18n: {getMessage: () => '', getUILanguage: () => 'th'}}), 'ltr');
  assert.equal(root.dir, 'ltr');
  assert.equal(root.lang, 'th');
});

test('applyPreviewDirection honors ?dir= and ?lang= overrides for preview testing', () => {
  const browser = new Window();
  const root = browser.document.documentElement as unknown as HTMLElement;
  assert.equal(applyPreviewDirection(root, '?dir=rtl&lang=ar'), 'rtl');
  assert.equal(root.dir, 'rtl');
  assert.equal(root.lang, 'ar');

  assert.equal(applyPreviewDirection(root, '?lang=he'), 'rtl');
  assert.equal(root.dir, 'rtl');
  assert.equal(root.lang, 'he');

  assert.equal(applyPreviewDirection(root, '?dir=ltr&lang=vi'), 'ltr');
  assert.equal(root.dir, 'ltr');
  assert.equal(root.lang, 'vi');
});

test('isElementRtl respects nearest dir ancestor including isolated LTR regions inside RTL documents', () => {
  const browser = new Window();
  browser.document.documentElement.dir = 'rtl';
  browser.document.body.innerHTML = '<div id="outer"><code id="code" dir="ltr"><span id="inside">x</span></code><span id="rtl-leaf">y</span></div>';
  const doc = browser.document;
  assert.equal(isElementRtl(doc.getElementById('rtl-leaf') as unknown as Element), true);
  assert.equal(isElementRtl(doc.getElementById('code') as unknown as Element), false);
  assert.equal(isElementRtl(doc.getElementById('inside') as unknown as Element), false);
});

test('every production and preview entry point wires document direction', () => {
  const productionEntries = [
    '../app/main.tsx',
    '../chat/page/main.tsx',
    '../feedback/main.tsx',
    '../frames/main.ts',
    '../minipopup/main.tsx',
    '../newtab/editor-entry.ts',
    '../settings/main.tsx',
    '../setup/main.tsx',
    '../tab-search/main.tsx',
    '../widgets/sidebar-entry.tsx',
  ];
  for (const entry of productionEntries) {
    assert.match(readSource(entry), /\bapplyDocumentDirection\(/, `${entry} must call applyDocumentDirection()`);
  }
  const previewEntries = [
    '../preview/main.ts',
    '../app/preview/main.tsx',
    '../chat/preview/main.tsx',
    '../frames/preview/main.ts',
    '../minipopup/preview/main.tsx',
    '../newtab/preview/main.tsx',
    '../settings/preview/main.tsx',
    '../setup/preview/main.tsx',
    '../tab-search/preview/main.tsx',
  ];
  for (const entry of previewEntries) {
    assert.match(readSource(entry), /\bapplyPreviewDirection\(/, `${entry} must call applyPreviewDirection()`);
  }
  // Pre-paint scripts set root dir/lang before first paint to prevent LTR->RTL flash.
  for (const prePaint of ['../../public/aux/newtab-theme.js', '../../public/aux/app-reveal.js']) {
    assert.match(readSource(prePaint), /@@bidi_dir/);
  }
});

test('technical UI surfaces keep explicit dir="ltr" isolation for shortcuts, codes, keys, paths, and URLs', () => {
  assert.match(readSource('../kit/Keycaps.tsx'), /<span className=\{className\} dir="ltr"/);
  assert.match(readSource('../tab-search/TabSearch.tsx'), /bar__keys[\s\S]*dir="ltr"/);
  assert.match(readSource('../settings/pages/HexColorField.tsx'), /dir="ltr" className="kit-input settings-theme-color__hex"/);
  assert.match(readSource('../settings/pages/Developers.tsx'), /className="settings-terminal-sample" dir="ltr"/);
  assert.match(readSource('../settings/pages/ProjectDialog.tsx'), /<small dir="ltr">\{path\}<\/small>/);
  assert.match(readSource('../setup/Auth.tsx'), /className="setup-slots" dir="ltr"/);
  assert.match(readSource('../setup/Auth.tsx'), /className="setup-recovery__grid" dir="ltr"/);
  assert.match(readSource('../settings/pages/Account.tsx'), /className="settings-user-code" dir="ltr"/);
  assert.match(readSource('../settings/pages/Account.tsx'), /className="settings-recovery__words" dir="ltr"/);
  assert.match(readSource('../chat/view/Citation.tsx'), /dir="ltr"/);
});

test('tokens.css mirrors only directional icons in RTL, isolates technical LTR elements, and tunes ar/th/vi typography', () => {
  const css = readSource('../tokens/tokens.css');
  // Directional icon mirroring rule present, non-directional icons excluded.
  const mirrorBlock = /:where\(([^)]+)\):dir\(rtl\)\s*\{\s*scale:\s*-1 1;\s*\}/.exec(css)?.[1] ?? '';
  for (const directional of ['.lucide-chevron-left', '.lucide-chevron-right', '.lucide-arrow-left', '.lucide-arrow-right', '.lucide-external-link']) {
    assert.ok(mirrorBlock.includes(directional), `missing RTL mirror for ${directional}`);
  }
  for (const nonDirectional of ['.lucide-check', '.lucide-clock', '.lucide-search', '.lucide-play', '.lucide-code-2', '.lucide-corner-down-left']) {
    assert.ok(!mirrorBlock.includes(nonDirectional), `must not mirror non-directional icon ${nonDirectional}`);
  }
  // Global bidi isolation for technical code/keycap/url/email/password elements.
  assert.match(css, /:where\(\.aux-ltr, pre, code, kbd, samp, input\[type='url'\], input\[type='email'\], input\[type='password'\]\)\s*\{\s*direction: ltr;\s*unicode-bidi: isolate;\s*\}/);
  // Script typography rules scoped by :lang() so LTR Latin layouts remain untouched.
  assert.match(css, /:root:lang\(vi\)\s*\{[^}]*--aux-font:/);
  assert.match(css, /:root:lang\(th\)\s*\{[^}]*--aux-chat-line-height:/);
  assert.match(css, /:root:lang\(ar\)\s*\{[^}]*--aux-chat-line-height:/);
  assert.match(css, /:root:lang\(ar\)[^}]*letter-spacing:\s*0;/);
});
