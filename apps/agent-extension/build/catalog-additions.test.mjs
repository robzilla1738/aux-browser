import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {ALL_LOCALES, availableLocales, BASELINE_LOCALES, EXPECTED_LOCALE_FOLDERS, localesFolder} from './locales.mjs';
import {validateExtensionCatalog} from '../../../scripts/strings/validate-translations.mjs';

const CATALOG = path.join(import.meta.dirname, 'catalog');
const read = file => JSON.parse(readFileSync(path.join(CATALOG, file), 'utf8'));
const placeholders = text => (text.match(/\{\w+\}/g) ?? []).sort();
const BASELINE_SET = new Set(BASELINE_LOCALES);

test('every string an Aux page uses is in the catalog', () => {
  const output = execFileSync(process.execPath, [path.join(import.meta.dirname, 'catalog-additions.mjs')], {encoding: 'utf8'});
  assert.deepEqual(Object.keys(JSON.parse(output)), []);
});

test('ALL_LOCALES carries all 24 non-English UI locales using canonical Chrome _locales tags', () => {
  assert.equal(ALL_LOCALES.length, 24);
  assert.equal(new Set(ALL_LOCALES).size, 24);
  for (const required of ['he', 'nb', 'id', 'ar', 'ru', 'tr', 'pl', 'nl', 'vi', 'uk', 'sv', 'da', 'fi', 'th', 'cs']) {
    assert.ok(ALL_LOCALES.includes(required), `missing ${required}`);
  }
  for (const forbidden of ['en', 'iw', 'no', 'in', 'es-419', 'pt-PT']) {
    assert.ok(!ALL_LOCALES.includes(forbidden), `must not include ${forbidden} as an extension catalog`);
  }
});

test('every own catalog translates every own string, keeps placeholders/markup, and passes script checks', () => {
  const english = read('own-en.json');
  const active = availableLocales(CATALOG, {requireAll: true});
  assert.deepEqual(active, [...ALL_LOCALES], `expected all ${ALL_LOCALES.length} translated catalogs`);
  assert.deepEqual(Object.keys(localesFolder()).sort(), [...EXPECTED_LOCALE_FOLDERS], 'expected all 26 _locales folders');
  for (const locale of active) {
    const file = `own-${locale}.json`;
    const own = read(file);
    assert.deepEqual(Object.keys(english).filter(key => !own[key]), [], `${file} is missing strings`);
    assert.deepEqual(Object.keys(english).filter(key => String(placeholders(own[key])) !== String(placeholders(english[key]))), [], `${file} changes placeholders`);
    // Newly added locales (all 15 Tier 1-3 catalogs) enforce strict zero-untranslated-English checks.
    const report = validateExtensionCatalog(english, locale, own, {strictUntranslated: !BASELINE_SET.has(locale), checkGlossary: false});
    assert.deepEqual(report.errors, [], `${file} validation errors: ${report.errors.slice(0, 5).map(e => `${e.key}: ${e.message}`).join('; ')}`);
  }
});

test('the catalog holds no string the extension no longer uses, and every catalog holds the same keys in order', () => {
  // `node build/catalog-unused.mjs --write` removes what this lists from every catalog.
  const output = execFileSync(process.execPath, [path.join(import.meta.dirname, 'catalog-unused.mjs')], {encoding: 'utf8'});
  assert.deepEqual(Object.keys(JSON.parse(output)), []);
  const english = Object.keys(read('own-en.json'));
  const active = availableLocales(CATALOG);
  const files = readdirSync(CATALOG).filter(file => /^own-.+\.json$/.test(file));
  assert.equal(files.length, active.length + 1);
  for (const file of files) assert.deepEqual(Object.keys(read(file)), english, `${file} has other keys, or another order`);
});
