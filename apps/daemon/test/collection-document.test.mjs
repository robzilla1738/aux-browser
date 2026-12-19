import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {addOperations, collectionIdOf, CollectionError, countLinks, documentFromExport, documentFromTabs, locateTarget, mergeOperations, parseCollectionDocument, shareableUrl} from '../../shared/collection.ts';
import {sidebar} from './collection-sidebar.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const key = entryId => `k${entryId.slice(-4)}`;
const entry = (n, fields) => ({entryId: id(n), kind: 'tab', pinned: false, parentId: null, afterId: null, title: `T${n}`, titleMode: 'manual', keepInSpace: true, ...fields});
const state = {
  exportRevision: 3,
  groups: [{groupKey: 'default', isolated: false, contentLoaded: true}, {groupKey: 'iso', isolated: true, contentLoaded: false}],
  spaces: [
    {spaceId: id(1), groupKey: 'default', afterSpaceId: null, name: ' Work ', icon: '💼', entries: [
      entry(10, {kind: 'folder', pinned: true, title: 'Inbox'}),
      entry(11, {pinned: true, parentId: id(10), title: 'Mail', launchUrl: 'https://mail.example/'}),
      entry(12, {pinned: true, afterId: id(10), title: 'News', launchUrl: 'https://news.example/'}),
      entry(13, {title: 'Settings', launchUrl: 'chrome://settings/'}),
      entry(14, {afterId: id(13), title: '', launchUrl: 'https://docs.example/a'}),
      entry(15, {afterId: id(14), title: 'Secret', launchUrl: 'https://user:pass@bank.example/'}),
      entry(16, {kind: 'folder', afterId: id(15), title: 'Empty'}),
    ]},
    {spaceId: id(2), groupKey: 'iso', afterSpaceId: id(1), name: 'Private', icon: '◉'},
  ],
};

describe('the document', () => {
  it('shares a Space’s pins and kept items in sidebar order, with stable keys, leaving out what isn’t a web address', () => {
    const document = documentFromExport(state, {kind: 'space', spaceId: id(1)}, key);
    assert.deepEqual(document, {format: 'aux.collection', version: 1, kind: 'space', title: 'Work', icon: '💼',
      pinned: [{type: 'folder', key: key(id(10)), title: 'Inbox', children: [{type: 'link', key: key(id(11)), title: 'Mail', url: 'https://mail.example/'}]},
        {type: 'link', key: key(id(12)), title: 'News', url: 'https://news.example/'}],
      items: [{type: 'link', key: key(id(14)), title: '', url: 'https://docs.example/a'}, {type: 'folder', key: key(id(16)), title: 'Empty', children: []}]});
    assert.equal(countLinks(document), 3);
    assert.deepEqual(documentFromExport(state, {kind: 'space', spaceId: id(1)}, key), document, 'the same Space gives the same document');
  });

  it('shares a folder’s contents, and says when the source is gone', () => {
    const document = documentFromExport(state, {kind: 'folder', entryId: id(10)}, key);
    assert.deepEqual([document.kind, document.title, document.pinned, document.items.map(item => item.title)], ['folder', 'Inbox', [], ['Mail']]);
    assert.throws(() => documentFromExport(state, {kind: 'folder', entryId: id(99)}, key), error => error instanceof CollectionError && error.reason === 'not-found');
    assert.throws(() => documentFromExport(state, {kind: 'space', spaceId: id(99)}, key), error => error instanceof CollectionError && error.reason === 'not-found');
    assert.equal(documentFromExport(state, {kind: 'space', spaceId: id(2)}, key).icon, '', 'the placeholder icon is no icon');
  });

  it('shares a set of tabs as they are, untitled ones named for what they are', () => {
    const document = documentFromTabs('  ', [{title: 'A', url: 'https://a.example/'}, {title: 'File', url: 'file:///Users/me/x'}, {title: 'B', url: 'http://b.example/'}], index => `t${index}`);
    assert.deepEqual([document.title, document.items.map(item => item.key)], ['Tabs', ['t0', 't2']]);
  });

  it('refuses one past its bounds', () => {
    const many = Array.from({length: 5001}, (_, index) => ({title: '', url: `https://e.example/${index}`}));
    assert.throws(() => documentFromTabs('Many', many, index => `t${index}`), error => error.reason === 'too-large');
    let deep = [];
    for (let depth = 0; depth < 33; depth++) deep = [entry(100 + depth, {kind: 'folder', parentId: depth === 32 ? null : id(101 + depth)})].concat(deep);
    assert.throws(() => documentFromExport({spaces: [{spaceId: id(1), groupKey: 'default', afterSpaceId: null, name: 'Deep', icon: '', entries: deep}]}, {kind: 'space', spaceId: id(1)}, key),
      error => error.reason === 'too-large');
  });

  it('takes only http and https addresses without a sign-in', () => {
    assert.equal(shareableUrl('https://a.example/x?y#z'), 'https://a.example/x?y#z');
    for (const value of ['javascript:alert(1)', 'data:text/html,x', 'https://u:p@a.example/', 'file:///etc/passwd', 'chrome-extension://abc/page.html', 'not a url', `https://a.example/${'x'.repeat(8200)}`])
      assert.equal(shareableUrl(value), undefined, value);
  });

  it('reads a collection id from an id or a share page’s address', () => {
    const value = 'AbCdEfGhIjKlMnOpQrStUv_-';
    assert.equal(collectionIdOf(value), value);
    assert.equal(collectionIdOf(`https://share.withaux.com/c/${value}?add=1`), value);
    assert.equal(collectionIdOf(`https://share.withaux.com/s/${value}`), undefined);
    assert.equal(collectionIdOf('short'), undefined);
  });
});

describe('a fetched document', () => {
  const good = {format: 'aux.collection', version: 1, kind: 'folder', title: 'Reading', icon: '', pinned: [], items: [
    {type: 'folder', key: 'f', title: 'Later', children: [{type: 'link', key: 'a', title: 'A', url: 'https://a.example/'}]}]};

  it('is used as it was checked, nothing more', () => {
    assert.deepEqual(parseCollectionDocument({...good, extra: 'ignored'}), good);
  });

  it('is refused for anything the service would refuse', () => {
    const bad = [
      null, {...good, format: 'aux.spaces'}, {...good, version: 2}, {...good, kind: 'tab'}, {...good, title: ' '}, {...good, title: 'x'.repeat(201)},
      {...good, icon: '🙂'.repeat(17)}, {...good, pinned: [{type: 'link', key: 'p', title: '', url: 'https://p.example/'}]},
      {...good, items: [{type: 'link', key: 'a', title: '', url: 'javascript:alert(1)'}]},
      {...good, items: [{type: 'link', key: 'a', title: '', url: 'https://u:p@x.example/'}]},
      {...good, items: [{type: 'link', key: 'a', title: '', url: 'https://a.example/'}, {type: 'link', key: 'a', title: '', url: 'https://b.example/'}]},
      {...good, items: [{type: 'link', key: 'bad key', title: '', url: 'https://a.example/'}]},
      {...good, items: [{type: 'tab', key: 'a', title: '', url: 'https://a.example/'}]},
    ];
    for (const value of bad) assert.throws(() => parseCollectionDocument(value), CollectionError, JSON.stringify(value)?.slice(0, 80));
  });

  it('is refused too deep or too large without walking the stack', () => {
    let deep = {type: 'link', key: 'leaf', title: '', url: 'https://a.example/'};
    for (let depth = 0; depth < 100_000; depth++) deep = {type: 'folder', key: `f${depth}`, title: '', children: [deep]};
    assert.throws(() => parseCollectionDocument({...good, items: [deep]}), error => error.reason === 'too-large');
    const wide = Array.from({length: 5001}, (_, index) => ({type: 'link', key: `l${index}`, title: '', url: 'https://a.example/'}));
    assert.throws(() => parseCollectionDocument({...good, items: wide}), error => error.reason === 'too-large');
  });
});

describe('adding and following', () => {
  let next = 0;
  const newId = () => id(1000 + next++);
  const link = (k, title, url = `https://${k}.example/`) => ({type: 'link', key: k, title, url});
  const doc = (items, pinned = []) => ({format: 'aux.collection', version: 1, kind: pinned.length ? 'space' : 'folder', title: 'Shared', icon: '', pinned, items});

  it('adds a collection as a new Space: pins as pins, the rest as tabs kept in it', () => {
    const browser = sidebar([{spaceId: id(1), name: 'Home'}]);
    const document = doc([link('a', 'A'), {type: 'folder', key: 'f', title: 'F', children: [link('b', 'B')]}], [link('p', 'P')]);
    const plan = addOperations(document, {kind: 'space', afterSpaceId: id(1)}, newId);
    browser.apply(plan.ops);
    const space = browser.view(plan.target.spaceId);
    assert.deepEqual(space, {name: 'Shared', pinned: ['P'], tabs: ['A', ['F', 'B']]});
    assert.deepEqual(Object.keys(plan.state.map).sort(), ['a', 'b', 'f', 'p']);
    assert.ok(browser.state().spaces.find(row => row.spaceId === plan.target.spaceId).entries.every(row => row.keepInSpace));
  });

  it('adds a collection as one folder at the top of a Space’s tabs, its pinned items first', () => {
    const browser = sidebar([{spaceId: id(1), name: 'Home', tabs: ['Mine']}]);
    const plan = addOperations(doc([link('a', 'A')], [link('p', 'P')]), {kind: 'folder', spaceId: id(1)}, newId);
    browser.apply(plan.ops);
    assert.deepEqual(browser.view(id(1)).tabs, [['Shared', 'P', 'A'], 'Mine']);
  });

  it('merges the owner’s changes: updates in place, adds, archives, reorders, and leaves the person’s own alone', () => {
    const browser = sidebar([{spaceId: id(1), name: 'Home'}]);
    const first = doc([link('a', 'A'), link('b', 'B'), {type: 'folder', key: 'f', title: 'F', children: [link('c', 'C')]}, link('d', 'D')]);
    const plan = addOperations(first, {kind: 'folder', spaceId: id(1)}, newId);
    browser.apply(plan.ops);
    // The person adds a tab of their own inside the followed folder, after A.
    browser.apply([{op: 'upsertEntry', entryId: id(500), spaceId: id(1), pinned: false, parentId: plan.target.entryId, afterId: plan.state.map.a, kind: 'tab', title: 'Mine', titleMode: 'manual', launchUrl: 'https://mine.example/', keepInSpace: true}]);
    const second = doc([link('b', 'B2', 'https://b2.example/'), link('a', 'A'), {type: 'folder', key: 'f', title: 'F', children: [link('e', 'E')]}, link('c', 'C')]);
    const located = locateTarget(browser.state(), plan.target);
    const merged = mergeOperations({document: second, spaceId: id(1), root: {entryId: plan.target.entryId, pinned: false}, entries: located.entries, state: plan.state, newId});
    browser.apply(merged.ops);
    assert.deepEqual(browser.view(id(1)).tabs, [['Shared', 'B2', 'A', 'Mine', ['F', 'E'], 'C']]);
    assert.deepEqual(browser.archived(), ['D'], 'what left the document is archived, restorable');
    assert.equal(merged.state.map.c, plan.state.map.c, 'a moved item keeps its entry');

    const again = mergeOperations({document: second, spaceId: id(1), root: {entryId: plan.target.entryId, pinned: false}, entries: locateTarget(browser.state(), plan.target).entries, state: merged.state, newId});
    assert.deepEqual(again.ops, [], 'an unchanged document changes nothing');
  });

  it('never puts back what the person moved out or removed', () => {
    const browser = sidebar([{spaceId: id(1), name: 'Home'}]);
    const document = doc([link('a', 'A'), {type: 'folder', key: 'f', title: 'F', children: [link('c', 'C')]}, link('b', 'B')]);
    const plan = addOperations(document, {kind: 'folder', spaceId: id(1)}, newId);
    browser.apply(plan.ops);
    // A moves out to the Space's own tabs; the folder F is removed.
    browser.apply([{op: 'upsertEntry', entryId: plan.state.map.a, spaceId: id(1), pinned: false, parentId: null, afterId: plan.target.entryId, kind: 'tab', title: 'A', titleMode: 'manual', launchUrl: 'https://a.example/', keepInSpace: true},
      {op: 'removeEntry', entryId: plan.state.map.f, action: 'archive'}]);
    const changed = doc([link('a', 'A renamed'), {type: 'folder', key: 'f', title: 'F', children: [link('c', 'C'), link('g', 'G')]}, link('b', 'B')]);
    const merged = mergeOperations({document: changed, spaceId: id(1), root: {entryId: plan.target.entryId, pinned: false}, entries: locateTarget(browser.state(), plan.target).entries, state: plan.state, newId});
    browser.apply(merged.ops);
    assert.deepEqual(browser.view(id(1)).tabs, [['Shared', 'B'], 'A']);
    assert.deepEqual(merged.state.released, ['a', 'c', 'f', 'g']);
    assert.deepEqual(merged.ops, [], 'B was already in place');
  });

  it('finds the target, or says it is gone or not loaded', () => {
    const browser = sidebar([{spaceId: id(1), name: 'Home'}]);
    assert.equal(locateTarget(browser.state(), {kind: 'space', spaceId: id(9)}), undefined);
    assert.equal(locateTarget({...browser.state(), groups: [{groupKey: 'default', isolated: false, contentLoaded: false}]}, {kind: 'space', spaceId: id(1)}), 'unloaded');
    assert.equal(locateTarget(browser.state(), {kind: 'space', spaceId: id(1)}).space.name, 'Home');
  });
});
