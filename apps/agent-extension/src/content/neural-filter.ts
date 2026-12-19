// On-Device Neural Web Filter ("Semantic Adblock") content feature.
// Lazy-loaded by core.ts ONLY when active mute rules apply to the tab.
// Strictly CSP & Trusted Types safe: uses CSSStyleSheet / adoptedStyleSheets + Shadow DOM, ZERO innerHTML.
// Batches visible feed items via IntersectionObserver + MutationObserver (handling virtualized SPA recycling
// like X.com's cellInnerDiv), collapsing matched posts into a quiet 1-line Aux bar ("Muted · <topic>")
// derived from the page's own text ink (`--aux-ink`), with 300ms hover-to-peek & click-to-reveal.
import {defineFeature, type FeatureContext} from './registry.ts';
import {
  detectFeedSite,
  extractTextForSite,
  findFeedCandidates,
  textSignature,
  type FeedCandidate,
  type FeedSite,
} from './neural-filter-extract.ts';

const BATCH_SIZE = 24;
const IDLE_DEBOUNCE_MS = 100;
const PEEK_DELAY_MS = 300;
const VIEWPORT_MARGIN_PX = 400;
const MAX_RETRY_ATTEMPTS = 4;
const RETRY_BASE_MS = 1500;
const ATTR_STATE = 'data-aux-neural-muted';
const ATTR_PEEK = 'data-aux-neural-peek';
const ATTR_COMPANION = 'data-aux-neural-companion';
const ATTR_PILL = 'data-aux-neural-pill';

const PAGE_STYLES = [
  `[${ATTR_STATE}="collapsed"]{display:none!important}`,
  `[${ATTR_STATE}="collapsed"][${ATTR_PEEK}="true"]{display:block!important;max-height:220px!important;overflow:hidden!important;opacity:.78!important;pointer-events:none!important;border-radius:8px!important;margin-block:4px 8px!important;mask-image:linear-gradient(#000 62%,#0000)!important;transition:opacity .14s!important}`,
  `tr[${ATTR_STATE}="collapsed"][${ATTR_PEEK}="true"]{display:table-row!important;max-height:none!important;mask-image:none!important}`,
  `[${ATTR_COMPANION}="hidden"]{display:none!important}`,
  `@media(prefers-reduced-motion:reduce){[${ATTR_STATE}="collapsed"][${ATTR_PEEK}="true"]{transition:none!important}}`,
].join('');

const mix = (pct: string) => `color-mix(in srgb,var(--aux-ink) ${pct},transparent)`;

const PILL_STYLES = [
  ':host{all:initial;display:block;margin-block:6px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;color-scheme:light dark;--aux-ink:light-dark(#0f172a,#f8fafc);--aux-muted-alpha:62%;--aux-topic-alpha:90%;--aux-revealed-alpha:58%}',
  ':host([data-flush]){margin-block:0}',
  `.pill{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:32px;padding-block:5px;padding-inline:12px;border-radius:8px;border:1px solid ${mix('12%')};background:${mix('6%')};color:${mix('90%')};font-family:inherit;font-size:13px;line-height:18px;cursor:pointer;user-select:none;width:100%;text-align:start;transition:background-color .12s,border-color .12s,color .12s}`,
  `.pill:hover{background:${mix('10%')};border-color:${mix('20%')}}`,
  ':host([data-flush]) .pill{border:none;border-radius:0;background:transparent}',
  ':host([data-site="x"]) .pill{min-height:36px;padding-block:8px;padding-inline:16px}',
  ':host([data-site="hackernews"]) .pill{min-height:24px;padding-block:2px;padding-inline:0 8px}',
  `:host([data-flush]) .pill:hover{background:${mix('4%')}}`,
  '.pill:focus-visible{outline:2px solid var(--aux-ink);outline-offset:-2px}',
  '.label{display:inline-flex;align-items:baseline;min-width:0;flex:1 1 auto;overflow:hidden;white-space:nowrap}',
  `.muted-part{flex:0 0 auto;color:${mix('var(--aux-muted-alpha)')};white-space:pre}`,
  `.topic{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:${mix('var(--aux-topic-alpha)')}}`,
  `.action{flex:0 0 auto;font-weight:500;color:${mix('var(--aux-muted-alpha)')};transition:color .12s}`,
  `.pill:is(:hover,:focus-visible) .action{color:${mix('95%')}}`,
  '.pill[data-revealed]{min-height:26px;padding-block:3px;border:none;border-radius:0;background:transparent;margin-block-end:2px}',
  `.pill[data-revealed] :is(.muted-part,.topic,.action){color:${mix('var(--aux-revealed-alpha)')}}`,
  `.pill[data-revealed]:is(:hover,:focus-visible) .action{color:${mix('88%')}}`,
  '@media(prefers-reduced-motion:reduce){.pill,.action{transition:none}}',
].join('');

export interface NeuralFilterStrings {
  /** Localized template containing `{1}` for the topic label (e.g. "Muted · {1}"). */
  mutedFormat?: string;
  mutedPrefix: string;
  show: string;
  hide: string;
  peekHint?: string;
}

const DEFAULT_STRINGS: NeuralFilterStrings = {
  mutedFormat: 'Muted · {1}',
  mutedPrefix: 'Muted',
  show: 'Show',
  hide: 'Hide',
};

export interface NeuralMatch {
  id: string;
  ruleId: string;
  ruleLabel: string;
  ruleText: string;
  score: number;
}

interface MutedEntry {
  element: HTMLElement;
  site: FeedSite;
  textSig: string;
  companions: HTMLElement[];
  pillHost: HTMLElement;
  pillButton: HTMLButtonElement;
  topicBdi: HTMLElement;
  actionSpan: HTMLSpanElement;
  ruleId: string;
  ruleLabel: string;
  revealed: boolean;
  peekTimer?: ReturnType<typeof setTimeout>;
}

function supportsAdoptedStyleSheets(target: Document | ShadowRoot): boolean {
  return typeof CSSStyleSheet === 'function'
    && 'replaceSync' in CSSStyleSheet.prototype
    && Array.isArray((target as {adoptedStyleSheets?: CSSStyleSheet[]}).adoptedStyleSheets);
}

function parseRgb(color: string | null | undefined): [number, number, number, number] | null {
  if (!color || !/^rgba?\(/i.test(color.trim())) return null;
  const nums = color.match(/[\d.]+/g);
  return nums && nums.length >= 3 ? [+nums[0]!, +nums[1]!, +nums[2]!, nums[3] === undefined ? 1 : +nums[3]] : null;
}

const lum = (c: readonly number[]) => {
  const f = (v: number) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
};
const cr = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const lerpRgb = (a: readonly number[], b: readonly number[], t: number): [number, number, number] =>
  [a[0]! + (b[0]! - a[0]!) * t, a[1]! + (b[1]! - a[1]!) * t, a[2]! + (b[2]! - a[2]!) * t];

const DEFAULT_INK = {mutedAlpha: '62%', topicAlpha: '90%', revealedAlpha: '58%'};

function detectPostInk(el: HTMLElement, win: Window): {ink?: string; mutedAlpha: string; topicAlpha: string; revealedAlpha: string} {
  if (typeof win.getComputedStyle !== 'function') return DEFAULT_INK;
  let parent: Element | null = el.querySelector('[data-testid="tweetText"],.titleline a,h1,h2,h3,p');
  if (!parent) {
    for (const stack: Node[] = [el]; stack.length;) {
      const node = stack.pop()!;
      if (node.nodeType === 3) {
        if ((node.nodeValue ?? '').trim() && node.parentElement) { parent = node.parentElement; break; }
      } else if (node instanceof Element && !/^(script|style|svg|noscript)$/i.test(node.tagName)) {
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
      }
    }
  }
  const rgb = parent ? parseRgb(win.getComputedStyle(parent).color) : null;
  if (!rgb || rgb[3] < 0.2) return DEFAULT_INK;
  let bg: [number, number, number] | null = null;
  for (let cur: Element | null = el; cur && !bg; cur = cur.parentElement) {
    const c = parseRgb(win.getComputedStyle(cur).backgroundColor);
    if (c && c[3] >= 0.9) bg = [c[0], c[1], c[2]];
  }
  bg ??= win.matchMedia?.('(prefers-color-scheme:dark)').matches ? [18, 18, 20] : [255, 255, 255];
  const bgL = lum(bg);
  let fg: [number, number, number] = [rgb[0], rgb[1], rgb[2]];
  if (cr(lum(fg), bgL) < 4.5) {
    const goal: [number, number, number] = bgL > 0.5 ? [0, 0, 0] : [255, 255, 255];
    for (let t = 0.1; t <= 1.01; t += 0.1) {
      const cand = lerpRgb(fg, goal, t);
      if (cr(lum(cand), bgL) >= 4.6) { fg = cand; break; }
    }
    if (cr(lum(fg), bgL) < 4.5) fg = goal;
  }
  const floor = (want: number) => {
    for (let a = want; a < 1; a += 0.04) {
      if (cr(lum(lerpRgb(bg!, fg, a)), bgL) >= 4.5) return `${Math.round(a * 100)}%`;
    }
    return '100%';
  };
  return {
    ink: `rgb(${fg.map(Math.round).join(' ')})`,
    mutedAlpha: floor(0.62),
    topicAlpha: floor(0.9),
    revealedAlpha: floor(0.5),
  };
}

function splitMutedFormat(strings: NeuralFilterStrings): [string, string] {
  const template = strings.mutedFormat?.includes('{1}')
    ? strings.mutedFormat
    : `${strings.mutedPrefix} · {1}`;
  const idx = template.indexOf('{1}');
  return [template.slice(0, idx), template.slice(idx + 3)];
}

function isAuxPillNode(node: Node): boolean {
  return node instanceof Element && (node.hasAttribute(ATTR_PILL) || node.tagName.toLowerCase() === 'aux-neural-pill');
}

function isOwnMutationRecord(record: MutationRecord): boolean {
  if (record.type === 'characterData') return Boolean(record.target.parentElement?.closest(`[${ATTR_PILL}]`));
  return [...record.addedNodes, ...record.removedNodes].every(isAuxPillNode);
}

/** Creates an isolated, CSP/Trusted-Types-safe Neural Filter controller for one document. */
export function createNeuralFilterController({
  doc = document,
  win = window,
  send,
  strings = DEFAULT_STRINGS,
}: {
  doc?: Document;
  win?: Window;
  send: FeatureContext['send'];
  strings?: Partial<NeuralFilterStrings>;
}) {
  const labels: NeuralFilterStrings = {...DEFAULT_STRINGS, ...strings};
  let active = false;
  let rulesVersion = 0;
  let nextId = 1;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let idleHandle: number | undefined;
  let pageSheet: CSSStyleSheet | null = null;
  let pillSheet: CSSStyleSheet | null = null;
  let mutationObserver: MutationObserver | null = null;
  let intersectionObserver: IntersectionObserver | null = null;

  const elementIds = new WeakMap<HTMLElement, string>();
  let scoredSignatures = new WeakMap<HTMLElement, string>();
  let observedElements = new WeakSet<HTMLElement>();
  let intersectingElements = new WeakSet<HTMLElement>();
  const pendingCandidates = new Map<string, FeedCandidate>();
  const visibleIds = new Set<string>();
  const muted = new Map<HTMLElement, MutedEntry>();
  let inFlight = false;
  let lastReportedCount = -1;

  function ensurePageStyles() {
    if (pageSheet || !supportsAdoptedStyleSheets(doc)) return;
    pageSheet = new CSSStyleSheet();
    pageSheet.replaceSync(PAGE_STYLES);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, pageSheet];
  }

  function removePageStyles() {
    if (!pageSheet || !supportsAdoptedStyleSheets(doc)) return;
    doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(sheet => sheet !== pageSheet);
    pageSheet = null;
  }

  function ensurePillSheet(): CSSStyleSheet | null {
    if (pillSheet) return pillSheet;
    if (typeof CSSStyleSheet !== 'function' || !('replaceSync' in CSSStyleSheet.prototype)) return null;
    pillSheet = new CSSStyleSheet();
    pillSheet.replaceSync(PILL_STYLES);
    return pillSheet;
  }

  function isNearViewport(element: HTMLElement): boolean {
    if (typeof element.getBoundingClientRect !== 'function') return false;
    const rect = element.getBoundingClientRect();
    // Skip zero-sized stubs (e.g. headless DOM tests with mock IO or hidden elements).
    if (rect.width === 0 && rect.height === 0) return false;
    const vh = win.innerHeight || doc.documentElement?.clientHeight || 900;
    return rect.bottom >= -VIEWPORT_MARGIN_PX && rect.top <= vh + VIEWPORT_MARGIN_PX;
  }

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryAttempt = 0;
  }

  function scheduleRetry() {
    if (!active || retryTimer !== undefined || retryAttempt >= MAX_RETRY_ATTEMPTS) return;
    const delay = RETRY_BASE_MS * (2 ** retryAttempt++);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (active) { scan(); scheduleFlush(); }
    }, delay);
  }

  function sweepOrphanedPills() {
    const livePills = new Set([...muted.values()].map(e => e.pillHost));
    for (const node of doc.querySelectorAll(`[${ATTR_PILL}]`)) {
      if (node instanceof HTMLElement && !livePills.has(node)) node.remove();
    }
  }

  function reconcileMuted() {
    for (const [el, entry] of [...muted]) {
      if (!el.isConnected) {
        cleanupMutedEntry(el, entry);
        continue;
      }
      if (el.parentNode && (entry.pillHost.parentNode !== el.parentNode || entry.pillHost.nextSibling !== el)) {
        el.parentNode.insertBefore(entry.pillHost, el);
      }
    }
    sweepOrphanedPills();
  }

  function reportMutedCount() {
    reconcileMuted();
    let count = 0;
    for (const entry of muted.values()) {
      if (!entry.revealed) count++;
    }
    if (count === lastReportedCount) return;
    lastReportedCount = count;
    void send({type: 'neural-filter:count', mutedCount: count});
  }

  function clearPeek(entry: MutedEntry) {
    clearTimeout(entry.peekTimer);
    entry.peekTimer = undefined;
    entry.element.removeAttribute(ATTR_PEEK);
  }

  function setRevealed(entry: MutedEntry, revealed: boolean) {
    entry.revealed = revealed;
    clearPeek(entry);
    entry.element.setAttribute(ATTR_STATE, revealed ? 'revealed' : 'collapsed');
    if (!pageSheet) entry.element.hidden = !revealed;
    for (const c of entry.companions) {
      if (revealed) c.removeAttribute(ATTR_COMPANION);
      else c.setAttribute(ATTR_COMPANION, 'hidden');
      if (!pageSheet) c.hidden = !revealed;
    }
    entry.pillButton.toggleAttribute('data-revealed', revealed);
    entry.pillButton.setAttribute('aria-expanded', String(revealed));
    entry.actionSpan.textContent = revealed ? labels.hide : labels.show;
    reportMutedCount();
  }

  function cleanupMutedEntry(element: HTMLElement, entry: MutedEntry) {
    clearPeek(entry);
    element.removeAttribute(ATTR_STATE);
    if (!pageSheet) element.hidden = false;
    for (const c of entry.companions) {
      c.removeAttribute(ATTR_COMPANION);
      if (!pageSheet) c.hidden = false;
    }
    entry.pillHost.remove();
    muted.delete(element);
  }

  function restoreAll() {
    for (const [el, entry] of [...muted]) cleanupMutedEntry(el, entry);
    sweepOrphanedPills();
    pendingCandidates.clear();
    visibleIds.clear();
    reportMutedCount();
  }

  function createPillHost(candidate: FeedCandidate, match: NeuralMatch): MutedEntry {
    const isTableRow = candidate.element.tagName === 'TR';
    const pillHost = doc.createElement(isTableRow ? 'tr' : 'aux-neural-pill');
    pillHost.setAttribute(ATTR_PILL, match.ruleId);
    let shadowTarget: HTMLElement = pillHost;
    if (isTableRow) {
      const cells = [...candidate.element.children].filter(el => el.tagName === 'TD' || el.tagName === 'TH');
      const titleIdx = Math.max(0, cells.findIndex(td => td.querySelector('.titleline')));
      for (let i = 0; i < titleIdx; i++) pillHost.append(doc.createElement('td'));
      const cell = doc.createElement('td');
      cell.setAttribute('colspan', String(Math.max(1, cells.length - titleIdx || 100)));
      cell.style.padding = '0';
      const inner = doc.createElement('aux-neural-pill');
      cell.append(inner);
      pillHost.append(cell);
      shadowTarget = inner;
    }
    shadowTarget.setAttribute('data-site', candidate.site);
    if (candidate.site === 'x' || candidate.site === 'hackernews') shadowTarget.setAttribute('data-flush', '');
    const {ink, mutedAlpha, topicAlpha, revealedAlpha} = detectPostInk(candidate.element, win);
    for (const [k, v] of [['--aux-ink', ink], ['--aux-muted-alpha', mutedAlpha], ['--aux-topic-alpha', topicAlpha], ['--aux-revealed-alpha', revealedAlpha]] as const) {
      if (v) shadowTarget.style.setProperty(k, v);
    }

    const shadow = shadowTarget.attachShadow({mode: 'open'});
    const sheet = ensurePillSheet();
    if (sheet && supportsAdoptedStyleSheets(shadow)) shadow.adoptedStyleSheets = [sheet];

    const mk = (tag: string, cls: string, text?: string) => {
      const el = doc.createElement(tag);
      el.className = cls;
      if (text !== undefined) el.textContent = text;
      return el;
    };
    const button = mk('button', 'pill') as HTMLButtonElement;
    button.type = 'button';
    const docDir = (doc.dir || doc.documentElement?.dir || win.getComputedStyle?.(doc.documentElement)?.direction) === 'rtl' ? 'rtl' : 'ltr';
    button.setAttribute('dir', docDir);
    button.setAttribute('aria-expanded', 'false');

    const labelWrap = mk('span', 'label');
    const [beforeTopic, afterTopic] = splitMutedFormat(labels);
    if (beforeTopic) labelWrap.append(mk('span', 'muted-part', beforeTopic));
    const topicBdi = mk('bdi', 'topic', match.ruleLabel);
    labelWrap.append(topicBdi);
    if (afterTopic) labelWrap.append(mk('span', 'muted-part', afterTopic));
    const actionSpan = mk('span', 'action', labels.show) as HTMLSpanElement;

    button.append(labelWrap, actionSpan);
    shadow.append(button);

    const entry: MutedEntry = {
      element: candidate.element,
      site: candidate.site,
      textSig: textSignature(candidate.text),
      companions: candidate.companions,
      pillHost,
      pillButton: button,
      topicBdi,
      actionSpan,
      ruleId: match.ruleId,
      ruleLabel: match.ruleLabel,
      revealed: false,
    };

    const syncTruncationTooltip = () => {
      if (topicBdi.scrollWidth > topicBdi.clientWidth) button.title = entry.ruleLabel;
      else button.removeAttribute('title');
    };

    const startPeek = () => {
      syncTruncationTooltip();
      if (entry.revealed) return;
      clearPeek(entry);
      entry.peekTimer = setTimeout(() => {
        entry.peekTimer = undefined;
        if (!entry.revealed && entry.element.isConnected) entry.element.setAttribute(ATTR_PEEK, 'true');
      }, PEEK_DELAY_MS);
    };
    const endPeek = () => clearPeek(entry);

    for (const [ev, fn] of [['pointerenter', startPeek], ['pointerleave', endPeek], ['focus', syncTruncationTooltip], ['blur', endPeek]] as const) {
      button.addEventListener(ev, fn);
    }
    button.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (entry.peekTimer !== undefined || entry.element.hasAttribute(ATTR_PEEK))) {
        event.preventDefault();
        endPeek();
      }
    });
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setRevealed(entry, !entry.revealed);
    });

    candidate.element.parentNode?.insertBefore(pillHost, candidate.element);
    return entry;
  }

  function applyMatch(candidate: FeedCandidate, match: NeuralMatch, expectedTextSig: string) {
    if (!candidate.element.isConnected) return;
    const liveSig = textSignature(extractTextForSite(candidate.element, candidate.site));
    if (liveSig !== expectedTextSig) {
      scoredSignatures.delete(candidate.element);
      scheduleScan();
      return;
    }

    const existing = muted.get(candidate.element);
    if (existing) {
      existing.textSig = expectedTextSig;
      existing.ruleId = match.ruleId;
      existing.ruleLabel = match.ruleLabel;
      existing.topicBdi.textContent = match.ruleLabel;
      if (!existing.revealed) setRevealed(existing, false);
      return;
    }
    const entry = createPillHost(candidate, match);
    muted.set(candidate.element, entry);
    setRevealed(entry, false);
  }

  function idFor(element: HTMLElement): string {
    let id = elementIds.get(element);
    if (!id) {
      id = `nf-${nextId++}`;
      elementIds.set(element, id);
    }
    return id;
  }

  function queueForVisibility(element: HTMLElement, id: string, wasCollapsed: boolean) {
    if (!intersectionObserver) {
      visibleIds.add(id);
      return;
    }
    if (!observedElements.has(element)) {
      observedElements.add(element);
      intersectionObserver.observe(element);
      if (isNearViewport(element)) visibleIds.add(id);
      return;
    }
    if (wasCollapsed) {
      intersectionObserver.unobserve(element);
      intersectionObserver.observe(element);
    }
    if (intersectingElements.has(element) || isNearViewport(element)) {
      visibleIds.add(id);
    }
  }

  function scan() {
    if (!active || !doc.body) return;
    const hostname = win.location?.hostname ?? '';
    const candidates = findFeedCandidates(doc.body, hostname);
    const liveCandidates = new Set<HTMLElement>(candidates.map(c => c.element));

    let changedMuted = false;
    for (const [el, entry] of [...muted]) {
      if (!el.isConnected || !liveCandidates.has(el)) {
        cleanupMutedEntry(el, entry);
        scoredSignatures.delete(el);
        changedMuted = true;
      }
    }
    reconcileMuted();

    let queuedAny = false;
    for (const candidate of candidates) {
      const tSig = textSignature(candidate.text);
      const sig = `${rulesVersion}:${tSig}`;
      if (scoredSignatures.get(candidate.element) === sig) continue;

      const prev = muted.get(candidate.element);
      const wasCollapsed = Boolean(prev && !prev.revealed);
      if (prev) {
        cleanupMutedEntry(candidate.element, prev);
        changedMuted = true;
      }
      const id = idFor(candidate.element);
      pendingCandidates.set(id, candidate);
      queueForVisibility(candidate.element, id, wasCollapsed);
      queuedAny = true;
    }

    if (changedMuted) reportMutedCount();
    if (queuedAny) scheduleFlush();
  }

  function scheduleScan() {
    if (!active) return;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      if (typeof win.requestIdleCallback === 'function') {
        idleHandle = win.requestIdleCallback(() => {
          idleHandle = undefined;
          scan();
        }, {timeout: 300});
      } else {
        scan();
      }
    }, IDLE_DEBOUNCE_MS);
  }

  function scheduleFlush() {
    if (!active || inFlight || !pendingCandidates.size) return;
    if (flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flushBatch();
    }, 30);
  }

  async function flushBatch() {
    if (!active || inFlight || !pendingCandidates.size) return;
    const batch: {id: string; candidate: FeedCandidate; textSig: string; sig: string}[] = [];

    for (const id of intersectionObserver ? visibleIds : pendingCandidates.keys()) {
      if (batch.length >= BATCH_SIZE) break;
      const candidate = pendingCandidates.get(id);
      pendingCandidates.delete(id);
      visibleIds.delete(id);
      if (!candidate?.element.isConnected) continue;
      const textSig = textSignature(candidate.text);
      batch.push({id, candidate, textSig, sig: `${rulesVersion}:${textSig}`});
    }
    if (!batch.length) return;

    const myVersion = rulesVersion;
    inFlight = true;
    try {
      const reply = await send({
        type: 'neural-filter:score',
        host: win.location?.hostname ?? '',
        items: batch.map(entry => ({id: entry.id, text: entry.candidate.text})),
      }) as {available?: boolean; matches?: NeuralMatch[]} | undefined;
      if (!active || myVersion !== rulesVersion) return;

      const byId = new Map((reply?.matches ?? []).map(match => [match.id, match]));
      if (!reply || reply.available === false) {
        for (const entry of batch) {
          const match = byId.get(entry.id);
          if (match) {
            applyMatch(entry.candidate, match, entry.textSig);
          } else if (entry.candidate.element.isConnected) {
            pendingCandidates.set(entry.id, entry.candidate);
            if (!intersectionObserver || intersectingElements.has(entry.candidate.element) || isNearViewport(entry.candidate.element)) {
              visibleIds.add(entry.id);
            }
          }
        }
        reportMutedCount();
        scheduleRetry();
        return;
      }

      clearRetry();
      for (const entry of batch) {
        const liveSig = textSignature(extractTextForSite(entry.candidate.element, entry.candidate.site));
        if (liveSig !== entry.textSig) {
          scheduleScan();
          continue;
        }
        scoredSignatures.set(entry.candidate.element, entry.sig);
        const match = byId.get(entry.id);
        if (match) applyMatch(entry.candidate, match, entry.textSig);
      }
      reportMutedCount();
    } finally {
      inFlight = false;
      if (active && visibleIds.size && retryTimer === undefined) scheduleFlush();
    }
  }

  function clearIO() {
    intersectionObserver?.disconnect();
    intersectionObserver = null;
    observedElements = new WeakSet<HTMLElement>();
    intersectingElements = new WeakSet<HTMLElement>();
  }

  function resetIntersectionObserver() {
    clearIO();
    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver(entries => {
        let woke = false;
        for (const entry of entries) {
          if (!(entry.target instanceof HTMLElement)) continue;
          if (entry.isIntersecting) {
            intersectingElements.add(entry.target);
            const id = elementIds.get(entry.target);
            if (id && pendingCandidates.has(id)) {
              visibleIds.add(id);
              woke = true;
            }
          } else {
            intersectingElements.delete(entry.target);
          }
        }
        if (woke) scheduleFlush();
      }, {rootMargin: `${VIEWPORT_MARGIN_PX}px 0px`});
    }
  }

  function startObservers(resetIO = false) {
    ensurePageStyles();
    if (resetIO || !intersectionObserver) resetIntersectionObserver();
    if (!mutationObserver && typeof MutationObserver === 'function' && doc.body) {
      mutationObserver = new MutationObserver(records => {
        let hasRelevant = false;
        let hasRemovals = false;
        for (const record of records) {
          if (isOwnMutationRecord(record)) continue;
          hasRelevant = true;
          if (record.removedNodes.length > 0) hasRemovals = true;
        }
        if (!hasRelevant) return;
        if (hasRemovals) reportMutedCount();
        scheduleScan();
      });
      mutationObserver.observe(doc.body, {childList: true, subtree: true, characterData: true});
    }
  }

  function stopObservers() {
    clearTimeout(scanTimer);
    clearTimeout(flushTimer);
    scanTimer = flushTimer = undefined;
    clearRetry();
    if (idleHandle !== undefined) {
      win.cancelIdleCallback?.(idleHandle);
      idleHandle = undefined;
    }
    mutationObserver?.disconnect();
    mutationObserver = null;
    clearIO();
  }

  function enable(version: number, nextStrings?: Partial<NeuralFilterStrings>) {
    if (nextStrings) Object.assign(labels, nextStrings);
    const versionChanged = !active || version !== rulesVersion;
    active = true;
    rulesVersion = version;
    clearRetry();
    if (versionChanged) {
      scoredSignatures = new WeakMap<HTMLElement, string>();
      restoreAll();
    }
    startObservers(versionChanged);
    scan();
  }

  function disable() {
    if (!active) return;
    active = false;
    stopObservers();
    scoredSignatures = new WeakMap<HTMLElement, string>();
    restoreAll();
    removePageStyles();
  }

  function handleMessage(message: unknown): {ok: boolean; mutedCount?: number} {
    const payload = (message ?? {}) as {type?: string; version?: number; strings?: Partial<NeuralFilterStrings>};
    if (payload.type === 'neural-filter:sync') {
      enable(typeof payload.version === 'number' ? payload.version : rulesVersion + 1, payload.strings);
      return {ok: true, mutedCount: lastReportedCount < 0 ? 0 : lastReportedCount};
    }
    if (payload.type === 'neural-filter:disable') {
      disable();
      return {ok: true, mutedCount: 0};
    }
    return {ok: false};
  }

  return {
    enable,
    disable,
    scan,
    flushBatch,
    message: handleMessage,
    mutedCount: () => [...muted.values()].filter(entry => !entry.revealed && entry.element.isConnected).length,
    site: () => detectFeedSite(win.location?.hostname ?? ''),
    dispose() {
      disable();
    },
  };
}

defineFeature('neural-filter', ({send}) => createNeuralFilterController({send}));
