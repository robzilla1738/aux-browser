#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const SOURCE = path.join(import.meta.dirname, '../src');
const CATALOG = path.join(import.meta.dirname, 'catalog');
const read = file => JSON.parse(readFileSync(path.join(CATALOG, file), 'utf8'));
const catalog = read('own-en.json');

const keyOf = english => `own.${createHash('sha256').update(english).digest('hex').slice(0, 10)}`;
const unescape = text => text.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, code) => ((code[0] === 'u' || code[0] === 'x') && code.length > 1 ? String.fromCodePoint(parseInt(code.replace(/^[ux]\{?|\}$/g, ''), 16)) : ({n: '\n', t: '\t', r: '\r', 0: '\0'})[code] ?? code));
const text = [...readdirSync(SOURCE, {recursive: true}).filter(file => /\.(ts|tsx)$/.test(file) && !/\.test\.ts$/.test(file)).map(file => readFileSync(path.join(SOURCE, file), 'utf8')), readFileSync(path.join(import.meta.dirname, 'locales.mjs'), 'utf8')].join('\n');

const keyed = new Set();
for (const [, , body] of text.matchAll(/(?<![\w.])t\((['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) keyed.add(keyOf(unescape(body)));
for (const [, , sense, , body] of text.matchAll(/(?<![\w.])tSense\((['"])((?:\\.|(?!\1)[^\\\n])*)\1,\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3/g)) keyed.add(keyOf(`${unescape(sense)}\u0004${unescape(body)}`));
/** The English as source would write it in each kind of quotes. */
const written = english => {
  const plain = english.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
  return [`'${plain.replaceAll("'", "\\'")}'`, `"${plain.replaceAll('"', '\\"')}"`, `\`${plain.replaceAll('`', '\\`')}\``];
};
const unused = Object.fromEntries(Object.entries(catalog).filter(([key, english]) => !keyed.has(key) && !text.includes(key) && !written(english).some(literal => text.includes(literal))));

if (process.argv.includes('--write')) {
  for (const file of readdirSync(CATALOG).filter(name => /^own-.+\.json$/.test(name))) {
    const kept = Object.fromEntries(Object.entries(read(file)).filter(([key]) => !(key in unused)));
    writeFileSync(path.join(CATALOG, file), `${JSON.stringify(kept, null, 2)}\n`);
  }
  console.log(`removed ${Object.keys(unused).length} strings from every catalog`);
} else console.log(JSON.stringify(unused, null, 2));
