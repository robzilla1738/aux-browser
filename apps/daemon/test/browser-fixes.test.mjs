// End-to-end tests for AI browsing fixes: extension overlays, mid-command detach recovery,
// implicit ARIA roles / native <dialog>, generous snapshot budget, and SPA blank hydration, visible controls
// in Shadow DOM / display:contents / <select><option>, eager network response bodies & HAR content.text, Full-access /tmp/ paths.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {auxPageScript} from '../src/browser/page-script.ts';
import {createBoundCdp} from '../src/browser/bound-actions.ts';
import {createWorld} from '../src/browser/world.ts';
import {createNetwork} from '../src/browse/network.ts';
import {extractBlocks} from '../src/browse/read-page.ts';
import {createSnapshots, defaultBudget, roomNote} from '../src/browse/snapshot.ts';
import {createReplFiles} from '../src/repl/files.ts';

function dom(html) {
  const window = new Window({url: 'https://app.test/'});
  window.document.write(html);
  window.document.close();
  return window;
}

// ---- Third-party chrome-extension:// overlay interference --------------------------------

test('extension overlays: facts() finds uncovered edge point or sets coveredByExtension when fully obscured', () => {
  const win = dom(`<!doctype html><html><body>
    <button id="partial">Submit</button>
    <button id="covered">Login</button>
    <button id="modal-covered">Behind modal</button>
    <com-1password-button id="op-btn"></com-1password-button>
    <iframe id="op-frame" src="chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline-menu.html"></iframe>
    <div id="site-modal"></div>
  </body></html>`);
  const doc = win.document;
  const partial = doc.getElementById('partial');
  const covered = doc.getElementById('covered');
  const modalCovered = doc.getElementById('modal-covered');
  const opBtn = doc.getElementById('op-btn');
  const opFrame = doc.getElementById('op-frame');
  const siteModal = doc.getElementById('site-modal');

  const rect = (left, top, width, height) => ({left, top, width, height, right: left + width, bottom: top + height});
  doc.documentElement.getBoundingClientRect = () => rect(0, 0, 1280, 800);
  partial.getBoundingClientRect = () => rect(100, 100, 100, 40);
  partial.getClientRects = () => [rect(100, 100, 100, 40)];
  covered.getBoundingClientRect = () => rect(100, 200, 100, 40);
  covered.getClientRects = () => [rect(100, 200, 100, 40)];
  modalCovered.getBoundingClientRect = () => rect(100, 300, 100, 40);
  modalCovered.getClientRects = () => [rect(100, 300, 100, 40)];

  // Center of `partial` (150, 120) is covered by 1Password icon, but left side (x < 140) is clear.
  // Entire `covered` button is covered by a chrome-extension:// iframe.
  // Entire `modalCovered` button is covered by an ordinary site modal (not an extension).
  doc.elementFromPoint = (x, y) => {
    if (y >= 100 && y <= 140) return x >= 140 ? opBtn : partial;
    if (y >= 200 && y <= 240) return opFrame;
    if (y >= 300 && y <= 340) return siteModal;
    return doc.body;
  };
  doc.elementsFromPoint = (x, y) => {
    if (y >= 100 && y <= 140) return x >= 140 ? [opBtn, partial, doc.body] : [partial, doc.body];
    if (y >= 200 && y <= 240) return [opFrame, covered, doc.body];
    if (y >= 300 && y <= 340) return [siteModal, modalCovered, doc.body];
    return [doc.body];
  };

  const script = auxPageScript(win);
  const partialFacts = script.facts(partial);
  assert.equal(partialFacts.hit, true, 'finds uncovered edge point beside 1Password icon');
  assert.equal(partialFacts.coveredByExtension, undefined);
  assert.ok(partialFacts.x < 140, `picked uncovered x=${partialFacts.x}`);

  const coveredFacts = script.facts(covered);
  assert.equal(coveredFacts.hit, false);
  assert.equal(coveredFacts.coveredByExtension, true, 'detects full coverage by chrome-extension:// iframe');

  const modalFacts = script.facts(modalCovered);
  assert.equal(modalFacts.hit, false);
  assert.equal(modalFacts.coveredByExtension, undefined, 'ordinary site modal is not classified as an extension overlay');
});

test('systemic DOM patterns: extension shadow stylesheet/CSS icon overlays, custom-element snapshot filtering, contenteditable editors, sticky header avoidance', () => {
  const win = dom(`<!doctype html><html><body>
    <header id="sticky">Header</header>
    <button id="under-sticky">Save</button>
    <button id="under-shadow-ext">Sign in</button>
    <button id="under-bg-ext">Autofill</button>
    <div id="ext-shadow-host"></div>
    <div id="ext-bg-icon" style="background-image:url('chrome-extension://nngceckbapebfimnlniiiahkandclblb/icon.svg')"></div>
    <com-1password-notification><button>Save in 1Password</button></com-1password-notification>
    <div id="rich" contenteditable="true" aria-label="Post body">Hello world</div>
    <div id="plain-ce" contenteditable="" aria-label="Note">Draft</div>
  </body></html>`);
  const doc = win.document;
  const shadowHost = doc.getElementById('ext-shadow-host');
  const extShadow = shadowHost.attachShadow({mode: 'open'});
  extShadow.innerHTML = `<link rel="stylesheet" href="chrome-extension://xyz/popup.css"><div id="ext-popup">Popup</div>`;

  const sticky = doc.getElementById('sticky');
  const underSticky = doc.getElementById('under-sticky');
  const underShadowExt = doc.getElementById('under-shadow-ext');
  const underBgExt = doc.getElementById('under-bg-ext');
  const extBgIcon = doc.getElementById('ext-bg-icon');
  const rich = doc.getElementById('rich');
  const plainCe = doc.getElementById('plain-ce');

  const rect = (left, top, width, height) => ({left, top, width, height, right: left + width, bottom: top + height});
  doc.documentElement.getBoundingClientRect = () => rect(0, 0, 1280, 800);
  for (const el of doc.querySelectorAll('*')) {
    el.getBoundingClientRect = () => rect(0, 0, 100, 40);
    el.getClientRects = () => [rect(0, 0, 100, 40)];
  }
  underSticky.getBoundingClientRect = () => rect(50, 40, 100, 60);
  underSticky.getClientRects = () => [rect(50, 40, 100, 60)];
  underShadowExt.getBoundingClientRect = () => rect(50, 150, 100, 40);
  underShadowExt.getClientRects = () => [rect(50, 150, 100, 40)];
  underBgExt.getBoundingClientRect = () => rect(50, 220, 100, 40);
  underBgExt.getClientRects = () => [rect(50, 220, 100, 40)];

  // Sticky header covers y < 75 (top & center of underSticky), leaving bottom y >= 75 clear.
  doc.elementFromPoint = (_x, y) => {
    if (y >= 40 && y <= 100) return y < 75 ? sticky : underSticky;
    if (y >= 150 && y <= 190) return shadowHost;
    if (y >= 220 && y <= 260) return extBgIcon;
    return doc.body;
  };
  doc.elementsFromPoint = (_x, y) => {
    if (y >= 40 && y <= 100) return y < 75 ? [sticky, underSticky, doc.body] : [underSticky, doc.body];
    if (y >= 150 && y <= 190) return [shadowHost, underShadowExt, doc.body];
    if (y >= 220 && y <= 260) return [extBgIcon, underBgExt, doc.body];
    return [doc.body];
  };

  const script = auxPageScript(win);

  // Sticky header avoidance: finds uncovered point below sticky header.
  const stickyFacts = script.facts(underSticky);
  assert.equal(stickyFacts.hit, true);
  assert.ok(stickyFacts.y >= 75, `avoids sticky header by clicking at y=${stickyFacts.y}`);

  // Any extension shadow-DOM popup (even without an iframe) and CSS background-image chrome-extension:// icon detected.
  assert.equal(script.facts(underShadowExt).coveredByExtension, true);
  assert.equal(script.facts(underBgExt).coveredByExtension, true);

  // Contenteditable editors resolve as textbox via role, CSS [role="textbox"], facts().editable, and snapshot().
  assert.equal(script.find([{kind: 'role', role: 'textbox', states: {}}]).length, 2);
  assert.equal(script.find([{kind: 'css', selector: '[role="textbox"]'}]).length, 2);
  assert.equal(script.facts(rich).editable, true);
  assert.equal(script.facts(plainCe).editable, true);

  const snap = script.snapshot();
  assert.ok(snap.tree.includes('textbox "Post body"'), `contenteditable="true" renders as textbox: ${snap.tree}`);
  assert.ok(snap.tree.includes('textbox "Note"'), `bare contenteditable="" renders as textbox: ${snap.tree}`);
  assert.ok(!snap.tree.includes('Save in 1Password'), 'injected extension custom-element widget is filtered from page snapshot');
});

test('extension overlays: click activates directly (even with force:true), getByRole ignores chrome-extension:// frames, unreadable extension frames do not warn', async () => {
  const sent = [];
  let mouseClicks = 0, activated = 0;
  const fakeTab = {
    onEvent() { return () => {}; },
    async send(method, params = {}, sessionId) {
      sent.push({method, params, sessionId});
      if (method === 'Target.attachToTarget') return {sessionId: 'S-main'};
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T1', url: 'https://dash.cloudflare.com/', title: 'Cloudflare'}};
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: {id: 'F-main', url: 'https://dash.cloudflare.com/', loaderId: 'L1'},
            childFrames: [
              {frame: {id: 'F-ext', parentId: 'F-main', url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline.html'}},
            ],
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        if (params.frameId === 'F-ext') throw new Error('Cannot access chrome-extension frame');
        return {executionContextId: 1};
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        mouseClicks++;
        return {};
      }
      if (method === 'Runtime.evaluate') {
        if (params.returnByValue === false) return {result: {objectId: 'OBJ-iframe'}};
        const expr = String(params.expression ?? '');
        if (expr.includes('script.snapshot(')) return {result: {value: {tree: '- button "Save" [ref=e1]\n- iframe [ref=e2]', refs: 2, next: 3}}};
        if (expr.includes('script.facts(')) return {result: {value: {x: 50, y: 50, left: 10, top: 10, width: 80, height: 30, visible: true, enabled: true, editable: false, hit: false, coveredByExtension: true, hasLinkDestination: false, tag: 'button', type: 'button', role: 'button'}}};
        if (expr.includes('clickCount') && expr.includes('dblclick')) { activated++; return {result: {value: true}}; }
        if (expr.includes('script.find(steps).length')) return {result: {value: 1}};
        if (expr.includes('document.title')) return {result: {value: 'Cloudflare'}};
        if (expr.includes('document.readyState')) return {result: {value: 'complete'}};
        if (expr.includes('__auxMutations')) return {result: {value: 0}};
        return {result: {value: true}};
      }
      if (method === 'DOM.describeNode') return {node: {backendNodeId: 9, frameId: 'F-ext'}};
      return {};
    },
  };
  const world = createWorld(fakeTab, {naturalInput: false});
  const page = await world.attachBrowserTab('T1');

  // 1) Snapshot suppresses "1 frame could not be read" for unreadable chrome-extension:// child iframe.
  const shot = await page.snapshot();
  assert.ok(!shot.tree.includes('could not be read'), `unexpected unread warning: ${shot.tree}`);
  assert.ok(shot.tree.includes('[origin="1Password"]'), `labels 1Password iframe: ${shot.tree}`);

  // 2) page.getByRole counts only site frames, never querying F-ext.
  sent.length = 0;
  assert.equal(await page.getByRole('button').count(), 1);
  assert.ok(!sent.some(entry => entry.method === 'Page.createIsolatedWorld' && entry.params.frameId === 'F-ext'));

  // 3) Clicking an element covered by an extension overlay activates directly, even with {force: true}.
  await page.locator('e1').click({force: true});
  assert.equal(mouseClicks, 0, 'never dispatches pointer click onto extension overlay');
  assert.equal(activated, 1, 'activates target control directly in-page');
});

// ---- Mid-command CDP detach recovery ----------------------------------------------------

test('mid-command detach recovery: retries idempotent reads seamlessly and reattaches mutations without double-firing', async () => {
  const listeners = new Set();
  let attachCount = 0, readCalls = 0, mousePresses = 0;
  const fakeTab = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params = {}, sessionId) {
      if (method === 'Target.attachToTarget') {
        attachCount++;
        return {sessionId: `S-${attachCount}`};
      }
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T1', url: 'https://producthunt.com/posts/new', title: 'Product Hunt'}};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: 'https://producthunt.com/posts/new', loaderId: `L-${attachCount}`}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: attachCount * 10};
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr === 'document.title') {
          readCalls++;
          if (readCalls === 1 && sessionId === 'S-1') {
            queueMicrotask(() => {
              for (const listener of [...listeners]) {
                listener({method: 'Target.detachedFromTarget', sessionId: 'S-1', params: {sessionId: 'S-1', targetId: 'T1', targetStillPresent: true}});
              }
            });
            throw new Error('Detached while handling command.');
          }
          return {result: {value: 'Product Hunt'}};
        }
        return {result: {value: true}};
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        mousePresses++;
        if (mousePresses === 1 && sessionId === 'S-2') {
          queueMicrotask(() => {
            for (const listener of [...listeners]) {
              listener({method: 'Target.detachedFromTarget', sessionId: 'S-2', params: {sessionId: 'S-2', targetId: 'T1', targetStillPresent: true}});
            }
          });
          throw new Error('Detached while handling command.');
        }
        return {};
      }
      return {};
    },
  };
  const world = createWorld(fakeTab, {naturalInput: false});
  const page = await world.attachBrowserTab('T1');
  assert.equal(attachCount, 1);

  // Read-only command seamlessly recovers across transient detach and succeeds!
  const title = await page.title();
  assert.equal(title, 'Product Hunt');
  assert.equal(attachCount, 2, 'reattached automatically for idempotent read');
  assert.equal(readCalls, 2);

  // Mutating command NEVER double-fires: reattaches and throws a crisp actionable status with live URL/title.
  await assert.rejects(
    page.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1}),
    error => {
      assert.match(error.message, /detached the debugger while Input\.dispatchMouseEvent ran/);
      assert.match(error.message, /reattached/);
      assert.match(error.message, /Product Hunt/);
      assert.match(error.message, /producthunt\.com\/posts\/new/);
      return true;
    },
  );
  assert.equal(mousePresses, 1, 'mutation was NOT double-fired');
  assert.equal(attachCount, 3, 'tab is already reattached for the next command');
  assert.equal(await page.title(), 'Product Hunt', 'subsequent commands succeed immediately');
});

// ---- Native <dialog>, implicit ARIA roles, Shadow DOM, display:contents, <select><option>, mega-menu ----

test('implicit ARIA roles, native <dialog>, Shadow DOM + <slot>, display:contents, <select><option>, [expanded], and mega-menu <li>', () => {
  const win = dom(`<!doctype html><html><body>
    <nav><ul>
      <li>Menu Group <ul><li><a href="/a">Alpha</a></li><li><a href="/b">Beta</a></li></ul></li>
      <li>Simple Item</li>
    </ul></nav>
    <main>
      <div style="display:contents">
        <button aria-expanded="true">24 h</button>
        <select aria-label="Time range"><option value="24h" selected>24 h</option><option value="7d">7 days</option></select>
      </div>
      <div id="host"><span>Slotted text</span></div>
      <dialog id="closed-dlg"><p>Hidden modal</p></dialog>
      <dialog id="open-dlg" open aria-label="Launch tags"><h2>Launch tags</h2><button>Done</button></dialog>
      <button role="tab">Overview</button>
    </main>
  </body></html>`);
  const doc = win.document;

  // Attach an open shadow root with a <slot> and internal shadow control + aria-labelledby.
  const host = doc.getElementById('host');
  const shadow = host.attachShadow({mode: 'open'});
  shadow.innerHTML = `<span id="sh-lbl">Range</span><button aria-labelledby="sh-lbl">Shadow Trigger</button><slot></slot>`;

  // Simulate Chromium layout where <option> inside closed <select> and `display:contents` have empty client rects!
  const rect = (w, h) => ({left: 0, top: 0, width: w, height: h, right: w, bottom: h});
  doc.documentElement.getBoundingClientRect = () => rect(1280, 800);
  for (const el of [...doc.querySelectorAll('*'), ...shadow.querySelectorAll('*')]) {
    const empty = el.tagName === 'OPTION' || el.getAttribute('style') === 'display:contents';
    el.getClientRects = () => (empty ? [] : [rect(100, 30)]);
    el.getBoundingClientRect = () => (empty ? rect(0, 0) : rect(100, 30));
  }

  const script = auxPageScript(win);

  // 1) `[role="dialog"]` CSS selector matches open native <dialog>, NOT closed <dialog>.
  const dialogs = script.find([{kind: 'css', selector: '[role="dialog"]'}]);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].id, 'open-dlg');
  const dialogButtons = script.find([{kind: 'css', selector: '[role="dialog"] button'}]);
  assert.equal(dialogButtons.length, 1);
  assert.equal(dialogButtons[0].textContent, 'Done');
  const dialogSnap = script.snapshot({selector: '[role="dialog"]'});
  assert.ok(dialogSnap.tree.includes('dialog "Launch tags"'));
  assert.ok(dialogSnap.tree.includes('button "Done"'));

  // 2) Implicit role CSS respects explicit role overrides (`<button role="tab">` is NOT matched by `[role="button"]`).
  const buttons = script.find([{kind: 'css', selector: '[role="button"]'}]);
  assert.ok(!buttons.some(el => el.getAttribute('role') === 'tab'));
  assert.ok(buttons.some(el => el.textContent === 'Shadow Trigger'), 'pierces open shadow root');

  // 3) Full snapshot preserves display:contents children, <select><option>, [expanded], Shadow DOM + <slot>, and trims mega-menu <li> name.
  const full = script.snapshot();
  assert.ok(full.tree.includes('button "24 h"'), 'button inside display:contents is visible');
  assert.ok(full.tree.includes('[expanded]'), 'aria-expanded="true" is rendered as [expanded]');
  assert.ok(full.tree.includes('option "24 h"') && full.tree.includes('[selected]'), '<option> with empty client rect in Chromium is visible');
  assert.ok(full.tree.includes('option "7 days"'));
  assert.ok(full.tree.includes('button "Range"'), 'shadow DOM button resolves aria-labelledby inside shadow root');
  assert.ok(full.tree.includes('Slotted text'), 'slotted light-DOM child appears in snapshot');
  assert.ok(!full.tree.includes('Hidden modal'), 'closed <dialog> is hidden');
  assert.ok(!full.tree.includes('listitem "Menu Group Alpha Beta"'), 'mega-menu <li> does not duplicate nested list text into its name');
  assert.ok(full.tree.includes('listitem "Simple Item"'), 'simple <li> keeps its name');

  // 4) Interactive snapshot includes <option> and combobox controls.
  const interactive = script.snapshot({interactive: true});
  assert.ok(interactive.tree.includes('combobox "Time range"'));
  assert.ok(interactive.tree.includes('option "24 h"'));

  // 5) readPage extractBlocks does not duplicate <slot> text and reads open <dialog>, skips closed <dialog>, supports implicit [role="dialog"] selector.
  const prevDoc = globalThis.document, prevLoc = globalThis.location, prevGcs = globalThis.getComputedStyle;
  try {
    globalThis.document = doc;
    globalThis.location = win.location;
    globalThis.getComputedStyle = el => win.getComputedStyle(el);
    const extracted = extractBlocks(script, {});
    const joined = extracted.blocks.map(b => b.text).join('\n');
    assert.equal(joined.split('Slotted text').length - 1, 1, 'slotted text is emitted once, never duplicated');
    assert.ok(joined.includes('Launch tags'), 'open <dialog> text is readable');
    assert.ok(!joined.includes('Hidden modal'), 'closed <dialog> text is skipped');
    const dlgOnly = extractBlocks(script, {selector: '[role="dialog"]'});
    assert.equal(dlgOnly.missing, undefined);
    assert.ok(dlgOnly.blocks.some(b => b.text.includes('Launch tags')));
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.getComputedStyle = prevGcs;
  }
});

// ---- Generous snapshot budget scaling ---------------------------------------------------

test('snapshot default budget scales generously with room so a 319-line page never collapses unnecessarily', async () => {
  assert.equal(defaultBudget(40_960), 32_768);
  assert.equal(defaultBudget(262_144), 131_072);
  assert.equal(roomNote(undefined, 40_960), undefined, 'no room note when maxChars was not explicitly requested');
  assert.ok(roomNote(500_000, 40_960)?.includes('500000'), 'notes when explicit maxChars exceeds room');

  const lines = ['- title: "Product Hunt"', ...Array.from({length: 319}, (_, i) => `- link "Product Launch Category Tag ${String(i).padStart(3, '0')}" [ref=e${i + 1}]`)];
  const tree = lines.join('\n');
  assert.ok(Buffer.byteLength(tree) > 12_000 && Buffer.byteLength(tree) < 32_768);
  const snapshots = createSnapshots({room: () => 40_960});
  const shot = await snapshots.snapshot({targetId: 'T1', url: () => 'https://producthunt.com/', snapshot: async () => ({tree, refs: 319})});
  assert.ok(!shot.tree.includes('collapsed'), '319-line page renders whole without collapsing');
  assert.ok(shot.tree.includes('Product Launch Category Tag 318'));
});

// ---- SPA blank initial hydration wait ---------------------------------------------------

test('goto waits for a blank SPA shell to hydrate before resolving, and exits promptly on about:blank', async () => {
  const listeners = new Set();
  let hydrated = false;
  const fakeTab = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(method, params = {}, sessionId) {
      if (method === 'Target.attachToTarget') return {sessionId: 'S1'};
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T1', url: 'about:blank', title: ''}};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: 'about:blank', loaderId: 'L0'}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Page.navigate') {
        const loaderId = params.url === 'about:blank' ? 'L-blank' : 'L-spa';
        hydrated = false;
        if (params.url !== 'about:blank') setTimeout(() => { hydrated = true; }, 220);
        queueMicrotask(() => {
          for (const listener of [...listeners]) {
            listener({method: 'Page.frameNavigated', sessionId, params: {frame: {id: 'F1', url: params.url, loaderId}}});
          }
        });
        return {frameId: 'F1', loaderId};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('hasContent')) return {result: {value: {ready: 'interactive', hasContent: hydrated}}};
        if (expr.includes('document.title')) return {result: {value: hydrated ? 'Cloudflare Dashboard' : ''}};
        return {result: {value: 'complete'}};
      }
      return {};
    },
  };
  const world = createWorld(fakeTab, {naturalInput: false});
  const page = await world.attachBrowserTab('T1');

  const t0 = performance.now();
  const landed = await page.goto('https://dash.cloudflare.com/analytics');
  const elapsed = performance.now() - t0;
  assert.equal(hydrated, true, 'waited until SPA shell mounted visible content');
  assert.ok(elapsed >= 180, `waited for hydration (${Math.round(elapsed)}ms)`);
  assert.equal(landed.title, 'Cloudflare Dashboard');

  const tBlank = performance.now();
  await page.goto('about:blank');
  assert.ok(performance.now() - tBlank < 400, 'about:blank does not wait for SPA hydration');
});

// ---- Eager network response body caching, child-frame requests, and HAR content.text ----

test('network eagerly caches XHR/Fetch/JSON bodies (surviving Chromium buffer eviction), tracks child frames, and writes HAR response.content.text', async () => {
  const listeners = new Set();
  const emit = event => listeners.forEach(l => l(event));
  let evicted = false;
  const page = {
    targetId: 'T1',
    sessionId: 'S-root',
    hasSession: sid => sid === 'S-root' || sid === 'S-child',
    async send(method, params) {
      if (method === 'Network.getResponseBody') {
        if (evicted) throw new Error('No resource with given identifier found');
        if (params.requestId === 'r-gql') return {body: '{"data":{"requests":1234}}', base64Encoded: false};
      }
      return {};
    },
    async sendInSession(sessionId, method, params) {
      if (sessionId === 'S-child' && method === 'Network.getResponseBody' && params.requestId === 'r-child') {
        if (evicted) throw new Error('No resource with given identifier found');
        return {body: 'Y2hpbGQ=', base64Encoded: true};
      }
      return this.send(method, params);
    },
  };
  const saved = [];
  const network = createNetwork({
    currentPage: () => page,
    subscribe: listener => (listeners.add(listener), () => listeners.delete(listener)),
    save: async (asked, bytes) => {
      const actual = `/actual/path/${path.basename(asked)}`;
      saved.push({asked, actual, text: Buffer.from(bytes).toString('utf8')});
      return actual;
    },
  });

  network.start(page);
  // Root GraphQL request
  emit({sessionId: 'S-root', method: 'Network.requestWillBeSent', params: {requestId: 'r-gql', type: 'Fetch', timestamp: 1, wallTime: 1767240000, request: {method: 'POST', url: 'https://dash.cloudflare.com/api/v4/graphql', headers: {'Content-Type': 'application/json'}}}});
  emit({sessionId: 'S-root', method: 'Network.responseReceived', params: {requestId: 'r-gql', type: 'Fetch', response: {status: 200, statusText: 'OK', mimeType: 'application/json', headers: {}}}});
  emit({sessionId: 'S-root', method: 'Network.loadingFinished', params: {requestId: 'r-gql', encodedDataLength: 26, timestamp: 1.1}});
  // Child-frame JSON request
  emit({sessionId: 'S-child', method: 'Network.requestWillBeSent', params: {requestId: 'r-child', type: 'XHR', timestamp: 2, wallTime: 1767240001, request: {method: 'GET', url: 'https://analytics.cloudflare.com/stats', headers: {}}}});
  emit({sessionId: 'S-child', method: 'Network.responseReceived', params: {requestId: 'r-child', type: 'XHR', response: {status: 200, statusText: 'OK', mimeType: 'application/json', headers: {}}}});
  emit({sessionId: 'S-child', method: 'Network.loadingFinished', params: {requestId: 'r-child', encodedDataLength: 5, timestamp: 2.05}});

  // Let eager microtasks settle, then simulate Chromium evicting its response body buffers!
  await new Promise(resolve => setTimeout(resolve, 20));
  evicted = true;

  assert.equal(network.entries(page).length, 2, 'captures both root and child-frame requests');
  // Supports both (requestId, page) and (page, requestId) argument orders!
  const gqlBody = await network.responseBody('r-gql', page);
  assert.deepEqual(gqlBody, {body: '{"data":{"requests":1234}}', base64Encoded: false});
  const childBody = await network.responseBody(page, 'r-child');
  assert.deepEqual(childBody, {body: 'Y2hpbGQ=', base64Encoded: true});

  // Also supports omitting page when passing HAR path directly: network.stop('/tmp/cf-visit.har')
  const stopped = await network.stop('/tmp/cf-visit.har');
  assert.equal(stopped.path, '/actual/path/cf-visit.har', 'stop() returns the exact path returned by save()');
  const har = JSON.parse(saved[0].text);
  assert.equal(har.log.entries.length, 2);
  assert.equal(har.log.entries[0].response.content.text, '{"data":{"requests":1234}}');
  assert.equal(har.log.entries[0].response.content.encoding, undefined);
  assert.equal(har.log.entries[1].response.content.text, 'Y2hpbGQ=');
  assert.equal(har.log.entries[1].response.content.encoding, 'base64');
});

// ---- Full-access /tmp/ HAR save path vs Auto session-tmp mapping ------------------------

test('createReplFiles writes /tmp/ directly in Full access (directTmp) and maps to session tmp/ in Auto while always returning the exact saved path', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-files-har-'));
  const realDir = realpathSync(dir);
  const directName = `cf-visit-${Date.now()}-${Math.random().toString(36).slice(2)}.har`;
  const realTmpFile = realpathSync('/tmp') + '/' + directName;
  try {
    const scope = {
      assertTaskSessionPath() {},
      awaited: async work => work(),
      publishBrowserDownload(bytes, _name, destination) {
        writeFileSync(destination, bytes);
        return destination;
      },
      openReadFile: file => {
        const bytes = readFileSync(file);
        let at = 0;
        return {size: bytes.length, read: () => bytes.subarray(at, at += 65536), close() {}};
      },
      publishOwnedBrowserDownload(bytes, name, destination) {
        return {path: this.publishBrowserDownload(bytes, name, destination), remove() {}};
      },
    };
    const outsideCalls = [];
    const insideCalls = [];

    // 1) Full access (`directTmp: () => true`): `/tmp/...` writes directly to `/private/tmp/...`.
    const fullFiles = createReplFiles({
      scope,
      taskDir: realDir,
      permit: async access => { insideCalls.push(access.path); },
      permitOutside: async access => { outsideCalls.push(access.path); },
      directTmp: () => true,
      toolCallId: () => 'call-full',
    });
    const writtenDirect = await fullFiles.save(`/tmp/${directName}`, Buffer.from('{"log":{}}'));
    assert.equal(writtenDirect, realTmpFile);
    assert.equal(readFileSync(`/tmp/${directName}`, 'utf8'), '{"log":{}}', 'file actually exists at /tmp/<name>');
    assert.deepEqual(outsideCalls, [realTmpFile]);

    // 2) Auto mode (`directTmp: () => false`): `/tmp/...` stays inside `<taskDir>/tmp/...` with zero external prompts, and returns that exact path.
    const autoTmpDir = path.join(realDir, 'tmp');
    mkdtempSync(path.join(realDir, 'keep-'));
    const {mkdirSync} = await import('node:fs');
    mkdirSync(autoTmpDir, {recursive: true});
    const autoOutside = [];
    const autoFiles = createReplFiles({
      scope,
      taskDir: realDir,
      permit: async access => { insideCalls.push(access.path); },
      permitOutside: async access => { autoOutside.push(access.path); },
      directTmp: () => false,
      toolCallId: () => 'call-auto',
    });
    const writtenAuto = await autoFiles.save(`/tmp/${directName}`, Buffer.from('{"auto":true}'));
    assert.equal(writtenAuto, path.join(realDir, 'tmp', directName));
    assert.equal(autoOutside.length, 0, 'Auto mode never triggers an external write prompt for /tmp/');
    assert.equal(readFileSync(writtenAuto, 'utf8'), '{"auto":true}');
  } finally {
    rmSync(realTmpFile, {force: true});
    rmSync(dir, {recursive: true, force: true});
  }
});

test('SPA splash hydration waits through SVG/img/progressbar logo shells, extractBlocks keeps chrome-only text, and Page.captureScreenshot retries transient detach', async () => {
  // 1) SVG/img/progressbar splash screen (Cloudflare / X style) must NOT short-circuit IN_PAGE.hydration, while text/controls or non-HTML media do.
  let hydrationExpr = '';
  const listeners = new Set();
  let screenshotAttempts = 0, attachCount = 0;
  const fakeTab = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(method, params = {}, sessionId) {
      if (method === 'Target.attachToTarget') { attachCount++; return {sessionId: `S-${attachCount}`}; }
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T-cf', url: 'https://dash.cloudflare.com/', title: 'Cloudflare'}};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: 'https://dash.cloudflare.com/', loaderId: 'L1'}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: attachCount};
      if (method === 'Page.navigate') {
        queueMicrotask(() => {
          for (const listener of [...listeners]) {
            listener({method: 'Page.frameNavigated', sessionId, params: {frame: {id: 'F1', url: params.url, loaderId: 'L-nav'}}});
          }
        });
        return {frameId: 'F1', loaderId: 'L-nav'};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('hasContent')) {
          hydrationExpr = expr;
          return {result: {value: {ready: 'complete', hasContent: true}}};
        }
        return {result: {value: 'Cloudflare'}};
      }
      if (method === 'Page.captureScreenshot') {
        screenshotAttempts++;
        if (screenshotAttempts === 1) {
          queueMicrotask(() => {
            for (const listener of [...listeners]) {
              listener({method: 'Target.detachedFromTarget', sessionId, params: {sessionId, targetId: 'T-cf', targetStillPresent: true}});
            }
          });
          throw new Error('Detached while handling command.');
        }
        return {data: Buffer.from('png-ok').toString('base64')};
      }
      return {};
    },
  };
  const world = createWorld(fakeTab, {naturalInput: false});
  const page = await world.attachBrowserTab('T-cf');
  await page.goto('https://dash.cloudflare.com/');
  assert.ok(hydrationExpr.includes('hasContent'), 'captured real IN_PAGE.hydration source');

  // Evaluate the real IN_PAGE.hydration function directly against realistic DOMs.
  const evalHydration = (html, contentType = 'text/html') => {
    const win = dom(html);
    Object.defineProperty(win.document, 'contentType', {value: contentType, configurable: true});
    const fnMatch = hydrationExpr.match(/^\(([\s\S]+?)\)\(/);
    assert.ok(fnMatch, 'extracted hydration function');
    return new Function('document', 'location', `return (${fnMatch[1]})()`)(win.document, win.location);
  };
  assert.equal(evalHydration('<html><body><div id="splash" role="progressbar"><svg><path d="M0 0"/></svg><img src="/logo.png"/></div></body></html>').hasContent, false, 'SVG/img/progressbar splash waits for SPA hydration');
  assert.equal(evalHydration('<html><body><div id="app"><h1>Cloudflare</h1></div></body></html>').hasContent, true, 'mounted text resolves hydration');
  assert.equal(evalHydration('<html><body><button>Sign in</button></body></html>').hasContent, true, 'mounted control resolves hydration');
  assert.equal(evalHydration('<html><body><img src="/photo.png"/></body></html>', 'image/png').hasContent, true, 'raw image document resolves immediately');

  const navWin = dom('<!doctype html><html><body><header><nav><h2>withaux.com</h2><p>24h Requests: 9,001</p></nav></header></body></html>');
  const prevDoc = globalThis.document, prevLoc = globalThis.location, prevGcs = globalThis.getComputedStyle;
  try {
    globalThis.document = navWin.document;
    globalThis.location = navWin.location;
    globalThis.getComputedStyle = el => navWin.getComputedStyle(el);
    const read = extractBlocks(null, {});
    const text = read.blocks.map(b => b.text).join('\n');
    assert.ok(text.includes('withaux.com') && text.includes('9,001'), `expected chrome fallback text, got: ${text}`);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.getComputedStyle = prevGcs;
  }

  // 3) Page.captureScreenshot is idempotent and seamlessly recovers across transient debugger detach.
  const shot = await page.screenshot();
  assert.equal(Buffer.from(shot).toString('utf8'), 'png-ok');
  assert.equal(screenshotAttempts, 2, 'retried Page.captureScreenshot once after transient detach');
  assert.equal(attachCount, 2, 'reattached automatically');
});

test('attachBrowserTab retries PageMoved during Page.getFrameTree instead of deadlocking, and bound-actions re-mints expired composer tab references via personTabFor', async () => {
  // 1) Page.open() retries AUX_PAGE_MOVED_BEFORE_DISPATCH on Page.getFrameTree and re-enables Page/Network without detaching.
  let frameTreeCalls = 0, pageEnables = 0, detaches = 0;
  const fakeTab = {
    onEvent() { return () => {}; },
    async send(method) {
      if (method === 'Target.attachToTarget') return {sessionId: 'S-1', reference: {targetId: 'T-cf', url: 'https://dash.cloudflare.com/', documentCapability: 'cap-fresh'}};
      if (method === 'Target.detachFromTarget') { detaches++; return {}; }
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T-cf', url: 'https://dash.cloudflare.com/home', title: 'Cloudflare'}};
      if (method === 'Page.enable') { pageEnables++; return {}; }
      if (method === 'Page.getFrameTree') {
        frameTreeCalls++;
        if (frameTreeCalls <= 2) {
          throw Object.assign(new Error('The page changed before Page.getFrameTree ran'), {
            code: 'AUX_PAGE_MOVED_BEFORE_DISPATCH',
            data: {url: 'https://dash.cloudflare.com/5a5f/monetize/monetization-gateway'},
          });
        }
        return {frameTree: {frame: {id: 'F-main', url: 'https://dash.cloudflare.com/5a5f/monetize/monetization-gateway', loaderId: 'L-2'}}};
      }
      return {};
    },
  };
  const world = createWorld(fakeTab, {naturalInput: false});
  const page = await world.attachBrowserTab('T-cf');
  assert.equal(detaches, 0, 'never detached the tab on attach-time PageMoved');
  assert.equal(frameTreeCalls, 3, 'retried Page.getFrameTree until settled');
  assert.equal(pageEnables, 2, 're-enabled Page domain after PageMoved retry');
  assert.equal(page.url(), 'https://dash.cloudflare.com/5a5f/monetize/monetization-gateway');

  // 2) createBoundCdp Target.attachToTarget falls back to personTabFor + personTab: true when an earlier message reference expired.
  const calls = [];
  const personTabs = [];
  const fakeBridge = {
    listConnectedProfiles: () => [{profileId: 'Default', connectionId: 'conn-1'}],
    onBrowserActionEvent: () => () => {},
    async runCommand({method, params}) {
      calls.push({method, params});
      if (method === 'Aux.getBrowserActionContext') {
        return {accountId: 0, profileId: 'Default', browserContextId: 'ctx-1', cookieBindingEpoch: 'e1', cookieRestoreEpoch: 'r1', hasAccountSession: true, windowId: 1};
      }
      if (method === 'Aux.listTabs') {
        return {items: [{targetId: 'T-cf', url: 'https://dash.cloudflare.com/5a5f/monetize/monetization-gateway', title: 'Monetization Gateway'}]};
      }
      if (method === 'Aux.debuggerAttach') {
        if (params.reference?.documentCapability === 'expired-cap') {
          throw Object.assign(new Error('The tab the user attached changed and the browser can no longer follow it (Tab context expired).'), {name: 'ReferenceLost'});
        }
        if (params.personTab === true) {
          return {sessionId: 'S-fresh', reference: {targetId: 'T-cf', url: 'https://dash.cloudflare.com/5a5f/monetize/monetization-gateway', documentCapability: 'cap-minted'}};
        }
      }
      throw new Error(`Unexpected bridge call: ${method}`);
    },
  };
  const bound = await createBoundCdp({
    bridge: fakeBridge,
    accountId: 0,
    profileId: 'Default',
    chatId: 'chat-cf',
    windowId: 1,
    referenceFor: async () => ({targetId: 'T-cf', url: 'https://dash.cloudflare.com/old', documentCapability: 'expired-cap'}),
    personTabFor: async tab => { personTabs.push(tab); },
  });
  const attached = await bound.send('Target.attachToTarget', {targetId: 'T-cf'});
  assert.equal(attached.sessionId, 'S-fresh');
  assert.equal(attached.reference.documentCapability, 'cap-minted');
  assert.equal(personTabs.length, 1, 'consulted personTabFor access mode before minting replacement personTab reference');
  assert.ok(calls.some(c => c.method === 'Aux.debuggerAttach' && c.params.personTab === true));
});

test('083658 click occlusion & Aux overlay exclusion: teach pill stripped, styled inner span & label accepted, sticky header nudged', async () => {
  const win = dom(`<!doctype html><html><body>
    <header id="sticky-nav" style="position:fixed;top:0;left:0;width:1280px;height:64px">Cloudflare</header>
    <button id="cf-btn"><span id="cf-span" style="cursor:pointer">Free</span></button>
    <label id="cf-label" for="cf-toggle">Enable Bot Sync</label>
    <input id="cf-toggle" type="checkbox" />
    <button id="under-full-sticky">Row actions</button>
    <button id="under-teach-pill">Cookie Preferences</button>
    <div id="real-modal" role="dialog" style="position:fixed;top:0;left:0;width:1280px;height:800px">Modal</div>
    <button id="behind-modal">Blocked</button>
    <aux-teach-pill id="teach-host" data-aux-overlay="true" data-aux-teach="true"><button>Stop &amp; save</button></aux-teach-pill>
    <aux-smart-paste-pill data-aux-smart-paste-pill="1"><button>Paste</button></aux-smart-paste-pill>
  </body></html>`);
  const doc = win.document;
  const stickyNav = doc.getElementById('sticky-nav');
  const cfBtn = doc.getElementById('cf-btn');
  const cfSpan = doc.getElementById('cf-span');
  const cfLabel = doc.getElementById('cf-label');
  const cfToggle = doc.getElementById('cf-toggle');
  const underFullSticky = doc.getElementById('under-full-sticky');
  const underTeachPill = doc.getElementById('under-teach-pill');
  const realModal = doc.getElementById('real-modal');
  const behindModal = doc.getElementById('behind-modal');
  const teachHost = doc.getElementById('teach-host');

  const rect = (left, top, width, height) => ({left, top, width, height, right: left + width, bottom: top + height});
  doc.documentElement.getBoundingClientRect = () => rect(0, 0, 1280, 800);
  stickyNav.getBoundingClientRect = () => rect(0, 0, 1280, 64);
  realModal.getBoundingClientRect = () => rect(0, 0, 1280, 800);
  for (const el of [cfBtn, cfSpan, cfLabel, cfToggle, underTeachPill, behindModal]) {
    el.getBoundingClientRect = () => rect(100, 200, 120, 36);
    el.getClientRects = () => [rect(100, 200, 120, 36)];
  }
  cfBtn.getBoundingClientRect = () => rect(100, 120, 100, 36);
  cfBtn.getClientRects = () => [rect(100, 120, 100, 36)];
  cfToggle.getBoundingClientRect = () => rect(100, 180, 20, 20);
  cfToggle.getClientRects = () => [rect(100, 180, 20, 20)];
  underTeachPill.getBoundingClientRect = () => rect(1050, 740, 160, 32);
  underTeachPill.getClientRects = () => [rect(1050, 740, 160, 32)];
  behindModal.getBoundingClientRect = () => rect(300, 300, 120, 36);
  behindModal.getClientRects = () => [rect(300, 300, 120, 36)];

  // underFullSticky initially sits completely behind the 64px fixed header (y=12..48), then moves to y=76..112 when scrolled up.
  let scrolledDeltaY = 0;
  win.scrollBy = (_dx, dy) => { scrolledDeltaY += dy; };
  underFullSticky.getBoundingClientRect = () => rect(200, 12 - scrolledDeltaY, 120, 36);
  underFullSticky.getClientRects = () => [rect(200, 12 - scrolledDeltaY, 120, 36)];

  doc.elementFromPoint = (x, y) => {
    if (x >= 100 && x <= 200 && y >= 120 && y <= 156) return cfSpan;
    if (x >= 100 && x <= 120 && y >= 180 && y <= 200) return cfLabel;
    if (x >= 200 && x <= 320 && y < 64) return stickyNav;
    if (x >= 200 && x <= 320 && y >= 64 && y <= 130) return underFullSticky;
    if (x >= 1050 && y >= 740) return teachHost;
    if (x >= 300 && x <= 420 && y >= 300 && y <= 336) return realModal;
    return doc.body;
  };
  doc.elementsFromPoint = (x, y) => {
    if (x >= 1050 && y >= 740) return [teachHost, underTeachPill, doc.body];
    return [doc.elementFromPoint(x, y), doc.body];
  };

  const script = auxPageScript(win);

  // 1) Aux overlays (teach pill, smart-paste pill) never leak into snapshot() or find().
  const snap = script.snapshot();
  assert.ok(!snap.tree.includes('Stop & save'), 'aux-teach-pill excluded from snapshot');
  assert.ok(!snap.tree.includes('Paste'), 'aux-smart-paste-pill excluded from snapshot');
  const buttons = script.find([{kind: 'role', role: 'button', states: {}}]);
  assert.ok(!buttons.some(el => el.textContent?.includes('Stop & save')), 'aux-teach-pill excluded from getByRole');

  // 2) Inner styled <span style="cursor:pointer"> inside <button> belongs to the button (hit: true).
  assert.equal(script.facts(cfBtn).hit, true, 'inner cursor:pointer span does not falsely cover its parent button');

  // 3) <label for="cf-toggle"> covering <input id="cf-toggle"> counts as hitting the checkbox.
  assert.equal(script.facts(cfToggle).hit, true, 'associated <label> does not falsely cover its input');

  // 4) Button covered by Aux Teach pill reports coveredByExtension: true so world.ts activates directly without clicking the pill.
  const pillCovered = script.facts(underTeachPill);
  assert.equal(pillCovered.hit, false);
  assert.equal(pillCovered.coveredByExtension, true);

  // 5) Button fully hidden behind fixed top header scrolls clear and hits when scroll:true.
  const stickyRecovered = script.facts(underFullSticky, {scroll: true});
  assert.ok(scrolledDeltaY < 0, 'nudged scroll upward to move button below sticky header');
  assert.equal(stickyRecovered.hit, true, 'button became uncovered after sticky-header scroll nudge');

  // 6) Real full-screen site dialog modal is NOT bypassed or nudged.
  const modalBlocked = script.facts(behindModal, {scroll: true});
  assert.equal(modalBlocked.hit, false);
  assert.equal(modalBlocked.coveredByExtension, undefined);

  // 7) Native APC observe helpers strip Aux's Teach recording pill from capture snapshots and extracted blocks.
  const {renderCaptureSnapshot, extractBlocksFromApc} = await import('../src/browser/aux-actor-observe.ts');
  const apcWithPill = {
    main_frame_data: {url: 'https://dash.cloudflare.com/', title: 'Cloudflare', document_identifier: {serialized_token: 'D1'}},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_PARAGRAPH'}, children_nodes: [{content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', text_data: {text_content: 'Analytics overview'}}}]},
        {
          content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', aria_role: 'AX_ROLE_STATUS', label: 'Aux Fast Action recording'},
          children_nodes: [
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', text_data: {text_content: 'Recording Fast Action · 4 steps'}}},
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'}}, children_nodes: [{content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', text_data: {text_content: 'Stop & save'}}}]},
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Cancel recording', form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'}}},
          ],
        },
      ],
    },
  };
  const capture = renderCaptureSnapshot({apc: ''}, apcWithPill);
  assert.ok(capture.tree.includes('Analytics overview'));
  assert.ok(!capture.tree.includes('Stop & save') && !capture.tree.includes('Recording Fast Action'), 'teach pill stripped from capture snapshot');
  const extracted = extractBlocksFromApc({apc: '', url: 'https://dash.cloudflare.com/', title: 'Cloudflare'}, apcWithPill);
  assert.ok(extracted.blocks.some(b => b.text.includes('Analytics overview')));
  assert.ok(!extracted.blocks.some(b => b.text.includes('Recording Fast Action')), 'teach pill stripped from extracted blocks');
});

test('only a popup from a live opener claims auto-print, and the PDF comes from that popup', async () => {
  const listeners = new Set(), enabled = new Map();
  const world = createWorld({
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async createAgentTab() { return {targetId: 'agent'}; },
    async send(method, params, session) {
      switch (method) {
        case 'Target.attachToTarget': return {sessionId: params.targetId};
        case 'Page.enable': enabled.set(session, params); break;
        case 'Page.getFrameTree': return {frameTree: {frame: {id: session, url: 'https://mail.test/' + session}}};
        case 'Page.printToPDF': return {data: Buffer.from('%PDF ' + session).toString('base64')};
      }
      return {};
    },
    async close() {},
  });
  await world.openTab();
  await world.attachBrowserTab('lent');
  for (const [openerId, targetId] of [['agent', 'print'], ['lent', 'print-lent'], ['unknown', 'other']]) {
    for (const listener of listeners) listener({method: 'Target.targetCreated', params: {targetInfo: {type: 'page', targetId, openerId}}});
  }
  await world.adopted();
  assert.deepEqual(Object.fromEntries(enabled), {agent: {}, lent: {}, print: {__auxAgentPopup: true}, 'print-lent': {__auxAgentPopup: true}});
  assert.equal((await world.getTabByTargetId('print').pdf()).toString(), '%PDF print');
  await world.close();
});
