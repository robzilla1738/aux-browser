
export interface SnapshotOptions {
  /** Only canvases and interactive, scrollable and landmark nodes. */
  interactive?: boolean;
  /** Only the subtree of this ref. */
  ref?: string;
  capture?: boolean;
  /** Only the subtree of the first element this CSS selector matches. */
  selector?: string;
  /** Pre-parsed selector chain (for `:has-text()`, `:visible`, `>>` etc. passed to `snapshot({selector})`). */
  selectorSteps?: FindSelector[];
  /** This frame's number, for its refs' prefix (`f2e15`); 0 is the main frame, whose refs have none. */
  frame?: number;
  /** The lowest number a new ref may take: the page numbers its frames' refs uniquely, so no frame's ref is ever another's. */
  firstRef?: number;
}
export interface SnapshotResult {
  tree: string;
  refs: number;
  /** The frame's `document.title` read alongside the snapshot so the main frame avoids an extra CDP RTT. */
  title?: string;
  /** The number the next new ref would take. */
  next?: number;
  /** Capture mode: the fields inspected, and how many were redacted by each rule. */
  redactions?: {inspected: number; byRule: Record<string, number>};
}
/** One step of a locator, as selectors.ts parses it (the page script holds no import, so the shape is repeated here). */
export type FindStep = {kind: 'ref'; ref: string} | {kind: 'role'; role: string; name?: Matcher; level?: number; includeHidden?: boolean; states: Record<string, boolean | 'mixed'>}
  | {kind: 'text'; matcher: Matcher} | {kind: 'label'; matcher: Matcher} | {kind: 'css'; selector: string};
type Matcher = {kind: 'exact'; value: string} | {kind: 'substring'; value: string} | {kind: 'pattern'; source: string; flags: string};
export type FindSelector = FindStep & {hasText?: Matcher; visibleOnly?: boolean; nth?: number | 'last'; nthFirst?: boolean};
export interface SelectorHint {ref: string; role: string; name: string; inMatchingRow: boolean}
/** What the daemon learns of an element to act on it: where to press, and its state. */
export interface ElementFacts {
  left: number;
  top: number;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  /** Whether what is at the point is the element or inside it (it is not covered). */
  hit: boolean;
  /** True when the element is covered specifically by an injected browser-extension overlay/iframe (e.g. 1Password). */
  coveredByExtension?: boolean;
  hasLinkDestination: boolean;
  tag: string;
  type: string;
  role: string;
}
export interface PageScript {
  snapshot(options?: SnapshotOptions): SnapshotResult;
  /** The element a ref names, while it is still the control the ref was given to (its role and name); found again when the page
   * replaced it with one of the same tag, role, name, type and placeholder at the same place among as many; else none. */
  resolve(ref: string): Element | null;
  find(steps: readonly FindSelector[], acted?: boolean): Element[];
  /** An element made ready for the pointer: scrolled into view, its box, whether it is visible, enabled and not covered. */
  facts(element: Element, options?: {scroll?: boolean}): ElementFacts;
  visible(element: Element): boolean;
  isSecretField(element: Element): boolean;
  adopt(element: Element, frameNumber?: number): string;
  /** The iframe a capture snapshot marked (`[ref=c1]`): a marker, never a ref an action takes. */
  captureFrame(marker: string): Element | null;
  /** The refs the latest snapshot printed, in its order (annotatedScreenshot draws them). */
  latestRefs(): string[];
  /** Existing visible snapshot refs relevant to a text-filtered CSS action that found nothing. */
  selectorHints(steps: readonly FindSelector[]): SelectorHint[];
}

export function auxPageScript(root: {document: Document; getComputedStyle?: (element: Element) => CSSStyleDeclaration}): PageScript {
  const {document} = root, style = (element: Element) => root.getComputedStyle?.(element);
  const SKIPPED = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DETAILS', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem']);
  const CONTENT_ROLES = new Set(['cell', 'gridcell', 'columnheader', 'rowheader', 'listitem', 'article', 'region', 'main', 'navigation', 'dialog', 'alertdialog']);
  const LANDMARK_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'NAV', 'MAIN', 'HEADER', 'FOOTER', 'SECTION', 'ARTICLE', 'ASIDE', 'DIALOG']);
  const NAMED_FROM_CONTENT = new Set(['button', 'link', 'heading', 'cell', 'gridcell', 'columnheader', 'rowheader', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'checkbox', 'radio', 'switch', 'tooltip', 'listitem']);
  const EXTENSION_OVERLAY_TAGS = new Set([
    'COM-1PASSWORD-BUTTON', 'COM-1PASSWORD-FILL-BUTTON', 'COM-1PASSWORD-MENU', 'COM-1PASSWORD-NOTIFICATION', 'COM-1PASSWORD-OP-INLINE-MENU',
    'GRAMMARLY-DESKTOP-INTEGRATION', 'GRAMMARLY-EXTENSION', 'GRAMMARLY-POPUPS',
    'BITWARDEN-NOTIFICATION', 'LP-POPOVER', 'DASHLANE-WEBAPP',
  ]);
  const AUX_OVERLAY_TAGS = new Set([
    'AUX-TEACH-PILL', 'AUX-SMART-PASTE-PILL', 'AUX-NEURAL-PILL',
    'AUX-SELECTION-GUARD', 'AUX-SELECTION-LASSO', 'AUX-SELECTION-HIGHLIGHT',
    'AUX-SINCE-VISIT', 'AUX-AGENT-CURSOR', 'AUX-ZOOM-INDICATOR',
  ]);
  const isAuxOverlayElement = (element: Element): boolean =>
    AUX_OVERLAY_TAGS.has(element.tagName)
    || element.hasAttribute('data-aux-overlay')
    || element.hasAttribute('data-aux-teach')
    || element.hasAttribute('data-aux-smart-paste-pill')
    || element.hasAttribute('data-aux-neural-pill');
  const LISTITEM_CONTAINER = 'nav, ul, ol, table, form, section, article, dialog, [role="menu"], [role="listbox"], [role="dialog"]';
  let popoverSupported = false;
  try {
    document.querySelector(':popover-open');
    popoverSupported = true;
  } catch {
    popoverSupported = false;
  }
  const IMPLICIT_ROLE_CSS: Record<string, string> = {
    dialog: popoverSupported ? 'dialog[open]:not([role]), [popover]:popover-open:not([role])' : 'dialog[open]:not([role])',
    alertdialog: 'dialog[open]:not([role])',
    button: 'button:not([role]), summary:not([role]), input[type="button"]:not([role]), input[type="submit"]:not([role]), input[type="reset"]:not([role]), input[type="image"]:not([role])',
    link: 'a[href]:not([role]), area[href]:not([role])',
    textbox: 'textarea:not([role]), input:not([type]):not([role]), input[type="text"]:not([role]), input[type="email"]:not([role]), input[type="password"]:not([role]), input[type="tel"]:not([role]), input[type="url"]:not([role]), [contenteditable=""]:not([role]), [contenteditable="true"]:not([role]), [contenteditable="plaintext-only"]:not([role])',
    searchbox: 'input[type="search"]:not([role])',
    checkbox: 'input[type="checkbox"]:not([role])',
    radio: 'input[type="radio"]:not([role])',
    slider: 'input[type="range"]:not([role])',
    spinbutton: 'input[type="number"]:not([role])',
    combobox: 'select:not([multiple]):not([size]):not([role]), select[size="1"]:not([multiple]):not([role])',
    listbox: 'select[multiple]:not([role]), select[size]:not([size="1"]):not([role])',
    option: 'option:not([role])',
    heading: 'h1:not([role]), h2:not([role]), h3:not([role]), h4:not([role]), h5:not([role]), h6:not([role])',
    navigation: 'nav:not([role])',
    main: 'main:not([role])',
    banner: 'header:not([role])',
    contentinfo: 'footer:not([role])',
    complementary: 'aside:not([role])',
    region: 'section:not([role])',
    article: 'article:not([role])',
    form: 'form:not([role])',
    list: 'ul:not([role]), ol:not([role]), menu:not([role])',
    listitem: 'li:not([role])',
    table: 'table:not([role])',
    row: 'tr:not([role])',
    cell: 'td:not([role])',
    columnheader: 'th:not([scope="row"]):not([role])',
    rowheader: 'th[scope="row"]:not([role])',
    separator: 'hr:not([role])',
    progressbar: 'progress:not([role])',
  };
  const expandRoleCss = (selector: string): string => selector.replace(
    /(^|[\s>+~,(])(\*|[\w-]+)?\[role\s*=\s*(?:"([a-z0-9-]+)"|'([a-z0-9-]+)'|([a-z0-9-]+))\]/gi,
    (full, prefix: string, tag: string | undefined, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      if (tag && tag !== '*') return full;
      const role = (dq ?? sq ?? bare ?? '').toLowerCase();
      const implicit = IMPLICIT_ROLE_CSS[role];
      if (!implicit) return full;
      return `${prefix}:is([role="${role}"], ${implicit})`;
    },
  );
  const appendAll = <T>(target: T[], items: readonly T[]) => {
    for (let i = 0; i < items.length; i++) target.push(items[i]!);
  };
  const queryAll = (scope: ParentNode, rawSelector: string): Element[] => {
    const expanded = expandRoleCss(rawSelector);
    const run = (root: ParentNode): Element[] => {
      if (expanded !== rawSelector) {
        try { return [...root.querySelectorAll(expanded)]; }
        catch { /* fall back to raw selector */ }
      }
      return [...root.querySelectorAll(rawSelector)];
    };
    const isWebPage = !/^chrome-extension:\/\//i.test(document.location?.href ?? '');
    const extCache = isWebPage ? new WeakMap<Element, boolean>() : undefined;
    const out: Element[] = [], seen = new Set<Element>(), visitedRoots = new Set<ParentNode>(), stack: ParentNode[] = [scope];
    while (stack.length) {
      const current = stack.pop()!;
      if (visitedRoots.has(current)) continue;
      visitedRoots.add(current);
      for (const el of run(current)) {
        if (seen.has(el)) continue;
        if (isWebPage && isExtensionOverlay(el, extCache)) continue;
        seen.add(el);
        out.push(el);
      }
      const all = current.querySelectorAll('*');
      for (let i = all.length - 1; i >= 0; i--) {
        const node = all[i]!;
        if (isWebPage && (isAuxOverlayElement(node) || EXTENSION_OVERLAY_TAGS.has(node.tagName))) continue;
        const shadow = node.shadowRoot;
        if (shadow) stack.push(shadow);
      }
    }
    return out;
  };
  const isContentEditableAttr = (element: Element): boolean => {
    const value = element.getAttribute('contenteditable');
    return value === '' || value?.toLowerCase() === 'true' || value?.toLowerCase() === 'plaintext-only';
  };
  const isExtensionOverlay = (element: Element | null, cache?: WeakMap<Element, boolean>): boolean => {
    const chain: Element[] = [];
    for (let at: Element | null = element; at && at !== document.body && at !== document.documentElement; ) {
      const cached = cache?.get(at);
      if (cached !== undefined) {
        if (cache) for (const node of chain) cache.set(node, cached);
        return cached;
      }
      if (cache) chain.push(at);
      let matched = isAuxOverlayElement(at)
        || EXTENSION_OVERLAY_TAGS.has(at.tagName)
        || (at.tagName === 'IFRAME' && /^chrome-extension:\/\//i.test(at.getAttribute('src') ?? ''));
      if (!matched && at.shadowRoot) {
        matched = Boolean(at.shadowRoot.querySelector('[src^="chrome-extension://"], [href^="chrome-extension://"]'));
      }
      if (!matched && at.childElementCount === 1 && at.firstElementChild?.tagName === 'IFRAME') {
        matched = /^chrome-extension:\/\//i.test(at.firstElementChild.getAttribute('src') ?? '');
      }
      if (!matched) {
        const inlineStyle = at.getAttribute('style');
        if (inlineStyle?.includes('chrome-extension://')) {
          matched = true;
        } else if (!cache || inlineStyle !== null || at.tagName.includes('-')) {
          matched = Boolean(style(at)?.backgroundImage?.includes('chrome-extension://'));
        }
      }
      if (matched) {
        if (cache) for (const node of chain) cache.set(node, true);
        return true;
      }
      at = at.parentElement ?? ((at.getRootNode() as ShadowRoot | undefined)?.host ?? null);
    }
    if (cache) for (const node of chain) cache.set(node, false);
    return false;
  };
  const REDACTED_CAPTURE = '[redacted:capture]';
  // A phone field is not a secret by its type: a one-time code typed into one is caught by its autocomplete or label.
  const SECRET_TYPES = new Set(['password']);
  const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-name']);
  const LABEL_WORDS = /\b(cvv|cvc|csc|otp|pin|ssn|social security|card number|secret)\b|(passcode|password|passwd|passphrase)|\b(?:verification|security|auth|authentication|one time|2fa|mfa|sms|login|confirmation|recovery|backup) (code)\b/;
  // A bare "code" counts only after a word that makes it a sign-in code: "building code 2026" is kept.
  const OTP_WORD = '(?:one[\\s-]?time\\s+pass(?:word|code)|passcode|otp|(?<=\\b(?:verification|security|login|sign[\\s-]?in|confirmation|auth|authentication|access|2fa|mfa|sms|your)\\s+)code)';
  const NOT_OTP = /(?:zip|postal|error|status|area)\s*$/i;
  const SHAPES: {rule: string; pattern: RegExp; keep?: (before: string) => boolean}[] = [
    {rule: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g},
    {rule: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g},
    {rule: 'api-key', pattern: /\b(?:github_pat|sk|pk|rk|ghp|gho)[_-][A-Za-z0-9_-]{16,}/g},
    {rule: 'slack-token', pattern: /\bxox[pborsa]-[A-Za-z0-9-]{10,}/g},
    {rule: 'private-key-block', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g},
    {rule: 'labeled-secret', pattern: /\b(?:cvv|cvc|pin)\s*[:=]\s*\d{3,6}\b|\b(?:secret\s+key|api\s+key|password|passphrase|token)\s*[:=]\s*\S{8,}/gi},
    {rule: 'otp-numeric', pattern: new RegExp(`\\b${OTP_WORD}\\b[\\s:#-]*(?:is\\s+)?(\\d(?:[\\s-]?\\d){3,7})\\b`, 'gi'), keep: before => NOT_OTP.test(before)},
    {rule: 'otp-numeric-reverse', pattern: new RegExp(`\\b(\\d(?:[\\s-]?\\d){3,7})\\b[\\s:-]*(?:is\\s+)?(?:your\\s+)?${OTP_WORD}\\b`, 'gi')},
  ];
  const CARD = /\b\d(?:[ -]?\d){12,18}\b[ -]?/g;
  // A card number carries a network's prefix and length as well as passing Luhn (Computer Use's guard.mjs rule), so an order or
  // tracking number that only passes Luhn stays readable.
  const NETWORKS: [RegExp, number[]][] = [
    [/^4/, [13, 16, 19]], [/^(5[1-5]|2(2[2-9][1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/, [16]], [/^3[47]/, [15]], [/^(6011|65|64[4-9])/, [16, 19]],
    [/^35(2[89]|[3-8]\d)/, [16, 19]], [/^(30[0-5]|36|38|39)/, [14, 16, 19]], [/^62/, [16, 17, 18, 19]],
  ];
  const luhn = (digits: string) => {
    let sum = 0;
    for (let index = 0; index < digits.length; index++) {
      let digit = Number(digits[digits.length - 1 - index]);
      if (index % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
      sum += digit;
    }
    return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0 && NETWORKS.some(([prefix, lengths]) => prefix.test(digits) && lengths.includes(digits.length));
  };
  /** What a ref recorded of its element: what a replacement is matched by, its place (`index`) among matching elements,
   * how many (`of`) there were, and lightweight stable identity hints (id, data-testid, shadow host path, named landmark)
   * so Shadow DOM and >5,000-node SPAs heal cleanly without extra scans during `place()`. */
  type ShadowStep = {tag: string; id: string; testId: string};
  type AncestorHint = {tag: string; id: string; testId: string; ariaLabel: string};
  type Meta = {
    role: string; name: string; tag: string; type: string; label: string; placeholder: string;
    index: number; of: number;
    id: string; testId: string;
    inShadow: boolean; shadowPath: ShadowStep[];
    ancestor: AncestorHint | null;
  };
  const state = (root as unknown as {__auxRefs?: {next: number; byElement: WeakMap<Element, {n: number; role: string; name: string; frame: number}>; meta: Map<string, Meta>; elements: Map<string, WeakRef<Element>>; latest?: string[]}}).__auxRefs
    ??= {next: 1, byElement: new WeakMap(), meta: new Map(), elements: new Map()};
  (root as unknown as {__auxRefs: typeof state}).__auxRefs = state;

  const flat = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
  const quote = (value: string) => JSON.stringify(value);
  const hasLayout = () => {
    const box = document.documentElement?.getBoundingClientRect?.();
    return !!box && (box.width > 0 || box.height > 0);
  };
  const layout = hasLayout();

  function implicitRole(element: Element): string {
    const tag = element.tagName, type = (element.getAttribute('type') ?? 'text').toLowerCase();
    switch (tag) {
      case 'A': case 'AREA': return element.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON': case 'SUMMARY': return 'button';
      case 'INPUT':
        if (type === 'hidden') return 'none';
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        return 'textbox';
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return element.hasAttribute('multiple') || Number(element.getAttribute('size') ?? 1) > 1 ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return 'banner';
      case 'FOOTER': return 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'SECTION': return 'region';
      case 'ARTICLE': return 'article';
      case 'FORM': return 'form';
      case 'UL': case 'OL': case 'MENU': return 'list';
      case 'LI': return 'listitem';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return element.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'IMG': return flat(element.getAttribute('alt')) || element.getAttribute('alt') === null ? 'image' : 'none';
      case 'DIALOG': return 'dialog';
      case 'P': return 'paragraph';
      case 'DETAILS': return 'group';
      case 'IFRAME': return 'iframe';
      case 'CANVAS': return 'canvas';
      case 'HR': return 'separator';
      case 'PROGRESS': return 'progressbar';
      default: return tag !== 'BODY' && tag !== 'HTML' && isContentEditableAttr(element) ? 'textbox' : 'generic';
    }
  }
  const roleOf = (element: Element) => (element.getAttribute('role') ?? '').trim().split(/\s+/)[0] || implicitRole(element);

  const composedChildren = (node: Node): Node[] => {
    if (node.nodeType === 1) {
      const element = node as Element;
      if (element.tagName === 'SLOT' && typeof (element as HTMLSlotElement).assignedNodes === 'function') {
        const assigned = (element as HTMLSlotElement).assignedNodes({flatten: true});
        return assigned.length ? assigned : [...element.childNodes];
      }
      if (element.shadowRoot) return [...element.shadowRoot.childNodes];
    }
    return [...node.childNodes];
  };
  function textContentOf(rootNode: Node, exclude?: Node): string {
    const parts: string[] = [], visited = new Set<Node>(), stack: Node[] = [rootNode];
    while (stack.length) {
      const node = stack.pop()!;
      if (node === exclude || visited.has(node)) continue;
      visited.add(node);
      if (node.nodeType === 3) {
        const text = node.textContent ?? '';
        if (text) parts.push(text);
        continue;
      }
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      if (SKIPPED.has(element.tagName) || element.getAttribute('aria-hidden') === 'true') continue;
      if (element.tagName === 'IMG') {
        const alt = element.getAttribute('alt') ?? '';
        if (alt) parts.push(alt);
        continue;
      }
      const kids = composedChildren(element);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    return parts.join(' ');
  }
  const byId = (element: Element, id: string): Element | null => {
    const scope = element.getRootNode?.() as (Document | ShadowRoot) | undefined;
    return (typeof scope?.getElementById === 'function' ? scope.getElementById(id) : null) ?? document.getElementById(id);
  };
  function nameOf(element: Element, role: string): string {
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map(id => byId(element, id)).filter(Boolean).map(label => flat(textContentOf(label!))).join(' ');
      if (text) return flat(text);
    }
    const label = flat(element.getAttribute('aria-label'));
    if (label) return label;
    if (['INPUT', 'SELECT', 'TEXTAREA', 'METER', 'PROGRESS'].includes(element.tagName)) {
      const scope = (element.getRootNode?.() as ParentNode | undefined) ?? document;
      const escapedId = element.id.replace(/["\\]/g, '\\$&');
      const labels = (element as HTMLInputElement).labels ? [...(element as HTMLInputElement).labels!]
        : element.id ? [...scope.querySelectorAll(`label[for="${escapedId}"]`)] : [];
      const wrapping = element.closest('label');
      if (wrapping && !labels.includes(wrapping as HTMLLabelElement)) labels.push(wrapping as HTMLLabelElement);
      // A wrapping label names the control. Its own options or initial textarea value do not.
      const text = flat(labels.map(found => textContentOf(found, element)).join(' '));
      if (text) return text;
      const type = element.getAttribute('type');
      if (type === 'submit' || type === 'button' || type === 'reset') return flat(element.getAttribute('value')) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
    }
    const alt = flat(element.getAttribute('alt'));
    if (alt) return alt;
    if (NAMED_FROM_CONTENT.has(role) && !(role === 'listitem' && element.querySelector(LISTITEM_CONTAINER))) {
      const text = flat(textContentOf(element));
      if (text) return text;
    }
    return flat(element.getAttribute('title'));
  }

  function hidden(element: Element): boolean {
    if (element.hasAttribute('hidden')) return true;
    if (element.tagName === 'DIALOG' && !element.hasAttribute('open')) return true;
    const computed = style(element);
    if (computed && (computed.display === 'none' || computed.visibility === 'hidden' || computed.visibility === 'collapse')) return true;
    // `display: contents` generates no box of its own while its children remain visible.
    if (computed?.display === 'contents') return false;
    // `<option>` and `<optgroup>` inside a closed `<select>` have empty client rects in Chromium.
    if (element.tagName === 'OPTION' || element.tagName === 'OPTGROUP') {
      const select = element.closest('select');
      return select ? hidden(select) : false;
    }
    if (layout && element.getClientRects().length === 0 && element.tagName !== 'AREA') return true;
    return false;
  }
  const scrollable = (element: Element) => {
    const computed = style(element);
    return !!computed && /(auto|scroll)/.test(`${computed.overflowY} ${computed.overflowX}`) && (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth);
  };
  function interactive(element: Element, role: string): boolean {
    if (INTERACTIVE_TAGS.has(element.tagName) && !(element.tagName === 'A' && !element.hasAttribute('href'))) return true;
    if (element.hasAttribute('onclick') || INTERACTIVE_ROLES.has(role) || isContentEditableAttr(element)) return true;
    const tabindex = element.getAttribute('tabindex');
    if (tabindex !== null && tabindex !== '-1') return true;
    const cursor = style(element)?.cursor;
    return cursor === 'pointer' && (!element.parentElement || style(element.parentElement)?.cursor !== 'pointer');
  }

  /** `keep`: a node a ref would be given to, kept whole by the tidying whether or not it got one (a capture gives none). */
  type Node_ = {role: string; name: string; ref?: string; keep?: boolean; text?: string; attrs: string[]; children: Node_[]; element?: Element};
  /** A capture's iframes by their marker (`c1`, …), for the frames it reads inside them; the latest capture's only. */
  let captureFrames = new Map<string, Element>();
  let inspected = 0, byRule: Record<string, number> = {}, capture = false, frame = 0, printing: string[] | undefined;
  /** The field's semantic label: its name, id, placeholder, aria-label, aria-labelledby texts and wired labels. */
  const labelOf = (element: Element) => {
    const labelled = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent ?? '');
    const wired = Array.from((element as HTMLInputElement).labels ?? []).map(label => label.textContent ?? '');
    return [element.getAttribute('name'), element.id, element.getAttribute('placeholder'), element.getAttribute('aria-label'), ...labelled, ...wired].map(flat).filter(Boolean).join(' ').slice(0, 256);
  };
  /** The field rule that makes its value a secret, if any. */
  const fieldRule = (element: Element) => {
    const type = (element.getAttribute('type') ?? '').toLowerCase();
    if (SECRET_TYPES.has(type)) return `input-type:${type}`;
    const token = (element.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).find(entry => SECRET_AUTOCOMPLETE.has(entry));
    if (token) return `autocomplete:${token}`;
    // Words of a compound label count too: camelCase, snake_case and kebab-case are split.
    const words = labelOf(element).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    const found = LABEL_WORDS.exec(words);
    return found ? `field-label:${found[1] ?? found[2] ?? found[3]}` : undefined;
  };
  /** The value with each secret shape replaced, and the rules that matched; undefined when none did. */
  const valueShapes = (value: string) => {
    const rules: string[] = [];
    let out = value;
    for (const {rule, pattern, keep} of SHAPES) out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      const at = rest.at(-2) as number, whole = rest.at(-1) as string;
      if (keep?.(whole.slice(0, at))) return match;
      if (!rules.includes(rule)) rules.push(rule);
      return REDACTED_CAPTURE;
    });
    out = out.replace(CARD, match => {
      if (!luhn(match.replace(/[ -]/g, ''))) return match;
      if (!rules.includes('payment-card')) rules.push('payment-card');
      return REDACTED_CAPTURE;
    });
    return rules.length ? {value: out, rule: rules.join('+')} : undefined;
  };
  /** A form field's value as capture mode shows it: redacted by the first rule that matches, else as typed. */
  const captured = (element: Element, value: string) => {
    inspected++;
    const field = fieldRule(element), shapes = field ? undefined : valueShapes(value), rule = field ?? shapes?.rule;
    if (rule) byRule[rule] = (byRule[rule] ?? 0) + 1;
    return field ? REDACTED_CAPTURE : shapes?.value ?? value;
  };
  /** The refs given since `place` last ran, by element. */
  const unplaced = new Map<Element, Meta>();
  /** A capture's marker for an iframe (`c1`, …). */
  function markFrame(element: Element): string {
    const marker = `c${captureFrames.size + 1}`;
    captureFrames.set(marker, element);
    return marker;
  }
  const testIdOf = (element: Element) => element.getAttribute('data-testid') || element.getAttribute('data-test-id') || element.getAttribute('data-cy') || '';
  const escapeAttr = (value: string) => value.replace(/["\\]/g, '\\$&');
  function captureHints(element: Element): Pick<Meta, 'id' | 'testId' | 'inShadow' | 'shadowPath' | 'ancestor'> {
    const id = element.id || '';
    const testId = testIdOf(element);
    let inShadow = false;
    const shadowPath: ShadowStep[] = [];
    let ancestor: AncestorHint | null = null;
    let at: Element | null = element;
    for (let depth = 0; at && depth < 64; depth++) {
      const parent: Element | null = at.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement) {
        if (!ancestor) {
          const pId = parent.id || '';
          const pTestId = testIdOf(parent);
          const pLabel = flat(parent.getAttribute('aria-label'));
          if (pId || pTestId || (pLabel && (LANDMARK_TAGS.has(parent.tagName) || parent.hasAttribute('role')))) {
            ancestor = {tag: parent.tagName, id: pId, testId: pTestId, ariaLabel: pLabel};
          }
        }
        at = parent;
        continue;
      }
      const rootNode: Node | undefined = at.getRootNode?.();
      if (rootNode && 'host' in rootNode && (rootNode as ShadowRoot).host) {
        const host: Element = (rootNode as ShadowRoot).host;
        inShadow = true;
        shadowPath.unshift({tag: host.tagName, id: host.id || '', testId: testIdOf(host)});
        at = host;
        continue;
      }
      break;
    }
    return {id, testId, inShadow, shadowPath, ancestor};
  }
  function refFor(element: Element, role: string, name: string): string {
    const known = state.byElement.get(element);
    // A ref keeps its number while the element's role, name and frame stay the same.
    const n = known && known.role === role && known.name === name && known.frame === frame ? known.n : state.next++;
    state.byElement.set(element, {n, role, name, frame});
    const ref = `${frame ? `f${frame}` : ''}e${n}`;
    // Its place among its twins is `place`'s to count, once for every ref of a snapshot: counted here, per ref, it was quadratic.
    const hints = captureHints(element);
    const meta: Meta = {role, name, tag: element.tagName, type: element.getAttribute('type') ?? '', label: element.getAttribute('aria-label') ?? '', placeholder: element.getAttribute('placeholder') ?? '', index: -1, of: 0, ...hints};
    state.meta.set(ref, meta);
    unplaced.set(element, meta);
    state.elements.set(ref, new WeakRef(element));
    printing?.push(ref);
    return ref;
  }
  /** The refs whose element is gone (collected, or out of the document) are forgotten, but for the latest snapshot's: a ref
   * the model holds now may still find its element's replacement (`resolve`). Run before each snapshot. */
  function prune() {
    const latest = new Set(state.latest ?? []);
    for (const [ref, held] of state.elements) {
      if (latest.has(ref) || held.deref()?.isConnected) continue;
      state.elements.delete(ref);
      state.meta.delete(ref);
    }
  }
  /** A tag's elements in document order, the 5,000 first: where a ref's twins are counted and its replacement looked for. An
   * element past them or in a shadow tree has no place, so once replaced it is not found again. */
  const ofTag = (tag: string) => Array.prototype.slice.call(document.getElementsByTagName(tag), 0, 5000) as Element[];
  /** Whether an element is what a ref recorded (the name, the costly one, last). */
  const twin = (element: Element, meta: Meta) => roleOf(element) === meta.role && (element.getAttribute('type') ?? '') === meta.type && (element.getAttribute('placeholder') ?? '') === meta.placeholder
    && nameOf(element, meta.role) === meta.name;
  /** Each new ref's place among its twins and how many they are, as `resolve` will count them: one pass over each tag.
   * Shadow-root refs are counted within their own ShadowRoot without extra document scans. */
  function place() {
    const roles = new Map<string, Set<string>>(), shadowBuckets = new Map<ShadowRoot, Map<string, Set<string>>>();
    const keyOf = (role: string, type: string, placeholder: string, name: string) => JSON.stringify([role, type, placeholder, name]);
    for (const [element, meta] of unplaced) {
      if (meta.inShadow) {
        const sr = element.getRootNode?.();
        if (sr && 'host' in sr) {
          let byTag = shadowBuckets.get(sr as ShadowRoot);
          if (!byTag) shadowBuckets.set(sr as ShadowRoot, byTag = new Map());
          byTag.set(meta.tag, (byTag.get(meta.tag) ?? new Set<string>()).add(meta.role));
        }
        continue;
      }
      roles.set(meta.tag, (roles.get(meta.tag) ?? new Set<string>()).add(meta.role));
    }
    const tally = (elements: Iterable<Element>, wanted: Set<string>) => {
      const counts = new Map<string, number>(), placed: [Meta, string][] = [];
      for (const element of elements) {
        // A ref's own element is as the ref recorded it; another's name is worked out only when its role is one of theirs.
        const own = unplaced.get(element), role = own?.role ?? roleOf(element);
        if (!own && !wanted.has(role)) continue;
        const key = own ? keyOf(own.role, own.type, own.placeholder, own.name) : keyOf(role, element.getAttribute('type') ?? '', element.getAttribute('placeholder') ?? '', nameOf(element, role));
        const count = counts.get(key) ?? 0;
        counts.set(key, count + 1);
        if (!own) continue;
        own.index = count;
        placed.push([own, key]);
      }
      for (const [meta, key] of placed) meta.of = counts.get(key)!;
    };
    for (const [tag, wanted] of roles) tally(ofTag(tag), wanted);
    for (const [sr, byTag] of shadowBuckets) {
      for (const [tag, wanted] of byTag) tally(sr.querySelectorAll(tag.toLowerCase()), wanted);
    }
    unplaced.clear();
  }

  function walk(startNode: Node, interactiveOnly: boolean): Node_[] {
    type EnterFrame = {kind: 'enter'; node: Node; target: Node_[]};
    type LeaveFrame = {kind: 'leave'; node: Node};
    type FinishFrame = {
      kind: 'finish'; node: Node; target: Node_[]; role: string; name: string;
      ref: string | undefined; wantsRef: boolean; attrs: string[]; text: string | undefined; element: Element; kids: Node_[];
    };
    const roots: Node_[] = [], ancestors = new Set<Node>(), ariaOwnsUsed = new Set<Node>();
    const stack: (EnterFrame | LeaveFrame | FinishFrame)[] = [{kind: 'enter', node: startNode, target: roots}];
    const childrenOf = (node: Node): Node[] => {
      const own = composedChildren(node);
      if (node.nodeType === 1) {
        const element = node as Element;
        const owns = element.getAttribute('aria-owns');
        if (owns) {
          for (const id of owns.split(/\s+/).filter(Boolean)) {
            const owned = byId(element, id);
            if (owned && !ancestors.has(owned) && !ariaOwnsUsed.has(owned) && !own.includes(owned) && (element.shadowRoot || !element.contains(owned))) {
              ariaOwnsUsed.add(owned);
              own.push(owned);
            }
          }
        }
      }
      return own;
    };
    const pushKids = (kids: Node[], into: Node_[]) => {
      for (let i = kids.length - 1; i >= 0; i--) stack.push({kind: 'enter', node: kids[i]!, target: into});
    };
    while (stack.length) {
      const current = stack.pop()!;
      if (current.kind === 'leave') {
        ancestors.delete(current.node);
        continue;
      }
      if (current.kind === 'finish') {
        ancestors.delete(current.node);
        let {kids, text} = current;
        const {role, name, ref, wantsRef, attrs, element, target} = current;
        // Tidying: adjacent text leaves are one; a paragraph of only text is that text; a node of one text has it after a colon.
        kids = kids.reduce<Node_[]>((merged, kid) => {
          const last = merged.at(-1);
          if (kid.role === 'text' && last?.role === 'text') last.text = `${last.text} ${kid.text}`;
          else merged.push(kid);
          return merged;
        }, []);
        if (kids.length === 1 && kids[0]!.role === 'text' && !text) {
          if (role === 'paragraph' && !wantsRef && !name) {
            target.push(kids[0]!);
            continue;
          }
          if (kids[0]!.text !== name) text = kids[0]!.text;
          kids = [];
        } else if (kids.every(kid => kid.role === 'text') && kids.map(kid => kid.text).join(' ') === name) kids = [];
        target.push({role, name, ...(ref ? {ref} : {}), ...(wantsRef ? {keep: true} : {}), ...(text !== undefined ? {text} : {}), attrs, children: kids, element});
        continue;
      }
      const {node, target} = current;
      if (node.nodeType === 3) {
        if (interactiveOnly) continue;
        const value = flat(node.textContent);
        if (value) target.push({role: 'text', name: '', text: value, attrs: [], children: []});
        continue;
      }
      if ((node.nodeType !== 1 && node.nodeType !== 11) || ancestors.has(node)) continue;
      if (node.nodeType === 11) {
        ancestors.add(node);
        stack.push({kind: 'leave', node});
        pushKids(childrenOf(node), target);
        continue;
      }
      const element = node as Element;
      if (SKIPPED.has(element.tagName)) continue;
      if ((EXTENSION_OVERLAY_TAGS.has(element.tagName) || isAuxOverlayElement(element)) && !/^chrome-extension:\/\//i.test(document.location?.href ?? '')) continue;
      const role = roleOf(element), type = (element.getAttribute('type') ?? '').toLowerCase();
      if (element.getAttribute('aria-hidden') === 'true' && !element.children.length) continue;
      if (role === 'none' || role === 'presentation') {
        ancestors.add(node);
        stack.push({kind: 'leave', node});
        pushKids(childrenOf(node), target);
        continue;
      }
      const isHidden = hidden(element);
      if (isHidden && !(element.tagName === 'INPUT' && (type === 'radio' || type === 'checkbox'))) continue;
      const name = nameOf(element, role), isInteractive = interactive(element, role), isScrollable = scrollable(element);
      const landmark = LANDMARK_TAGS.has(element.tagName) || (element.hasAttribute('role') && role !== 'generic');
      const wantsRef = role === 'iframe' || role === 'canvas' || isScrollable || isInteractive || INTERACTIVE_ROLES.has(role) || (CONTENT_ROLES.has(role) && !!name);
      const line = interactiveOnly ? role === 'canvas' || isInteractive || isScrollable || landmark : isInteractive || isScrollable || landmark || !!name || (role !== 'generic' && role !== 'image');
      if (!line || (role === 'generic' && !wantsRef)) {
        ancestors.add(node);
        stack.push({kind: 'leave', node});
        pushKids(childrenOf(node), target);
        continue;
      }
      const attrs: string[] = [];
      // Refs in document order: the node's own before its children's. A capture (Context Awareness's) gives none: nothing acts
      // on what it reads, and its refs would only pile up in the page's maps. Its iframes carry a marker instead (`c1`), which
      // names no element to act on and lets the frames inside be found and labelled as a snapshot's are.
      const ref = !wantsRef ? undefined : !capture ? refFor(element, role, name) : role === 'iframe' ? markFrame(element) : undefined;
      const level = role === 'heading' ? Number(element.getAttribute('aria-level') ?? element.tagName.slice(1)) : undefined;
      if (level && Number.isFinite(level)) attrs.push(`[level=${level}]`);
      if (isHidden) attrs.push('[hidden]');
      if (isScrollable) attrs.push('[scrollable]');
      const checked = element.getAttribute('aria-checked') ?? (type === 'checkbox' || type === 'radio' ? String((element as HTMLInputElement).checked) : null);
      if (checked === 'true') attrs.push('[checked]');
      if (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true') attrs.push('[disabled]');
      if (document.activeElement === element) attrs.push('[focused]');
      if (element.getAttribute('aria-selected') === 'true' || (element.tagName === 'OPTION' && (element as HTMLOptionElement).selected)) attrs.push('[selected]');
      if (element.getAttribute('aria-expanded') === 'true') attrs.push('[expanded]');
      const placeholder = element.getAttribute('placeholder');
      if (placeholder) attrs.push(`[placeholder=${quote(placeholder)}]`);
      if (role === 'canvas') attrs.push(`[size=${(element as HTMLCanvasElement).width}x${(element as HTMLCanvasElement).height}]`);
      if (role === 'link' && element.getAttribute('href')) attrs.push(`[url=${quote(element.getAttribute('href')!)}]`);
      let text: string | undefined;
      if (role === 'textbox' || role === 'searchbox') {
        const value = (element as HTMLInputElement).value ?? element.textContent ?? '';
        if (value) {
          // A password is never shown, only that the field holds one, with the mark today's snapshots hold (answer to question 19);
          // capture mode applies 2.7's rules instead.
          text = capture ? captured(element, value) : type === 'password' ? '[redacted]' : value;
        }
      }
      const kids: Node_[] = [];
      ancestors.add(node);
      stack.push({kind: 'finish', node, target, role, name, ref, wantsRef, attrs, text, element, kids});
      if (role !== 'textbox' && role !== 'searchbox') pushKids(childrenOf(node), kids);
    }
    return roots;
  }

  function render(nodes: Node_[], out: string[]) {
    const stack: {node: Node_; depth: number}[] = [];
    for (let i = nodes.length - 1; i >= 0; i--) stack.push({node: nodes[i]!, depth: 0});
    while (stack.length) {
      const {node, depth} = stack.pop()!;
      const indent = '  '.repeat(depth);
      if (node.role === 'text') {
        out.push(`${indent}- text: ${quote(node.text!)}`);
        continue;
      }
      const head = [`${indent}- ${node.role}`, node.name ? quote(node.name) : '', node.ref ? `[ref=${node.ref}]` : '', ...node.attrs].filter(Boolean).join(' ');
      out.push(node.children.length ? `${head}:` : node.text !== undefined ? `${head}: ${quote(node.text)}` : head);
      for (let i = node.children.length - 1; i >= 0; i--) stack.push({node: node.children[i]!, depth: depth + 1});
    }
  }

  const test = (matcher: Matcher, value: string) => {
    const text = flat(value);
    if (matcher.kind === 'exact') return text === matcher.value;
    if (matcher.kind === 'pattern') return new RegExp(matcher.source, matcher.flags).test(text);
    return text.toLowerCase().includes(flat(matcher.value).toLowerCase());
  };

  const script: PageScript = {
    isSecretField: element => fieldRule(element) !== undefined,
    latestRefs() {
      return [...state.latest ?? []];
    },
    captureFrame(marker) {
      return captureFrames.get(marker) ?? null;
    },
    adopt(element, frameNumber) {
      if (frameNumber !== undefined) frame = frameNumber;
      const role = roleOf(element), ref = refFor(element, role, nameOf(element, role));
      place();
      return ref;
    },
    snapshot(options = {}) {
      inspected = 0;
      byRule = {};
      capture = !!options.capture;
      if (capture) captureFrames = new Map();
      frame = options.frame ?? 0;
      if (options.firstRef && state.next < options.firstRef) state.next = options.firstRef;
      if (!capture) prune();
      const before = state.next;
      let start: Node = document.body ?? document.documentElement;
      if (options.selector) {
        const found = options.selectorSteps?.length ? script.find(options.selectorSteps)[0] : queryAll(document, options.selector)[0];
        if (!found) throw new Error(`Selector ${quote(options.selector)} matched no elements on page.`);
        start = found;
      }
      if (options.ref) {
        const found = script.resolve(options.ref);
        if (!found) throw new Error(`Ref ${options.ref} is not on the page any more. Take a fresh snapshot.`);
        start = found;
      }
      const out: string[] = [];
      printing = [];
      try {
        render(start === document.body || start === document.documentElement ? walk(start, !!options.interactive).flatMap(node => node.role === 'generic' && !node.keep ? node.children : [node]) : walk(start, !!options.interactive), out);
        if (!capture) {
          place();
          state.latest = printing;
        }
      } finally {
        printing = undefined;
        unplaced.clear();
      }
      const result: SnapshotResult = {tree: out.join('\n'), refs: state.next - before, title: document.title ?? '', next: state.next};
      if (capture) result.redactions = {inspected, byRule};
      return result;
    },
    find(steps, acted = false) {
      // An element's text as the person sees it: hidden descendants' text is not part of it.
      const visibleText = (rootNode: Node): string => {
        const parts: string[] = [], visited = new Set<Node>(), stack: Node[] = [rootNode];
        while (stack.length) {
          const node = stack.pop()!;
          if (visited.has(node)) continue;
          visited.add(node);
          if (node.nodeType === 3) {
            const value = node.textContent ?? '';
            if (value) parts.push(value);
            continue;
          }
          if (node.nodeType !== 1) continue;
          const element = node as Element;
          if (SKIPPED.has(element.tagName) || hidden(element)) continue;
          const kids = composedChildren(element);
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
        }
        return parts.join(' ');
      };
      const flatText = (element: Element) => flat(visibleText(element));
      const hasTextValue = (element: Element) => {
        const visible = flatText(element);
        if (visible) return visible;
        if (element.tagName === 'INPUT') {
          const type = (element.getAttribute('type') ?? '').toLowerCase();
          if (type === 'button' || type === 'submit' || type === 'reset') return flat(element.getAttribute('value'));
        }
        return flat(element.getAttribute('aria-label'));
      };
      const below = (scope: ParentNode): Element[] => {
        const isWebPage = !/^chrome-extension:\/\//i.test(document.location?.href ?? '');
        const all: Element[] = [], seen = new Set<Node>(), stack: Element[] = [];
        const pushElementChildren = (parent: ParentNode) => {
          const nodes = parent.childNodes;
          for (let i = nodes.length - 1; i >= 0; i--) {
            const child = nodes[i]!;
            if (child.nodeType === 1) stack.push(child as Element);
          }
        };
        pushElementChildren(scope);
        while (stack.length) {
          const element = stack.pop()!;
          if (seen.has(element)) continue;
          if (isWebPage && (isAuxOverlayElement(element) || EXTENSION_OVERLAY_TAGS.has(element.tagName))) continue;
          seen.add(element);
          all.push(element);
          if (element.shadowRoot) pushElementChildren(element.shadowRoot);
          pushElementChildren(element);
        }
        return all;
      };
      let scopes: ParentNode[] = [document];
      for (const step of steps) {
        let found: Element[] = [];
        for (const scope of scopes) {
          if (step.kind === 'ref') {
            const own = acted ? state.elements.get(step.ref)?.deref() : undefined, element = own?.isConnected ? own : script.resolve(step.ref);
            if (!element) throw new Error(`Ref "${step.ref}" no longer identifies an element on this page. Refresh the snapshot before trying again.`);
            found.push(element);
          } else if (step.kind === 'css') appendAll(found, queryAll(scope, step.selector));
          else if (step.kind === 'role') {
            appendAll(found, below(scope).filter(element => {
              const role = roleOf(element);
              if (role !== step.role || (!step.includeHidden && hidden(element))) return false;
              if (step.level !== undefined && Number(element.getAttribute('aria-level') ?? element.tagName.slice(1)) !== step.level) return false;
              if (step.name && !test(step.name, nameOf(element, role))) return false;
              const type = (element.getAttribute('type') ?? '').toLowerCase();
              const state: Record<string, boolean | 'mixed'> = {
                checked: element.getAttribute('aria-checked') === 'mixed' ? 'mixed' : element.getAttribute('aria-checked') === 'true' || ((type === 'checkbox' || type === 'radio') && (element as HTMLInputElement).checked),
                disabled: element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true',
                expanded: element.getAttribute('aria-expanded') === 'true', pressed: element.getAttribute('aria-pressed') === 'true',
                selected: element.getAttribute('aria-selected') === 'true' || (element.tagName === 'OPTION' && (element as HTMLOptionElement).selected)};
              return Object.entries(step.states).every(([key, wanted]) => state[key] === wanted);
            }));
          } else if (step.kind === 'text') {
            // The innermost elements whose text matches: an element whose child element matches too is not one.
            const matching = below(scope).filter(element => !SKIPPED.has(element.tagName) && !hidden(element) && test(step.matcher, flatText(element)));
            appendAll(found, matching.filter(element => !matching.some(other => other !== element && element.contains(other))));
          } else {
            appendAll(found, below(scope).filter(element => ['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName) || element.getAttribute('contenteditable') === 'true')
              .filter(element => test(step.matcher, nameOf(element, roleOf(element)))));
          }
        }
        found = [...new Set(found)];
        const sliceNth = () => {
          if (step.nth !== undefined) found = found.length ? [step.nth === 'last' ? found.at(-1)! : found[step.nth]].filter((element): element is Element => !!element) : [];
        };
        if (step.visibleOnly) found = found.filter(element => !hidden(element));
        if (step.nthFirst) {
          sliceNth();
          if (step.hasText) found = found.filter(element => test(step.hasText!, hasTextValue(element)));
        } else {
          if (step.hasText) found = found.filter(element => test(step.hasText!, hasTextValue(element)));
          sliceNth();
        }
        scopes = found;
      }
      return scopes as Element[];
    },
    selectorHints(steps) {
      const matcher = steps.at(-1)?.hasText;
      if (!matcher || !state.latest?.length || (matcher.kind !== 'pattern' && !flat(matcher.value))) return [];
      const scopes: readonly ParentNode[] = steps.length > 1 ? script.find(steps.slice(0, -1)) : [document];
      const inScope = (element: Element) => scopes.some(scope => scope !== element && scope.contains(element));
      const reported = [...new Set(state.latest)].flatMap(ref => {
        const meta = state.meta.get(ref), element = state.elements.get(ref)?.deref();
        return meta && element?.isConnected && inScope(element) ? [{ref, meta, element}] : [];
      });
      // Use only the displayed labels of snapshot refs, including those of the cells a link's row contains.
      const live = ({ref, element}: {ref: string; element: Element}) => !element.closest('[aria-hidden="true"]')
        && script.visible(element) && script.resolve(ref) === element;
      const rows = new Set<Element>();
      for (const entry of reported) {
        if (!['row', 'cell', 'gridcell', 'rowheader', 'columnheader'].includes(entry.meta.role) || !test(matcher, entry.meta.name) || !live(entry)) continue;
        const row = entry.element.closest('tr,[role~="row"]');
        if (row && roleOf(row) === 'row' && scopes.some(scope => scope.contains(row))) rows.add(row);
      }
      const hints: SelectorHint[] = [];
      for (const entry of reported) {
        const {ref, meta, element} = entry;
        if (!INTERACTIVE_ROLES.has(meta.role) && meta.role !== 'row') continue;
        const matches = test(matcher, meta.name);
        const row = !matches && (meta.role === 'link' || meta.role === 'row') ? element.closest('tr,[role~="row"]') : null;
        const inMatchingRow = !!row && rows.has(row);
        if ((matches || inMatchingRow) && live(entry)) hints.push({ref, role: meta.role, name: meta.name, inMatchingRow});
        if (hints.length === 4) break;
      }
      return hints;
    },
    visible(element) {
      if (hidden(element)) return false;
      if (!layout) return true;
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    },
    facts(element, {scroll = false}: {scroll?: boolean} = {}) {
      if (scroll) (element as HTMLElement).scrollIntoView?.({block: 'center', inline: 'center'});
      let box = element.getBoundingClientRect();
      let x = box.left + box.width / 2, y = box.top + box.height / 2;
      const visible = !hidden(element) && (!layout || (box.width > 0 && box.height > 0));
      let hit = !layout;
      let coveredByExtension = false;
      if (layout && visible) {
        // A nested semantic control owns its own clicks; a non-semantic inner span/div/svg with `cursor: pointer`
        // inside a button or link belongs to its enclosing control rather than covering it.
        const isOwnControl = (node: Element, role: string): boolean => {
          if (INTERACTIVE_TAGS.has(node.tagName) && !(node.tagName === 'A' && !node.hasAttribute('href'))) return true;
          if (INTERACTIVE_ROLES.has(role) || node.hasAttribute('onclick') || isContentEditableAttr(node)) return true;
          const tabindex = node.getAttribute('tabindex');
          return tabindex !== null && tabindex !== '-1';
        };
        const isLabelForTarget = (node: Element): boolean => {
          if (node.tagName !== 'LABEL') return false;
          const label = node as HTMLLabelElement;
          if (label.control === element) return true;
          const forId = label.getAttribute('for');
          return Boolean(forId && element.id && forId === element.id);
        };
        const belongsTo = (node: Element | null) => {
          let at = node;
          // A link, checkbox or other control inside a card owns its own clicks.
          // Walk the composed tree so an icon inside a shadow button still belongs to the button.
          while (at && at !== element) {
            if (isLabelForTarget(at)) return true;
            const role = roleOf(at);
            if (isOwnControl(at, role)) return false;
            at = at.assignedSlot ?? at.parentElement ?? ((at.getRootNode() as ShadowRoot | undefined)?.host ?? null);
          }
          return at === element;
        };
        const pierce = (node: Element | null, px: number, py: number) => {
          let at = node;
          const seen = new Set<Element>();
          while (at?.shadowRoot?.elementFromPoint && !seen.has(at)) {
            seen.add(at);
            const inner = at.shadowRoot.elementFromPoint(px, py);
            if (!inner || inner === at) break;
            at = inner;
          }
          return at;
        };
        const deepAt = (px: number, py: number) => pierce(document.elementFromPoint(px, py), px, py);
        const reaches = (px: number, py: number) => belongsTo(deepAt(px, py));
        const extCovers = (px: number, py: number) => {
          if (typeof document.elementsFromPoint === 'function') {
            let sawExt = false;
            for (const candidate of document.elementsFromPoint(px, py)) {
              if (isExtensionOverlay(candidate)) { sawExt = true; continue; }
              return sawExt && belongsTo(pierce(candidate, px, py));
            }
            return false;
          }
          return isExtensionOverlay(deepAt(px, py));
        };
        const samplePoint = () => {
          let fallbackPoint: [number, number] | undefined;
          if (reaches(x, y)) return {hit: true, fallbackPoint};
          const view = document.defaultView;
          // Multiline links, partly visible cards, and inputs with an extension icon on one edge can have uncovered points.
          for (const rect of element.getClientRects()) {
            const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
            const w = Math.min(view?.innerWidth ?? rect.right, rect.right) - left;
            const h = Math.min(view?.innerHeight ?? rect.bottom, rect.bottom) - top;
            if (w <= 0 || h <= 0) continue;
            fallbackPoint ??= [left + w / 2, top + h / 2];
            for (const dy of [0.5, 0.25, 0.75, 0.1, 0.9]) for (const dx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
              const px = left + dx * w, py = top + dy * h;
              if (!reaches(px, py)) continue;
              x = px;
              y = py;
              return {hit: true, fallbackPoint};
            }
          }
          return {hit: false, fallbackPoint};
        };
        const nudgePastStickyBar = (): boolean => {
          const view = document.defaultView;
          const viewW = view?.innerWidth ?? document.documentElement?.getBoundingClientRect?.().width ?? 0;
          const viewH = view?.innerHeight ?? document.documentElement?.getBoundingClientRect?.().height ?? 0;
          if (viewH <= 0) return false;
          let bar: Element | null = deepAt(x, y);
          while (bar && bar !== document.body && bar !== document.documentElement) {
            const pos = style(bar)?.position;
            if (pos === 'fixed' || pos === 'sticky') break;
            bar = bar.parentElement ?? ((bar.getRootNode() as ShadowRoot | undefined)?.host ?? null);
          }
          if (!bar || bar === document.body || bar === document.documentElement) return false;
          const barRole = roleOf(bar);
          if (barRole === 'dialog' || barRole === 'alertdialog') return false;
          const barRect = bar.getBoundingClientRect();
          if (barRect.height <= 0 || (viewW > 0 && barRect.width > viewW * 0.6 && barRect.height > viewH * 0.6)) return false;
          let deltaY = 0;
          if (barRect.top <= 4 && barRect.bottom > box.top && barRect.bottom < viewH * 0.5) {
            deltaY = -(barRect.bottom - box.top + 12);
          } else if (barRect.bottom >= viewH - 4 && barRect.top < box.bottom && barRect.top > viewH * 0.5) {
            deltaY = box.bottom - barRect.top + 12;
          }
          if (!deltaY) return false;
          let scroller: Element | null = element.parentElement;
          while (scroller && scroller !== document.body && scroller !== document.documentElement) {
            if (scrollable(scroller) && scroller.scrollHeight > scroller.clientHeight) break;
            scroller = scroller.parentElement;
          }
          if (scroller && scroller !== document.body && scroller !== document.documentElement) {
            scroller.scrollTop += deltaY;
          } else if (typeof view?.scrollBy === 'function') {
            view.scrollBy(0, deltaY);
          } else {
            return false;
          }
          return true;
        };
        let probe = samplePoint();
        hit = probe.hit;
        if (!hit && scroll && !extCovers(x, y) && nudgePastStickyBar()) {
          box = element.getBoundingClientRect();
          x = box.left + box.width / 2;
          y = box.top + box.height / 2;
          probe = samplePoint();
          hit = probe.hit;
        }
        if (!hit) coveredByExtension = extCovers(x, y) || (!!probe.fallbackPoint && extCovers(probe.fallbackPoint[0], probe.fallbackPoint[1]));
      }
      const disabled = element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true' || !!element.closest('fieldset[disabled]');
      const editable = !disabled && (['INPUT', 'TEXTAREA'].includes(element.tagName) ? !element.hasAttribute('readonly') : (element as HTMLElement).isContentEditable === true || isContentEditableAttr(element));
      const tag = element.localName.toLowerCase();
      const hasLinkDestination = (tag === 'a' || tag === 'area') && (element.hasAttribute('href')
        || element.hasAttributeNS('http://www.w3.org/1999/xlink', 'href'));
      return {x, y, left: box.left, top: box.top, width: box.width, height: box.height, visible, enabled: !disabled, editable, hit,
        ...coveredByExtension ? {coveredByExtension: true} : {},
        hasLinkDestination, tag: element.tagName.toLowerCase(), type: (element.getAttribute('type') ?? '').toLowerCase(), role: roleOf(element)};
    },
    resolve(ref) {
      const meta = state.meta.get(ref), held = state.elements.get(ref)?.deref();
      if (!meta) return null;
      // The element itself, while it is the control the ref was given to: a list's recycled row is the same node and another
      // control, and its ref is stale, never another element's.
      if (held?.isConnected) return roleOf(held) === meta.role && nameOf(held, meta.role) === meta.name ? held : null;
      const matchesIn = (scope: ParentNode, selector: string): Element[] => {
        try { return [...scope.querySelectorAll(selector)].filter(el => el.tagName === meta.tag && twin(el, meta)); }
        catch { return []; }
      };
      const healByUniqueId = (scope: ParentNode): Element | null => {
        if (meta.id) {
          const idMatches = matchesIn(scope, `[id="${escapeAttr(meta.id)}"]`);
          if (idMatches.length === 1) return idMatches[0]!;
        }
        if (meta.testId) {
          const escaped = escapeAttr(meta.testId);
          const testMatches = matchesIn(scope, `[data-testid="${escaped}"], [data-test-id="${escaped}"], [data-cy="${escaped}"]`);
          if (testMatches.length === 1) return testMatches[0]!;
        }
        return null;
      };
      const healByAncestor = (scope: ParentNode): Element | null => {
        const hint = meta.ancestor;
        if (!hint) return null;
        let containers: Element[] = [];
        try {
          if (hint.id) containers = [...scope.querySelectorAll(`[id="${escapeAttr(hint.id)}"]`)];
          else if (hint.testId) {
            const escaped = escapeAttr(hint.testId);
            containers = [...scope.querySelectorAll(`[data-testid="${escaped}"], [data-test-id="${escaped}"], [data-cy="${escaped}"]`)];
          } else if (hint.ariaLabel) {
            containers = [...scope.querySelectorAll(`${hint.tag.toLowerCase()}[aria-label="${escapeAttr(hint.ariaLabel)}"]`)];
          }
        } catch {
          containers = [];
        }
        if (containers.length !== 1) return null;
        const found = [...containers[0]!.getElementsByTagName(meta.tag)].filter(element => twin(element, meta));
        return found.length === 1 ? found[0]! : null;
      };
      // Shadow DOM ref healing: walk the recorded shadow-host path to the shadow root, then match by id/testId/index/ancestor.
      if (meta.inShadow && meta.shadowPath.length) {
        let roots: ParentNode[] = [document];
        for (const step of meta.shadowPath) {
          const nextRoots: ShadowRoot[] = [];
          const selector = step.id ? `${step.tag.toLowerCase()}[id="${escapeAttr(step.id)}"]`
            : step.testId ? `${step.tag.toLowerCase()}[data-testid="${escapeAttr(step.testId)}"], ${step.tag.toLowerCase()}[data-test-id="${escapeAttr(step.testId)}"], ${step.tag.toLowerCase()}[data-cy="${escapeAttr(step.testId)}"]`
              : step.tag.toLowerCase();
          for (const scope of roots) {
            try {
              for (const host of scope.querySelectorAll(selector)) {
                if (host.shadowRoot) nextRoots.push(host.shadowRoot);
              }
            } catch {}
          }
          roots = nextRoots;
          if (!roots.length) break;
        }
        if (roots.length === 1) {
          const sr = roots[0]!;
          const byId = healByUniqueId(sr);
          if (byId) return byId;
          const shadowTwins = [...sr.querySelectorAll(meta.tag.toLowerCase())].filter(element => twin(element, meta));
          if (meta.of > 0 && shadowTwins.length === meta.of) return shadowTwins[meta.index] ?? null;
          if (shadowTwins.length === 1 && meta.of <= 1) return shadowTwins[0]!;
          return healByAncestor(sr);
        }
        // Multiple shadow hosts share the path: only heal if id or data-testid uniquely identifies one candidate across them.
        const unique: Element[] = [];
        for (const sr of roots) {
          const found = healByUniqueId(sr);
          if (found) unique.push(found);
        }
        return unique.length === 1 ? unique[0]! : null;
      }
      // Light DOM fast path: twin at the same place among as many as there were (within the first 5,000 of its tag).
      if (meta.of > 0) {
        const twins = ofTag(meta.tag).filter(element => twin(element, meta));
        if (twins.length === meta.of) return twins[meta.index] ?? null;
      }
      // Fail-closed healing for >5,000-node DOMs or when sibling counts shifted around an element with a unique id/testId/landmark.
      const byId = healByUniqueId(document);
      if (byId) return byId;
      const byAncestor = healByAncestor(document);
      if (byAncestor) return byAncestor;
      if (meta.of === 0) {
        // Beyond the 5,000-node ofTag cap: scan full live HTMLCollection only when a single unique twin exists.
        const all = document.getElementsByTagName(meta.tag);
        let match: Element | null = null;
        for (let i = 0; i < all.length; i++) {
          const el = all[i]!;
          if (!twin(el, meta)) continue;
          if (match) return null;
          match = el;
        }
        return match;
      }
      return null;
    },
  };
  return script;
}

declare const AUX_PAGE_SCRIPT: string | undefined;
/** The script as it is injected into a frame: an expression whose value is the frame's PageScript. The build makes it from
 * this file alone (build.mjs), so it holds nothing from the daemon's bundle. */
export const PAGE_SCRIPT_SOURCE: string = typeof AUX_PAGE_SCRIPT === 'string' ? AUX_PAGE_SCRIPT : `(${auxPageScript.toString()})({document, getComputedStyle: element => getComputedStyle(element)})`;
