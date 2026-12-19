// The chat's speed budgets: the comparison, budgets.json itself, and the chat measured against it (chat-budgets.mjs). The
// measuring takes this checkout's pages and apps/daemon's build, with Aux's extension key from the scripts/mac/build.py
// output named by AUX_BUILD_OUTPUT, in Chrome for Testing (AUX_TEST_CHROME, or Playwright's newest); without any of them it
// is skipped. Run it on a quiet machine: the budgets were set with nothing else competing for it.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {findChrome} from '../../../apps/agent-extension/build/headless-chrome.mjs';
import {budgetOf, compare, table} from './budget.mjs';
import {MEASURES, measure, readBudgets} from './chat-budgets.mjs';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {DIST} from '../daemon-perf.mjs';

const entry = (baseline, margin, slack) => ({label: 'A measure', unit: 'ms', baseline, margin, ...slack === undefined ? {} : {slack}});

test('a budget is the baseline with its margin, or with its slack where that is more', () => {
  assert.deepEqual([budgetOf(entry(200, 0.5)), budgetOf(entry(200, 0.5, 50)), budgetOf(entry(20, 0.5, 50)), budgetOf(entry(0, 0.5, 2))], [300, 300, 70, 2]);
});

test('a measure is over its budget only past it, and over when it was not measured', () => {
  const budgets = {at: entry(100, 0.5), above: entry(100, 0.5), missing: entry(100, 0.5)};
  assert.deepEqual(compare(budgets, {at: 150, above: 150.1}).map(({key, budget, measured, over}) => [key, budget, measured, over]),
    [['at', 150, 150, false], ['above', 150, 150.1, true], ['missing', 150, null, true]]);
});

test('the table shows each measure with its baseline, budget and what was measured', () => {
  const rows = compare({paint: entry(200, 0.5), bytes: {...entry(64, 0.25), label: 'Bytes', unit: 'KB'}}, {paint: 123.456});
  assert.equal(table(rows), [
    '| measure | unit | baseline | budget | measured | |',
    '|---|---|---|---|---|---|',
    '| A measure | ms | 200 | 300 | 123.5 | ok |',
    '| Bytes | KB | 64 | 80 | not measured | OVER |',
  ].join('\n'));
});

test('budgets.json budgets every measure the suite takes, each with a label, a unit, a baseline and a margin', () => {
  const budgets = readBudgets();
  assert.deepEqual(Object.keys(budgets).sort(), [...MEASURES].sort());
  for (const [key, {label, unit, baseline, margin, slack = 0}] of Object.entries(budgets))
    assert.ok(typeof label === 'string' && typeof unit === 'string' && baseline >= 0 && margin > 0 && slack >= 0, key);
});

const reference = process.env.AUX_BUILD_OUTPUT;
const skip = !findChrome() ? 'no Chrome for Testing (set AUX_TEST_CHROME)' : !existsSync(path.join(DIST, 'bundle.json')) ? 'apps/daemon is not built'
  : !reference ? 'no build output for Aux\'s extension key (set AUX_BUILD_OUTPUT)' : false;
test('the chat stays within its speed budgets', {skip, timeout: 300_000}, async () => {
  const rows = compare(readBudgets(), await measure({reference}));
  console.log(table(rows));
  assert.deepEqual(rows.filter(row => row.over).map(row => `${row.label}: ${row.measured} ${row.unit}, budget ${row.budget}`), []);
});
