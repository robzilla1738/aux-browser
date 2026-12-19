import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {STRINGS, translator} from './strings.ts';

test("an own key is the catalog's hash of its English", () => {
  const wrong = Object.values(STRINGS).filter(([key, english]) => key.startsWith('own.') && key !== `own.${createHash('sha256').update(english).digest('hex').slice(0, 10)}`);
  assert.deepEqual(wrong, []);
});

test('a string comes from the catalog under its key with @ for dots, else in English', () => {
  const text = translator(name => ({'tabsearch@history': 'Verlauf', 'own@ff3f24cb3a': 'Einstellungen: {1}'})[name] ?? '');
  assert.deepEqual([text('sectionHistory'), text('sectionBookmarks'), text('settingsPage', 'Modelle')], ['Verlauf', 'Bookmarks', 'Einstellungen: Modelle']);
});
