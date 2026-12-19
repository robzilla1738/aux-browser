import assert from 'node:assert/strict';

import {readFileSync} from 'node:fs';

import path from 'node:path';

import {after, test} from 'node:test';

import {Window} from 'happy-dom';

import {REPO, loadBundle, startTestDaemon} from './helpers.mjs';

const bundle = await loadBundle(), browser = await bundle.loadBrowser();

test('selectors: refs, roles with their filters, text, labels, CSS, and the two suffixes', () => {
  const {parseSelector: parse, parseChain, matches, textMatcher} = browser;
  assert.deepEqual(parse('e12'), {kind: 'ref', ref: 'e12', frame: null, element: 12});
  assert.deepEqual(parse('[ref=f2e15]'), {kind: 'ref', ref: 'f2e15', frame: 2, element: 15});
  assert.deepEqual(parse('role:button[name=Save%20draft][disabled=false]'), {kind: 'role', role: 'button', name: {kind: 'exact', value: 'Save draft'}, states: {disabled: false}});
  assert.deepEqual(parse('role:link[name*=docs]:nth(last)'), {kind: 'role', role: 'link', name: {kind: 'substring', value: 'docs'}, states: {}, nth: 'last'});
  assert.deepEqual(parse('role:h2'), {kind: 'role', role: 'heading', level: 2, states: {}});
  assert.deepEqual(parse('role:textbox[name-regex=%5Eemail][name-regex-flags=i]').name, {kind: 'pattern', source: '^email', flags: 'i'});
  assert.deepEqual(parse('text:"Sign in"'), {kind: 'text', matcher: {kind: 'exact', value: 'Sign in'}});
  assert.deepEqual(parse('div.card:has-text(/total/i):nth(2)'), {kind: 'css', selector: 'div.card', hasText: {kind: 'pattern', source: 'total', flags: 'i'}, nth: 2});
  assert.equal(parse('label:Email').kind, 'label');
  assert.throws(() => parse('  '), /empty\. Take a fresh snapshot/);
  assert.throws(() => parseChain(['form', 'e3']), /already names its frame/);
  assert.throws(() => parseChain(['e3'], {inFrame: true}), /^SelectorError: Pass the snapshot ref to page\.locator\(ref\)\. Aux will look it up in the frame that supplied it\.$/);
  assert.deepEqual([matches(textMatcher('total'), '  Order TOTAL '), matches(textMatcher('"Order total"'), 'Order  total'), matches(textMatcher('/^ord/i'), 'Order')], [true, true, true]);
});

function fakePage({requests = 0, requestMs = 0, navigates = false, spa = false, busyMs = 0} = {}) {
  let now = 0, url = 'https://a.test/';
  const clock = {now: () => now, sleep: (ms, signal) => new Promise(resolve => setImmediate(() => { if (!signal?.aborted) now += ms; resolve(); }))};
  return {clock, page: {
    url: async () => url,
    trackRequests: () => ({started: () => requests, pending: () => (now < 150 + requestMs ? requests : 0), stop() {}}),
    navigation: () => ({happened: () => navigates, closed: () => false, stop() {}}),
    domReady: async () => {}, documentInteractive: async () => {},
    mutationShare: async () => (now < busyMs ? 0.5 : 0),
  }, act: async () => { if (navigates || spa) url = 'https://a.test/next'; }};
}

test('the settle routine: the stages in order, quiet found or the 8 s ceiling', async () => {
  const plain = fakePage(), report = await browser.settleAfter(plain.act, plain.page, plain.clock);
  assert.deepEqual([report.stages, report.quiet, report.ms], [['action', 'quiet'], true, 40]);
  const busy = fakePage({requests: 2, requestMs: 400, busyMs: 900}), slow = await browser.settleAfter(busy.act, busy.page, busy.clock);
  assert.deepEqual([slow.stages, slow.requests], [['action', 'requests', 'not-quiet'], 2]);
  const app = fakePage({spa: true}), moved = await browser.settleAfter(app.act, app.page, app.clock);
  assert.deepEqual([moved.urlChanged, moved.navigated, moved.stages], [true, false, ['action', 'single-page', 'quiet']]);
  const never = fakePage({navigates: true, busyMs: 60_000}), capped = await browser.settleAfter(never.act, never.page, never.clock);
  assert.deepEqual([capped.navigated, capped.quiet, capped.ms], [true, false, 8000]);
  const loading = fakePage();
  let cancelled = false;
  loading.page.domReady = signal => new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }, {once: true}));
  const timeout = await browser.settleAfter(loading.act, loading.page, loading.clock);
  assert.equal(cancelled, true);
  assert.ok(timeout.stages.includes('dom-ready-timeout'));

  // Synchronous DOM-mutating click: dirty at t=0 and t=40 ms, quiet at t=90 ms (1/2) and t=140 ms (2/2).
  const syncMut = fakePage({busyMs: 50}), syncReport = await browser.settleAfter(syncMut.act, syncMut.page, syncMut.clock);
  assert.deepEqual([syncReport.stages, syncReport.quiet, syncReport.ms], [['action', 'quiet'], true, 140]);
  // Still mutating past t=150 ms: requires 2 quiet samples 50 ms apart once mutations end (t=240, t=290).
  const lateMut = fakePage({busyMs: 200}), lateReport = await browser.settleAfter(lateMut.act, lateMut.page, lateMut.clock);
  assert.deepEqual([lateReport.stages, lateReport.quiet, lateReport.ms], [['action', 'quiet'], true, 290]);
});

test('the page script: one line per node, refs on what can be acted on, names by the rules, and a ref found again', () => {
  const window = new Window({url: 'https://shop.test/'}), {document} = window;
  document.body.innerHTML = `
    <header><nav aria-label="Main"><a href="/home">Home</a><a href="/cart">Cart (2)</a></nav></header>
    <main>
      <h1>Garden <span>tools</span></h1>
      <div><div><p>Fresh stock every week.</p></div></div>
      <form>
        <label for="q">Search</label><input id="q" type="search" placeholder="Rakes, hoes" value="rake">
        <label><input type="checkbox" checked> In stock only</label>
        <select aria-label="Sort"><option>Price</option><option selected>Name</option></select>
        <button type="submit" disabled>Go</button>
        <input type="password" value="hunter2-secret">
      </form>
      <ul><li>Rake</li><li>Hoe</li></ul>
      <div role="button" tabindex="0">More</div>
      <script>ignored()</script><div hidden><button>Hidden</button></div>
      <img src="x.png" alt="A rake">
    </main>`;
  const script = browser.auxPageScript({document, getComputedStyle: element => window.getComputedStyle(element)});
  const {tree, refs} = script.snapshot();
  assert.equal(tree, [
    '- banner:',
    '  - navigation "Main" [ref=e1]:',
    '    - link "Home" [ref=e2] [url="/home"]',
    '    - link "Cart (2)" [ref=e3] [url="/cart"]',
    '- main:',
    '  - heading "Garden tools" [level=1]',
    '  - text: "Fresh stock every week."',
    '  - form:',
    '    - text: "Search"',
    '    - searchbox "Search" [ref=e4] [placeholder="Rakes, hoes"]: "rake"',
    '    - checkbox "In stock only" [ref=e5] [checked]',
    '    - text: "In stock only"',
    '    - combobox "Sort" [ref=e6]:',
    '      - option "Price" [ref=e7]',
    '      - option "Name" [ref=e8] [selected]',
    '    - button "Go" [ref=e9] [disabled]',
    '    - textbox [ref=e10]: "[redacted]"',
    '  - list:',
    '    - listitem "Rake" [ref=e11]',
    '    - listitem "Hoe" [ref=e12]',
    '  - button "More" [ref=e13]',
    '  - image "A rake"',
  ].join('\n'));
  assert.equal(refs, 13);
  assert.ok(!tree.includes('hunter2'), 'a password was shown');
  // A second snapshot keeps every number; a renamed element gets a new one.
  assert.equal(script.snapshot().tree, tree);
  document.querySelector('[role=button]').textContent = 'Fewer';
  assert.match(script.snapshot().tree, /button "Fewer" \[ref=e14\]/);
  // A ref whose element the page replaced is found again by role and name.
  const cart = document.querySelector('a[href="/cart"]'), copy = cart.cloneNode(true);
  cart.replaceWith(copy);
  assert.equal(script.resolve('e3'), copy);
  assert.equal(script.resolve('e999'), null);
  // A ref whose element is gone stays while it is the latest snapshot's, and is forgotten at the next one.
  const more = document.querySelector('[role=button]');
  more.remove();
  assert.equal(script.resolve('e14'), null, 'gone, and nothing like it');
  script.snapshot();
  const latestNext = script.snapshot().next;
  document.querySelector('main, body').append(more);
  assert.equal(script.resolve('e14'), null, 'forgotten: the element back is not the old ref');
  more.remove();
  // A capture snapshot gives no refs and leaves the page's refs as they were.
  const capturedTree = script.snapshot({capture: true});
  assert.deepEqual([capturedTree.refs, capturedTree.next, /\[ref=/.test(capturedTree.tree)], [0, latestNext, false]);
  // And its shape is a snapshot's: the same lines without their refs (a password redacted by capture's rule).
  assert.equal(capturedTree.tree.replaceAll('[redacted:capture]', '[redacted]'), script.snapshot().tree.replace(/ \[ref=e\d+\]/g, ''));
  // A subtree; interactive lines only; capture mode redacts typed text and secrets.
  assert.equal(script.snapshot({ref: 'e6'}).tree.split('\n')[0], '- combobox "Sort" [ref=e6]:');
  assert.ok(!script.snapshot({interactive: true}).tree.includes('Fresh stock'));
  // Capture mode: a plain field's value stays; a password is [redacted:capture] by its type.
  const captured = script.snapshot({capture: true});
  assert.ok(captured.tree.includes('"rake"') && captured.tree.includes('"[redacted:capture]"') && !captured.tree.includes('hunter2'));
  assert.deepEqual(captured.redactions, {inspected: 2, byRule: {'input-type:password': 1}});
  // A key in a plain field is replaced by its shape, the rest kept; one-time-code and a card label are fields' rules, a phone
  // number is kept;
  // a ZIP code and an 8-digit number that fails Luhn are kept.
  const form = document.querySelector('form');
  form.querySelector('input[type=search], input:not([type=password])').value = 'use sk-live0123456789abcdef now';
  form.insertAdjacentHTML('beforeend', '<input type="tel" value="205 555 0100"><input autocomplete="one-time-code" value="123456"><input aria-label="Card number" value="4242"><input name="shippingZip" value="zip code 35203"><input value="order 12345678">');
  const fields = script.snapshot({capture: true});
  assert.match(fields.tree, /"use \[redacted:capture\] now"/);
  assert.ok(fields.tree.includes('"zip code 35203"') && fields.tree.includes('"order 12345678"') && fields.tree.includes('"205 555 0100"'));
  assert.deepEqual(fields.redactions, {inspected: 7, byRule: {'api-key': 1, 'input-type:password': 1, 'autocomplete:one-time-code': 1, 'field-label:card number': 1}});
  // A frame's refs carry its number; the source can be injected as it is.
  assert.match(script.snapshot({frame: 2}).tree, /\[ref=f2e\d+\]/);
  // The injected source runs on its own, with nothing from the daemon in scope: only the frame's document and getComputedStyle.
  const injected = new Function('document', 'getComputedStyle', `return ${browser.PAGE_SCRIPT_SOURCE}`)(document, element => window.getComputedStyle(element));
  assert.match(injected.snapshot().tree, /^- banner:/);
  window.close();
});

test('a card has its own pointer point when a separately acting child covers its centre', () => {
  const window = new Window(), {document} = window;
  document.body.innerHTML = '<article><a href="/photo"><span>Photo</span></a><span>Post title</span></article>';
  const card = document.querySelector('article'), photo = document.querySelector('a span'), title = card.lastElementChild;
  const box = {x: 0, y: 0, left: 0, top: 0, width: 400, height: 160, right: 400, bottom: 160};
  document.documentElement.getBoundingClientRect = card.getBoundingClientRect = () => box;
  card.getClientRects = () => [box];
  document.elementFromPoint = x => x >= 80 && x <= 320 ? photo : title;
  const script = browser.auxPageScript({document, getComputedStyle: element => window.getComputedStyle(element)});
  const facts = script.facts(card);
  assert.equal(facts.hit, true);
  assert.equal(document.elementFromPoint(facts.x, facts.y), title);
  assert.deepEqual([facts.left, facts.top, facts.width, facts.height], [0, 0, 400, 160]);
  document.elementFromPoint = () => photo;
  assert.equal(script.facts(card).hit, false);
  window.close();
});

test('a ref distinguishes the entire name of a recycled control', () => {
  const window = new Window(), {document} = window;
  const button = document.createElement('button'), prefix = 'Project directory / '.repeat(6);
  button.textContent = prefix + 'April';
  document.body.append(button);
  const script = browser.auxPageScript({document, getComputedStyle: element => window.getComputedStyle(element)});
  const ref = script.snapshot().tree.match(/\[ref=(e\d+)\]/)[1];
  button.textContent = prefix + 'May';
  assert.equal(script.resolve(ref), null);
  button.replaceWith(button.cloneNode(true));
  assert.equal(script.resolve(ref), null);
  window.close();
});

test('an explicit outcome can end a steady action early and a changing or busy action still settles', async () => {
  for (const [scenario, options, sequence, expected] of [
    ['accepted', {}, [true, true], 'outcome'], ['reverted', {}, [true, false], 'quiet'],
    ['request', {requests: 1}, [true, true], 'quiet'], ['navigation', {navigates: true}, [true, true], 'quiet'],
  ]) {
    const {act, page, clock} = fakePage(options);
    page.outcome = async () => sequence.shift() ?? false;
    const report = await browser.settleAfter(act, page, clock);
    assert.equal(report.stages.at(-1), expected, scenario);
    if (expected === 'outcome') assert.equal(report.ms, 16);
    else assert.ok(report.ms >= 100, `${scenario}: expected >= 100 ms, got ${report.ms}`);
  }
});

test('refs take their places in one pass over each tag, not a scan of the document per ref; a replaced twin is found at its own place', () => {
  const window = new Window({url: 'https://shop.test/'}), {document} = window;
  // A hidden twin comes first: it has no ref, and is counted as `resolve` will count it.
  document.body.innerHTML = `<div hidden><button>Delete</button></div><ul>${Array.from({length: 40}, (_, row) => `<li>Row ${row} <button>Delete</button></li>`).join('')}</ul>`;
  // The whole-document reads the page script makes: every element, or every element of a tag.
  const scans = [];
  for (const name of ['querySelectorAll', 'getElementsByTagName']) {
    const real = document[name].bind(document);
    document[name] = selector => {
      if (selector === '*' || name === 'getElementsByTagName') scans.push(selector);
      return real(selector);
    };
  }
  const script = browser.auxPageScript({document, getComputedStyle: element => window.getComputedStyle(element)});
  const refs = [...script.snapshot().tree.matchAll(/button "Delete" \[ref=(e\d+)\]/g)].map(match => match[1]);
  assert.equal(refs.length, 40);
  assert.deepEqual(scans.sort(), ['BUTTON', 'LI'], '80 refs of 2 tags');
  const buttons = [...document.querySelectorAll('li button')];
  for (const row of [2, 39]) {
    const copy = buttons[row].cloneNode(true);
    buttons[row].replaceWith(copy);
    assert.equal(script.resolve(refs[row]), copy, `row ${row}`);
  }
  window.close();
});

test('a ref fails closed: a renamed element, a replacement among another number of twins and a missing one are no element, and say to refresh', () => {
  const window = new Window({url: 'https://shop.test/'}), {document} = window;
  document.body.innerHTML = `<ul>${Array.from({length: 3}, (_, row) => `<li>Row ${row} <button>Delete</button></li>`).join('')}</ul><a href="/cart">Cart (2)</a>`;
  const script = browser.auxPageScript({document, getComputedStyle: element => window.getComputedStyle(element)}), {tree} = script.snapshot();
  const refs = [...tree.matchAll(/button "Delete" \[ref=(e\d+)\]/g)].map(match => match[1]), cart = tree.match(/link "Cart \(2\)" \[ref=(e\d+)\]/)[1];
  const buttons = [...document.querySelectorAll('button')], link = document.querySelector('a');
  assert.deepEqual(refs.map(ref => script.resolve(ref)), buttons);
  // The same node as another control (a list's recycled row): not the one the ref was given to.
  link.textContent = 'Cart (3)';
  assert.equal(script.resolve(cart), null);
  assert.throws(() => script.find([{kind: 'ref', ref: cart}]), /Ref "e\d+" no longer identifies an element on this page\. Refresh the snapshot before trying again\./);
  // Read back by the action that renamed it, it is that element.
  assert.deepEqual(script.find([{kind: 'ref', ref: cart}], true), [link]);
  // Replaced among fewer twins than there were: its place among them says nothing sure, so not the first one either.
  buttons[0].closest('li').remove();
  buttons[2].replaceWith(buttons[2].cloneNode(true));
  assert.deepEqual([script.resolve(refs[2]), script.resolve(refs[1])], [null, buttons[1]]);
  // A fresh snapshot gives refs that work.
  assert.equal(script.resolve(script.snapshot().tree.match(/link "Cart \(3\)" \[ref=(e\d+)\]/)[1]), link);
  window.close();
});

test('the bridge\'s small names: its messages, the binding error, safe sends and closes, the window a chat binds to', async () => {
  const bridge = await (await loadBundle()).loadBrowser();
  assert.deepEqual([bridge.BRIDGE_CONNECTION_REPLACED_MESSAGE, bridge.BROWSER_BINDING_REQUIRED_MESSAGE, bridge.RESOLVE_BINDING_UNSUPPORTED_MESSAGE],
    ['replaced by newer connection', 'This task is not bound to a browser profile. Open it in Aux browser and try again.', 'Unsupported command: Aux.resolveBindingWindow']);
  const failed = new bridge.CliBrowserBindingError('no-normal-window', 'No window.');
  assert.deepEqual([failed instanceof Error, failed.reason, failed.message, Object.getPrototypeOf(bridge.CliBrowserBindingError), bridge.parseWsData.length, bridge.safeWebsocketSend.length, bridge.safeWebsocketClose.length, bridge.selectBindingWindow.length],
    [true, 'no-normal-window', 'No window.', Error, 1, 3, 3, 1]);
  const json = '{"a":1}';
  for (const data of [json, Buffer.from(json), new TextEncoder().encode(json).buffer, [Buffer.from('{"a"'), Buffer.from(':1}')]]) assert.deepEqual(bridge.parseWsData(data), {a: 1});
  const sent = [], socket = {readyState: 1, bufferedAmount: 0, send: text => sent.push(text), close: (code, reason) => sent.push(`closed ${code} ${reason}`)};
  assert.equal(bridge.safeWebsocketSend(socket, {method: 'ping'}), true);
  assert.equal(bridge.safeWebsocketSend({...socket, readyState: 3}, {}), false);
  assert.equal(bridge.safeWebsocketSend({...socket, send() { throw Error('gone'); }}, {}), false);
  assert.equal(bridge.safeWebsocketSend({...socket, bufferedAmount: 2 * 1024 * 1024}, {}, {backpressure: true}), false);
  assert.deepEqual(sent, ['{"method":"ping"}', 'closed 1013 backpressure']);
  bridge.safeWebsocketClose({close() { throw Error('closed already'); }}, 1000, 'bye');
  const windows = [{id: 1, type: 'popup'}, {id: 2, type: 'normal'}, {id: 3, type: 'normal', incognito: true}, {id: 4, type: 'normal'}];
  assert.deepEqual([bridge.selectBindingWindow({windows, lastFocusedWindowId: 4}), bridge.selectBindingWindow({windows: [...windows.slice(0, 3), {id: 4, type: 'normal', focused: true}]}),
    bridge.selectBindingWindow({windows: windows.slice(0, 3)}), bridge.selectBindingWindow({windows, lastFocusedWindowId: 1}),
    bridge.selectBindingWindow({windows: [windows[0]], tabCount: 3}), bridge.selectBindingWindow({windows: []})],
    [{status: 'ok', windowId: 4}, {status: 'ok', windowId: 4}, {status: 'ok', windowId: 2}, {status: 'ambiguous-windows', candidateWindowIds: [2, 4]},
      {status: 'tabs-without-normal-window', tabCount: 3}, {status: 'no-normal-window', tabCount: 0}]);
});

test('page script: Shadow DOM & >5,000-node ref healing, snapshot title, and queryAll getComputedStyle short-circuit', () => {
  const window = new Window({url: 'https://spa.test/'}), {document} = window;
  document.title = 'Dashboard';
  document.body.innerHTML = `<section id="panel"><div id="host"></div></section><div id="items">${Array.from({length: 5020}, (_, i) => `<span>row-${i}</span>`).join('')}<button data-testid="tail-save">Save tail</button></div>`;
  const host = document.getElementById('host');
  const sr = host.attachShadow({mode: 'open'});
  sr.innerHTML = `<div class="inner"><button data-testid="shadow-go">Run shadow</button></div>`;
  let styleCalls = 0;
  const script = browser.auxPageScript({
    document,
    getComputedStyle: element => {
      styleCalls++;
      return window.getComputedStyle(element);
    },
  });
  const snap = script.snapshot();
  assert.equal(snap.title, 'Dashboard', 'snapshot carries document.title directly');
  const shadowRef = snap.tree.match(/button "Run shadow" \[ref=(e\d+)\]/)?.[1];
  const tailRef = snap.tree.match(/button "Save tail" \[ref=(e\d+)\]/)?.[1];
  assert.ok(shadowRef && tailRef, snap.tree);

  // Replace the shadow button with a fresh clone -> resolves cleanly via shadowPath + data-testid.
  const oldShadowBtn = sr.querySelector('button');
  const newShadowBtn = oldShadowBtn.cloneNode(true);
  oldShadowBtn.replaceWith(newShadowBtn);
  assert.equal(script.resolve(shadowRef), newShadowBtn, 'Shadow DOM replacement heals cleanly');

  // Replace the >5,000-node button -> resolves cleanly even past the 5,000-node ofTag cap.
  const oldTailBtn = document.querySelector('[data-testid="tail-save"]');
  const newTailBtn = oldTailBtn.cloneNode(true);
  oldTailBtn.replaceWith(newTailBtn);
  assert.equal(script.resolve(tailRef), newTailBtn, '>5,000-node replacement heals cleanly');

  // queryAll short-circuits isExtensionOverlay() without calling getComputedStyle on ordinary elements.
  styleCalls = 0;
  const spans = script.find([{kind: 'css', selector: '#items > span'}]);
  assert.equal(spans.length, 5020);
  assert.equal(styleCalls, 0, 'ordinary elements in queryAll trigger zero getComputedStyle calls');
  window.close();
});

