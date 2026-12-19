import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {readFileSync} from 'node:fs';
import {importOperations, parseSpacesFile, spacesBookmarksHtml, spacesFile, type ExportBookmark, type OrganizationExport} from '../../../../shared/spaces-file.ts';
import {describeSpace, importedSummary, reviewNote, reviewOf, signInChoices, type ListedSpace} from './spaces.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const state: OrganizationExport = {
  exportRevision: 4,
  groups: [{groupKey: 'default', isolated: false, contentLoaded: true}, {groupKey: id(90), isolated: true, contentLoaded: false}],
  spaces: [
    {spaceId: id(2), groupKey: id(90), afterSpaceId: id(1), name: 'Work', icon: '💼'},
    {spaceId: id(1), groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: 'house', theme: {accent: '#336699'}, mode: 'dark', bookmarkHome: true,
      entries: [
        {entryId: id(12), kind: 'tab', pinned: true, parentId: id(11), afterId: null, title: 'Mail', titleMode: 'manual', launchUrl: 'https://mail.example/', keepInSpace: true},
        {entryId: id(13), kind: 'tab', pinned: true, parentId: null, afterId: id(11), title: 'News', titleMode: 'automatic', launchUrl: 'https://news.example/', keepInSpace: true},
        {entryId: id(11), kind: 'folder', pinned: true, parentId: null, afterId: null, title: 'Inbox', titleMode: 'manual', keepInSpace: true},
        {entryId: id(14), kind: 'tab', pinned: false, parentId: null, afterId: null, title: 'Docs', titleMode: 'automatic', launchUrl: 'https://docs.example/', keepInSpace: true},
      ],
      bookmarks: [{uuid: id(20), kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'A & <B>', url: 'https://a.example/?x="1"'}]},
  ],
};
const file = spacesFile(state, {spaceIds: [], sync: spaceId => spaceId !== id(2), now: new Date('2026-12-02T12:00:00Z'), appVersion: '158.0.8127.90'});

describe('Spaces file', () => {
  it('holds every Space in the browser’s order, with its trees in sibling order', () => {
    assert.deepEqual(file.spaces.map(space => space.name), ['Personal', 'Work']);
    const [personal, work] = file.spaces;
    assert.deepEqual(personal!.pinned, [
      {type: 'folder', title: 'Inbox', keep: true, children: [{type: 'tab', title: 'Mail', titleMode: 'manual', url: 'https://mail.example/', keep: true}]},
      {type: 'tab', title: 'News', titleMode: 'automatic', url: 'https://news.example/', keep: true},
    ]);
    assert.deepEqual(personal!.tabs.map(item => item.title), ['Docs']);
    assert.equal(personal!.bookmarks.bar?.length, 1);
    assert.deepEqual([personal!.theme, personal!.mode, personal!.sync, personal!.complete], [{accent: '#336699'}, 'dark', true, true]);
    assert.deepEqual([work!.isolated, work!.sync, work!.complete], [true, false, false]);
  });

  it('reads back exactly what it wrote', () => {
    assert.deepEqual(parseSpacesFile(JSON.stringify(file)), file);
  });

  it('says in words why a file isn’t one it can import', () => {
    assert.throws(() => parseSpacesFile('{'), {message: /isn’t JSON/});
    assert.throws(() => parseSpacesFile('{"format":"other"}'), {message: /isn’t a Spaces file/});
    assert.throws(() => parseSpacesFile(JSON.stringify({...file, version: 2})), {message: /newer Aux/});
    assert.throws(() => parseSpacesFile(JSON.stringify({...file, spaces: [{...file.spaces[0], pinned: [{type: 'tab', title: 'x'}]}]})), {message: /A link in “Personal” isn’t text\./});
  });

  it('imports chosen Spaces as new ones, parents before children, each after its sibling, a home’s bar as a folder', () => {
    let n = 100;
    const plan = importOperations(file, [0, 1], {afterSpaceId: id(2), newId: () => id(n++)});
    const ops = plan.ops.map(({op, ...rest}) => [op, rest.title ?? rest.name ?? rest.groupKey, rest.parentId ?? null, rest.afterId ?? rest.afterSpaceId ?? null]);
    assert.deepEqual(ops, [
      ['upsertSpace', 'Personal', null, id(2)],
      ['upsertEntry', 'Inbox', null, null],
      ['upsertEntry', 'Mail', id(101), null],
      ['upsertEntry', 'News', null, id(101)],
      ['upsertEntry', 'Docs', null, null],
      ['upsertBookmark', 'Bookmarks Bar', null, null],
      ['upsertBookmark', 'A & <B>', id(105), null],
      ['ensureGroup', id(108), null, null],
      ['upsertSpace', 'Work', null, id(100)],
    ]);
    assert.equal(plan.ops.every(op => op.op !== 'upsertBookmark' || op.root === 'space'), true);
    assert.deepEqual(plan.spaces.map(space => [space.name, space.sync]), [['Personal', true], ['Work', false]]);
  });

  it('imports an isolated Space into its own visible home, preserving nested bookmarks and sibling order', () => {
    const link = (title: string) => ({type: 'url' as const, title, url: 'https://example.org/'});
    const bookmarks = {space: [{type: 'folder' as const, title: 'Notes', children: [link('One'), link('Two')]}],
      bar: [link('Bar')], other: [link('Other')], mobile: [link('Mobile')]};
    const source = {...file, spaces: [{...file.spaces[1]!, complete: true, bookmarks}]};
    let n = 300;
    const {ops} = importOperations(source, [0], {afterSpaceId: id(2), newId: () => id(n++)});
    assert.deepEqual(ops.slice(0, 3).map(op => op.op), ['ensureGroup', 'upsertSpace', 'setBookmarkHome']);
    assert.deepEqual(ops[2], {op: 'setBookmarkHome', groupKey: id(301), spaceId: id(300)});
    // Native exports a home's plain roots only, skipping its tagged folder.
    const visible = ops.filter((op): op is typeof op & ExportBookmark => op.op === 'upsertBookmark' && op.root === 'bar' && op.spaceId === id(300));
    const exported = spacesFile({exportRevision: 1, groups: [{groupKey: id(301), isolated: true, contentLoaded: true}],
      spaces: [{spaceId: id(300), groupKey: id(301), afterSpaceId: null, name: 'Work', icon: '', bookmarkHome: true,
        entries: [], bookmarks: visible}]}, {spaceIds: [], sync: () => false, now: new Date(), appVersion: '1'});
    assert.deepEqual(exported.spaces[0]!.bookmarks.bar, [...bookmarks.space,
      {type: 'folder', title: 'Bookmarks Bar', children: bookmarks.bar},
      {type: 'folder', title: 'Other Bookmarks', children: bookmarks.other},
      {type: 'folder', title: 'Mobile Bookmarks', children: bookmarks.mobile}]);
  });

  it('takes folders as deep as the browser holds, counting the folder the bar goes in, and says so in words past that', () => {
    const nest = <T>(levels: number, leaf: T, wrap: (child: T) => T): T => { let item = leaf; for (let i = 0; i < levels; i++) item = wrap(item); return item; };
    const pinIn = (folders: number) => nest(folders, {type: 'tab', title: 'Deep', url: 'https://deep.example/'} as unknown, child => ({type: 'folder', title: 'F', children: [child]}));
    const markIn = (folders: number) => nest(folders, {type: 'url', title: 'Deep', url: 'https://deep.example/'} as unknown, child => ({type: 'folder', title: 'F', children: [child]}));
    const one = (fields: Record<string, unknown>) => JSON.stringify({...file, spaces: [{...file.spaces[0], pinned: [], tabs: [], bookmarks: {}, ...fields}]});
    assert.equal(parseSpacesFile(one({pinned: [pinIn(127)]})).spaces[0]!.pinned.length, 1);
    assert.throws(() => parseSpacesFile(one({pinned: [pinIn(128)]})), {message: /more than 127 nested folders/});
    assert.equal(Object.keys(parseSpacesFile(one({bookmarks: {space: [markIn(127)]}})).spaces[0]!.bookmarks).length, 1);
    assert.equal(Object.keys(parseSpacesFile(one({bookmarks: {bar: [markIn(126)]}})).spaces[0]!.bookmarks).length, 1);
    assert.throws(() => parseSpacesFile(one({bookmarks: {bar: [markIn(127)]}})), {message: /once imported/});
    // The deepest bar the file takes imports with every link at most 127 folders down, the bar's own folder counted.
    const plan = importOperations(parseSpacesFile(one({bookmarks: {bar: [markIn(126)]}})), [0], {afterSpaceId: null, newId: () => crypto.randomUUID()});
    const parents = new Map(plan.ops.filter(op => op.op === 'upsertBookmark').map(op => [op.uuid as string, op.parentId as string | null]));
    const depth = (uuid: string): number => { const parent = parents.get(uuid); return parent ? 1 + depth(parent) : 0; };
    assert.equal(Math.max(...[...parents.keys()].map(depth)), 127);
    // A hostile nesting far past that is refused with words, not a stack overflow.
    assert.throws(() => parseSpacesFile(one({pinned: [pinIn(100_000)]})), {message: /more than 127 nested folders/});
  });

  it('refuses fields of the wrong kind with words', () => {
    const one = (fields: Record<string, unknown>) => JSON.stringify({...file, spaces: [{...file.spaces[0], ...fields}]});
    assert.throws(() => parseSpacesFile(one({name: 7})), {message: /The name of Space 1 isn’t text/});
    assert.throws(() => parseSpacesFile(one({pinned: [{type: 'tab', title: ['x'], url: 'https://x.example/'}]})), {message: /A title in “Personal” isn’t text/});
    assert.throws(() => parseSpacesFile(one({tabs: 'x'})), {message: /aren’t a list/});
    assert.throws(() => parseSpacesFile(one({bookmarks: []})), {message: /bookmarks of “Personal” aren’t readable/});
    assert.throws(() => parseSpacesFile(one({bookmarks: {bar: [{type: 'url', title: 'x', url: {href: 'https://x.example/'}}]}})), {message: /A bookmark link in “Personal” isn’t text/});
    assert.throws(() => parseSpacesFile(one({theme: 'blue'})), {message: /theme of “Personal” isn’t readable/});
    assert.throws(() => parseSpacesFile(one({pinned: [null]})), {message: /isn’t readable/});
    assert.throws(() => parseSpacesFile(JSON.stringify({...file, spaces: []})), {message: /holds no Spaces/});
    assert.throws(() => parseSpacesFile(one({name: '', tabs: 'x'})), {message: 'The pins or tabs of “Space 1” aren’t a list.', unnamedSpace: 1});
    assert.throws(() => parseSpacesFile(one({name: 'Space 1', tabs: 'x'})), (error: {unnamedSpace?: number}) => error.unnamedSpace === undefined, 'a real name is not marked');
    assert.throws(() => parseSpacesFile(JSON.stringify({...file, version: '1'})), {message: /version isn’t one Aux knows/});
  });

  it('reads a very large file whole, and keeps every link as it is, bookmarklets and file links included', () => {
    const many = Array.from({length: 50_000}, (_, index) => ({type: 'tab', title: `Tab ${index}`, titleMode: 'manual', url: `https://example.org/${index}`, keep: true}));
    const schemes = [{type: 'url', title: 'Bookmarklet', url: 'javascript:alert(document.title)'}, {type: 'url', title: 'Local', url: 'file:///Users/me/notes.html'},
      {type: 'url', title: 'Data', url: 'data:text/plain,hi'}, {type: 'url', title: 'Chrome', url: 'chrome://settings/'}];
    const read = parseSpacesFile(JSON.stringify({...file, spaces: [{...file.spaces[0], tabs: many, bookmarks: {space: schemes}}]}));
    assert.equal(read.spaces[0]!.tabs.length, 50_000);
    const plan = importOperations(read, [0], {afterSpaceId: null, newId: () => crypto.randomUUID()});
    assert.deepEqual(plan.ops.filter(op => op.op === 'upsertBookmark').map(op => op.url), schemes.map(mark => mark.url));
    assert.equal(plan.ops.filter(op => op.op === 'upsertEntry').length, 50_000 + 3);
  });

  it('leaves out a link longer than the browser holds, and counts it', () => {
    const long = {...file, spaces: [{...file.spaces[0]!, pinned: [{type: 'tab' as const, title: 'Long', titleMode: 'manual' as const, url: `https://x.example/${'a'.repeat(40_000)}`, keep: true}], tabs: [], bookmarks: {}}]};
    const plan = importOperations(long, [0], {afterSpaceId: null, newId: () => crypto.randomUUID()});
    assert.deepEqual([plan.ops.length, plan.linksLeftOut], [1, 1]);
  });

  it('cuts a long title at the same UTF-8 boundary as a character-by-character walk', () => {
    const utf8 = new TextEncoder();
    const reference = (value: string, bytes: number) => {
      if (utf8.encode(value).length <= bytes) return value;
      let out = '';
      for (const character of value) {
        if (utf8.encode(out + character).length > bytes) break;
        out += character;
      }
      return out;
    };
    const mixed = Array.from({length: 700}, (_, index) => ['a', 'é', '💼', '\uD800'][index % 4]).join('');
    const titles = ['', 'a'.repeat(4_096), 'a'.repeat(4_097), 'é'.repeat(2_048), 'é'.repeat(2_049), '💼'.repeat(1_024), '💼'.repeat(1_025), '\uD800'.repeat(1_366), mixed];
    for (const [index, title] of titles.entries()) {
      const one = {...file, spaces: [{...file.spaces[0]!, pinned: [], tabs: [{type: 'tab' as const, title, titleMode: 'manual' as const, url: 'https://x.example/', keep: true}], bookmarks: {}}]};
      const plan = importOperations(one, [0], {afterSpaceId: null, newId: () => id(index + 200)});
      assert.equal(plan.ops.find(op => op.op === 'upsertEntry')!.title, reference(title, 4_096));
    }
  });

  it('writes a bookmarks file every browser reads, a folder per Space, with text escaped', () => {
    const html = spacesBookmarksHtml(file);
    assert.equal(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>'), true);
    assert.ok(html.includes('<DT><H3>Personal</H3>'));
    assert.ok(html.includes('<DT><H3>Pinned</H3>'));
    assert.ok(html.includes('<DT><A HREF="https://a.example/?x=&quot;1&quot;">A &amp; &lt;B&gt;</A>'));
  });
});

describe('Settings › Spaces', () => {
  const space = (n: number, more: Partial<ListedSpace> = {}): ListedSpace => ({
    spaceId: id(n), groupKey: 'default', name: `Space ${n}`, icon: '', isolated: false, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0, ...more,
  });

  it('describes a Space by what it holds, its group peers, and whether it stays here', () => {
    const personal = space(1, {name: 'Personal', pins: 3, tabs: 1});
    assert.equal(describeSpace(personal, [personal]), '3 pins · 1 tab', 'a lone Space omits sign-in text');
    assert.equal(describeSpace({...personal, sync: false}, [{...personal, sync: false}]), '3 pins · 1 tab · On this Mac only');

    const workIsolated = space(2, {groupKey: id(90), name: 'Work', isolated: true, sync: false});
    assert.equal(describeSpace(personal, [personal, workIsolated]), '3 pins · 1 tab · Own sign-ins', 'sole Space in default also has own sign-ins');
    assert.equal(describeSpace(workIsolated, [personal, workIsolated]), 'Empty · Own sign-ins · On this Mac only');

    const workShared = space(2, {groupKey: 'default', name: 'Work', sync: false});
    assert.equal(describeSpace(personal, [personal, workShared]), '3 pins · 1 tab · Shares sign-ins with Work');
    assert.equal(describeSpace(workShared, [personal, workShared]), 'Empty · Shares sign-ins with Personal · On this Mac only');

    const side = space(3, {groupKey: 'default', name: 'Side'});
    const school = space(4, {groupKey: 'default', name: ''});
    assert.equal(describeSpace(personal, [personal, workShared, side]), '3 pins · 1 tab · Shares sign-ins with Work + 1 more');
    assert.equal(describeSpace(personal, [personal, workShared, side, school]), '3 pins · 1 tab · Shares sign-ins with Work + 2 more');
    assert.equal(describeSpace(personal, [personal, school]), '3 pins · 1 tab · Shares sign-ins with Untitled Space');

    // Backwards-compatible fallback when talking to an older daemon without groupKey.
    const legacy = {spaceId: id(5), name: 'Legacy', icon: '', isolated: true, sync: false, complete: true, pins: 0, tabs: 0, bookmarks: 0};
    assert.equal(describeSpace(legacy, [personal, legacy]), 'Empty · Own sign-ins · On this Mac only');
  });

  it('derives sign-in move choices by group peers and other distinct groups', () => {
    const personal = space(1, {groupKey: 'default', name: 'Personal'});
    const side = space(2, {groupKey: 'default', name: 'Side'});
    const work = space(3, {groupKey: id(90), name: 'Work', isolated: true});
    const school = space(4, {groupKey: id(91), name: 'School', isolated: true});
    const play = space(5, {groupKey: id(92), name: 'Play', isolated: true});
    assert.deepEqual(signInChoices(personal, [personal]), {canSeparate: false, otherGroups: []});
    assert.deepEqual(signInChoices(personal, [personal, side]), {canSeparate: true, otherGroups: []});
    assert.deepEqual(
      signInChoices(work, [personal, side, work]),
      {canSeparate: false, otherGroups: [{groupKey: 'default', name: 'Personal', members: [personal, side]}]},
      'a multi-Space group is named by its first Space in browser order',
    );
    assert.deepEqual(
      signInChoices(personal, [personal, side, work, school, play]).otherGroups.map(group => group.name),
      ['Work', 'School', 'Play'],
    );
    assert.equal(signInChoices(personal, [personal, side, work, school, play]).canSeparate, true);
  });

  it('reviews a file: a Space already here imports as a copy and is not chosen at first', () => {
    const review = reviewOf(JSON.stringify(file), [id(1)]);
    assert.deepEqual(review.rows.map(row => [row.name, row.isHere]), [['Personal', true], ['Work', false]]);
    assert.ok(review.rows[0]!.detail.includes('Already here, imports as a copy'));
    assert.ok(review.rows[1]!.detail.includes('Stays on this Mac'));
    assert.deepEqual([review.chosen, review.isAllHere, reviewNote(review, 1)], [[1], false, 'The Spaces you choose are added as new Spaces, after the ones here.']);
  });

  it('reviews a file whose every Space is here (one this Mac exported): all are chosen, as copies, and the note says so', () => {
    const review = reviewOf(JSON.stringify(file), [id(1), id(2)]);
    assert.deepEqual([review.chosen, review.isAllHere], [[0, 1], true]);
    assert.equal(reviewNote(review, 2), 'These Spaces are already here. Importing them adds copies, after the Spaces here.');
    assert.equal(reviewNote({...review, rows: review.rows.slice(0, 1)}, 1), 'This Space is already here. Importing it adds a copy, after the Spaces here.');
    assert.equal(reviewNote(review, 0), 'Tick the Spaces to import.');
  });

  it('says every reason a file can\'t be read in the reader\'s language', () => {
    const one = (fields: Record<string, unknown>) => JSON.stringify({...file, spaces: [{...file.spaces[0], ...fields}]});
    const nest = (folders: number, leaf: unknown): unknown => (folders ? {type: 'folder', title: 'F', children: [nest(folders - 1, leaf)]} : leaf);
    const bad = [
      'not json', '{"format":"other"}', JSON.stringify({...file, version: 2}), JSON.stringify({...file, version: '1'}), JSON.stringify({...file, spaces: []}),
      JSON.stringify({...file, spaces: [7]}), one({name: 7}),
      one({tabs: 'x'}), one({pinned: [nest(128, {type: 'tab', title: 'Deep', url: 'https://deep.example/'})]}), one({pinned: [null]}),
      one({pinned: [{type: 'tab', title: ['x'], url: 'https://x.example/'}]}), one({pinned: [{type: 'x', title: 't'}]}), one({pinned: [{type: 'tab', title: 't', url: 7}]}),
      one({bookmarks: {bar: 'x'}}), one({bookmarks: {bar: [nest(127, {type: 'url', title: 'Deep', url: 'https://deep.example/'})]}}), one({bookmarks: {bar: [null]}}),
      one({bookmarks: {bar: [{type: 'url', title: 7, url: 'https://x.example/'}]}}), one({bookmarks: {bar: [{type: 'x', title: 't'}]}}),
      one({bookmarks: {bar: [{type: 'url', title: 't', url: 7}]}}), one({theme: 'blue'}), one({bookmarks: []}),
    ];
    const english = bad.map(text => { try { parseSpacesFile(text); } catch (error) { return (error as Error).message; } return assert.fail(text); });
    assert.equal(new Set(english.map(message => message.replace(/\d+/g, 'N'))).size, 21, 'one input for each reason the reader gives');
    const german = JSON.parse(readFileSync(new URL('../../../build/catalog/own-de.json', import.meta.url), 'utf8')) as Record<string, string>;
    Object.assign(globalThis, {chrome: {i18n: {getMessage: (name: string) => german[name.replace('@', '.')] ?? ''}}});
    try {
      const said = bad.map(text => { try { reviewOf(text, []); } catch (error) { return (error as Error).message; } return assert.fail(text); });
      said.forEach((message, index) => assert.ok(!/isn’t|aren’t|neither|nested|Spaces file/.test(message), `${english[index]} → ${message}`));
      assert.equal(said[4], 'Diese Bereichsdatei enthält keine Bereiche.');
      assert.equal(said[7], 'Die Pins oder Tabs von „Personal“ sind keine Liste.');
      assert.equal(said[8], '„Personal“ hat Pins oder Tabs in mehr als 127 verschachtelten Ordnern.');
      assert.equal(said[5], 'Bereich 1 in dieser Datei kann nicht gelesen werden.');
      // A Space with no name is “Space 2” in the reader's words; a Space named “Space 2” keeps its name exactly.
      const two = (first: Record<string, unknown>, second: Record<string, unknown>) =>
        JSON.stringify({...file, spaces: [{...file.spaces[0], ...first}, {...file.spaces[0], ...second}]});
      assert.throws(() => reviewOf(two({name: 'Space 2'}, {name: '', tabs: 'x'}), []), {message: 'Die Pins oder Tabs von „Bereich 2“ sind keine Liste.'});
      assert.throws(() => reviewOf(two({name: 'Space 2', tabs: 'x'}, {name: ''}), []), {message: 'Die Pins oder Tabs von „Space 2“ sind keine Liste.'});
      assert.throws(() => reviewOf(one({name: 'Space 1', theme: 'blue'}), []), {message: 'Das Design von „Space 1“ kann nicht gelesen werden.'});
    } finally {
      delete (globalThis as {chrome?: unknown}).chrome;
    }
  });

  it('sums up an import', () => {
    assert.equal(importedSummary({spaces: [{spaceId: id(1), name: 'A', sync: true}], deferred: 0, refused: 0, linksLeftOut: 2}), 'Imported 1 Space. 2 links were too long to keep.');
  });
});
