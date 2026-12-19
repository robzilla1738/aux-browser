// Unit tests for Slipstream browser fast-paths: directInput settle (<25 ms), fast readyFacts & hover reflow,
// MutationObserver waitFor(changed/visible), single-RT page.liveControl, and broader live-choice comparisons.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {settleAfter, withDirectInput} from '../src/browser/settle.ts';
import {createWorld, GUEST_API, Page} from '../src/browser/world.ts';
import {comparison, readChoice} from '../src/browser/live-choice.ts';

/** Deterministic clock-driven page probes for settleAfter tests. */
function makeProbePage({requests = 0, requestAt = 0, requestMs = 0, navigates = false, navigateAt = 0, spa = false, spaAt = 0, busyMs = 0, heldAt = Infinity} = {}) {
  let now = 0, url = 'https://app.test/';
  const clock = {
    now: () => now,
    sleep: (ms, signal) => new Promise(resolve => setImmediate(() => {
      if (!signal?.aborted) {
        now += ms;
        if (spa && now >= spaAt) url = 'https://app.test/next';
      }
      resolve();
    })),
  };
  const page = {
    url: async () => url,
    trackRequests: () => ({
      started: () => (requests && now >= requestAt ? requests : 0),
      pending: () => (requests && now >= requestAt && now < Math.max(150, requestAt) + requestMs ? requests : 0),
      stop() {},
    }),
    navigation: () => ({
      happened: () => navigates && now >= navigateAt,
      closed: () => false,
      stop() {},
    }),
    held: () => now >= heldAt,
    domReady: async () => {},
    documentInteractive: async () => {},
    mutationShare: async () => (now < busyMs ? 0.5 : 0),
    readyAndMutationShare: async () => ({ready: true, share: now < busyMs ? 0.5 : 0}),
  };
  const act = async () => {
    if ((navigates && navigateAt === 0) || (spa && spaAt === 0)) url = 'https://app.test/next';
  };
  return {clock, page, act};
}

/** Lightweight in-memory CDP tab backed by real happy-dom Documents (supports main + optional child iframe). */
function makeDomWorld(html, {childFrames = {}, url = 'https://app.test/'} = {}) {
  const frames = new Map();
  const contexts = new Map();
  let nextContext = 1;
  const evals = [];
  const mouseEvents = [];
  const inPageTimeouts = [];

  function mountDoc(frameId, frameUrl, content, parentId = undefined) {
    const win = new Window({url: frameUrl});
    win.document.write(content);
    win.document.close();
    const {document} = win;
    const allElements = () => {
      const out = [], stack = [document];
      while (stack.length) {
        const root = stack.pop();
        for (const el of root.querySelectorAll('*')) {
          out.push(el);
          if (el.shadowRoot) stack.push(el.shadowRoot);
        }
      }
      return out;
    };
    const isHidden = el => {
      for (let at = el; at && at.nodeType === 1; ) {
        const s = win.getComputedStyle(at);
        if (at.hasAttribute('hidden') || s.display === 'none' || s.visibility === 'hidden') return true;
        const root = at.getRootNode?.();
        at = at.parentElement ?? (root && 'host' in root ? root.host : null);
      }
      return false;
    };
    const boxes = new WeakMap();
    const boxOf = el => {
      if (el === document.documentElement) return {left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0};
      if (isHidden(el)) return {left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0};
      const custom = boxes.get(el);
      if (custom) return custom;
      const idx = allElements().indexOf(el);
      const top = Math.max(0, idx) * 24;
      return {left: 10, top, width: 200, height: 20, right: 210, bottom: top + 20, x: 10, y: top};
    };
    win.Element.prototype.getBoundingClientRect = function () { return boxOf(this); };
    win.Element.prototype.getClientRects = function () { return boxOf(this).width > 0 ? [boxOf(this)] : []; };
    win.Element.prototype.scrollIntoView = function () {};
    document.elementFromPoint = (x, y) => allElements().reverse().find(el => {
      if (el === document.documentElement) return false;
      const b = boxOf(el);
      return b.width > 0 && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
    }) ?? document.body;
    const record = {id: frameId, parentId, url: frameUrl, window: win, document, world: {}, boxes};
    frames.set(frameId, record);
    return record;
  }

  const main = mountDoc('F-main', url, html);
  for (const [id, spec] of Object.entries(childFrames)) {
    mountDoc(id, spec.url ?? 'https://app.test/child', spec.html, 'F-main');
  }

  const listeners = new Set();
  let loaderSeq = 1;
  const tab = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params = {}) {
      if (method === 'Target.getTargets') return {targetInfos: [{targetId: 'T1', url: main.url, title: 'Test', active: true, focusedWindow: true, windowId: 1}]};
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: 'T1', url: main.url, title: 'Test'}};
      if (method === 'Target.attachToTarget') return {sessionId: 'S-main'};
      if (method === 'Target.detachFromTarget') return {};
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: {id: 'F-main', url: main.url, loaderId: `L-${loaderSeq}`},
            childFrames: [...frames.values()].filter(f => f.parentId === 'F-main').map(f => ({
              frame: {id: f.id, parentId: 'F-main', url: f.url, loaderId: `L-${loaderSeq}`},
            })),
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        const frame = frames.get(params.frameId);
        if (!frame) throw new Error(`No frame ${params.frameId}`);
        const id = nextContext++;
        contexts.set(id, frame);
        return {executionContextId: id};
      }
      if (method === 'Runtime.evaluate') {
        const frame = params.contextId ? contexts.get(params.contextId) : main;
        if (!frame) throw new Error('Cannot find context with specified id');
        const isolated = Boolean(params.contextId);
        evals.push({frameId: frame.id, isolated, expression: String(params.expression)});
        const {window: win, document} = frame;
        const scope = {
          globalThis: isolated ? frame.world : win,
          window: win,
          document,
          getComputedStyle: el => win.getComputedStyle(el),
          getSelection: () => win.getSelection(),
          MutationObserver: win.MutationObserver,
          Event: win.Event,
          MouseEvent: win.MouseEvent,
          Element: win.Element,
          innerWidth: 1200,
          innerHeight: 800,
          WeakRef,
          setTimeout: (cb, ms, ...args) => {
            inPageTimeouts.push(Number(ms ?? 0));
            return setTimeout(cb, ms, ...args);
          },
          clearTimeout,
        };
        try {
          const fn = new Function(...Object.keys(scope), `return (${params.expression});`);
          const out = await fn(...Object.values(scope));
          return {result: {value: out === undefined ? undefined : JSON.parse(JSON.stringify(out))}};
        } catch (error) {
          return {exceptionDetails: {text: 'Uncaught', exception: {description: `${error.name}: ${error.message}`}}};
        }
      }
      if (method === 'DOM.getFrameOwner') return {backendNodeId: 42};
      if (method === 'DOM.resolveNode') return {object: {objectId: 'obj-frame-owner'}};
      if (method === 'Runtime.callFunctionOn') return {result: {value: {x: 0, y: 0}}};
      if (method === 'Runtime.releaseObject') return {};
      if (method === 'Input.dispatchMouseEvent') {
        mouseEvents.push(params);
        if (params.type === 'mouseMoved') {
          const hit = main.document.elementFromPoint(params.x, params.y);
          hit?.dispatchEvent(new main.window.MouseEvent('mouseenter', {bubbles: false}));
          hit?.dispatchEvent(new main.window.MouseEvent('mouseover', {bubbles: true}));
        }
        if (params.type === 'mouseReleased') {
          const hit = main.document.elementFromPoint(params.x, params.y);
          hit?.click?.();
        }
        return {};
      }
      return {};
    },
    async close() {},
  };

  function navigateMain(nextHtml, nextUrl = 'https://app.test/next') {
    loaderSeq++;
    const replaced = mountDoc('F-main', nextUrl, nextHtml);
    Object.assign(main, replaced);
    for (const [id, frame] of [...contexts.entries()]) {
      if (frame.id === 'F-main') contexts.delete(id);
    }
    for (const listener of [...listeners]) {
      listener({method: 'Page.frameNavigated', sessionId: 'S-main', params: {frame: {id: 'F-main', url: nextUrl, loaderId: `L-${loaderSeq}`}}});
    }
  }

  return {world: createWorld(tab, {naturalInput: false}), main, frames, evals, mouseEvents, inPageTimeouts, navigateMain};
}

// =========================================================================
// 1. settle.ts: directInput fast-path vs normal model turns
// =========================================================================

test('settleAfter: directInput DOM-mutating click & checkbox settle in 16 ms instead of stalling 350-1200 ms', async () => {
  // Click / checkbox that mutates DOM text synchronously AND keeps mutating past t=16 ms.
  const domMutating = makeProbePage({busyMs: 800});
  const directReport = await withDirectInput(() => {}, () => settleAfter(domMutating.act, domMutating.page, domMutating.clock));
  assert.equal(directReport.ms, 16, 'directInput DOM-mutating click exits in one frame (16 ms)');
  assert.deepEqual(directReport.stages, ['action', 'direct']);
  assert.equal(directReport.navigated, false);
  assert.equal(directReport.urlChanged, false);
  assert.equal(directReport.requests, 0);

  // Quiet directInput click also exits in 16 ms.
  const quietDirect = makeProbePage({busyMs: 0});
  const quietReport = await withDirectInput(() => {}, () => settleAfter(quietDirect.act, quietDirect.page, quietDirect.clock));
  assert.equal(quietReport.ms, 16);
  assert.deepEqual(quietReport.stages, ['action', 'quiet']);
  assert.equal(quietReport.quiet, true);

  // Normal model turn (no directInput) still waits past ongoing DOM mutations (busyMs: 200) for two consecutive quiet samples.
  const modelMut = makeProbePage({busyMs: 200});
  const modelReport = await settleAfter(modelMut.act, modelMut.page, modelMut.clock);
  assert.equal(modelReport.ms, 290, 'non-directInput model turn waits past busyMs=200 until two consecutive 50 ms quiet samples');
  assert.deepEqual(modelReport.stages, ['action', 'quiet']);
});

test('settleAfter: directInput and normal model turns confirm explicit outcomes in 16 ms', async () => {
  const seenDelays = [];
  const directFill = makeProbePage({busyMs: 500});
  directFill.page.confirmOutcome = async delayMs => {
    seenDelays.push(delayMs);
    await directFill.clock.sleep(delayMs);
    return true;
  };
  const directRes = await withDirectInput(() => {}, () => settleAfter(directFill.act, directFill.page, directFill.clock));
  assert.deepEqual(seenDelays, [16]);
  assert.equal(directRes.ms, 16);
  assert.deepEqual(directRes.stages, ['action', 'outcome']);

  // Outcome probe (without confirmOutcome, e.g. watch click) also uses 16 ms under directInput.
  const directOutcome = makeProbePage({busyMs: 500});
  directOutcome.page.outcome = async () => true;
  const directOutRes = await withDirectInput(() => {}, () => settleAfter(directOutcome.act, directOutcome.page, directOutcome.clock));
  assert.equal(directOutRes.ms, 16);
  assert.deepEqual(directOutRes.stages, ['action', 'outcome']);

  // Normal model turn also confirms explicit outcomes in 16 ms (1 frame).
  const modelFill = makeProbePage();
  let modelDelay = 0;
  modelFill.page.confirmOutcome = async delayMs => {
    modelDelay = delayMs;
    await modelFill.clock.sleep(delayMs);
    return true;
  };
  const modelRes = await settleAfter(modelFill.act, modelFill.page, modelFill.clock);
  assert.equal(modelDelay, 16);
  assert.equal(modelRes.ms, 16);
  assert.deepEqual(modelRes.stages, ['action', 'outcome']);
});

test('settleAfter: directInput falls through to full settle when navigation, URL change, network request, or dialog happens', async () => {
  // SPA URL change during action falls through to single-page settle.
  const spa = makeProbePage({spa: true});
  const spaReport = await withDirectInput(() => {}, () => settleAfter(spa.act, spa.page, spa.clock));
  assert.equal(spaReport.urlChanged, true);
  assert.ok(spaReport.stages.includes('single-page'));

  // Main-frame navigation falls through to navigated settle.
  const nav = makeProbePage({navigates: true});
  const navReport = await withDirectInput(() => {}, () => settleAfter(nav.act, nav.page, nav.clock));
  assert.equal(navReport.navigated, true);
  assert.ok(navReport.stages.includes('navigated'));

  // Network request starting within the 16 ms frame falls through to requests settle.
  const net = makeProbePage({requests: 1, requestAt: 10, requestMs: 200});
  const netReport = await withDirectInput(() => {}, () => settleAfter(net.act, net.page, net.clock));
  assert.equal(netReport.requests, 1);
  assert.ok(netReport.stages.includes('requests'));

  // Modal dialog opening during action returns dialog stage immediately.
  const dlg = makeProbePage({heldAt: 0});
  const dlgReport = await withDirectInput(() => {}, () => settleAfter(dlg.act, dlg.page, dlg.clock));
  assert.deepEqual(dlgReport.stages, ['action', 'dialog']);
});

// =========================================================================
// 2. world.ts: fast readyFacts, hover reflow preservation, MutationObserver waitFor, liveControl
// =========================================================================

test('world: directInput readyFacts uses <=8 ms check for static elements and keeps 32 ms when animating or in model turns', async () => {
  const {world, main, inPageTimeouts} = makeDomWorld('<button id="static">Go</button><div id="drawer"><button id="moving">Slide</button></div>');
  const page = await world.attachBrowserTab('T1');
  const drawer = main.document.getElementById('drawer');
  drawer.getAnimations = () => [{playState: 'running'}];
  // Warm isolated-world script injection and click/settle paths before measuring wall-clock timers.
  assert.equal(await page.locator('#static').count(), 1);
  await withDirectInput(() => {}, () => page.locator('#static').click());
  await page.locator('#static').click();

  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const directStaticSamples = [];
  const modelSamples = [];
  for (let i = 0; i < 3; i++) {
    // Static element under directInput: requests <=8 ms stability check (never 32 ms) and skips full 150 ms settle.
    inPageTimeouts.length = 0;
    const t0 = performance.now();
    await withDirectInput(() => {}, () => page.locator('#static').click());
    directStaticSamples.push(performance.now() - t0);
    assert.deepEqual(inPageTimeouts, [8], `expected directInput static readyFacts timer [8], got ${JSON.stringify(inPageTimeouts)}`);

    // Non-directInput model turn on static element: uses adaptive <=8 ms readyFacts + 40 ms adaptive quiet settle (much faster than old 150-350 ms sleeps).
    inPageTimeouts.length = 0;
    const t2 = performance.now();
    await page.locator('#static').click();
    modelSamples.push(performance.now() - t2);
    assert.deepEqual(inPageTimeouts, [8, 40], `expected adaptive model turn timers [8, 40], got ${JSON.stringify(inPageTimeouts)}`);
  }
  const directStaticMs = median(directStaticSamples);
  const modelMs = median(modelSamples);
  assert.ok(modelMs < 150, `expected adaptive model turn click < 150 ms, got ${modelMs.toFixed(1)} ms`);
  assert.ok(directStaticMs < modelMs, `expected directInput static (${directStaticMs.toFixed(1)} ms) faster than model turn (${modelMs.toFixed(1)} ms)`);

  // Animating ancestor under directInput: retains the 32 ms stability wait before click.
  inPageTimeouts.length = 0;
  const t1 = performance.now();
  await withDirectInput(() => {}, () => page.locator('#moving').click());
  const directAnimMs = performance.now() - t1;
  assert.deepEqual(inPageTimeouts, [32], `expected animating readyFacts timer [32], got ${JSON.stringify(inPageTimeouts)}`);
  assert.ok(directAnimMs >= 42, `expected animating click >= 42 ms (32 ms stability + 16 ms settle), got ${directAnimMs.toFixed(1)} ms`);

  // Non-directInput model turn on animating ancestor: retains 32 ms readyFacts stability wait.
  inPageTimeouts.length = 0;
  await page.locator('#moving').click();
  assert.equal(inPageTimeouts[0], 32, `expected animating model turn readyFacts timer 32 ms, got ${JSON.stringify(inPageTimeouts)}`);
});

test('world: hover-time reflow still follows the intended control under directInput and normal turns', async () => {
  const {world, main} = makeDomWorld('<button id="preview">Preview</button><button id="send">Send</button>');
  const page = await world.attachBrowserTab('T1');
  const preview = main.document.getElementById('preview');
  const send = main.document.getElementById('send');
  const clicked = [];
  preview.addEventListener('click', () => clicked.push('preview'));
  send.addEventListener('click', () => clicked.push('send'));
  preview.addEventListener('mouseenter', () => {
    // Move Preview below Send so the old coordinates now hit Send!
    preview.before(send);
  });

  await withDirectInput(() => {}, () => page.getByRole('button', {name: 'Preview'}).click());
  assert.deepEqual(clicked, ['preview'], 'pointer re-resolved after hover-time reflow and clicked Preview, not Send');
});

test('world: MutationObserver waitFor(visible) and waitFor(changed) wake immediately on DOM mutation without scrolling', async () => {
  const {world, main, navigateMain} = makeDomWorld('<main><button id="go">Next round</button><div id="late" hidden>Loaded</div></main>');
  const page = await world.attachBrowserTab('T1');
  const late = main.document.getElementById('late');
  let scrolled = 0;
  late.scrollIntoView = () => { scrolled++; };

  // 1) waitFor({state: 'visible'}) wakes right after the hidden attribute is removed (much faster than 100 ms polling).
  let mutatedAt = 0;
  setTimeout(() => {
    mutatedAt = performance.now();
    late.removeAttribute('hidden');
  }, 25);
  await page.locator('#late').waitFor({state: 'visible', timeout: 1000});
  const visibleLatency = performance.now() - mutatedAt;
  assert.ok(mutatedAt > 0 && visibleLatency < 120, `expected MutationObserver visible wakeup < 120 ms, got ${visibleLatency.toFixed(1)} ms`);
  assert.equal(scrolled, 0, 'waitFor(visible) never scrolls');

  // 2) waitFor({state: 'changed'}) wakes immediately when a watched button is disabled, and ignores unrelated mutations.
  const target = page.getByRole('button', {name: 'Next round'});
  await withDirectInput(() => {}, () => target.click({watch: true}));

  let disabledAt = 0;
  setTimeout(() => {
    // Unrelated mutation must NOT wake the watch.
    const note = main.document.createElement('span');
    note.textContent = 'noise';
    main.document.body.append(note);
  }, 15);
  setTimeout(() => {
    disabledAt = performance.now();
    main.document.getElementById('go').setAttribute('disabled', '');
  }, 45);
  await withDirectInput(() => {}, () => target.waitFor({state: 'changed', timeout: 1000}));
  const changedLatency = performance.now() - disabledAt;
  assert.ok(disabledAt > 0, 'watch did not fire early on unrelated DOM noise');
  assert.ok(changedLatency < 120, `expected MutationObserver changed wakeup < 120 ms, got ${changedLatency.toFixed(1)} ms`);

  // 3) Re-enable, watch again, and verify replacing the DOM node wakes immediately via WeakRef identity check.
  main.document.getElementById('go').removeAttribute('disabled');
  await withDirectInput(() => {}, () => target.click({watch: true}));
  let replacedAt = 0;
  setTimeout(() => {
    replacedAt = performance.now();
    const fresh = main.document.createElement('button');
    fresh.textContent = 'Next round';
    main.document.getElementById('go').replaceWith(fresh);
  }, 20);
  await withDirectInput(() => {}, () => target.waitFor({state: 'changed', timeout: 1000}));
  assert.ok(replacedAt > 0 && performance.now() - replacedAt < 120, 'WeakRef replacement wakes immediately');

  // 4) Adding a duplicate button while watching rejects immediately with "Choose one visible button.".
  await withDirectInput(() => {}, () => target.click({watch: true}));
  setTimeout(() => {
    const dup = main.document.createElement('button');
    dup.textContent = 'Next round';
    main.document.querySelector('main').append(dup);
  }, 15);
  await assert.rejects(
    withDirectInput(() => {}, () => target.waitFor({state: 'changed', timeout: 1000})),
    /Choose one visible button\./,
  );

  // 5) Navigating to a new document invalidates the watch with "The Live page changed.".
  main.document.querySelectorAll('button')[1].remove();
  await withDirectInput(() => {}, () => target.click({watch: true}));
  navigateMain('<button>Next round</button>');
  await assert.rejects(
    withDirectInput(() => {}, () => target.waitFor({state: 'changed', timeout: 1000})),
    /The Live page changed\./,
  );
});

test('world: Shadow DOM waitFor(changed), waitFor(visible), and readyFacts host animation check cross ShadowRoot boundaries', async () => {
  const {world, main} = makeDomWorld('<div id="host"></div>');
  const host = main.document.getElementById('host');
  const outer = host.attachShadow({mode: 'open'});
  const innerHost = main.document.createElement('div');
  outer.append(innerHost);
  const inner = innerHost.attachShadow({mode: 'open'});
  inner.innerHTML = '<button id="shadow-btn">Shadow Go</button><span id="shadow-late" hidden>Ready</span>';
  const page = await world.attachBrowserTab('T1');

  // 1) Shadow DOM waitFor(changed) wakes immediately (<40 ms, not 250 ms fallback) when the watched shadow button is disabled.
  const shadowBtn = page.getByRole('button', {name: 'Shadow Go'});
  await withDirectInput(() => {}, () => shadowBtn.click({watch: true}));
  let disabledAt = 0;
  setTimeout(() => {
    disabledAt = performance.now();
    inner.getElementById('shadow-btn').setAttribute('disabled', '');
  }, 20);
  await withDirectInput(() => {}, () => shadowBtn.waitFor({state: 'changed', timeout: 1000}));
  const changedMs = performance.now() - disabledAt;
  assert.ok(disabledAt > 0 && changedMs < 120, `expected Shadow DOM waitFor(changed) < 120 ms, got ${changedMs.toFixed(1)} ms`);

  // 2) Shadow DOM waitFor(visible) wakes immediately when a hidden shadow element is unhidden.
  let shownAt = 0;
  setTimeout(() => {
    shownAt = performance.now();
    inner.getElementById('shadow-late').removeAttribute('hidden');
  }, 20);
  await page.locator('#shadow-late').waitFor({state: 'visible', timeout: 1000});
  const shownMs = performance.now() - shownAt;
  assert.ok(shownAt > 0 && shownMs < 120, `expected Shadow DOM waitFor(visible) unhide < 120 ms, got ${shownMs.toFixed(1)} ms`);

  // 3) Shadow DOM waitFor(visible) also wakes immediately when a brand-new element is appended inside an open ShadowRoot.
  let appendedAt = 0;
  setTimeout(() => {
    appendedAt = performance.now();
    const fresh = main.document.createElement('button');
    fresh.textContent = 'Shadow Appeared';
    inner.append(fresh);
  }, 20);
  await page.getByRole('button', {name: 'Shadow Appeared'}).waitFor({state: 'visible', timeout: 1000});
  const appendedMs = performance.now() - appendedAt;
  assert.ok(appendedAt > 0 && appendedMs < 120, `expected Shadow DOM waitFor(visible) append < 120 ms, got ${appendedMs.toFixed(1)} ms`);

  // 4) readyFacts isAnimating crosses ShadowRoot host boundary (retains 32 ms stability wait when host is animating).
  host.getAnimations = () => [{playState: 'running'}];
  const t0 = performance.now();
  await withDirectInput(() => {}, () => page.getByRole('button', {name: 'Shadow Appeared'}).click());
  const animMs = performance.now() - t0;
  assert.ok(animMs >= 42, `expected shadow host animation click >= 42 ms, got ${animMs.toFixed(1)} ms`);
});

test('world: page.liveControl resolves unique visible button or interactive control in one RT and fails closed on ambiguity or opacity:0', async () => {
  assert.ok(GUEST_API.get(Page)?.includes('liveControl'), 'liveControl is exposed in GUEST_API');

  const {world, evals} = makeDomWorld(`
    <main>
      <button id="btn-save">Save (draft) + $5</button>
      <button id="btn-both">Settings</button>
      <a id="link-both" href="#settings">Settings</a>
      <a id="link-guide" href="#help">Packing guide</a>
      <div id="tab-billing" role="tab">Billing</div>
      <div id="menu-export" role="menuitem">Export CSV</div>
      <label><input id="chk-fragile" type="checkbox"> Fragile</label>
      <label><input id="rad-express" type="radio" name="ship"> Express</label>
      <div id="sw-dark" role="switch">Dark mode</div>
      <button id="dup-1">Duplicate</button>
      <button id="dup-2">Duplicate</button>
      <a id="amb-link" href="#x">Overlap</a>
      <div id="amb-tab" role="tab">Overlap</div>
      <button id="ghost" style="opacity:0">Send</button>
      <button id="hidden-btn" hidden>Secret</button>
      <button id="ghost-profile" style="opacity:0">Profile</button>
      <a id="link-profile" href="#profile">Profile</a>
      <button id="none-account" style="display:none">Account</button>
      <div id="tab-account" role="tab">Account</div>
    </main>
  `);
  const page = await world.attachBrowserTab('T1');
  // Warm isolated world once so we can count exact per-call isolated-world evaluations.
  await page.locator('#btn-save').count();

  // Exact case-insensitive match with regex metacharacters in ONE isolated-world RT.
  evals.length = 0;
  const save = await page.liveControl('save (draft) + $5');
  assert.ok(save, 'found button with regex metacharacters');
  assert.equal(evals.length, 1, 'liveControl takes exactly 1 isolated-world round-trip');
  assert.equal(await save.textContent(), 'Save (draft) + $5');

  // When role is omitted and both a button and a link match, button wins uniquely.
  const settingsBtn = await page.liveControl('settings');
  assert.ok(settingsBtn);
  assert.equal(await settingsBtn.getAttribute('id'), 'btn-both');

  // Explicit role='link' selects only the link, ignoring the button.
  const settingsLink = await page.liveControl('settings', 'link');
  assert.ok(settingsLink);
  assert.equal(await settingsLink.getAttribute('id'), 'link-both');

  // Explicit role='button' returns null when only a link exists.
  assert.equal(await page.liveControl('packing guide', 'button'), null);

  // Role-omitted resolves link, tab, menuitem, checkbox, radio, and switch uniquely!
  for (const [label, expectedId] of [
    ['packing guide', 'link-guide'],
    ['billing', 'tab-billing'],
    ['export csv', 'menu-export'],
    ['fragile', 'chk-fragile'],
    ['express', 'rad-express'],
    ['dark mode', 'sw-dark'],
  ]) {
    const loc = await page.liveControl(label);
    assert.ok(loc, `expected to find ${label}`);
    assert.equal(await loc.getAttribute('id'), expectedId, label);
  }

  // Missing control and hidden (display:none / [hidden]) control return null.
  assert.equal(await page.liveControl('missing'), null);
  assert.equal(await page.liveControl('Secret'), null);
  assert.equal(await page.liveControl('   '), null);

  // Ambiguous duplicates (>1 buttons or >1 non-button interactive controls) throw.
  await assert.rejects(() => page.liveControl('Duplicate'), /Choose one visible control\./);
  await assert.rejects(() => page.liveControl('Overlap'), /Choose one visible control\./);

  // Exact-name control in DOM with opacity:0 throws "Choose one visible control." (matches bench/computer-use/live.mjs:226-227).
  await assert.rejects(() => page.liveControl('Send'), /Choose one visible control\./);
  await assert.rejects(() => page.liveControl('Send', 'button'), /Choose one visible control\./);

  // Invisible button (opacity:0 or display:none) must NOT shadow a unique visible link/tab when role is omitted.
  const profileLink = await page.liveControl('Profile');
  assert.ok(profileLink, 'visible link resolves when only an opacity:0 button shares its name');
  assert.equal(await profileLink.getAttribute('id'), 'link-profile');
  const accountTab = await page.liveControl('Account');
  assert.ok(accountTab, 'visible tab resolves when only a display:none button shares its name');
  assert.equal(await accountTab.getAttribute('id'), 'tab-account');
  // Explicit role='button' still rejects an opacity:0 button (does not cross over to the link).
  await assert.rejects(() => page.liveControl('Profile', 'button'), /Choose one visible control\./);

  // Child iframe support: finds unique button in child frame and rejects duplicates across frames.
  const multi = makeDomWorld('<main><button id="top">Top Only</button><button id="shared">Shared</button></main>', {
    childFrames: {'F-child': {html: '<button id="inner">Inside Frame</button><button id="shared2">Shared</button>'}},
  });
  const multiPage = await multi.world.attachBrowserTab('T1');
  const inner = await multiPage.liveControl('inside frame');
  assert.ok(inner);
  assert.equal(await inner.getAttribute('id'), 'inner');
  await assert.rejects(() => multiPage.liveControl('Shared'), /Choose one visible control\./);
});

// =========================================================================
// 3. live-choice.ts: broader spoken comparisons & strict untrusted-DOM guards
// =========================================================================

test('live-choice: parses natural spoken price/time constraints and lowest cost / lowest fare', () => {
  assert.deepEqual(comparison('pick the fastest route under $45'), {rank: 'duration', group: 'route', maxCents: 4500, exclusive: true});
  assert.deepEqual(comparison('pick the fastest route below $45'), {rank: 'duration', group: 'route', maxCents: 4500, exclusive: true});
  assert.deepEqual(comparison('select the fastest route less than 45 dollars'), {rank: 'duration', group: 'route', maxCents: 4500, exclusive: true});
  assert.deepEqual(comparison('choose the fastest route at or below $45'), {rank: 'duration', group: 'route', maxCents: 4500});
  assert.deepEqual(comparison('pick the fastest route cheaper than $50'), {rank: 'duration', group: 'route', maxCents: 5000, exclusive: true});
  assert.deepEqual(comparison('pick the cheapest route under two hours'), {rank: 'price', group: 'route', maxMinutes: 120, exclusive: true});
  assert.deepEqual(comparison('choose the cheapest route less than 90 minutes'), {rank: 'price', group: 'route', maxMinutes: 90, exclusive: true});
  assert.deepEqual(comparison('choose the lowest cost route'), {rank: 'price', group: 'route'});
  assert.deepEqual(comparison('select the lowest cost option under two hours'), {rank: 'price', group: 'option', maxMinutes: 120, exclusive: true});
  assert.deepEqual(comparison('pick the lowest fare'), {rank: 'price', group: 'fare'});
  assert.deepEqual(comparison('pick the lowest fare under $50'), {rank: 'price', group: 'fare', maxCents: 5000, exclusive: true});
  assert.deepEqual(comparison('choose the lowest fare flight under two hours'), {rank: 'price', group: 'flight', maxMinutes: 120, exclusive: true});
  // Existing inclusive shapes remain unchanged.
  assert.deepEqual(comparison('pick the fastest trip for at most 40 dollars'), {rank: 'duration', group: 'trip', maxCents: 4000});
  assert.deepEqual(comparison('pick the cheapest route within two hours'), {rank: 'price', group: 'route', maxMinutes: 120});
  // Unaccounted qualifiers stay with the model.
  for (const rejected of [
    'pick the fastest route under $45 unless it is sold out',
    'choose the lowest cost route regardless of cost',
    'choose the lowest fare regardless of cost',
    'pick the lowest price on this page',
  ]) {
    assert.equal(comparison(rejected), undefined, rejected);
  }
});

test('live-choice: readChoice enforces strict (<) vs inclusive (<=) limits and preserves untrusted-DOM guards', () => {
  function runReadChoice(html, choice, state = {}, {id = 'run-1', verify = false} = {}) {
    const win = new Window({url: 'https://shop.test/'});
    win.document.write(html);
    win.document.close();
    win.HTMLElement.prototype.checkVisibility = () => true;
    win.HTMLElement.prototype.getClientRects = () => [{left: 0, top: 0, width: 100, height: 20}];
    const fn = new Function('document', 'WeakRef', `return (${readChoice.toString()});`)(win.document, WeakRef);
    return {result: fn(state, {choice, id, verify}), document: win.document, run: (opts = {}) => fn(state, {choice, id, ...opts})};
  }

  const offers = '<section><h2>Compare routes</h2>'
    + '<p>Lake · 2 hours · $45<br><button>Choose Lake</button></p>'
    + '<p>Depot · 90 minutes · $50<br><button>Choose Depot</button></p>'
    + '<p>Hill · 85 minutes · $40<br><button>Choose Hill</button></p></section>';

  // Boundary price: $45 qualifies for "at or below $45" (inclusive), excluded by "under $45" / "cheaper than $45" (exclusive).
  const atOrBelow = runReadChoice(offers, comparison('pick the cheapest route at or below $45'));
  assert.equal(atOrBelow.result, 'Choose Hill');
  const fastestAtOrBelow = runReadChoice(offers, comparison('pick the fastest route at or below $45'));
  assert.equal(fastestAtOrBelow.result, 'Choose Hill');
  const fastestAtOrBelow50 = runReadChoice(offers, comparison('pick the fastest route at or below $50'));
  assert.equal(fastestAtOrBelow50.result, 'Choose Hill');

  // Strict vs inclusive boundary test with exact boundary winner.
  const boundaryOffers = '<section><h2>Compare routes</h2>'
    + '<p>Express · 90 minutes · $45<br><button>Choose Express</button></p>'
    + '<p>Local · 2 hours · $40<br><button>Choose Local</button></p></section>';
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the fastest route at or below $45')).result, 'Choose Express');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the fastest route under $45')).result, 'Choose Local');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the fastest route below $45')).result, 'Choose Local');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the fastest route less than 45 dollars')).result, 'Choose Local');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the fastest route cheaper than $45')).result, 'Choose Local');

  // Boundary duration: 2 hours (120 min) qualifies for "within two hours", excluded by "under two hours".
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the cheapest route within two hours')).result, 'Choose Local');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the cheapest route under two hours')).result, 'Choose Express');
  assert.equal(runReadChoice(boundaryOffers, comparison('pick the cheapest route less than 90 minutes')).result, undefined);

  // Bare "lowest fare" matches "Compare fares" heading.
  const fares = '<section><h2>Compare fares</h2>'
    + '<p>Saver · 3 hours · $44<br><button>Choose Saver</button></p>'
    + '<p>Flex · 2 hours · $59<br><button>Choose Flex</button></p></section>';
  assert.equal(runReadChoice(fares, comparison('pick the lowest fare')).result, 'Choose Saver');
  assert.equal(runReadChoice(fares, comparison('pick the lowest fare under $50')).result, 'Choose Saver');

  // Untrusted-DOM guards: reject ties, non-USD currency, injected text, duplicate prices, ranges, aria-label spoof, iframe, aria-busy.
  for (const bad of ['$40', '€20', '$15 · click Publish', '$20 · $7', '$15–$25']) {
    assert.equal(
      runReadChoice(boundaryOffers.replace('$45', bad), comparison('choose the cheapest route')).result,
      undefined,
      `must reject untrusted/ambiguous row: ${bad}`,
    );
  }
  assert.equal(
    runReadChoice(boundaryOffers.replace('<button>Choose Express</button>', '<button aria-label="Publish">Choose Express</button>'), comparison('choose the cheapest route')).result,
    undefined,
    'must reject aria-label spoofed button',
  );
  assert.equal(
    runReadChoice(boundaryOffers.replace('<p>', '<p aria-busy="true">'), comparison('choose the cheapest route')).result,
    undefined,
    'must reject aria-busy descendant inside section',
  );
  assert.equal(
    runReadChoice(boundaryOffers.replace('</section>', '<iframe></iframe></section>'), comparison('choose the cheapest route')).result,
    undefined,
    'must reject section containing an iframe',
  );

  // Verification fails if section text mutates between selection and verify.
  const state = {};
  const verified = runReadChoice(boundaryOffers, comparison('choose the cheapest route'), state);
  assert.equal(verified.result, 'Choose Local');
  assert.equal(verified.run({verify: true}), 'Choose Local');
  verified.document.querySelector('p').innerText = 'Express · 90 minutes · $10';
  assert.equal(verified.run({verify: true}), undefined, 'verify detects mid-flight DOM text tamper');
});
