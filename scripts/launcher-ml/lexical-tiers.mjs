#!/usr/bin/env node
// Prints the router's lexical tier (0, 1 or 2) for every benchmark case as JSON keyed by case ID.
// The tier comes from the extension's own scorer, so evaluation sees what the launcher sends.
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {routerLexicalTier, scoreLexical} from '../../apps/agent-extension/src/search/lexical.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

// A quick answer or a typed address opens directly, the same as the strongest local match.
const opensDirectly = query => !query.includes(' ') && (/[.:/]/.test(query) || query.toLowerCase() === 'localhost');

export function lexicalTier(benchmark, testCase) {
  const query = testCase.query.trim();
  if (testCase.slice === 'quick_answer' || opensDirectly(query)) return 2;
  const items = benchmark.items[testCase.surface];
  const tier = Math.max(0, ...testCase.candidates.map(index => {
    const {title, url, path: file, subtitle, aliases} = items[index];
    return scoreLexical(query, {title, url, path: file, subtitle, aliases}).tier;
  }));
  return routerLexicalTier(tier);
}

export const lexicalTiers = benchmark => Object.fromEntries(benchmark.cases.map(testCase => [testCase.id, lexicalTier(benchmark, testCase)]));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? path.join(here, 'cases.json');
  console.log(JSON.stringify(lexicalTiers(JSON.parse(readFileSync(file, 'utf8')))));
}
