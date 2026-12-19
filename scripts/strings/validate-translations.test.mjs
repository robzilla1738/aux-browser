import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {applyDaemonTranslations, toTemplateLiteral} from './merge-daemon-translations.mjs';
import {
  checkGermanDu,
  checkXtbXml,
  isSuspiciousUntranslated,
  parseIcuPlural,
  validateDaemonTables,
  validateDaemonTranslationFile,
  validateExtensionCatalog,
  validateNativeEntry,
  validateNativeMap,
} from './validate-translations.mjs';

test('extension catalog validation catches key parity, order, placeholders, markup, script hygiene, and leftovers', () => {
  const en = {
    'own.0000000001': 'Settings',
    'own.0000000002': 'Open {1} in {2}',
    'own.0000000003': 'Run `aux status` to inspect.',
    'own.0000000004': 'Line one.\nLine two.',
    'own.0000000005': 'Choose a provider allowed in this Project.',
    'own.0000000006': 'Aux CLI',
    'own.0000000007': 'Command+Shift+T',
    'own.0000000008': 'AGENTS.md',
  };

  // Valid Russian catalog
  const goodRu = {
    'own.0000000001': 'Настройки',
    'own.0000000002': 'Открыть {1} в {2}',
    'own.0000000003': 'Выполните `aux status` для проверки.',
    'own.0000000004': 'Первая строка.\nВторая строка.',
    'own.0000000005': 'Выберите провайдера, разрешённого в этом проекте.',
    'own.0000000006': 'Aux CLI',
    'own.0000000007': 'Command+Shift+T',
    'own.0000000008': 'AGENTS.md',
  };
  const ok = validateExtensionCatalog(en, 'ru', goodRu, {strictUntranslated: true});
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.warnings, []);

  // Key order mismatch
  const wrongOrder = {
    'own.0000000002': goodRu['own.0000000002'],
    'own.0000000001': goodRu['own.0000000001'],
    'own.0000000003': goodRu['own.0000000003'],
    'own.0000000004': goodRu['own.0000000004'],
    'own.0000000005': goodRu['own.0000000005'],
    'own.0000000006': goodRu['own.0000000006'],
    'own.0000000007': goodRu['own.0000000007'],
    'own.0000000008': goodRu['own.0000000008'],
  };
  assert.match(validateExtensionCatalog(en, 'ru', wrongOrder).errors[0]?.message ?? '', /key order differs/);

  // Broken placeholders, code span, newline, transliterated brand, untranslated English
  const brokenRu = {
    'own.0000000001': 'Налаштування ї', // Ukrainian letter in Russian!
    'own.0000000002': 'Открыть {1} в $2',
    'own.0000000003': 'Выполните `aux статус` для проверки.',
    'own.0000000004': 'Первая строка.\\nВторая строка.',
    'own.0000000005': 'Choose a provider allowed in this Project.',
    'own.0000000006': 'Аукс CLI',
    'own.0000000007': 'Command+Shift+T',
    'own.0000000008': 'AGENTS.md',
  };
  const bad = validateExtensionCatalog(en, 'ru', brokenRu, {strictUntranslated: true});
  const messages = bad.errors.map(e => `${e.key}:${e.message}`).join('\n');
  assert.match(messages, /Ukrainian-only Cyrillic letter/);
  assert.match(messages, /placeholders differ/);
  assert.match(messages, /Chromium-style \$N/);
  assert.match(messages, /inline code spans altered/);
  assert.match(messages, /newline count differs/);
  assert.match(messages, /literal escaped \\n/);
  assert.match(messages, /possible untranslated English/);
  assert.match(messages, /transliterated brand name "Aux"/);
});

test('script hygiene catches Farsi glyphs in Arabic and Russian letters in Ukrainian', () => {
  const en = {'own.1': 'Open settings'};
  const badAr = validateExtensionCatalog(en, 'ar', {'own.1': 'افتح الإعدادات ی ک'});
  assert.match(badAr.errors[0]?.message ?? '', /Farsi\/Urdu glyph/);

  const badUk = validateExtensionCatalog(en, 'uk', {'own.1': 'Открыть настройки'});
  assert.match(badUk.errors[0]?.message ?? '', /Russian-only Cyrillic letter/);

  const goodUk = validateExtensionCatalog(en, 'uk', {'own.1': 'Відкрити налаштування'});
  assert.deepEqual(goodUk.errors, []);

  // Finnish & Czech inflected short brand labels must pass; truly dropped brand must fail.
  const brandEn = {'own.ask': 'Ask Aux', 'own.set': 'Aux settings', 'own.with': 'With Aux'};
  assert.deepEqual(validateExtensionCatalog(brandEn, 'fi', {
    'own.ask': 'Kysy Auxilta',
    'own.set': 'Auxin asetukset',
    'own.with': 'Auxilla',
  }, {strictUntranslated: true}).errors, []);
  assert.deepEqual(validateExtensionCatalog(brandEn, 'cs', {
    'own.ask': 'Zeptat se Auxu',
    'own.set': 'Nastavení Auxu',
    'own.with': 'S Auxem',
  }, {strictUntranslated: true}).errors, []);
  const droppedFi = validateExtensionCatalog({'own.ask': 'Ask Aux'}, 'fi', {'own.ask': 'Kysy apua'});
  assert.match(droppedFi.errors[0]?.message ?? '', /dropped brand name "Aux"/);
});

test('ICU plural parser and native .xtb validation catch broken XML, placeholders, plurals, and branding leaks', () => {
  const enPlural = '{COUNT, plural, =0 {No unread mail} =1 {1 unread} other {# unread}}';
  assert.deepEqual([...parseIcuPlural(enPlural).branches.keys()], ['=0', '=1', 'other']);

  // Valid Russian ICU plural with all CLDR categories
  const goodRu = '{COUNT, plural, =0 {Нет непрочитанных писем} one {# непрочитанное} few {# непрочитанных} many {# непрочитанных} other {# непрочитанных}}';
  const ok = validateNativeEntry('IDS_AUX_APP_PREVIEW_UNREAD', enPlural, goodRu, 'ru', {strictUntranslated: true});
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.warnings, []);

  // Translated plural keyword & invalid selector
  const badIcu = validateNativeEntry('IDS_AUX_APP_PREVIEW_UNREAD', enPlural, '{COUNT, множественное, другое{# непрочитанных}}', 'ru');
  assert.ok(badIcu.errors.some(e => /invalid ICU message type/.test(e.message)));

  // Changed variable name & missing # in other
  const wrongVar = validateNativeEntry('IDS_AUX_APP_PREVIEW_UNREAD', enPlural, '{N, plural, other{непрочитанных}}', 'ru');
  assert.ok(wrongVar.errors.some(e => /ICU variable name changed/.test(e.message)));
  assert.ok(wrongVar.errors.some(e => /missing "#" count placeholder/.test(e.message)));

  // XML checks: unclosed <ph>, unescaped &
  assert.ok(checkXtbXml('Share with <ph name="SPACE">').errors.some(e => /self-closing/.test(e)));
  assert.ok(checkXtbXml('Cookies & site data').errors.some(e => /unescaped "&"/.test(e)));
  assert.deepEqual(checkXtbXml('Cookies &amp; site data <ph name="NAME" />').errors, []);

  // Unreplaced Chrome & Chromium leaks (including 4+ word strings) vs allowed Chrome Web Store
  const leakChrome = validateNativeEntry('IDS_TEST', 'Open in Aux', 'Ouvrir dans Chrome', 'fr');
  assert.ok(leakChrome.errors.some(e => /unreplaced "Chrome"\/"Chromium"/.test(e.message)));
  const leakChromium = validateNativeEntry('IDS_TEST_CR', 'Open this page in Aux now', 'Открыть эту страницу в Chromium сейчас', 'ru');
  assert.ok(leakChromium.errors.some(e => /unreplaced "Chrome"\/"Chromium"/.test(e.message)));
  const allowedStore = validateNativeEntry('IDS_STORE', 'Remove from Aux. Violates Chrome Web Store policy.', 'Aus Aux entfernen. Verstößt gegen Chrome Web Store-Richtlinien.', 'de');
  assert.deepEqual(allowedStore.errors, []);

  // ICU plural containing <ph name="SPACE">{SPACE}<ex>Work</ex></ph> must not treat {SPACE} inside <ph> as a bare ICU variable.
  const enPhPlural = '{STAYED, plural, =1 {Moved to <ph name="SPACE">{SPACE}<ex>Work</ex></ph>. 1 tab couldn’t move.} other {Moved to <ph name="SPACE">{SPACE}<ex>Work</ex></ph>. # tabs couldn’t move.}}';
  const goodHePhPlural = '{STAYED, plural, =1 {הועבר אל <ph name="SPACE" />. כרטיסייה אחת לא הועברה.} one {הועבר אל <ph name="SPACE" />. כרטיסייה # לא הועברה.} two {הועבר אל <ph name="SPACE" />. 2 כרטיסיות לא הועברו.} other {הועבר אל <ph name="SPACE" />. # כרטיסיות לא הועברו.}}';
  assert.deepEqual(validateNativeEntry('IDS_AUX_ORG_MOVED_TO_SPACE_PARTIAL', enPhPlural, goodHePhPlural, 'he', {strictUntranslated: true}).errors, []);
});

test('validateNativeMap reports missing requested keys and checks provided translations', () => {
  const source = {
    IDS_ONE: {english: 'Open <ph name="NAME">$1<ex>Work</ex></ph>', missing: ['ru']},
    IDS_TWO: {english: 'Close window', missing: ['ru']},
  };
  const res = validateNativeMap(source, 'ru', {IDS_ONE: 'Открыть <ph name="NAME" />'}, {strictUntranslated: true});
  assert.deepEqual(res.errors, [{key: 'IDS_TWO', message: 'missing translation'}]);
});

test('isSuspiciousUntranslated ignores allowlisted brands/shortcuts/units and catches real English prose', () => {
  assert.equal(isSuspiciousUntranslated('Aux CLI', 'Aux CLI', 'ru'), false);
  assert.equal(isSuspiciousUntranslated('Command+Shift+T', 'Command+Shift+T', 'ja'), false);
  assert.equal(isSuspiciousUntranslated('{1} × {2} CSS px', '{1} × {2} CSS px', 'ar'), false);
  assert.equal(isSuspiciousUntranslated('Choose a provider allowed in this Project.', 'Choose a provider allowed in this Project.', 'nl'), true);
  assert.equal(isSuspiciousUntranslated('Choose a provider allowed in this Project.', 'Choose a provider allowed in this Project.', 'ar'), true);
  assert.equal(isSuspiciousUntranslated('Open settings', 'Open settings', 'ru'), true);
});

test('validateDaemonTables passes on current daemon tables', async () => {
  const res = await validateDaemonTables();
  assert.deepEqual(res.errors, []);
});

test('German du checker catches formal Sie/Ihr without false positives on plural/feminine Sie', () => {
  assert.match(checkGermanDu('Öffnen Sie die Einstellungen.', 'Open Settings.') ?? '', /formal German/);
  assert.match(checkGermanDu('Wenn Sie fortfahren, wird Ihr Konto getrennt.', 'If you continue, your account will disconnect.') ?? '', /formal German/);
  assert.match(checkGermanDu('Sie können das später ändern.', 'You can change this later.') ?? '', /formal German/);
  assert.equal(checkGermanDu('Sie werden auch auf deinen anderen Macs gelöscht.', 'They’re also deleted from your other Macs.'), null);
  assert.equal(checkGermanDu('Das ist keine Bereichsdatei: Sie ist kein JSON.', 'This isn’t a Spaces file: it isn’t JSON.'), null);
});

test('validateNativeMap supports native-source-strings.json schema and catches support.google.com leaks', () => {
  const nativeSource = {
    messages: [
      {key: 'IDS_ONE', english: 'Learn more at https://withaux.com/docs', needed_locales: ['ru']},
      {key: 'IDS_TWO@123', english: 'Close <ph name="NAME">$1<ex>Work</ex></ph>', needed_locales: ['ru']},
    ],
  };
  const bad = validateNativeMap(nativeSource, 'ru', {
    IDS_ONE: 'Подробнее: https://support.google.com/chrome',
  }, {strictUntranslated: true});
  assert.ok(bad.errors.some(e => e.key === 'IDS_TWO@123' && /missing translation/.test(e.message)));
  assert.ok(bad.errors.some(e => e.key === 'IDS_ONE' && /support\.google\.com/.test(e.message)));
});

test('validateDaemonTranslationFile checks exact 19-key coverage and placeholder parity', () => {
  const daemonSource = {
    files: {
      'handoff.ts': {strings: [{key: 'handoff.title', english: 'Aux needs you'}]},
      'rpc.mjs': {strings: [{key: 'model-rerouted.sentence1', english: '{product} moved this turn from {wanted} to {ran}.'}]},
    },
  };
  const ok = validateDaemonTranslationFile(daemonSource, 'ru', {
    'handoff.title': 'Aux нужна ваша помощь',
    'model-rerouted.sentence1': '{product} перенёс этот ход с {wanted} на {ran}.',
  });
  assert.deepEqual(ok.errors, []);
  const bad = validateDaemonTranslationFile(daemonSource, 'ru', {
    'handoff.title': 'Aux needs you',
    'model-rerouted.sentence1': '{product} перенёс ход на {ran}.',
  });
  assert.ok(bad.errors.some(e => e.key === 'handoff.title' && /untranslated/.test(e.message)));
  assert.ok(bad.errors.some(e => e.key === 'model-rerouted.sentence1' && /placeholders differ/.test(e.message)));
});

test('merge-daemon-translations formats and upserts entries into handoff.ts and rpc.mjs idempotently', () => {
  assert.equal(toTemplateLiteral("{product} can't use `{wanted}`.", ['product', 'wanted']), "`${p} can't use \\`${n.wanted}\\`.`");
  assert.throws(() => toTemplateLiteral('{product} only', ['product', 'wanted']), /missing required placeholder \{wanted\}/);
  assert.throws(() => toTemplateLiteral('{product} {bogus}', ['product']), /unexpected placeholder \{bogus\}/);

  const handoffSrc = readFileSync(new URL('../../apps/daemon/src/browse/handoff.ts', import.meta.url), 'utf8');
  const rpcSrc = readFileSync(new URL('../../apps/daemon/src/provider-cli/rpc.mjs', import.meta.url), 'utf8');
  const sample = {
    'handoff.title': 'Aux צריך אותך',
    'handoff.continue': 'המשך',
    'handoff.stop': 'עצור',
    'model-not-offered.title': 'Aux השתמש במודל אחר',
    'model-not-offered.sentence1': '{product} אינו מציע את {wanted}.',
    'model-not-offered.sentence2': 'סבב זה רץ על {ran}.',
    'model-rerouted.title': 'מודל אחר ענה',
    'model-rerouted.sentence1': '{product} העביר את הסבב מ-{wanted} אל {ran}.',
    'login-moved.title': 'Aux העביר את הצ׳אט להתחברות אחרת',
    'login-moved.sentence1_limit': '{product} הגיע למגבלת השימוש של התוכנית ב-{from}, ולכן הצ׳אט ממשיך עם {to}.',
    'login-moved.sentence1_signed_out': '{product} אינו מחובר ב-{from}, ולכן הצ׳אט ממשיך עם {to}.',
    'images-left-out.title': 'Aux השמיט תמונה',
    'images-left-out.sentence1': '{product} אינו מקבל תמונות, ולכן Aux שלח את ההודעה בלעדיהן.',
    'work-moved.title': 'Aux העביר את קובצי הצ׳אט',
    'work-moved.sentence1': 'מה ש-{product} יצר קודם היה בתיקייה פרטית של Aux, ולכן Aux העביר זאת לתיקיית הצ׳אט.',
    'work-moved.sentence2_renamed': 'שמות קיימים נשמרו, ולכן אלה נוספו בשם חדש: {renamed}.',
    'work-moved.sentence3_environments': 'צור מחדש את סביבת Python {environments}: הסקריפטים שלה עדיין מצביעים למיקום הישן.',
    'extensions-off.title': 'התוספים שלך היו כבויים בסבב זה',
    'extensions-off.sentence1': '{product} לא הצליח לטעון את {extension}, ולכן Aux הריץ את הסבב ללא תוספי {product} שלך. תקן את הקובץ כדי להחזיר אותם.',
  };
  const first = applyDaemonTranslations(handoffSrc, rpcSrc, {he: sample});
  assert.match(first.handoff, /he: \{title: 'Aux צריך אותך', continue: 'המשך', stop: 'עצור'\},/);
  assert.match(first.rpc, /he: \['Aux השתמש במודל אחר'/);
  assert.match(first.rpc, /\$\{renames\(n\.renamed\)\}/);
  assert.match(first.rpc, /\$\{list\(n\.environments\)\}/);
  // Idempotent on second run
  const second = applyDaemonTranslations(first.handoff, first.rpc, {he: sample});
  assert.equal(second.handoff, first.handoff);
  assert.equal(second.rpc, first.rpc);
});
