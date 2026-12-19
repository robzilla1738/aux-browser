import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {createReader, formatRead} from '../src/browse/read-page.ts';
import {createReports} from '../src/browse/reports.ts';
import {findSnapshots} from '../src/browse/retire.ts';
import {budgetOf, createSnapshots, tabTag} from '../src/browse/snapshot.ts';

const size = text => Buffer.byteLength(text);
function fakePage(tree, {targetId = 'TARGET-00AB12', url = 'https://shop.test/'} = {}) {
  const page = {targetId, tree, address: url, closed: false, openedHere: true, cdp: {auxActs: 0}, url: () => page.address, title: async () => 'Shop', waitForLoadState: async () => {},
    snapshot: async options => {
      let text = typeof page.tree === 'function' ? page.tree(options) : page.tree;
      if (options.ref) {
        const lines = text.split('\n'), at = lines.findIndex(line => line.includes(`[ref=${options.ref}]`)), depth = lines[at].search(/\S/);
        const end = lines.findIndex((line, index) => index > at && line.search(/\S/) <= depth);
        text = lines.slice(at, end < 0 ? undefined : end).map(line => line.slice(depth)).join('\n');
      }
      return {tree: `- title: "Shop"\n${text}`, refs: 0};
    }};
  return page;
}
const list = (count, role = 'listitem', pad = 30) => Array.from({length: count}, (_, index) => `    - ${role} "Item ${index + 1} ${'x'.repeat(pad)}"`).join('\n');
const BIG = ['- banner:', '  - link "Home" [ref=e1]', '  - navigation:', ...Array.from({length: 40}, (_, index) => `    - link "Nav ${index}" [ref=e${10 + index}]`),
  '- main:', '  - heading "Results" [level=1]', '  - list:', list(120), '- contentinfo:', '  - text: "Footer text"'].join('\n');

test('a tree that fits comes back as it is, titled with its tab; the budget is the turn\'s result budget at most', async () => {
  const snapshots = createSnapshots(), page = fakePage('- main:\n  - button "Buy" [ref=e1]');
  const shot = await snapshots.snapshot(page);
  assert.equal(shot.tree, '- title: "Shop" [tab=ab12]\n- main:\n  - button "Buy" [ref=e1]');
  assert.equal(shot.diff, shot.tree, 'the first look: the diff is the tree');
  assert.deepEqual([budgetOf(100), budgetOf(99_999), budgetOf(undefined), budgetOf(undefined, 200_000), budgetOf(undefined, 1_000_000), budgetOf(99_999, 1_000_000), budgetOf(2_000_000, 1_000_000)],
    [1500, 40_960, 32_768, 100_000, 131_072, 99_999, 1_000_000]);
  // Asking for more than the turn has room for is said, never cut silently.
  const roomy = createSnapshots({room: () => 2000}), capped = await roomy.snapshot(fakePage(BIG), {maxChars: 50_000});
  assert.match(capped.tree, /^# note: 50000 characters were asked for; this turn has room for 2000, so this is fit to that\.\n/);
  assert.ok(size(capped.tree) <= 2200, `${size(capped.tree)} bytes`);
  assert.doesNotMatch((await createSnapshots({room: () => 1_000_000}).snapshot(page, {maxChars: 50_000})).tree, /room for/);
  assert.equal(tabTag('T1'), 't1');
});

test('a large page is outlined within its budget: every part there, the main content the most, a list\'s first entries kept', async () => {
  const snapshots = createSnapshots(), page = fakePage(BIG), {tree} = await snapshots.snapshot(page, {maxChars: 4000});
  assert.ok(size(tree) <= 4000, `${size(tree)} bytes`);
  assert.match(tree, /^# note: large page \(\d+ lines\); parts are collapsed to fit\./);
  for (const part of ['- banner:', '- main:', '- contentinfo:']) assert.ok(tree.includes(part), part);
  assert.match(tree, /- listitem "Item 1 x+"/);
  assert.match(tree, /- … \d+ more listitems \[expand=x\d+\]/);
  const share = marker => tree.split('\n').slice(tree.split('\n').findIndex(line => line.startsWith(marker))).join('\n');
  assert.ok(size(share('- main:')) - size(share('- contentinfo:')) > 2 * (size(share('- banner:')) - size(share('- main:'))), 'main gets more than the banner');
});

test('a collapsed part opens by its handle or its ref; a long list reads on in order; a part that is gone opens nothing', async () => {
  const snapshots = createSnapshots(), page = fakePage(BIG), {tree} = await snapshots.snapshot(page, {maxChars: 3000});
  const rest = tree.match(/- … (\d+) more listitems \[expand=(x\d+)\]/);
  const opened = await snapshots.snapshot(page, {expand: rest[2], maxChars: 3000});
  const first = Number(opened.tree.match(/- listitem "Item (\d+) /)[1]);
  assert.equal(first, 120 - Number(rest[1]) + 1, 'it reads on from where the list stopped');
  assert.match(opened.tree, /^# note: part of the page \(x\d+\), \d+ lines; more of it opens the same way\./);
  assert.match(opened.tree, /\[tab=ab12\] part$/m);
  assert.match(opened.tree, /^- main:\n  - list:/m, 'its ancestors first');
  const byRef = await snapshots.snapshot(page, {expand: 'e12'});
  assert.match(byRef.tree, /- link "Nav 2" \[ref=e12\]/);
  page.tree = '- main:\n  - text: "Emptied"';
  assert.match((await snapshots.snapshot(page, {expand: 'e12'})).tree, /^# note: "e12" is not on the page any more; this is the page now\./);
  assert.match((await snapshots.snapshot(page, {expand: 'x999'})).tree, /^# note: "x999" is from another page or too old; this is the page now\./);
});

test('a line too long for its share is cut with a handle, and read on from where it stopped', async () => {
  const snapshots = createSnapshots(), long = 'word '.repeat(1200), page = fakePage(`- main:\n  - paragraph: "${long}"`);
  const {tree} = await snapshots.snapshot(page, {maxChars: 1500});
  const cut = tree.match(/… \+(\d+) bytes \[expand=(x\d+)\]/);
  assert.ok(cut, tree);
  const piece = await snapshots.snapshot(page, {expand: cut[2], maxChars: 1500});
  const rest = Number(piece.tree.match(/… \+(\d+) bytes \[expand=x\d+\]$/)?.[1] ?? 0);
  assert.match(piece.tree, /\n  …\S/, 'it reads on from where the cut stopped');
  assert.ok(rest < Number(cut[1]), 'and less is left after it');
});

test('a dialog and the part that holds the focus get more of a tight budget', async () => {
  const text = name => `"${name} ${'words '.repeat(300)}"`;
  const tree = focused => ['- navigation:', `  - text: ${text('Nav')}`, '- dialog "Cookies":', `  - text: ${text('Choice')}`, `- region "Side"${focused ? ' [focused]' : ''}:`, `  - text: ${text('Side')}`,
    '- region "Other":', `  - text: ${text('Other')}`].join('\n');
  const shown = (outline, name) => size(outline.split('\n').find(line => line.includes(`"${name} `)) ?? '');
  const plain = (await createSnapshots().snapshot(fakePage(tree(false)), {maxChars: 3000})).tree;
  assert.ok(shown(plain, 'Choice') > 2 * shown(plain, 'Nav'), 'the dialog gets more than the navigation');
  const focused = (await createSnapshots().snapshot(fakePage(tree(true)), {maxChars: 3000})).tree;
  assert.ok(shown(focused, 'Side') > shown(focused, 'Other') + 100, 'the focused part gets more');
});

test('the diff: each changed line under its unchanged ancestors, against the same view; a page that mostly changed is given whole', async () => {
  const snapshots = createSnapshots(), page = fakePage('- main:\n  - list:\n    - listitem "A"\n    - listitem "B"\n  - button "Go" [ref=e1]');
  await snapshots.snapshot(page);
  assert.equal((await snapshots.snapshot(page)).diff, 'No changes since the last snapshot.');
  page.tree = '- main:\n  - list:\n    - listitem "A"\n    - listitem "C"\n  - button "Go" [ref=e1]';
  assert.equal((await snapshots.snapshot(page)).diff,
    '# note: changes since the last snapshot (+1 -1 lines). "+" is new, "-" is gone, unmarked lines are their unchanged parents.\n  - main:\n    - list:\n-     - listitem "B"\n+     - listitem "C"');
  // The interactive view has its own last seen.
  assert.equal((await snapshots.snapshot(page, {interactive: true})).diff.startsWith('- title:'), true);
  page.tree = Array.from({length: 400}, (_, index) => `- text: "line ${index}"`).join('\n');
  assert.match((await snapshots.snapshot(page)).diff, /^# note: most of the page changed since the last snapshot; this is the page now\./);
  // Another address: a first look again.
  page.address = 'https://shop.test/other';
  assert.match((await snapshots.snapshot(page)).diff, /^- title: "Shop"/);
});

test('a search keeps matches, their ancestors and nearby lines, with its count, as a part', async () => {
  const snapshots = createSnapshots(), page = fakePage(BIG), found = await snapshots.snapshot(page, {find: 'Item 77 ', context: 1});
  assert.match(found.tree, /^# note: 1 line matches "Item 77 "\./);
  assert.match(found.tree, /- main:\n…\n  - list:\n…\n    - listitem "Item 76 x+"\n    - listitem "Item 77 x+"\n    - listitem "Item 78 x+"/);
  assert.equal(found.diff, found.tree);
  assert.match((await snapshots.snapshot(page, {find: 'nothing like this'})).tree, /^# note: no lines match "nothing like this"\./);
  assert.match((await snapshots.snapshot(page, {find: 'Item', maxChars: 1500})).tree, /^# note: 120 lines match "Item"; the first \d+ are shown, so narrow the search\./);
});

test('attaching six existing owned targets reports attachment without an opening warning', async () => {
  const reports = createReports(createSnapshots()), globals = {page: null, tabs: []};
  const before = reports.observe(globals);
  globals.tabs = Array.from({length: 6}, (_, index) => ({
    ...fakePage('- main:', {targetId: `T${index}`}), openedHere: false, owned: true,
  }));
  assert.deepEqual(await reports.after(globals, before), globals.tabs.map(tab =>
    `[Aux] Attached tab: ${tab.url()} (targetId ${tab.targetId})`));
});

test('the step report: where the page landed, tabs opened and closed; a stopped step gets none', async () => {
  const snapshots = createSnapshots(), reports = createReports(snapshots), page = fakePage('- main:'), other = fakePage('- main:', {targetId: 'T2', url: 'https://b.test/'});
  const globals = {page, tabs: [page]};
  const before = reports.observe(globals);
  page.address = 'https://shop.test/cart';
  globals.tabs = [page, other];
  assert.deepEqual(await reports.after(globals, before), ['[Aux] Page: Shop — https://shop.test/cart (was https://shop.test/)', '[Aux] Opened tab: https://b.test/ (targetId T2)']);
  const next = reports.observe(globals);
  globals.tabs = [page];
  other.closed = true;
  assert.deepEqual(await reports.after(globals, next), [], 'a detached debugger leaves its tab open');
  other.targetClosed = true;
  assert.deepEqual(await reports.after(globals, next), ['[Aux] Closed a tab.']);
  // A server's own error page is a page the step landed on, with its status named, not a failed step.
  const missing = reports.observe(globals);
  page.address = 'https://shop.test/missing';
  page.documentStatus = () => 404;
  assert.deepEqual(await reports.after(globals, missing), ['[Aux] Page: Shop — https://shop.test/missing (was https://shop.test/cart) — HTTP 404']);
  delete page.documentStatus;
  const stopped = new AbortController();
  stopped.abort();
  page.address = 'https://shop.test/elsewhere';
  assert.deepEqual(await reports.after(globals, reports.observe({page, tabs: []}), stopped.signal), []);
});

test('the change report: a step that acted without a snapshot reports what changed, or that nothing has yet', async () => {
  const snapshots = createSnapshots(), reports = createReports(snapshots), page = fakePage('- main:\n  - button "Add" [ref=e1]\n  - text: "0 items"'), globals = {page, tabs: [page]};
  await snapshots.snapshot(page);
  let before = reports.observe(globals);
  page.cdp.auxActs++;
  page.tree = '- main:\n  - button "Add" [ref=e1]\n  - text: "1 item"';
  assert.deepEqual(await reports.after(globals, before), ['[Aux] The page changed (+1 -1 lines; "+" new, "-" gone):\n  - main:\n-   - text: "0 items"\n+   - text: "1 item"']);
  before = reports.observe(globals);
  page.cdp.auxActs++;
  assert.deepEqual(await reports.after(globals, before), ['[Aux] No visible change on the page yet after this step.']);
  // A step that took a snapshot gets no change report.
  before = reports.observe(globals);
  page.cdp.auxActs++;
  await snapshots.snapshot(page);
  assert.deepEqual(await reports.after(globals, before), []);
});

test('the change report tracks the most recent full/interactive view across all -> interactive -> all and ignores scoped or failed reads', async () => {
  const snapshots = createSnapshots(), reports = createReports(snapshots);
  let statusText = '0 items';
  const page = fakePage(options => options.interactive
    ? '- main:\n  - button "Add" [ref=e1]'
    : `- main:\n  - button "Add" [ref=e1]\n  - text: "${statusText}"`);
  const globals = {page, tabs: [page]};
  await snapshots.snapshot(page);
  assert.deepEqual(snapshots.lastView(page)?.options, {});
  await snapshots.snapshot(page, {interactive: true});
  assert.deepEqual(snapshots.lastView(page)?.options, {interactive: true});
  await snapshots.snapshot(page);
  assert.deepEqual(snapshots.lastView(page)?.options, {}, 'returning to full view updates lastView');
  // Scoped reads (find, ref, selector, expand) and failed reads must not overwrite lastView.
  await snapshots.snapshot(page, {interactive: true, find: 'Add'});
  await snapshots.snapshot(page, {interactive: true, ref: 'e1'});
  await snapshots.snapshot(page, {interactive: true, selector: 'main'});
  await snapshots.snapshot(page, {interactive: true, expand: 'e1'});
  const originalSnapshot = page.snapshot;
  page.snapshot = async () => { throw new Error('boom'); };
  await assert.rejects(() => snapshots.snapshot(page, {interactive: true}), /boom/);
  page.snapshot = originalSnapshot;
  assert.deepEqual(snapshots.lastView(page)?.options, {}, 'scoped and failed reads preserve lastView');
  // Text-only change is reported because the last unscoped view was full (`all`), not `interactive`.
  const before = reports.observe(globals);
  page.cdp.auxActs++;
  statusText = '1 item';
  assert.deepEqual(await reports.after(globals, before), ['[Aux] The page changed (+1 -1 lines; "+" new, "-" gone):\n  - main:\n-   - text: "0 items"\n+   - text: "1 item"']);
  // Navigating to a new URL resets lastView.
  page.address = 'https://shop.test/checkout';
  assert.equal(snapshots.lastView(page), undefined);
});

test('a delayed change report cannot overwrite a newer interactive read or a new document at the same URL', async () => {
  const snapshots = createSnapshots();
  const page = fakePage('- main:\n  - button "Add" [ref=e1]\n  - button "Undo" [ref=e2]');
  page.documentId = 'first';
  await snapshots.snapshot(page, {interactive: true});
  await snapshots.snapshot(page);
  page.tree = '- main:\n  - button "Add" [ref=e1]';
  const changes = await snapshots.changeSince(page, {edits: 20, bytes: 4000});
  assert.match(changes.diff.text, /- .*Undo/);
  await snapshots.snapshot(page, {interactive: true});
  changes.commit();
  assert.deepEqual(snapshots.lastView(page).options, {interactive: true});
  page.documentId = 'second';
  assert.equal(snapshots.lastView(page), undefined);
  const fresh = await snapshots.snapshot(page);
  assert.equal(fresh.diff, fresh.tree);
});

test('the change report: a page that changed a lot comes as the snapshot just read, which the model has then seen; with no room for one it asks', async () => {
  const snapshots = createSnapshots(), reports = createReports(snapshots), page = fakePage('- main:\n  - button "Add" [ref=e1]'), globals = {page, tabs: [page]};
  await snapshots.snapshot(page);
  const acted = tree => {
    const before = reports.observe(globals);
    page.cdp.auxActs++;
    page.tree = tree;
    return before;
  };
  const [whole] = await reports.after(globals, acted(BIG));
  assert.equal(whole, `[Aux] The page changed a lot after this step; this is the page now.\n- title: "Shop" [tab=ab12]\n${BIG}`);
  // A snapshot like any other: the context's retiring finds it, and the next snapshot is a diff against it.
  assert.deepEqual(findSnapshots(whole).map(found => [found.kind, found.titleLine]), [['full', '- title: "Shop" [tab=ab12]']]);
  assert.equal((await snapshots.snapshot(page)).diff, 'No changes since the last snapshot.');
  // It is shaped to the room the step's result has left; with less than a snapshot's smallest budget, the model is asked.
  const [fitted] = await reports.after(globals, acted(`- main:\n  - list:\n${list(200)}`), undefined, {room: 4000});
  assert.match(fitted, /^\[Aux\] The page changed a lot after this step; this is the page now\.\n# note: large page \(202 lines\); parts are collapsed to fit\..*\n- title: "Shop" \[tab=ab12\]\n- main:/);
  assert.ok(size(fitted) <= 4000, `${size(fitted)} bytes`);
  assert.deepEqual(await reports.after(globals, acted(BIG), undefined, {room: 2000}), ['[Aux] The page changed a lot after this step. Take a snapshot to read it.']);
});

test('readPage: a part at a time (a table\'s header repeated), the passages that match, and nothing readable', () => {
  const blocks = [{type: 'heading', text: '# Prices'}, {type: 'para', text: 'Intro '.repeat(300)},
    {type: 'row', table: 0, header: true, text: '| Item | Price |\n| --- | --- |'}, ...Array.from({length: 40}, (_, index) => ({type: 'row', table: 0, text: `| Thing ${index} | ${index} |`}))];
  const read = {title: 'Prices', url: 'https://shop.test/prices', blocks, cut: false};
  const first = formatRead(read, {maxChars: 1500}, false);
  assert.match(first, /^Prices — https:\/\/shop\.test\/prices\n\n# Prices\n\nIntro /);
  const next = Number(first.match(/Read on with readPage\(page, \{ offset: (\d+), charOffset: \d+ \}\)/)[1]);
  assert.match(first, /\[Aux\] Blocks 1–\d+ of 43\. Read on/);
  const later = formatRead(read, {offset: 10, maxChars: 1500}, false);
  assert.match(later, /\n\n\| Item \| Price \|\n\| --- \| --- \|\n\| Thing 7 \| 7 \|/, 'a part inside a table repeats its header rows');
  assert.equal(next, 1);
  const found = formatRead(read, {find: 'Thing 30 '}, false);
  assert.match(found, /# Prices\n\n…\n\n\| Item \| Price \|\n\| --- \| --- \|\n\n…\n\n\| Thing 29 \| 29 \|\n\| Thing 30 \| 30 \|\n\| Thing 31 \| 31 \|\n\n\[Aux\] 1 block matches "Thing 30 "\./);
  assert.match(formatRead(read, {find: 'zebra'}, false), /\[Aux\] No text matches "zebra" in the 43 blocks of this page\.$/);
  assert.match(formatRead({...read, blocks: []}, {}, true), /\[Aux\] No readable text was found in that element\. Use snapshot\(page\) to see the page's elements\.$/);
  // A whole page in one read when the turn has room and the model asks; more than the room is said.
  assert.doesNotMatch(formatRead(read, {maxChars: 1_000_000}, false, 1_000_000), /Read on/);
  assert.match(formatRead(read, {maxChars: 1_000_000}, false, 2000), /\n\n\[Aux\] 1000000 characters were asked for; this turn has room for 2000, so this is fit to that\.$/);
  // A part read stopped early (`cut`) says there is more past what was read.
  assert.match(formatRead({...read, blocks: blocks.slice(0, 5), cut: true}, {maxChars: 100_000}, false), /\[Aux\] Blocks 1–5 of 5\+\. Read on with readPage\(page, \{ offset: 5 \}\)/);
});

test('readPage reaches EOF and losslessly continues within a Unicode code block', () => {
  const text = '🪴⏳'.repeat(1600) + ' done', read = {title: 'T', url: 'u', blocks: [{type: 'code', text}], cut: false};
  let charOffset = 0, total = '';
  for (let turn = 0; turn < 30; turn++) {
    const answer = formatRead(read, {charOffset, maxChars: 1500}, false);
    assert.ok(Buffer.byteLength(answer) <= 1500);
    total += answer.split('\n\n')[1];
    const next = answer.match(/offset: 0, charOffset: (\d+)/);
    if (!next) break;
    assert.ok(Number(next[1]) > charOffset);
    charOffset = Number(next[1]);
  }
  assert.equal(total, text);
  for (const offset of [1, 9]) assert.match(formatRead(read, {offset}, false), /End of page \(1 blocks\)\.$/);
});

test('table match pages cover every row, preserve headers, and long matches have a readable excerpt', () => {
  const blocks = [{type: 'heading', text: '# Prices'}, {type: 'row', header: true, table: 1, text: '| Sku | Name |'},
    ...Array.from({length: 301}, (_, index) => ({type: 'row', table: 1, text: `| ${index} | matched |`}))];
  const read = {title: 'T', url: 'u', blocks, cut: false}, ids = [];
  let offset = 0;
  do {
    const answer = formatRead(read, {find: 'matched', context: 0, offset, maxChars: 1500}, false);
    assert.ok(answer.includes('# Prices') && answer.includes('| Sku | Name |'));
    ids.push(...[...answer.matchAll(/\| (\d+) \| matched \|/g)].map(match => Number(match[1])));
    const next = answer.match(/Continue the same find with \{ offset: (\d+) \}/);
    if (!next) break;
    assert.ok(Number(next[1]) > offset);
    offset = Number(next[1]);
  } while (offset < 301);
  assert.deepEqual(ids, Array.from({length: 301}, (_, index) => index));
  assert.match(formatRead(read, {find: 'matched', offset: 301}, false), /End of matches/);
  const long = {...read, blocks: [{type: 'para', text: 'x'.repeat(5000) + 'middle needle' + 'x'.repeat(5000)}]};
  assert.match(formatRead(long, {find: /middle ne+dle/, maxChars: 1500}, false), /middle needle.*Read block with \{ offset: 0 \}/);
});

test('isolated DOM reads send the requested block slice, preserve its tail, and end at the true block count', async () => {
  const window = new Window({url: 'https://docs.test/'}), token = '🥝'.repeat(7000), packets = [];
  window.document.body.innerHTML = `<main><p>earlier</p><p>${token}</p><p>last block</p></main>`;
  const page = {targetId: 'TAB', url: () => window.location.href, inWorld(fn, arg) {
    const packet = new Function('document', 'location', 'getComputedStyle', 'arg', `return (${fn})(null, arg)`)(window.document, window.location, window.getComputedStyle.bind(window), arg);
    packets.push(packet);
    return packet;
  }};
  const read = createReader({currentPage: () => page});
  try {
    let offset = 1, charOffset = 0, answer, text = '';
    for (let turn = 0; turn < 100; turn++) {
      answer = await read({offset, charOffset, maxChars: 1500});
      text += answer.split('\n\n').slice(1).filter(part => !part.startsWith('[Aux]')).join('');
      const next = answer.match(/offset: (\d+)(?:, charOffset: (\d+))? \}/);
      if (!next) break;
      offset = Number(next[1]); charOffset = Number(next[2] ?? 0);
    }
    assert.equal(text, token + 'last block');
    assert.ok(packets.every(packet => packet.blocks.every(block => block.text.length <= 1500 && block.text !== 'earlier')));
    assert.match(await read({offset: 4}), /End of page \(3 blocks\)/);
  } finally { await window.happyDOM.close(); }
});

test('snapshots.forgetSeen clears remembered outlines and handles per tab or globally on rewind/compaction', async () => {
  const snapshots = createSnapshots();
  const pageA = fakePage('- main:\n  - button "Buy" [ref=e1]', {targetId: 'T-A'});
  const pageB = fakePage('- main:\n  - button "Sell" [ref=e2]', {targetId: 'T-B'});
  await snapshots.snapshot(pageA);
  await snapshots.snapshot(pageB);
  assert.equal((await snapshots.snapshot(pageA)).diff, 'No changes since the last snapshot.');
  assert.equal((await snapshots.snapshot(pageB)).diff, 'No changes since the last snapshot.');
  // Per-tab forgetSeen resets only pageA while keeping pageB's diff baseline.
  snapshots.forgetSeen('T-A');
  assert.equal(snapshots.lastView(pageA), undefined);
  assert.ok(snapshots.lastView(pageB));
  const afterA = await snapshots.snapshot(pageA);
  assert.equal(afterA.diff, afterA.tree, 'forgotten tab returns full snapshot instead of stale diff');
  assert.equal((await snapshots.snapshot(pageB)).diff, 'No changes since the last snapshot.');
  // Global clear resets all tabs.
  snapshots.clear();
  assert.equal(snapshots.lastView(pageA), undefined);
  assert.equal(snapshots.lastView(pageB), undefined);
  const afterB = await snapshots.snapshot(pageB);
  assert.equal(afterB.diff, afterB.tree);
});
