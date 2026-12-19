// DOM + Trusted-Types + Virtualized SPA tests for On-Device Neural Web Filter ("Semantic Adblock").
// Proves: site-aware extraction (X/Twitter short tweets & cards, Reddit, YouTube lockups, Hacker News
// w/ companion rows, LinkedIn, generic/Bluesky feeds), strict CSP/Trusted Types safety
// (adoptedStyleSheets + Shadow DOM, ZERO innerHTML or injected <style>), inherited `--aux-ink` &
// site-native geometry, `<bdi>` RTL safety, hover-to-peek WITHOUT focus-to-peek,
// X.com virtualized `cellInnerDiv` recycling, stale in-flight match guard, rule-change re-evaluation
// on already-observed IntersectionObserver targets, disable->enable recovery, and cold-start retry.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {findFeedCandidates} from './neural-filter-extract.ts';
import {createNeuralFilterController} from './neural-filter.ts';

const browser = new Window({url: 'https://x.com/home', width: 1200, height: 900, settings: {disableIframePageLoading: true}});
const domWin = browser as unknown as globalThis.Window;
const document = browser.document as unknown as Document;
for (const name of ['window', 'document', 'location', 'Node', 'Element', 'HTMLElement', 'CSSStyleSheet', 'MutationObserver', 'Event', 'MouseEvent', 'PointerEvent'] as const) {
  const value = (browser as unknown as Record<string, unknown>)[name];
  if (value !== undefined) {
    Object.defineProperty(globalThis, name, {
      value: typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(browser) : value,
      configurable: true,
      writable: true,
    });
  }
}
after(() => browser.close());

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('site-aware extractors discover feed posts across X (incl. short tweets & alt text), Reddit, YouTube lockups, Hacker News (+companions), LinkedIn, and generic feeds', () => {
  // 1. X / Twitter (including short tweet <20 chars and image alt text, body prioritized ahead of author)
  document.body.innerHTML = `
    <main>
      <article data-testid="tweet">
        <div data-testid="User-Name">Alex Rivera @demo_writer · Dec 7</div>
        <div data-testid="tweetText">Aux rocks!</div>
      </article>
      <article data-testid="tweet">
        <div data-testid="tweetText">Might hang this one. Part of the fun of building Aux has been contributing to Chromium.</div>
        <div data-testid="tweetPhoto"><img alt="Screenshot of first Chromium CL merged for Aux browser" /></div>
      </article>
    </main>`;
  const xItems = findFeedCandidates(document as unknown as Document, 'x.com');
  assert.equal(xItems.length, 2);
  assert.ok(xItems[0]!.text.startsWith('Aux rocks!'), 'tweetText precedes User-Name for 64-token embedding window');
  assert.match(xItems[1]!.text, /first Chromium CL merged/);

  // 2. Reddit
  document.body.innerHTML = `
    <shreddit-post post-title="Unpopular opinion: Dune Part 3 ending leaked in full">
      <div slot="text-body">Here is the full plot breakdown of what happens on Arrakis.</div>
    </shreddit-post>`;
  const redditItems = findFeedCandidates(document as unknown as Document, 'www.reddit.com');
  assert.equal(redditItems.length, 1);
  assert.match(redditItems[0]!.text, /Dune Part 3 ending leaked/);

  // 3. YouTube (both ytd-rich-item-renderer and modern yt-lockup-view-model without double-selecting nested lockups)
  document.body.innerHTML = `
    <ytd-rich-item-renderer>
      <yt-lockup-view-model>
        <h3 class="yt-lockup-metadata-view-model-wiz__title">YOU WON'T BELIEVE THIS 100X CRYPTO TRICK!!</h3>
      </yt-lockup-view-model>
    </ytd-rich-item-renderer>
    <yt-lockup-view-model>
      <h3 class="yt-lockup-metadata-view-model-wiz__title">Sidebar video about Aux browser tips</h3>
    </yt-lockup-view-model>`;
  const ytItems = findFeedCandidates(document as unknown as Document, 'www.youtube.com');
  assert.equal(ytItems.length, 2, 'selects outer rich item once plus standalone sidebar lockup');
  assert.match(ytItems[0]!.text, /100X CRYPTO TRICK/);
  assert.match(ytItems[1]!.text, /Aux browser tips/);

  // 4. Hacker News (with subtext + spacer companion rows!)
  document.body.innerHTML = `
    <table><tbody>
      <tr class="athing" id="123"><td class="title"><span class="titleline"><a href="https://example.com">Show HN: Local Apple Silicon neural web filter</a></span></td></tr>
      <tr><td class="subtext">142 points by alice 2 hours ago | 45 comments</td></tr>
      <tr class="spacer" style="height:5px"></tr>
    </tbody></table>`;
  const hnItems = findFeedCandidates(document as unknown as Document, 'news.ycombinator.com');
  assert.equal(hnItems.length, 1);
  assert.equal(hnItems[0]!.companions.length, 2, 'HN subtext + spacer rows captured as companions');

  // 5. LinkedIn
  document.body.innerHTML = `
    <div class="feed-shared-update-v2">
      <div class="update-components-text">I fired my top performer today. Agree? Comment YES below for my 7-step playbook!</div>
    </div>`;
  const liItems = findFeedCandidates(document as unknown as Document, 'www.linkedin.com');
  assert.equal(liItems.length, 1);
  assert.match(liItems[0]!.text, /Agree\? Comment YES/);

  // 6. Generic blog / Bluesky feed item
  document.body.innerHTML = `
    <main>
      <article><h2>Understanding cosine similarity on quantized int8 embeddings</h2><p>A practical walkthrough of dot products on unit vectors.</p></article>
      <div data-testid="feedItem-by-alice"><p>Short Bluesky post mentioning Aux browser today!</p></div>
    </main>`;
  const genericItems = findFeedCandidates(document as unknown as Document, 'bsky.app');
  assert.equal(genericItems.length, 2);
});

test('controller collapses matched posts into a clean Shadow DOM bar with <bdi>, inherited --aux-ink, hover-to-peek WITHOUT focus-to-peek, click-to-reveal, and zero <style> injection', async () => {
  document.body.innerHTML = `
    <table style="background-color: rgb(246, 246, 239)"><tbody>
      <tr class="athing" id="901"><td class="rank">1.</td><td class="votelinks"><center><a id="up_901" href="vote?id=901">▲</a></center></td><td class="title"><span class="titleline"><a style="color: rgb(130, 130, 130)" href="https://example.com/dune">Major Dune Part 3 spoilers from the early screening</a></span></td></tr>
      <tr class="meta-row"><td colspan="2"></td><td class="subtext">99 points by bob</td></tr>
      <tr class="spacer"></tr>
      <tr class="athing" id="902"><td class="rank">2.</td><td class="votelinks"><center><a id="up_902" href="vote?id=902">▲</a></center></td><td class="title"><span class="titleline"><a href="https://example.com/rust">Writing a tiny zero-copy protobuf decoder in TypeScript</a></span></td></tr>
      <tr class="meta-row-2"><td colspan="2"></td><td class="subtext">210 points by carol</td></tr>
    </tbody></table>`;

  const sent: Array<Record<string, unknown>> = [];
  const controller = createNeuralFilterController({
    doc: document,
    win: domWin,
    send: async raw => {
      const msg = raw as Record<string, unknown>;
      sent.push(msg);
      if (msg.type === 'neural-filter:score') {
        const items = msg.items as Array<{id: string; text: string}>;
        const matches = items
          .filter(item => /dune|spoiler/i.test(item.text))
          .map(item => ({id: item.id, ruleId: 'rule-dune', ruleLabel: 'spoilers for Dune', ruleText: 'Mute spoilers for Dune', score: 0.89}));
        return {available: true, matches};
      }
      return {ok: true};
    },
  });

  Object.defineProperty(browser, 'location', {value: {hostname: 'news.ycombinator.com'}, configurable: true});

  controller.enable(1);
  await controller.flushBatch();

  assert.equal(document.querySelectorAll('style').length, 0, 'strictly zero <style> injection');

  const duneRow = document.getElementById('901')!;
  const subRow = document.querySelector('.meta-row')!;
  const spacerRow = document.querySelector('.spacer')!;
  const rustRow = document.getElementById('902')!;

  assert.equal(duneRow.getAttribute('data-aux-neural-muted'), 'collapsed');
  assert.equal(subRow.getAttribute('data-aux-neural-companion'), 'hidden');
  assert.equal(spacerRow.getAttribute('data-aux-neural-companion'), 'hidden');
  assert.equal(rustRow.hasAttribute('data-aux-neural-muted'), false);
  assert.equal(controller.mutedCount(), 1);

  const pillHost = document.querySelector('[data-aux-neural-pill="rule-dune"]') as HTMLElement;
  assert.ok(pillHost);
  assert.equal(pillHost.children.length, 3, 'HN muted row mirrors rank + vote + title cells structurally');
  assert.equal(pillHost.children[0]!.textContent, '');
  assert.equal(pillHost.children[1]!.textContent, '');
  const shadowHost = pillHost.children[2]!.querySelector('aux-neural-pill') as HTMLElement;
  assert.ok(shadowHost?.shadowRoot);
  assert.equal(shadowHost.getAttribute('data-site'), 'hackernews');
  assert.equal(shadowHost.hasAttribute('data-flush'), true);
  // #828282 on #f6f6ef is ~3.55:1 (<4.5:1 AA), so detectPostInk shifts ink darker & picks per-role alphas >=4.5:1.
  const shiftedInk = shadowHost.style.getPropertyValue('--aux-ink');
  assert.notEqual(shiftedInk, 'rgb(130 130 130)', 'sub-AA gray ink shifts darker toward max contrast');
  const inkMatch = shiftedInk.match(/^rgb\((\d+) (\d+) (\d+)\)$/);
  assert.ok(inkMatch);
  const srgbLum = (r: number, g: number, b: number) => {
    const f = (v: number) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const bgRgb = [246, 246, 239] as const;
  const fgRgb = [+inkMatch[1]!, +inkMatch[2]!, +inkMatch[3]!] as const;
  for (const prop of ['--aux-muted-alpha', '--aux-topic-alpha', '--aux-revealed-alpha'] as const) {
    const raw = shadowHost.style.getPropertyValue(prop);
    assert.match(raw, /^\d+%$/);
    const a = Number.parseInt(raw, 10) / 100;
    const blended = fgRgb.map((c, i) => bgRgb[i]! + (c - bgRgb[i]!) * a);
    const l1 = srgbLum(bgRgb[0], bgRgb[1], bgRgb[2]);
    const l2 = srgbLum(blended[0]!, blended[1]!, blended[2]!);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    assert.ok(ratio >= 4.5, `${prop} (${raw}) on ${shiftedInk} clears WCAG AA 4.5:1 (got ${ratio.toFixed(2)})`);
  }

  const button = shadowHost.shadowRoot.querySelector('button.pill') as HTMLButtonElement;
  assert.ok(button);
  assert.equal(button.querySelector('svg'), null, 'eye-off icon removed per design review');
  const bdi = button.querySelector('bdi.topic') as HTMLElement;
  assert.ok(bdi, 'topic wrapped in <bdi> for RTL safety');
  assert.equal(bdi.textContent, 'spoilers for Dune');
  assert.match(button.textContent ?? '', /Muted · spoilers for Dune/);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.hasAttribute('title'), false, 'no noisy peekHint title when topic is not truncated');

  assert.ok(sent.some(msg => msg.type === 'neural-filter:count' && msg.mutedCount === 1));

  // Keyboard focus MUST NOT reveal muted posts!
  button.dispatchEvent(new Event('focus'));
  await wait(340);
  assert.equal(duneRow.hasAttribute('data-aux-neural-peek'), false, 'keyboard focus never reveals muted post');

  // Hover-to-peek still activates after 300ms and clears on pointerleave.
  button.dispatchEvent(new Event('pointerenter'));
  assert.equal(duneRow.hasAttribute('data-aux-neural-peek'), false, 'does not flash immediately before 300ms');
  await wait(340);
  assert.equal(duneRow.getAttribute('data-aux-neural-peek'), 'true', 'hover-to-peek activates after 300ms');
  button.dispatchEvent(new Event('pointerleave'));
  assert.equal(duneRow.hasAttribute('data-aux-neural-peek'), false, 'pointerleave clears peek');

  // Click-to-reveal restores post + companions and flips pill to Hide; second click re-collapses.
  button.click();
  assert.equal(duneRow.getAttribute('data-aux-neural-muted'), 'revealed');
  assert.equal(subRow.hasAttribute('data-aux-neural-companion'), false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(controller.mutedCount(), 0);

  button.click();
  assert.equal(duneRow.getAttribute('data-aux-neural-muted'), 'collapsed');
  assert.equal(subRow.getAttribute('data-aux-neural-companion'), 'hidden');
  assert.equal(controller.mutedCount(), 1);

  controller.disable();
  assert.equal(duneRow.hasAttribute('data-aux-neural-muted'), false);
  assert.equal(subRow.hasAttribute('data-aux-neural-companion'), false);
  assert.equal(document.querySelector('[data-aux-neural-pill]'), null);
  assert.equal(controller.mutedCount(), 0);
});

test('X.com virtualized cellInnerDiv recycling, IntersectionObserver rule re-evaluation, disable->enable recovery, and stale in-flight guard', async () => {
  Object.defineProperty(browser, 'location', {value: {hostname: 'x.com'}, configurable: true});

  // Install a faithful mock IntersectionObserver that fires once when observe() is called (just like Chromium!).
  const origIO = (globalThis as Record<string, unknown>).IntersectionObserver;
  class MockIntersectionObserver {
    private cb: IntersectionObserverCallback;
    private targets = new Set<Element>();
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      this.targets.add(target);
      this.cb([{target, isIntersecting: true} as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  (globalThis as Record<string, unknown>).IntersectionObserver = MockIntersectionObserver;

  try {
    document.body.innerHTML = `
      <main>
        <div data-testid="cellInnerDiv" id="cell-1">
          <article data-testid="tweet" id="tweet-1">
            <div data-testid="tweetText" id="text-1">Might hang this one. Part of the fun of building Aux has been contributing to Chromium.</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv" id="cell-2">
          <article data-testid="tweet" id="tweet-2">
            <div data-testid="tweetText" id="text-2">Just made homemade sourdough garlic pasta for dinner.</div>
          </article>
        </div>
      </main>`;

    let activePattern = /nonexistent-rule-initially/i;
    let delayNextScore: (() => void) | null = null;
    const controller = createNeuralFilterController({
      doc: document,
      win: domWin,
      send: async raw => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === 'neural-filter:score') {
          if (delayNextScore) {
            await new Promise<void>(resolve => { delayNextScore = resolve; });
          }
          const items = msg.items as Array<{id: string; text: string}>;
          return {
            available: true,
            matches: items
              .filter(item => activePattern.test(item.text))
              .map(item => ({id: item.id, ruleId: 'rule-aux', ruleLabel: 'Aux web browser', ruleText: 'Must posts about Aux web browser', score: 0.92})),
          };
        }
        return {ok: true};
      },
    });

    // 1. Initial sync observes tweet-1 and tweet-2 (neither matches yet).
    controller.enable(1);
    await controller.flushBatch();
    assert.equal(controller.mutedCount(), 0);

    // 2. User adds rule "Aux" -> version=2 MUST re-score already-observed visible tweets!
    activePattern = /\bAux\b/i;
    controller.enable(2);
    await controller.flushBatch();
    const tweet1 = document.getElementById('tweet-1')!;
    const tweet2 = document.getElementById('tweet-2')!;
    assert.equal(tweet1.getAttribute('data-aux-neural-muted'), 'collapsed', 'already-observed tweet re-scored and muted on rule add');
    assert.equal(tweet2.hasAttribute('data-aux-neural-muted'), false);
    assert.equal(controller.mutedCount(), 1);
    assert.equal(document.querySelectorAll('[data-aux-neural-pill]').length, 1);

    // 3. Virtualized recycling: X mutates tweet-1's Text node in-place (characterData!) to an unrelated tweet.
    const text1 = document.getElementById('text-1')!;
    text1.firstChild!.nodeValue = 'Completely unrelated weekend hike in the mountains with friends.';
    await wait(160);
    await controller.flushBatch();
    assert.equal(tweet1.hasAttribute('data-aux-neural-muted'), false, 'recycled cell un-muted cleanly');
    assert.equal(document.querySelectorAll('[data-aux-neural-pill]').length, 0, 'no orphaned pill left after recycling');
    assert.equal(controller.mutedCount(), 0);

    // 4. Stale in-flight score guard: recycle tweet-1 back to Aux, start score, then recycle to cooking BEFORE score resolves!
    text1.textContent = 'Building Aux browser on Apple Silicon is awesome!';
    controller.scan();
    let releaseScore!: () => void;
    delayNextScore = () => {};
    const pendingFlush = controller.flushBatch();
    // Wait a tick for score RPC to be in flight, then mutate tweet-1 to an unrelated post!
    await wait(10);
    releaseScore = delayNextScore!;
    delayNextScore = null;
    text1.textContent = 'Fresh roasted espresso beans arrived this morning!';
    releaseScore();
    await pendingFlush;
    assert.equal(tweet1.hasAttribute('data-aux-neural-muted'), false, 'stale in-flight match must NOT mute newly recycled tweet');

    // 5. disable() -> enable() recovery (previously deadlocked observedElements WeakSet!)
    text1.textContent = 'Part of the fun of building Aux has been contributing to Chromium.';
    controller.disable();
    assert.equal(controller.mutedCount(), 0);
    controller.enable(3);
    await controller.flushBatch();
    assert.equal(tweet1.getAttribute('data-aux-neural-muted'), 'collapsed', 're-enabling after disable() still observes and mutes tweets');
    assert.equal(controller.mutedCount(), 1);

    // 6. React unmount removes tweet-1 -> orphaned pill is cleaned up immediately!
    tweet1.remove();
    await wait(20);
    assert.equal(document.querySelectorAll('[data-aux-neural-pill]').length, 0, 'unmounting muted tweet removes its pill');
    assert.equal(controller.mutedCount(), 0);

    controller.disable();
  } finally {
    if (origIO === undefined) delete (globalThis as Record<string, unknown>).IntersectionObserver;
    else (globalThis as Record<string, unknown>).IntersectionObserver = origIO;
  }
});

test('cold-start available:false applies immediate lexical matches and retries semantic items when helper wakes', async () => {
  Object.defineProperty(browser, 'location', {value: {hostname: 'x.com'}, configurable: true});
  document.body.innerHTML = `
    <main>
      <article data-testid="tweet" id="t-exact"><div data-testid="tweetText">Part of the fun of building Aux browser!</div></article>
      <article data-testid="tweet" id="t-semantic"><div data-testid="tweetText">Paul Atreides riding the giant sandworm on Arrakis!</div></article>
    </main>`;

  let calls = 0;
  const controller = createNeuralFilterController({
    doc: document,
    win: domWin,
    send: async raw => {
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'neural-filter:score') {
        calls++;
        const items = msg.items as Array<{id: string; text: string}>;
        if (calls === 1) {
          // Helper warming up: daemon returns available:false with exact lexical match only.
          return {
            available: false,
            matches: items
              .filter(i => /\bAux\b/i.test(i.text))
              .map(i => ({id: i.id, ruleId: 'r-aux', ruleLabel: 'Aux', ruleText: 'Aux', score: 0.92})),
          };
        }
        return {
          available: true,
          matches: items
            .filter(i => /Arrakis|Aux/i.test(i.text))
            .map(i => ({id: i.id, ruleId: 'r-dune', ruleLabel: 'Dune', ruleText: 'Dune', score: 0.85})),
        };
      }
      return {ok: true};
    },
  });

  controller.enable(1);
  await controller.flushBatch();
  assert.equal(document.getElementById('t-exact')!.getAttribute('data-aux-neural-muted'), 'collapsed', 'exact match applied immediately even while available:false');
  assert.equal(document.getElementById('t-semantic')!.hasAttribute('data-aux-neural-muted'), false);

  // When retried after helper warms, semantic item is still queued and gets muted cleanly!
  await controller.flushBatch();
  assert.equal(document.getElementById('t-semantic')!.getAttribute('data-aux-neural-muted'), 'collapsed', 'semantic item preserved and muted on retry');
  controller.disable();
});

test('rapid live-feed DOM mutations do not starve pending batch flush timers', async () => {
  Object.defineProperty(browser, 'location', {value: {hostname: 'x.com'}, configurable: true});
  document.body.innerHTML = `
    <main>
      <article data-testid="tweet" id="t-live"><div data-testid="tweetText">Major Dune Messiah spoiler in chapter 4!</div></article>
      <div id="live-counter">0</div>
    </main>`;

  let scoreCalls = 0;
  const controller = createNeuralFilterController({
    doc: document,
    win: domWin,
    send: async raw => {
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'neural-filter:score') {
        scoreCalls++;
        const items = msg.items as Array<{id: string; text: string}>;
        return {
          available: true,
          matches: items
            .filter(item => /dune/i.test(item.text))
            .map(item => ({id: item.id, ruleId: 'rule-dune', ruleLabel: 'spoilers for Dune', ruleText: 'Mute spoilers for Dune', score: 0.9})),
        };
      }
      return {ok: true};
    },
  });

  controller.enable(1);
  const counter = document.getElementById('live-counter')!;
  const ticker = setInterval(() => {
    const span = document.createElement('span');
    span.textContent = '.';
    counter.append(span);
  }, 15);
  try {
    await wait(120);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(scoreCalls >= 1, 'batch flush completed despite continuous MutationObserver ticks');
  assert.equal(document.getElementById('t-live')!.getAttribute('data-aux-neural-muted'), 'collapsed');
  controller.disable();
});
