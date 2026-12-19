import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pageKey, siteFor, siteIndex, type Page} from './sites.ts';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = 86_400_000;
const pages: Page[] = [
  {url: 'https://github.com/', title: 'GitHub', visits: 40, typed: 12, lastVisit: NOW - DAY / 2},
  {url: 'https://github.com/omacom/omarchy/issues', title: 'Issues · omacom/omarchy', visits: 6, lastVisit: NOW - DAY},
  {url: 'https://gitlab.com/explore', title: 'Explore · GitLab', visits: 3, lastVisit: NOW - 40 * DAY},
  {url: 'https://www.google.com/search?q=chromium+github', title: 'chromium github - Google Search', visits: 1, lastVisit: NOW - DAY},
  {url: 'https://gist.example/one', title: 'One stray visit', visits: 1, lastVisit: NOW - DAY},
];

test('a typed prefix of a site the person uses becomes that site, its address completed after what was typed', () => {
  const index = siteIndex(pages);
  assert.deepEqual(siteFor('gith', index, NOW), {host: 'github.com', url: 'https://github.com/', title: 'GitHub', completion: 'github.com'});
  // The person's own case is kept for what they typed; a scheme and "www." may lead it.
  assert.equal(siteFor('GitH', index, NOW)?.completion, 'GitHub.com');
  assert.equal(siteFor('https://www.gi', index, NOW)?.completion, 'https://www.github.com');
  // A host typed whole is still the site; part of the way into its domain, it completes the rest.
  assert.equal(siteFor('github.com', index, NOW)?.completion, 'github.com');
  assert.equal(siteFor('github.c', index, NOW)?.url, 'https://github.com/');
});

test('the most used site wins: visits and typed visits, worth less the longer ago', () => {
  const index = siteIndex(pages);
  assert.equal(siteFor('gi', index, NOW)?.host, 'github.com');
  const lapsed = siteIndex([{url: 'https://github.com/', visits: 40, lastVisit: NOW - 200 * DAY}, {url: 'https://gitlab.com/', visits: 6, typed: 1, lastVisit: NOW}]);
  assert.equal(siteFor('git', lapsed, NOW)?.host, 'gitlab.com');
});

test('one stray visit is not a site of the person’s; one letter needs a site they type, keep or have open', () => {
  const index = siteIndex(pages);
  assert.equal(siteFor('gis', index, NOW), undefined);
  assert.equal(siteFor('g', index, NOW)?.host, 'github.com');
  assert.equal(siteFor('g', siteIndex([{url: 'https://gitlab.com/', visits: 9, lastVisit: NOW}]), NOW), undefined);
  assert.equal(siteFor('g', siteIndex([{url: 'https://gitlab.com/a', isOpen: true}]), NOW)?.url, 'https://gitlab.com/');
});

test('text that is not the start of an address names no site', () => {
  const index = siteIndex(pages);
  for (const typed of ['', 'git hub', ' gith', 'gith ', 'hub', 'github.com/rob', 'what is github']) assert.equal(siteFor(typed, index, NOW), undefined, typed);
});

test('a page found for the query adds to its site without changing the index', () => {
  const index = siteIndex([{url: 'https://news.example/', title: 'News', visits: 1, lastVisit: NOW}]);
  const found: Page[] = [{url: 'https://news.example/today', visits: 3, lastVisit: NOW}];
  assert.equal(siteFor('new', index, NOW, found)?.host, 'news.example');
  assert.equal(siteFor('new', index, NOW), undefined, 'the index is as it was');
  assert.equal(siteFor('boo', siteIndex([]), NOW, [{url: 'https://www.books.example/', title: 'Books', isBookmarked: true}])?.url, 'https://www.books.example/');
});

test('a page is known by its address without fragment or trailing slash', () => {
  assert.equal(pageKey('https://a.example/x/#top'), pageKey('https://a.example/x'));
  assert.equal(pageKey('https://a.example/'), 'https://a.example');
});
