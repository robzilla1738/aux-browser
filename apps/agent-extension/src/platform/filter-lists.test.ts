import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CATALOGUE, FIRST_LISTS, firstLists, isAlreadyAdded} from './filter-lists.ts';

const ALL = [...CATALOGUE.recommended, ...CATALOGUE.regional];

test('every list has an https address with no credentials or fragment, written as the browser stores it; ids and addresses are each used once', () => {
  for (const list of ALL) {
    const url = new URL(list.url);
    assert.deepEqual([url.protocol, url.username, url.password, url.hash, url.href, list.title.trim() !== '' && list.title.length <= 256], ['https:', '', '', '', list.url, true], list.id);
  }
  assert.deepEqual([new Set(ALL.map(list => list.id)).size, new Set(ALL.map(list => list.url)).size, new Set(ALL.map(list => list.title)).size], [ALL.length, ALL.length, ALL.length]);
  // The browser keeps at most 64 lists.
  assert.ok(ALL.length <= 64);
});

test('a regional list names its language, and each language Aux is written in has one', () => {
  assert.deepEqual([CATALOGUE.regional.every(list => new Intl.Locale(list.language!).language === list.language), CATALOGUE.recommended.some(list => list.language !== undefined)], [true, false]);
  const languages = CATALOGUE.regional.map(list => list.language);
  assert.deepEqual(['de', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'zh'].filter(language => !languages.includes(language)), []);
});

test('the first lists, in the order they are added; one rule says when: on, with no lists and no rules', () => {
  assert.deepEqual(FIRST_LISTS.map(list => list.title), ['EasyList', 'uBlock filters – Ads', 'uBlock filters – Unbreak', 'EasyPrivacy', 'uBlock filters – Privacy', 'EasyList – Cookie Notices']);
  const blocker = {enabled: true, subscriptions: [], rules: ''};
  assert.deepEqual([firstLists(blocker), firstLists({...blocker, rules: ' \n'}), firstLists({...blocker, enabled: false}), firstLists({...blocker, subscriptions: [{}]}), firstLists({...blocker, rules: '||ads.example^'})], [FIRST_LISTS, FIRST_LISTS, [], [], []]);
});

test('an address the browser already has counts as added; any other refusal does not', () => {
  assert.deepEqual([new Error('Subscription already exists'), new Error('Too many active update jobs'), 'Subscription already exists', undefined].map(isAlreadyAdded), [true, false, false, false]);
});
