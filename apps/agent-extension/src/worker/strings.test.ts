// The worker's strings reach `_locales` only through a table the language pipeline reads (conformance, worker 1).
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdirSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {STRINGS, translator} from './strings.ts';

test("an own key is 'own.' and the English text's sha256, as the catalog names its own strings", () => {
  for (const [key, english] of Object.values(STRINGS))
    if (key.startsWith('own.')) assert.equal(key, `own.${createHash('sha256').update(english).digest('hex').slice(0, 10)}`, english);
});

test('the table is where the pipeline and build/catalog-additions.mjs look: a strings.ts under src', () => {
  const tables = readdirSync(path.join(import.meta.dirname, '..'), {recursive: true}).filter(file => path.basename(String(file)) === 'strings.ts');
  assert.ok(tables.map(String).includes(path.join('worker', 'strings.ts')));
});

test('a string is looked up with @ for its dots, filled, and English when _locales has none', () => {
  const asked: string[] = [];
  const text = translator(name => (asked.push(name), name === 'own@a92549ccb8' ? 'Traduire en {1}' : ''));
  assert.equal(text('translateThis', 'français'), 'Traduire en français');
  assert.equal(text('capture'), 'Capture');
  assert.deepEqual(asked, ['own@a92549ccb8', 'contextmenu@capture']);
});
