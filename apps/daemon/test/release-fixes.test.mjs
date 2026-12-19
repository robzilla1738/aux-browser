import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {lineEdits} from '../src/browse/tree.ts';

const SRC = path.join(import.meta.dirname, '../src');
const sources = folder => readdirSync(folder, {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? sources(path.join(folder, entry.name))
  : entry.name.endsWith('.ts') && !entry.name.endsWith('.gen.ts') ? [[path.relative(SRC, path.join(folder, entry.name)), readFileSync(path.join(folder, entry.name), 'utf8')]] : []);
const SOURCES = sources(SRC);

test('review hardening: no billing client, hosted usage window, web-dev token or development origin', () => {
  const forbidden = {'credit packs, auto reload and the billing client': /billing|creditPack|autoReload|AddOnDiscount/i, 'the hosted usage window': /fetchAuxUsage|aux\/usage/i,
    'the web-dev token': /VITE_DEPLOYMENT_ENVIRONMENT|WebDevServer/, 'the localhost:5175 origins': /:5175\b/};
  const allowed = {'credit packs, auto reload and the billing client': ['models/subscription-usage.ts']};
  const PROVIDER_WORDS = {
    'models/rate-limits.ts': ['|payment|billing/i.test(message)', "rawClass === 'billing'"],
    'engine/session.ts': ['|billing|authenticat|'],
    'tools/image-requests.ts': ['|billing[\\s_-]*(?:hard[\\s_-]*)?limit|'],
    'smart-paste/mapper.ts': ['|billing[\\s_-]?name'],
  };
  for (const [file, words] of Object.entries(PROVIDER_WORDS)) {
    for (const word of words) assert.ok(SOURCES.find(([name]) => name === file)?.[1].includes(word), `${file} still reads the provider's word`);
  }
  for (const [fix, pattern] of Object.entries(forbidden)) {
    const matches = SOURCES.filter(([file, source]) => {
      const text = (PROVIDER_WORDS[file] ?? []).reduce((rest, word) => rest.replace(word, ''), source);
      return pattern.test(text) && !(allowed[fix] ?? []).some(name => file.endsWith(name));
    });
    assert.deepEqual(matches.map(([file]) => file), [], fix);
  }
  // The exception holds only Grok's endpoint and field: no credit pack, auto reload or discount there either.
  const usage = SOURCES.find(([file]) => file.endsWith('models/subscription-usage.ts'))?.[1] ?? '';
  assert.doesNotMatch(usage, /creditPack|autoReload|AddOnDiscount/i);
  assert.deepEqual([...new Set(usage.match(/\w*billing\w*/gi))].sort(), ['billing', 'billingPeriodEnd'].sort());
});

test('speed: the session token key is derived after bootstrap, before the first session asks', () => {
  assert.match(readFileSync(path.join(SRC, 'start.ts'), 'utf8'), /daemon\.authority\.warm\(\)/);
});

test('speed: a snapshot diff stops past its edit budget, so a page that changed a lot is not diffed', () => {
  const before = Array.from({length: 400}, (_, at) => `line ${at}`), after = Array.from({length: 400}, (_, at) => `other ${at}`);
  assert.equal(lineEdits(before, after, 50), undefined);
});

// Held elsewhere: the context ledger's sync level (data.test.mjs, "the context ledger syncs as state.db does"), a tab
// update read once and quiet for a snapshot (tabs-update.test.mjs), a tab attach with no second target list
// (browser/world.ts attach: one Target.getTargetInfo), and no permission retry on macOS (nothing in src retries a file
// access at all).
