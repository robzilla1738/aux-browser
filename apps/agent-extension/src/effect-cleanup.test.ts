// An effect returns nothing or its cleanup. React calls whatever it returns as the cleanup, so an expression body that
// yields a value (in Aux's Chromium scrollIntoView answers a Promise) throws "destroy is not a function" on the next run
// and blanks the page. Every effect's body is a block, `void …`, or a cleanup function written out; never async.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

const sources = (folder: string): string[] =>
  readdirSync(folder, {withFileTypes: true}).flatMap(entry => {
    const at = path.join(folder, entry.name);
    if (entry.isDirectory()) return sources(at);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [at] : [];
  });

const RETURNS_A_VALUE = /use(?:Layout)?Effect\(\s*(?:async\s*\(\)\s*=>|\(\)\s*=>\s*(?![\s{]|void\b|\(\)\s*=>))/g;

test('every effect returns nothing or a cleanup function, so React never calls a value as its cleanup', () => {
  const found = sources(import.meta.dirname).flatMap(file => {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(RETURNS_A_VALUE)].map(match => `${path.relative(import.meta.dirname, file)}:${text.slice(0, match.index).split('\n').length}`);
  });
  assert.deepEqual(found, []);
});
