import assert from 'node:assert/strict';
import {test} from 'node:test';
import {scoreLexical} from './lexical.ts';

const score = (query: string, title: string, url = '', subtitle = '') => scoreLexical(query, {title, url, subtitle});

test('exact titles and hosts are tier 6', () => {
  assert.equal(score('GitHub', 'github').tier, 6);
  assert.equal(score('github.com', 'GitHub', 'https://github.com/pulls').tier, 6);
  assert.equal(score('github', 'GitHub', 'https://github.com/pulls').tier, 6);
});

test('prefixes and complete multi-token coverage are tiers 5 and 4', () => {
  assert.equal(score('git', 'GitHub').tier, 5);
  assert.equal(score('git pulls', 'GitHub Pulls').tier, 5);
  assert.equal(score('pulls git', 'Pull Requests', 'https://github.com/pulls').tier, 4);
  assert.equal(score('chr', 'Google Chrome').tier, 4);
});

test('word splitting handles camel case, punctuation and diacritics', () => {
  assert.equal(score('code', 'VisualStudioCode').tier, 4);
  assert.equal(score('studio code', 'Visual-Studio_Code').tier, 5);
  assert.equal(score('cafe', 'Café Society').tier, 5);
});

test('partial coverage, substrings, abbreviations and subsequences get lower tiers', () => {
  assert.equal(score('ith', 'GitHub').tier, 3);
  assert.equal(scoreLexical('notes', {title: 'Document', path: '/Users/r/work/notes/plan.txt'}).tier, 3);
  assert.equal(score('missing git', 'GitHub').tier, 3);
  assert.equal(score('gc', 'Google Chrome').tier, 2);
  assert.equal(score('vsc', 'Visual Studio Code').tier, 2);
  assert.equal(score('gthb', 'GitHub').tier, 1);
  assert.equal(score('zzzz', 'GitHub').tier, 0);
});

test('subdomains never hijack their brand host exact and prefix tiers', () => {
  const target = {title: 'Datadog APM', url: 'https://app.datadoghq.com/apm'};
  assert.ok(scoreLexical('app', target).tier < 5);
  assert.equal(scoreLexical('datadoghq', target).tier, 6);
  assert.equal(scoreLexical('app.datadoghq.com', target).tier, 6);
  assert.ok(scoreLexical('ap', target).tier < 5);
  assert.equal(scoreLexical('datad', target).tier, 5);
});

test('command aliases match exactly, by prefix and by substring', () => {
  assert.equal(scoreLexical('preferences', {title: 'settings'}).tier, 4);
  assert.equal(scoreLexical('pref', {title: 'settings'}).tier, 4);
  assert.equal(scoreLexical('eferences', {title: 'settings'}).tier, 3);
  assert.equal(scoreLexical('switch to dark mode', {title: 'settings: appearance'}).tier, 4);
  assert.equal(scoreLexical('manage anthropic key', {title: 'settings: models'}).tier, 4);
  const reset = scoreLexical('reset learned search ranking', {title: 'settings: general', aliases: ['reset learned search ranking']});
  assert.equal(reset.tier, 4);
  assert.equal(reset.aliasMatch, true);
  assert.equal(scoreLexical('import bookmarks from chrome', {title: 'import from another browser'}).tier, 4);
  assert.equal(scoreLexical('float element', {title: 'Pop Out Element'}).tier, 4);
});

test('generic file queries are not hijacked by the Downloads command', () => {
  assert.ok(scoreLexical('files', {title: 'Downloads'}).tier < 4);
});

test('matches expose the complete ranking feature shape', () => {
  const match = scoreLexical('git', {title: 'GitHub', url: 'https://github.com'});
  assert.deepEqual(Object.keys(match).sort(), ['abbreviation', 'aliasMatch', 'exact', 'position', 'prefix', 'score', 'tier', 'tokenCoverage', 'urlHostMatch', 'wordPrefix'].sort());
  assert.equal(typeof match.tokenCoverage, 'number');
  assert.equal(match.prefix, true);
});
