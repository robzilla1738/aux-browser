// The catalog lookup: keys by the catalog's own rule, a translation when the catalog has one, slots filled.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {keyOf, senseKeyOf, sha256, t, tSense} from './t.ts';

test('the sha256 is the standard one, for any text', () => {
  for (const text of ['', 'Access', 'Delete “{1}”?', 'Résumé ✓ 日本 🙂', 'x'.repeat(200)]) assert.equal(sha256(text), createHash('sha256').update(text).digest('hex'));
});

test("a key is the catalog's own: the strings it already has come out under their keys", () => {
  const own = JSON.parse(readFileSync(new URL('../../build/catalog/own-en.json', import.meta.url), 'utf8')) as Record<string, string>;
  const sample = Object.entries(own).slice(0, 50);
  assert.deepEqual(sample.map(([, english]) => keyOf(english)), sample.map(([key]) => key));
});

test('the English without a catalog; the translation with one; values in their slots', () => {
  assert.equal(t('Delete {1}?', 'Plan'), 'Delete Plan?');
  const asked: string[] = [];
  Object.assign(globalThis, {chrome: {i18n: {getMessage: (name: string) => (asked.push(name), name === keyOf('Delete {1}?').replace('.', '@') ? '{1} löschen?' : '')}}});
  try {
    assert.deepEqual([t('Delete {1}?', 'Plan'), t('Not in the catalog')], ['Plan löschen?', 'Not in the catalog']);
    assert.equal(asked[0], keyOf('Delete {1}?').replace('.', '@'));
  } finally {
    delete (globalThis as {chrome?: unknown}).chrome;
  }
});

test('a word with two senses has a key and a translation for each; without a catalog both read as the word', () => {
  const own = (locale: string) => JSON.parse(readFileSync(new URL(`../../build/catalog/own-${locale}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  assert.notEqual(senseKeyOf('keyboard key', 'Period'), keyOf('Period'));
  assert.deepEqual([own('en')[senseKeyOf('keyboard key', 'Period')], own('de')[senseKeyOf('keyboard key', 'Period')], own('de')[keyOf('Period')]], ['Period', 'Punkt', 'Zeitraum']);
  assert.equal(tSense('keyboard key', 'Period'), 'Period');
  const german = own('de');
  Object.assign(globalThis, {chrome: {i18n: {getMessage: (name: string) => german[name.replace('@', '.')] ?? ''}}});
  try {
    assert.deepEqual([tSense('keyboard key', 'Period'), t('Period')], ['Punkt', 'Zeitraum']);
  } finally {
    delete (globalThis as {chrome?: unknown}).chrome;
  }
});
