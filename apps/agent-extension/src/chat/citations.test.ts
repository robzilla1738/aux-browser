import assert from 'node:assert/strict';
import {test} from 'node:test';
import {copiedText, normalisedCitations, refsOf, siteOf, sourceIndex, sourcesOf} from './citations.ts';

test('sources come from details.sources (id and url required), else a web search’s JSON results; each is also <id>#1', () => {
  const fetched = sourcesOf({name: 'webfetch', details: {sources: [{id: 's1', url: 'https://www.cp.pt/trains', title: 'Trains'}, {id: 2, url: 'x'}, {id: 's3'}]}, text: ''});
  const searched = sourcesOf({name: 'websearch', details: undefined, text: JSON.stringify({results: [{source_id: 'w1', url: 'https://a.example/', title: 'A', publish_date: '2026-11-01', excerpts: ['first', 'second']}, {url: 'https://no-id.example/'}]})});
  assert.deepEqual([fetched, searched], [[{id: 's1', url: 'https://www.cp.pt/trains', title: 'Trains'}], [{id: 'w1', url: 'https://a.example/', title: 'A', publishDate: '2026-11-01', excerpt: 'first'}]]);
  assert.deepEqual([sourcesOf({name: 'bash', details: undefined, text: '{"results": []}'}), sourcesOf({name: 'websearch', details: undefined, text: 'not json'})], [[], []]);
  assert.equal(sourceIndex(fetched)['s1#1']?.title, 'Trains');
});

test('refs split on commas, trimmed, without duplicates; the private-use form and quote tags are normalised', () => {
  assert.deepEqual(refsOf(' a, b ,a,,'), ['a', 'b']);
  assert.equal(normalisedCitations('Trains run hourly.\uE200citation refs="s1,s2"\uE201'), 'Trains run hourly.<citation refs="s1,s2"></citation>');
  assert.equal(normalisedCitations(`<citation refs='s1'><quote>Hourly</quote> trains</citation>`), `<citation refs='s1'>Hourly trains</citation>`);
  assert.equal(siteOf('https://www.cp.pt/x'), 'cp.pt');
});

test('copying turns each citation into a Markdown link to its first source, or its text when none is known', () => {
  const sources = sourceIndex([{id: 's1', url: 'https://cp.pt/'}]);
  assert.equal(copiedText('See <citation refs="zz, s1">the timetable</citation> and <citation refs="nope">this</citation>.', sources), 'See [the timetable](https://cp.pt/) and this.');
});
