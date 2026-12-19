#!/usr/bin/env node
// Prints, as JSON, the strings Aux-built pages use that the catalog does not have yet: key → English.
//
//   node build/catalog-additions.mjs
//
// A key already in the catalog with different English is an error: one of the two has to change.
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';

const SOURCE = path.join(import.meta.dirname, '../src');
const catalog = JSON.parse(readFileSync(new URL('./catalog/own-en.json', import.meta.url), 'utf8'));

const additions = {};
for (const table of readdirSync(SOURCE, {recursive: true}).filter(file => path.basename(file) === 'strings.ts')) {
  const {STRINGS} = await import(path.join(SOURCE, table));
  for (const [key, english] of Object.values(STRINGS)) {
    if (!(key in catalog)) additions[key] = english;
    else if (catalog[key] !== english) throw new Error(`${key}: the catalog says ${JSON.stringify(catalog[key])}, ${table} says ${JSON.stringify(english)}`);
  }
}
// Every literal t('…') on the pages: its key is 'own.' and the first ten hex digits of the English's sha256
// (src/strings/t.ts). Tests, previews, stand-ins and the other threads' worker and content scripts are left out.
const keyOf = english => `own.${createHash('sha256').update(english).digest('hex').slice(0, 10)}`;
const unescape = text => text.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, code) => (code[0] === 'u' || code[0] === 'x' ? String.fromCodePoint(parseInt(code.replace(/^[ux]\{?|\}$/g, ''), 16)) : ({n: '\n', t: '\t', r: '\r', 0: '\0'})[code] ?? code));
const pages = readdirSync(SOURCE, {recursive: true}).filter(file => /\.(ts|tsx)$/.test(file) && !/\.test\.ts$|(^|\/)(worker|content|preview)\/|stand-ins?\.ts$|testing\.ts$/.test(file));
for (const file of pages)
  for (const [, quote, body] of readFileSync(path.join(SOURCE, file), 'utf8').matchAll(/(?<![\w.])t\((['"])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    void quote;
    const english = unescape(body);
    const key = keyOf(english);
    if (!(key in catalog)) additions[key] = english;
    else if (catalog[key] !== english) throw new Error(`${key}: the catalog says ${JSON.stringify(catalog[key])}, ${file} says ${JSON.stringify(english)}`);
  }
// Every literal tSense('sense', 'English'): a word translated by sense, keyed by both, its catalog English the word alone.
for (const file of pages)
  for (const [, , sense, , body] of readFileSync(path.join(SOURCE, file), 'utf8').matchAll(/(?<![\w.])tSense\((['"])((?:\\.|(?!\1)[^\\\n])*)\1,\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3/g)) {
    const english = unescape(body);
    const key = keyOf(`${unescape(sense)}\u0004${english}`);
    if (!(key in catalog)) additions[key] = english;
    else if (catalog[key] !== english) throw new Error(`${key}: the catalog says ${JSON.stringify(catalog[key])}, ${file} says ${JSON.stringify(english)}`);
  }
console.log(JSON.stringify(additions, null, 2));
