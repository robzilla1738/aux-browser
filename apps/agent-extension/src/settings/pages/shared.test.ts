import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {CollectionItem} from '../../../../shared/collection.ts';
import {DaemonError} from '../../platform/daemon.ts';
import {addedSummary, ago, describeFollowing, describeShared, markOf, previewFailure, previewRows, recentViews, refusal, type FollowingRow, type SharedRow} from './shared.ts';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const link = (key: string, title = key, url = `https://www.${key}.example/a`): CollectionItem => ({key, type: 'link', title, url});
const folder = (key: string, title: string, children: CollectionItem[]): CollectionItem => ({key, type: 'folder', title, children});

describe('Settings › Shared', () => {
  it('says when, in the reader’s words', () => {
    assert.equal(ago('2026-12-03T11:58:00Z', NOW), new Intl.RelativeTimeFormat(navigator.language, {numeric: 'auto'}).format(-2, 'minute'));
    assert.equal(ago('2026-12-03T11:59:50Z', NOW), new Intl.RelativeTimeFormat(navigator.language, {numeric: 'auto'}).format(0, 'second'));
    assert.equal(ago('not a time', NOW), '');
  });

  it('describes what the account shares, and a live one whose source is on another Mac', () => {
    const row: SharedRow = {id: 'x', url: 'https://share.withaux.com/c/x', kind: 'space', title: 'Trip', icon: '', itemCount: 1, updatedAt: '2026-12-03T11:00:00Z', live: true, sourceHere: true, held: null, keptBy: null, followers: null, opens: null, recentOpens: null};
    assert.match(describeShared(row, NOW), /^Space · 1 link · Updated /);
    assert.match(describeShared({...row, sourceHere: false, itemCount: 3}, NOW), /^Space · 3 links · Updated .+ · Not on this Mac$/);
    assert.match(describeShared({...row, kind: 'tabs', live: false, sourceHere: null}, NOW), /^Tabs · 1 link · Shared /);
  });

  it('names the Mac that keeps a link up to date when it’s another one', () => {
    const row: SharedRow = {id: 'x', url: 'https://share.withaux.com/c/x', kind: 'space', title: 'Trip', icon: '', itemCount: 2, updatedAt: '2026-12-03T11:00:00Z', live: true, sourceHere: true, held: null, keptBy: {name: 'Studio'}, followers: 0, opens: 0, recentOpens: 0};
    assert.match(describeShared(row, NOW), /^Space · 2 links · Updated .+ · Kept up to date by Studio$/);
    assert.match(describeShared({...row, sourceHere: false, keptBy: {name: null}}, NOW), / · Kept up to date by another Mac$/);
  });

  it('counts a link’s followers and views for its owner, saying nothing of none', () => {
    const row: SharedRow = {id: 'x', url: 'u', kind: 'folder', title: 'Hewwo', icon: '', itemCount: 1, updatedAt: '2026-12-03T11:59:59Z', live: true, sourceHere: true, held: null, keptBy: null, followers: 3, opens: 12, recentOpens: 5};
    assert.match(describeShared(row, NOW), /^Folder · 1 link · 3 followers · 12 views · Updated /);
    assert.match(describeShared({...row, followers: 1, opens: 1}, NOW), /^Folder · 1 link · 1 follower · 1 view · Updated /);
    assert.match(describeShared({...row, followers: 0, opens: 1234}, NOW), new RegExp(`^Folder · 1 link · ${new Intl.NumberFormat(navigator.language).format(1234)} views · Updated `));
    assert.match(describeShared({...row, followers: 0, opens: 0}, NOW), /^Folder · 1 link · Updated /);
    assert.match(describeShared({...row, followers: null, opens: null, keptBy: {name: 'Studio'}}, NOW), /^Folder · 1 link · Updated .+ · Kept up to date by Studio$/);
    assert.deepEqual([recentViews(0), recentViews(1), recentViews(5)], ['No views in the last 7 days', '1 view in the last 7 days', '5 views in the last 7 days']);
  });

  it('describes a following by where it lives, or that it stopped', () => {
    const row: FollowingRow = {id: 'f', collectionId: 'x', url: 'u', title: 'T', icon: '', kind: 'folder', target: {kind: 'folder', spaceName: 'Work'}, updatedAt: '2026-12-02T12:00:00Z', state: 'following'};
    assert.match(describeFollowing(row, NOW), /^Folder in Work · Updated /);
    assert.equal(describeFollowing({...row, target: {kind: 'space', spaceName: 'T'}, state: 'stopped'}, NOW), 'Space · No longer shared');
  });

  it('shows a Space’s emoji, never a sidebar symbol', () => {
    assert.equal(markOf('🏝️'), '🏝️');
    assert.equal(markOf('glyph:star'), '');
    assert.equal(markOf(''), '');
  });

  it('previews pinned items first, folders with their own rows indented, and counts what it leaves out', () => {
    const document = {pinned: [link('mail')], items: [folder('f', '', [link('a'), folder('g', 'Deep', [link('b'), link('c')])]), link('d', '', 'https://d.example/')]};
    const {rows, more} = previewRows(document, 5);
    assert.deepEqual(rows.map(row => [row.title, row.depth, row.host ?? row.count]), [['mail', 0, 'mail.example'], ['Untitled folder', 0, 3], ['a', 1, 'a.example'], ['Deep', 1, 2], ['b', 2, 'b.example']]);
    assert.equal(more, 2);
    assert.equal(previewRows(document).rows.at(-1)?.title, 'd.example', 'an untitled link shows its host');
  });

  it('says why a link can’t be shown, by the daemon’s code', () => {
    assert.equal(previewFailure(new DaemonError('This shared link doesn’t exist.', 404, 'NOT_FOUND')), 'This link doesn’t lead to a shared collection.');
    assert.equal(previewFailure(new DaemonError('x', 412, 'PRECONDITION_FAILED')), 'Its owner stopped sharing this.');
    assert.equal(previewFailure(new DaemonError('x', 422, 'UNPROCESSABLE_CONTENT')), 'This shared collection can’t be read.');
    assert.equal(previewFailure(new Error('fetch failed')), 'Couldn’t reach Aux. Check your connection and try again.');
  });

  it('words refusals and what an add did', () => {
    assert.equal(refusal('signed-out', 'x'), 'Sign in to Aux to share.');
    assert.equal(refusal('limit', 'You’ve shared a lot today.'), 'You’ve shared a lot today.');
    assert.equal(addedSummary('Trip', {kind: 'space'}, false), 'Added “Trip” as a new Space.');
    assert.equal(addedSummary('Trip', {kind: 'folder', spaceName: 'Work'}, true), 'Added “Trip” to Work. The owner’s changes will appear here.');
  });
});
