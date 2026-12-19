// Settings › Live folders' words, the address's dialog and the dialog's source as typed (apps/shared/live-folder.ts).
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {LiveSourceError, parseSource, sourceLabel, type LiveFolderRow, type LiveSource} from '../../../../shared/live-folder.ts';
import {checked, describeRow, dialogOf, draftOf, feedChoices, githubFilterName, githubStatus, isTyped, localizedDefaultTitle, localizedSourceLabel, previewItems, startingSpace, stateLine} from './live-folders.ts';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const FEED: LiveSource = {kind: 'feed', url: 'https://www.example.com/feed.xml'};
const row = (fields: Partial<LiveFolderRow> = {}): LiveFolderRow => ({id: 'l', entryId: 'e', spaceId: 's', spaceName: 'Home', title: 'Example', source: FEED, label: sourceLabel(FEED),
  state: 'ready', checkedAt: NOW - 3 * 60_000, items: 12, unread: 0, present: true, ...fields});
const minutes = (count: number) => new Intl.RelativeTimeFormat(navigator.language, {numeric: 'auto'}).format(-count, 'minute');

describe('Settings › Live folders', () => {
  it('opens New from the sidebar’s + menu with its Space and page, and Edit by id', () => {
    assert.deepEqual(dialogOf(new URLSearchParams('new=1&space=work&url=https%3A%2F%2Fexample.com%2Fblog')), {mode: 'new', spaceId: 'work', url: 'https://example.com/blog'});
    assert.deepEqual(dialogOf(new URLSearchParams('new=1&url=chrome%3A%2F%2Fnewtab%2F')), {mode: 'new'}, 'a page that isn’t on the web leaves the address empty');
    assert.deepEqual(dialogOf(new URLSearchParams('edit=l2')), {mode: 'edit', id: 'l2'});
    assert.equal(dialogOf(new URLSearchParams('')), undefined);
  });

  it('starts a draft from a source or a page, and keeps each kind’s fields', () => {
    assert.deepEqual(draftOf(undefined, 'https://example.com/'), {kind: 'feed', url: 'https://example.com/', filter: 'review-requested', repo: '', search: ''});
    assert.deepEqual(draftOf({kind: 'github', filter: 'search', search: 'is:pr', repo: 'aux/aux'}), {kind: 'github', url: '', filter: 'search', repo: 'aux/aux', search: 'is:pr'});
    assert.equal(draftOf(FEED).url, FEED.url);
  });

  it('checks a draft with the contract, in its words, and says them only once something is typed', () => {
    const draft = draftOf(undefined);
    assert.deepEqual(checked({...draft, url: 'example.com/blog'}), {source: {kind: 'feed', url: 'https://example.com/blog'}});
    assert.deepEqual(checked(draft), {problem: 'Enter a web address, such as https://example.com/feed.', code: 'invalid-feed-url'});
    assert.deepEqual(checked({...draft, kind: 'github', filter: 'search'}), {problem: 'Enter a GitHub search, such as is:pr is:open label:bug.', code: 'missing-github-search'});
    assert.deepEqual(checked({...draft, kind: 'github', repo: 'https://github.com/aux/aux.git'}), {source: {kind: 'github', filter: 'review-requested', repo: 'aux/aux'}});
    assert.deepEqual([isTyped(draft), isTyped({...draft, url: ' x'}), isTyped({...draft, kind: 'github', url: 'x'}), isTyped({...draft, kind: 'github', repo: 'a'})], [false, true, false, true]);
  });

  it('describes a folder by its source and Space, and its state', () => {
    assert.equal(describeRow(row()), 'Feed · example.com · Home');
    assert.equal(describeRow(row({spaceName: ''})), 'Feed · example.com · Untitled Space');
    // A folder that isn't in this Mac's sidebar names no Space (it isn't in one here) and says why it isn't updating.
    assert.equal(describeRow(row({present: false, spaceId: '', spaceName: ''})), 'Feed · example.com');
    assert.equal(stateLine(row(), NOW), `12 links · Checked ${minutes(3)}`);
    assert.equal(stateLine(row({unread: 4, items: 1}), NOW), `1 link · 4 unread · Checked ${minutes(3)}`);
    assert.equal(stateLine(row({state: 'checking'}), NOW), '12 links · Checking…');
    assert.equal(stateLine(row({state: 'error', message: 'The site answered 404.'}), NOW), 'Couldn’t check: The site answered 404.');
    assert.equal(stateLine(row({state: 'error'}), NOW), 'Couldn’t check this source.');
    assert.equal(stateLine(row({state: 'waiting'}), NOW), 'Not checked yet');
    assert.equal(stateLine(row({present: false, state: 'waiting'}), NOW), 'Not in the sidebar on this Mac, so it isn’t updating');
    assert.equal(stateLine(row({present: false, archived: true}), NOW), 'Archived · Restore it from the archive to keep it updated');
  });

  it('starts a choice of Space from the one asked for, then the window’s, then the first listed', () => {
    const spaces = [{spaceId: 'home'}, {spaceId: 'work'}, {spaceId: 'side'}];
    assert.deepEqual([startingSpace(spaces, 'side', 'work'), startingSpace(spaces, undefined, 'work'), startingSpace(spaces, 'gone', 'gone too'), startingSpace([], 'work')],
      ['side', 'work', 'home', undefined]);
  });

  it('says how GitHub is reached', () => {
    assert.equal(githubStatus({via: 'cli', login: 'octo', tokenSaved: false}), 'Using the GitHub CLI’s sign-in as octo');
    assert.equal(githubStatus({via: 'token', login: 'octo', tokenSaved: true}), 'Using a saved token as octo');
    assert.equal(githubStatus({via: 'none', tokenSaved: false}), 'Not connected: run gh auth login in Terminal, or save a token');
  });

  it('previews the first items, an untitled one by its host, and offers a page’s feeds with the resolved one first', () => {
    const items = Array.from({length: 7}, (_, at) => ({key: `k${at}`, title: at ? `Story ${at}` : '', url: `https://www.news.example/${at}`}));
    assert.deepEqual(previewItems(items).map(item => item.title), ['news.example', 'Story 1', 'Story 2', 'Story 3', 'Story 4']);
    const preview = {source: FEED, title: 'Example', items: [], feeds: [{url: 'https://www.example.com/comments.xml', title: '', type: 'atom' as const}]};
    assert.deepEqual(feedChoices(preview), [{url: FEED.url, title: 'Example'}, {url: 'https://www.example.com/comments.xml', title: 'https://www.example.com/comments.xml'}]);
    assert.deepEqual(feedChoices({...preview, feeds: [{url: FEED.url, title: 'Main', type: 'rss'}]}), [{url: FEED.url, title: 'Main'}]);
  });

  it('maps LiveSourceError codes, filter names, and source labels through the active catalog', () => {
    for (const [input, expectedCode] of [
      [{kind: 'feed', url: ''}, 'invalid-feed-url'],
      [{kind: 'github', filter: 'bogus'}, 'invalid-github-filter'],
      [{kind: 'github', filter: 'authored', repo: 'bad repo'}, 'invalid-github-repo'],
      [{kind: 'github', filter: 'search', search: ''}, 'missing-github-search'],
      [{kind: 'github', filter: 'search', search: 'a'.repeat(300)}, 'search-too-long'],
      [{kind: 'other'}, 'invalid-source-kind'],
    ] as const) {
      assert.throws(() => parseSource(input), error => error instanceof LiveSourceError && error.code === expectedCode);
    }
    assert.equal(githubFilterName('review-requested'), 'Review requests');
    assert.equal(localizedSourceLabel({kind: 'github', filter: 'review-requested', repo: 'aux/aux'}), 'GitHub · Review requests in aux/aux');
    assert.equal(localizedDefaultTitle({kind: 'github', filter: 'authored', repo: 'aux/aux'}), 'My pull requests · aux');
  });
});
