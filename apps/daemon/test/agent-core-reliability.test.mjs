// Regression tests for agent-core reliability fixes:
// 1. Stack-overflow elimination across page-script (cyclic aria-owns, deep DOM), tree.ts, read-page.ts,
//    aux-actor-observe.ts, apc.mjs, and QuickJS REPL sandbox (guest recursion, circular/deep host-guest values).
// 2. Playwright selector parity (`:has-text("...")` substring, `:text()`, `:text-is()`, `:visible`, `:nth()`,
//    nested parens, apostrophes, `>>` chains, descendant combinator after custom pseudos, `role=`/`text=`/`css=`).
// 3. Key chord parsing (`" "` Space, `Control+ `, `+`, `Control++`, case-insensitive keys/modifiers, `macChord`)
//    and reactive form upload/input fidelity (MIME-type inference, Shadow DOM file inputs, composed InputEvent/change).
// 4. Strict Trusted Types + CSP safety (`handoff.ts` drawCard, `natural-input.ts` drawPointer, `world.ts` annotate)
//    and clean CAPTCHA handoff guidance (`security.ts`).
// 5. Live cursor coordination hooks (`WorldCursorEvent` / `onCursor` + `inputClient({drawPointer: false})`).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {decodeApc} from '../src/aux-modules.ts';
import {auxPageScript} from '../src/browser/page-script.ts';
import {parseChain, parseSelector} from '../src/browser/selectors.ts';
import {chordOf, GUEST_API, keyOf, Page} from '../src/browser/world.ts';
import {extractBlocksFromApc, probeFocusedFieldFromApc, renderCaptureSnapshot} from '../src/browser/aux-actor-observe.ts';
import {drawCard, labelsFor, removeCard} from '../src/browse/handoff.ts';
import {drawPointer, inputClient} from '../src/browse/natural-input.ts';
import {extractBlocks} from '../src/browse/read-page.ts';
import {diffTrees, findByRef, linesOf, openPart, outline, parseTree, search, sizeOf} from '../src/browse/tree.ts';
import {macChord} from '../src/engine/computer-adapters.ts';
import {createSandbox} from '../src/repl/sandbox.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const textOf = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

/** Runs `fn` with happy-dom globals installed, restoring previous globals cleanly. */
function withWindow(html, url, fn) {
  const window = new Window({url});
  window.document.write(html);
  const names = ['window', 'document', 'location', 'getComputedStyle', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'ShadowRoot', 'Node', 'Event', 'InputEvent', 'MouseEvent', 'CSSStyleSheet', 'innerWidth', 'innerHeight'];
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const patch = {
    window,
    document: window.document,
    location: window.location,
    getComputedStyle: el => window.getComputedStyle(el),
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    ShadowRoot: window.ShadowRoot,
    Node: window.Node,
    Event: window.Event,
    InputEvent: window.InputEvent,
    MouseEvent: window.MouseEvent,
    CSSStyleSheet: window.CSSStyleSheet,
    innerWidth: 1280,
    innerHeight: 800,
  };
  for (const [name, value] of Object.entries(patch)) {
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  }
  try {
    return fn(window);
  } finally {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
    window.close();
  }
}


test('page-script snapshot handles cyclic aria-owns (self, mutual, ancestor) without stack overflow', () => {
  withWindow(`<!doctype html><html><body>
    <div id="self" role="menu" aria-owns="self"><button>Self item</button></div>
    <div id="a" role="group" aria-owns="b"><button>Alpha</button></div>
    <div id="b" role="group" aria-owns="a"><button>Beta</button></div>
    <div id="parent" role="region" aria-label="Outer"><div id="child" role="group" aria-owns="parent"><button>Nested</button></div></div>
  </body></html>`, 'https://appstoreconnect.apple.com/apps', window => {
    for (const el of window.document.querySelectorAll('*')) {
      el.getBoundingClientRect = () => ({left: 10, top: 10, right: 120, bottom: 40, width: 110, height: 30, x: 10, y: 10});
    }
    const script = auxPageScript(window);
    const snap = script.snapshot();
    assert.match(snap.tree, /button "Self item"/);
    assert.match(snap.tree, /button "Alpha"/);
    assert.match(snap.tree, /button "Beta"/);
    assert.match(snap.tree, /button "Nested"/);
  });
});

test('page-script snapshot, find, and readPage extractBlocks handle 2000-level deep DOM iteratively', () => {
  const depth = 2000;
  withWindow('<!doctype html><html><body><div id="root"></div></body></html>', 'https://deep.test/', window => {
    // Stub happy-dom's O(depth) JS getComputedStyle and recursive JS innerText so the test exercises Aux's own iterative traversals.
    const flatStyle = {display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', position: 'static', backgroundImage: 'none'};
    window.getComputedStyle = () => flatStyle;
    globalThis.getComputedStyle = () => flatStyle;
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', {get() { return this.textContent; }, configurable: true});

    let cur = window.document.getElementById('root');
    for (let i = 0; i < depth; i++) {
      const next = window.document.createElement('div');
      cur.appendChild(next);
      cur = next;
    }
    const p = window.document.createElement('p');
    p.textContent = 'Deep paragraph text';
    const btn = window.document.createElement('button');
    btn.textContent = 'Deep Action';
    cur.append(p, btn);
    for (const el of [p, btn]) {
      el.getBoundingClientRect = () => ({left: 10, top: 10, right: 150, bottom: 40, width: 140, height: 30, x: 10, y: 10});
    }
    const script = auxPageScript(window);
    const snap = script.snapshot();
    assert.match(snap.tree, /button "Deep Action"/);
    const matched = script.find(parseChain(['button:has-text("Deep Action"):nth(0)']));
    assert.equal(matched.length, 1);
    assert.equal(matched[0], btn);
    const read = extractBlocks(script, {selector: '#root'});
    assert.ok(read.blocks.some(block => block.text.includes('Deep paragraph text')));
  });
});

test('browse/tree.ts handles 2000-level deep snapshot trees iteratively across all operations', () => {
  const depth = 2000;
  const lines = [];
  for (let i = 0; i < depth; i++) lines.push(`${'  '.repeat(i)}- generic "layer-${i}"`);
  lines.push(`${'  '.repeat(depth)}- button "Save Build" [ref=e1]`);
  const beforeText = lines.join('\n');
  const afterLines = [...lines.slice(0, -1), `${'  '.repeat(depth)}- button "Submit Build" [ref=e1]`];
  const beforeTree = parseTree(beforeText);
  const afterTree = parseTree(afterLines.join('\n'));
  assert.equal(linesOf(beforeTree).length, depth + 1);
  assert.equal(sizeOf(beforeTree).lines, depth + 1);
  assert.equal(findByRef(beforeTree, 'e1')?.name, 'Save Build');
  let nextHandle = 1;
  const outlined = outline(beforeTree, 2000, () => `x${nextHandle++}`);
  assert.ok(outlined.length > 0);
  const opened = openPart(beforeTree, {ref: 'e1'}, 4000, () => `x${nextHandle++}`);
  assert.ok(opened && opened.lines.at(-1)?.includes('Save Build'));
  const found = search(beforeTree, 'Save Build', 1, 8000);
  assert.equal(found.matches, 1);
  const diff = diffTrees(beforeTree, afterTree, 8000);
  assert.ok(diff === undefined || diff.added === 1);
});

test('apc.mjs decodeApc and aux-actor-observe.ts handle 1500-level deep APC trees iteratively', () => {
  const varint = n => {
    const out = [];
    let v = n;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return Buffer.from(out);
  };
  const lenField = (fieldNum, buf) => Buffer.concat([varint((fieldNum << 3) | 2), varint(buf.length), buf]);
  // Innermost ContentNode: TEXT node "Deep APC text" (attribute_type field 3 = 20 CONTENT_ATTRIBUTE_TEXT, text_data field 10 -> text_content field 1).
  const textData = lenField(1, Buffer.from('Deep APC text', 'utf8'));
  const textAttrs = Buffer.concat([Buffer.from([0x18, 20]), lenField(10, textData)]);
  let nodeBytes = lenField(2, textAttrs);
  // Wrap in 1500 CONTAINER ContentNodes (field 1 = children_nodes, field 2 = content_attributes { attribute_type field 3 = 2 }).
  const containerAttrs = Buffer.from([0x18, 2]);
  const containerAttrsField = lenField(2, containerAttrs);
  for (let i = 0; i < 1500; i++) {
    nodeBytes = Buffer.concat([lenField(1, nodeBytes), containerAttrsField]);
  }
  // Wrap in ROOT ContentNode (attribute_type field 3 = 1).
  const rootBytes = Buffer.concat([lenField(1, nodeBytes), lenField(2, Buffer.from([0x18, 1]))]);
  // AnnotatedPageContent: field 2 = root_node
  const apcBytes = lenField(2, rootBytes);
  const decoded = decodeApc(apcBytes.toString('base64'));
  assert.ok(decoded.root_node);
  const capture = renderCaptureSnapshot({url: 'https://deep-apc.test/', title: 'Deep', apc: ''}, decoded);
  assert.match(capture.tree, /Deep APC text/);
  const extracted = extractBlocksFromApc({url: 'https://deep-apc.test/', title: 'Deep', apc: ''}, decoded);
  assert.ok(extracted.blocks.some(block => block.text.includes('Deep APC text')));
  assert.equal(probeFocusedFieldFromApc(decoded), null);
});

test('QuickJS REPL catches guest stack overflow cleanly, rejects circular args, and bridges deep/cyclic objects safely', async () => {
  let receivedFromGuest = null;
  const cyclicHost = {ok: true};
  cyclicHost.self = cyclicHost;
  const deepHost = (() => {
    const root = {};
    let at = root;
    for (let i = 0; i < 1500; i++) at = at.next = {};
    at.leaf = 'host-bottom';
    return root;
  })();

  const sandbox = await createSandbox({
    globals: {
      accept: value => { receivedFromGuest = value; return 'accepted'; },
      getCyclic: () => cyclicHost,
      getDeep: () => deepHost,
    },
  });
  try {
    // 1. Runaway guest recursion throws a clean catchable InternalError instead of crashing WASM.
    const overflow = await sandbox.run('function boom(n) { return boom(n + 1) + 1; } boom(0);');
    assert.ok(overflow.error, 'expected stack overflow error');
    assert.match(overflow.error, /stack overflow/i);
    assert.equal(sandbox.interrupted(), false, 'clean guest InternalError keeps sandbox alive');

    // 2. Subsequent step still works in the same sandbox!
    const afterOverflow = await sandbox.run('1 + 2', {completion: true});
    assert.equal(afterOverflow.error, undefined);
    assert.equal(afterOverflow.value, 3);

    // 3. Circular object passed to host function throws clean TypeError instead of crashing WASM.
    const circularArg = await sandbox.run('const a = {x: 1}; a.self = a; accept(a);');
    assert.match(circularArg.error ?? '', /circular/i);

    // 4. Deep guest object (depth 1500) crosses out(), console.log (written), structuredClone, and completion encoding!
    const deepGuest = await sandbox.run(`
      const root = {};
      let at = root;
      for (let i = 0; i < 1500; i++) at = at.n = {};
      at.done = 'guest-bottom';
      accept(root);
      const cloned = structuredClone(root);
      let c = cloned;
      while (c.n) c = c.n;
      console.log(c.done);
      c.done;
    `, {completion: true});
    assert.equal(deepGuest.error, undefined, deepGuest.error);
    assert.equal(deepGuest.output, 'guest-bottom');
    assert.equal(deepGuest.value, 'guest-bottom');
    let check = receivedFromGuest;
    for (let i = 0; i < 1500; i++) check = check.n;
    assert.equal(check.done, 'guest-bottom');

    // 5. Deep and cyclic host objects cross toGuest() without stack overflow.
    const fromHost = await sandbox.run(`
      const c = getCyclic();
      let d = getDeep();
      while (d.next) d = d.next;
      console.log(c.ok, c.self === c, d.leaf);
    `);
    assert.equal(fromHost.error, undefined, fromHost.error);
    assert.equal(fromHost.output, 'true true host-bottom');
  } finally {
    sandbox.dispose();
  }
});


test('selectors parse Playwright :has-text, :text, :text-is, :visible, :nth, nested parens, apostrophes, and >> chains', () => {
  const s1 = parseSelector('button:has-text("iOS App"):nth(0)');
  assert.deepEqual(s1, {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: 'iOS App'}, nth: 0});

  const s2 = parseSelector('button:text("iOS App")');
  assert.deepEqual(s2, {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: 'iOS App'}});

  const s3 = parseSelector('button:text-is("iOS App")');
  assert.deepEqual(s3, {kind: 'css', selector: 'button', hasText: {kind: 'exact', value: 'iOS App'}});

  const s4 = parseSelector('button:has-text("Version (1.0)"):visible:nth(-1)');
  assert.deepEqual(s4, {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: 'Version (1.0)'}, visibleOnly: true, nth: 'last'});

  const s5 = parseSelector("button:has-text(What's New)");
  assert.deepEqual(s5, {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: "What's New"}});

  const s6 = parseSelector('button:nth(0):has-text("iOS App")');
  assert.deepEqual(s6, {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: 'iOS App'}, nth: 0, nthFirst: true});

  const chain1 = parseChain(['tr:has-text("Build 58") button:has-text("Select")']);
  assert.equal(chain1.length, 2);
  assert.deepEqual(chain1[0], {kind: 'css', selector: 'tr', hasText: {kind: 'substring', value: 'Build 58'}});
  assert.deepEqual(chain1[1], {kind: 'css', selector: 'button', hasText: {kind: 'substring', value: 'Select'}});

  const chain2 = parseChain(['role=button[name="iOS App"i] >> nth=0']);
  assert.equal(chain2.length, 1);
  assert.equal(chain2[0].kind, 'role');
  assert.equal(chain2[0].role, 'button');
  assert.equal(chain2[0].nth, 0);
});

test('page-script matches button:has-text("iOS App"):nth(0) on App Store Connect style buttons and surfaces hints on role=button misses', () => {
  withWindow(`<!doctype html><html><body>
    <section id="app-sec">
      <button id="ios-btn"><span>iOS App</span><span>Version 1.0.17</span></button>
      <button id="hidden-btn" style="display:none">iOS App Hidden</button>
      <input type="submit" id="submit-btn" value="iOS App Submit">
      <input type="password" id="pw" value="iOS App secret-password">
      <div role="button" id="custom-mac" tabindex="0">macOS App 2.0</div>
    </section>
  </body></html>`, 'https://appstoreconnect.apple.com/apps/1', window => {
    for (const id of ['app-sec', 'ios-btn', 'submit-btn', 'pw', 'custom-mac']) {
      const el = window.document.getElementById(id);
      el.getBoundingClientRect = () => ({left: 10, top: 10, right: 150, bottom: 40, width: 140, height: 30, x: 10, y: 10});
    }
    const script = auxPageScript(window);
    script.snapshot();

    // Quoted :has-text("iOS App") matches substring <button>iOS App Version 1.0.17</button>!
    const matched = script.find(parseChain(['button:has-text("iOS App"):nth(0)']));
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'ios-btn');

    // :visible filters out display:none elements!
    const visibleButtons = script.find(parseChain(['button:has-text("iOS App"):visible']));
    assert.deepEqual(visibleButtons.map(el => el.id), ['ios-btn']);

    // Input type=submit value matches, while password input value never leaks into :has-text!
    assert.deepEqual(script.find(parseChain(['input:has-text("iOS App")'])).map(el => el.id), ['submit-btn']);

    // When author writes button:has-text("macOS App"):nth(0) against a <div role="button">, selectorHints surfaces the ref!
    const macSteps = parseChain(['button:has-text("macOS App"):nth(0)']);
    assert.equal(script.find(macSteps).length, 0);
    const hints = script.selectorHints(macSteps);
    assert.equal(hints.length, 1);
    assert.equal(hints[0].role, 'button');
    assert.equal(hints[0].name, 'macOS App 2.0');

    // Snapshot with custom :has-text selector works via selectorSteps!
    const scopedSnap = script.snapshot({selector: 'section:has-text("Version 1.0.17")', selectorSteps: parseChain(['section:has-text("Version 1.0.17")'])});
    assert.match(scopedSnap.tree, /iOS App/);
  });
});


test('chordOf, keyOf, and macChord handle Space (" "), +, Control+ , Control++, and case-insensitive names', () => {
  assert.deepEqual(chordOf(' '), {key: {key: ' ', code: 'Space', keyCode: 32, text: ' '}, modifiers: [], bits: 0});
  assert.deepEqual(chordOf('Control+ '), {key: {key: ' ', code: 'Space', keyCode: 32, text: ' '}, modifiers: ['Control'], bits: 2});
  assert.deepEqual(chordOf('+'), {key: {key: '+', code: 'Equal', keyCode: 187, text: '+'}, modifiers: [], bits: 0});
  assert.deepEqual(chordOf('Control++'), {key: {key: '+', code: 'Equal', keyCode: 187, text: '+'}, modifiers: ['Control'], bits: 2});
  assert.deepEqual(chordOf('ctrl+a'), {key: {key: 'a', code: 'KeyA', keyCode: 65, text: 'a'}, modifiers: ['Control'], bits: 2});
  assert.deepEqual(chordOf('cmd+arrowdown'), {key: {key: 'ArrowDown', code: 'ArrowDown', keyCode: 40}, modifiers: ['Meta'], bits: 4});
  assert.equal(keyOf('spacebar').code, 'Space');
  assert.equal(keyOf('\t').key, 'Tab');
  assert.equal(keyOf('\n').key, 'Enter');
  assert.throws(() => chordOf(''), {message: 'An empty key combination.'});
  assert.throws(() => chordOf('   '), {message: 'An empty key combination.'});

  assert.equal(macChord(' '), 'space');
  assert.equal(macChord('Control+ '), 'ctrl+space');
  assert.equal(macChord('+'), '=');
  assert.equal(macChord('Control++'), 'ctrl+=');
});

test('setInputFiles infers MIME types, pierces Shadow DOM, dispatches composed events, and pressing Space succeeds', async () => {
  const {createReplFiles} = await import(new URL('../src/repl/files.ts', import.meta.url).href);
  const TASK = '/home/u/task/chat-upload';
  const PAGE = 'https://issues.chromium.test/issues/1';
  const html = `<!doctype html><html><body>
    <form id="comment-form">
      <div id="uploader-host"></div>
      <textarea id="comment" aria-label="Comment"></textarea>
      <button id="submit" disabled>Comment</button>
    </form>
  </body></html>`;
  const browser = standInBrowser({pages: {[PAGE]: html}});
  const disk = new Map([[`${TASK}/repro.json`, Buffer.from('{"repro":true}')]]);
  const scope = {
    publishBrowserDownload: (_b, name) => `${TASK}/artifacts/${name}`,
    openReadFile(file) {
      const bytes = disk.get(file);
      let at = 0;
      return {size: bytes.length, read: () => bytes.subarray(at, at += 64), close() {}};
    },
    assertTaskSessionPath() {},
    awaited: async work => work(),
  };
  const server = await startTestDaemon();
  let repl;
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp} = await server.bundle.loadBrowser();
    const {createReplSession} = await server.bundle.loadRepl();
    const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-upload', windowId: 9});
    const files = createReplFiles({scope, taskDir: TASK, permit: async () => {}, toolCallId: () => 'call-1'});
    repl = await createReplSession({tab, timeoutMs: 20_000, files});
    const run = await repl.run(`
      page = await openTab(${JSON.stringify(PAGE)});
      await page.evaluate(() => {
        const host = document.getElementById('uploader-host');
        const shadow = host.attachShadow({mode: 'open'});
        const drop = document.createElement('div');
        drop.id = 'dropzone';
        const fileInput = document.createElement('input');
        fileInput.id = 'hidden-file';
        fileInput.type = 'file';
        drop.appendChild(fileInput);
        shadow.appendChild(drop);
        window.__events = [];
        host.addEventListener('change', e => {
          const f = fileInput.files[0];
          window.__events.push({composed: e.composed, name: f?.name, type: f?.type});
          if (f && f.type === 'application/json') document.getElementById('submit').disabled = false;
        });
      });
      await page.locator('#uploader-host').setInputFiles('repro.json');
      await page.locator('#comment').focus();
      await page.keyboard.press(' ');
      console.log(JSON.stringify({
        events: await page.evaluate(() => window.__events),
        disabled: await page.locator('#submit').isDisabled(),
      }));
    `);
    assert.equal(run.isError, undefined, textOf(run));
    const parsed = JSON.parse(textOf(run).split('\n')[0]);
    assert.deepEqual(parsed.events, [{composed: true, name: 'repro.json', type: 'application/json'}]);
    assert.equal(parsed.disabled, false);
  } finally {
    await repl?.dispose();
    browser.close();
    await server.close();
  }
});


test('drawCard and drawPointer succeed under strict Trusted Types (throwing on ShadowRoot/Element innerHTML)', () => {
  withWindow('<!doctype html><html><body><p>Chromium Issue Tracker</p></body></html>', 'http://localhost:3000/issues/1', window => {
    const trustedTypesError = () => {
      throw new TypeError("Failed to set the 'innerHTML' property on 'ShadowRoot': This document requires 'TrustedHTML' assignment.");
    };
    Object.defineProperty(window.ShadowRoot.prototype, 'innerHTML', {set: trustedTypesError, configurable: true});
    Object.defineProperty(window.Element.prototype, 'innerHTML', {set: trustedTypesError, configurable: true});

    const roots = [];
    const origAttach = window.HTMLElement.prototype.attachShadow;
    window.HTMLElement.prototype.attachShadow = function (init) {
      const shadow = origAttach.call(this, init);
      roots.push(shadow);
      return shadow;
    };

    // 1. handoff drawCard works cleanly with zero innerHTML writes
    assert.equal(drawCard(null, {token: 'tt-1', message: 'Complete reCAPTCHA, then click Continue', labels: labelsFor('en'), dir: 'ltr'}), 'drawn');
    const cardRoot = roots.at(-1);
    assert.equal(cardRoot.querySelector('.card').getAttribute('role'), 'dialog');
    assert.equal(cardRoot.querySelector('strong').textContent, 'Aux needs you');
    assert.equal(cardRoot.querySelector('p').textContent, 'Complete reCAPTCHA, then click Continue');
    assert.equal(cardRoot.querySelector('[data-answer="stop"]').textContent, 'Stop');
    assert.equal(cardRoot.querySelector('[data-answer="continue"]').textContent, 'Continue');
    assert.equal(removeCard(null, {token: 'tt-1'}), true);

    // 2. natural-input drawPointer is a zero-DOM no-op (never mounts <aux-pointer> or writes innerHTML)
    const rootsBeforePointer = roots.length;
    assert.equal(drawPointer(null, {x: 120, y: 240, press: true}), false);
    assert.equal(roots.length, rootsBeforePointer);
    assert.equal(window.document.querySelector('aux-pointer'), null);
  });
});

test('annotatedScreenshot succeeds under strict Trusted Types and style-src CSP (blocking setAttribute style and innerHTML)', async () => {
  const PAGE = 'https://trusted-annotate.test/page';
  const browser = standInBrowser({
    pages: {
      [PAGE]: `<!doctype html><html><body>
        <button id="go">Go</button>
        <script>
          const blockInnerHtml = () => { throw new TypeError("Failed to set 'innerHTML': requires 'TrustedHTML'"); };
          Object.defineProperty(ShadowRoot.prototype, 'innerHTML', {set: blockInnerHtml, configurable: true});
          const origSetAttr = Element.prototype.setAttribute;
          Element.prototype.setAttribute = function(name, value) {
            if (String(name).toLowerCase() === 'style') throw new Error('CSP style-src blocks setAttribute("style")');
            return origSetAttr.call(this, name, value);
          };
        </script>
      </body></html>`,
    },
  });
  const server = await startTestDaemon();
  let world;
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp, createWorld} = await server.bundle.loadBrowser();
    const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-annotate', windowId: 12});
    world = createWorld(tab);
    const page = await world.openTab();
    await page.goto(PAGE);
    await page.snapshot();
    const shot = await page.annotatedScreenshot();
    assert.ok(shot.byteLength > 0);
  } finally {
    await world?.close();
    browser.close();
    await server.close();
  }
});

// =================================================================================================
// 5. Live cursor coordination hooks (@agent-cursor contract)
// =================================================================================================

test('inputClient({drawPointer: false}) suppresses aux-pointer injection on localhost', async () => {
  const sent = [];
  const client = {
    onEvent: () => () => {},
    send: async (method, params = {}, sessionId) => {
      sent.push([method, params, sessionId]);
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: 'http://localhost:5173/'}}};
      if (method === 'Page.getLayoutMetrics') return {cssLayoutViewport: {clientWidth: 1200, clientHeight: 800}};
      return {};
    },
  };
  const pace = {random: () => 0.5, sleep: async () => {}, now: () => 0};
  const wrapped = inputClient(client, {enabled: true, pace, drawPointer: false});
  await wrapped.send('Page.getFrameTree', {}, 'S1');
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 50, y: 60, button: 'left', clickCount: 1}, 'S1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.some(([method]) => method === 'Page.createIsolatedWorld' || method === 'Runtime.evaluate'), false);
});

test('createWorld({onCursor}) emits WorldCursorEvent on in-page click, focus, fill, selectOption, scroll, and history traversal, and hides notifyCursor from GUEST_API', async () => {
  assert.equal(GUEST_API.get(Page)?.includes('notifyCursor'), false, 'notifyCursor must stay internal, never guest-visible');
  const URL_FIXTURE = 'https://cursor-hook.test/app';
  const pageHtml = `<!doctype html><html><body>
        <a id="dest" href="#section">Go Section</a>
        <button id="covered" type="button">Covered Action</button>
        <div id="cover">Overlay</div>
        <input id="name" type="text" aria-label="Name">
        <select id="color" aria-label="Color"><option value="blue">Blue</option><option value="green">Green</option></select>
        <div id="section">Target section</div>
      </body></html>`;
  const browser = standInBrowser({
    pages: {
      [URL_FIXTURE]: pageHtml,
      [`${URL_FIXTURE}#section`]: pageHtml,
    },
  });
  const server = await startTestDaemon();
  let world;
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp, createWorld} = await server.bundle.loadBrowser();
    const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-cursor', windowId: 11});
    const events = [];
    world = createWorld(tab, {onCursor: event => events.push(event)});
    const page = await world.openTab();
    await page.goto(URL_FIXTURE);
    // Visible <a href> uses native Input.dispatchMouseEvent (relay.ts drives its cursor), never emitting a duplicate WorldCursorEvent click.
    await page.locator('#dest').click();
    assert.equal(events.some(e => e.kind === 'click'), false, 'visible <a href> uses native CDP pointer input without duplicate WorldCursorEvent click');
    // Obscured control (!facts.hit) falls back to in-page activation and emits WorldCursorEvent click.
    await page.evaluate(() => {
      const orig = document.elementFromPoint.bind(document);
      const cover = document.getElementById('cover');
      const btn = document.getElementById('covered');
      document.elementFromPoint = (x, y) => {
        const rect = btn.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom ? cover : orig(x, y);
      };
    });
    await page.locator('#covered').click();
    await page.locator('#name').focus();
    await page.locator('#name').fill('Aux');
    await page.locator('#color').selectOption('green');
    await page.locator('#section').scrollIntoViewIfNeeded();
    await page.goBack();
    await page.goForward();

    const kinds = events.map(e => e.kind);
    assert.ok(events.every(e => e.targetId === page.targetId));
    assert.ok(kinds.includes('click'), `expected click in ${JSON.stringify(kinds)}`);
    assert.ok(kinds.filter(k => k === 'focus').length >= 3, `expected focus for focus/fill/selectOption in ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes('scroll'), `expected scroll in ${JSON.stringify(kinds)}`);
    assert.ok(kinds.filter(k => k === 'navigate').length >= 2, `expected navigate for goBack/goForward in ${JSON.stringify(kinds)}`);
  } finally {
    await world?.close();
    browser.close();
    await server.close();
  }
});
