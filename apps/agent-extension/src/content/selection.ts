import {caretBox} from './field-mirror.ts';
import {createDocs, type DocsSelection} from './docs.ts';
import {linkSize, regionCode, regionMarkup, SNIPPET_LIMIT, type ReactInfo} from './region-code.ts';
import {createFrameHost, framePage, randomId, type FrameHost, type FrameMessage} from './frame-host.ts';
import {boundsOf, curvePath, describeRegion, regionAnchor, handlePosition, isEnclosed, isLoop, isNewPoint, isWithin, LOOP, placementOf, popupPosition, samplePath, samplePoints, smoothPath, type Box, type ElementRecord, type Placement, type Point} from './geometry.ts';
import {defineFeature, type FeatureContext} from './registry.ts';
import {enabledKinds, type LassoSettings} from './taps.ts';

type Field = HTMLInputElement | HTMLTextAreaElement;
type Found = {
  text: string;
  selectionKind: 'text' | 'region';
  sourceKind: 'document' | 'input' | 'textarea' | 'contenteditable' | 'region';
  canApply: boolean;
  anchor: Box;
  placement: Placement;
  /** What to put a replacement into. */
  target?: {field: Field; start: number; end: number} | {range: Range; original: string} | {docs: DocsSelection};
  kind?: 'google-docs';
  /** `hasCode`: it circled elements, so it has code (region-code.ts), built only when the popup asks for it. */
  region?: {elements: ElementRecord[]; elementSummary: string; previewImage?: string; hasCode: boolean};
  /** A region's elements, so its handle can follow them as the page scrolls. */
  nodes?: Element[];
  /** A region's circled elements, outermost first in page order: its code, and their selectors find its components. */
  roots?: Element[];
};

const SETTLE_MS = 80;
const DOCS_POLL_MS = 300;
const HANDLE_SIZE = 40;
const POPUP_SIZE = {width: 336, height: 120};
const GUARD_LAYER = 2147483645;
const OWN_TAGS = /^AUX-/;
const SVG = 'http://www.w3.org/2000/svg';
/** The loop's motion, in ms: the closing edge drawing in (by its length, within these), and the fade into the highlight. */
const CLOSE_MS = {min: 90, max: 220, perPixel: 0.8};
const SETTLE_INTO_MS = {delay: 110, duration: 280};
const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
/** The loop as drawn: a soft glow under a 2 px line, and a fill that fades in once the stroke shows and deepens on release. */
const LOOP_CSS = `
svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none;shape-rendering:geometricPrecision}
path{fill:none;stroke-linecap:round;stroke-linejoin:round}
.fill{fill:rgb(14 165 233/.12);opacity:0;transition:opacity .18s ease-out}
.halo{stroke:rgb(14 165 233/.26);stroke-width:calc(8px * var(--aux-scale,1));animation:aux-lasso-glow 1.2s ease-in-out infinite alternate}
.line{stroke:rgb(14 165 233);stroke-width:calc(2px * var(--aux-scale,1))}
svg[data-state=drawing] .fill{opacity:.6}
svg[data-state=closed] .fill{opacity:1}
@keyframes aux-lasso-glow{from{opacity:.5}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.halo{animation:none}.fill{transition:none}}`;
let loopSheet: CSSStyleSheet | undefined;

const boxOf = (rect: DOMRect): Box => ({left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom});
const placed = (box: Box) => ({left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px`});
const isCalm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const inPageOrder = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
/** The elements none of the others contain. */
const outermost = (elements: Element[]) => elements.filter(element => !elements.some(other => other !== element && other.contains(element)));
const viewport = () => ({width: innerWidth, height: innerHeight});
const isField = (element: Element | null): element is Field => element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && /^(?:text|search|url|tel|email|)$/.test(element.type));

// ---- Reading the selection (5a)

function editable(range: Range) {
  const node = range.commonAncestorContainer;
  const holder = node instanceof Element ? node : node.parentElement;
  return holder instanceof HTMLElement && holder.isContentEditable;
}

function sameRange(a: Range, b: Range) {
  return a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
}

function sameDocsSelection(a: DocsSelection, b: DocsSelection) {
  return a.text === b.text && a.positions?.startIndex === b.positions?.startIndex && a.positions?.endIndex === b.positions?.endIndex;
}

function sameSelection(previous: Found | undefined, next: Found): boolean {
  if (!previous || previous.sourceKind !== next.sourceKind || previous.text !== next.text || previous.kind !== next.kind) return false;
  const a = previous.target, b = next.target;
  if (!a || !b) return previous === next;
  if ('field' in a) return 'field' in b && a.field === b.field && a.start === b.start && a.end === b.end;
  if ('range' in a) return 'range' in b && sameRange(a.range, b.range);
  return 'docs' in b && sameDocsSelection(a.docs, b.docs);
}

function readSelection(drag: {press: Point; release: Point} | undefined, held?: Found): Found | undefined {
  const saved = held?.target;
  const active = saved && 'field' in saved ? saved.field : document.activeElement;
  if (saved && 'field' in saved && !isField(active)) return undefined;
  if (isField(active)) {
    if (!active.isConnected) return undefined;
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    const text = active.value.slice(start, end);
    if (!text.trim()) return undefined;
    const isBackwards = active.selectionDirection === 'backward';
    const placement = held?.placement ?? placementOf(drag, isBackwards);
    // The selected characters' place, measured on a copy of the field; the field's own box when that cannot be done.
    const anchor = caretBox(active, placement === 'top-left' ? start : end, window) ?? boxOf(active.getBoundingClientRect());
    return {text, selectionKind: 'text', sourceKind: active instanceof HTMLTextAreaElement ? 'textarea' : 'input', canApply: !active.readOnly && !active.disabled, anchor, placement, target: {field: active, start, end}};
  }
  const selection = getSelection();
  const retained = saved && 'range' in saved ? saved : undefined;
  const range = retained?.range ?? (selection?.rangeCount ? selection.getRangeAt(0) : undefined);
  if (!range || range.collapsed || !range.commonAncestorContainer.isConnected || !selection) return undefined;
  const original = range.toString();
  if (retained && retained.original !== original) return undefined;
  const text = held?.text ?? selection.toString();
  if (!text.trim()) return undefined;
  const isBackwards = selection.anchorNode !== null && selection.focusNode !== null && (selection.anchorNode === selection.focusNode ? selection.focusOffset < selection.anchorOffset : (selection.anchorNode.compareDocumentPosition(selection.focusNode) & Node.DOCUMENT_POSITION_PRECEDING) !== 0);
  const placement = held?.placement ?? placementOf(drag, isBackwards);
  const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
  const anchor = (placement === 'top-left' ? rects[0] : rects.at(-1)) ?? range.getBoundingClientRect();
  const isEditable = editable(range);
  return {text, selectionKind: 'text', sourceKind: isEditable ? 'contenteditable' : 'document', canApply: isEditable, anchor: boxOf(anchor), placement, target: retained ?? {range: range.cloneRange(), original}};
}

// ---- What a loop encloses (5b)

function selectorOf(element: Element): string {
  if (element.id) return `#${CSS.escape(element.id)}`;
  const parts: string[] = [];
  for (let node: Element | null = element; node && node !== document.documentElement && parts.length < 3; node = node.parentElement) {
    const classes = [...node.classList].slice(0, 2).map(name => `.${CSS.escape(name)}`).join('');
    const position = node.parentElement ? [...node.parentElement.children].filter(sibling => sibling.tagName === node!.tagName).indexOf(node) + 1 : 1;
    parts.unshift(`${node.tagName.toLowerCase()}${classes}:nth-of-type(${position})`);
  }
  return parts.join(' > ');
}

function recordOf(element: Element): ElementRecord {
  const image = element instanceof HTMLImageElement ? element : element.querySelector('img');
  const rect = (image ?? element).getBoundingClientRect();
  const text = (element instanceof HTMLElement ? element.innerText : (element.textContent ?? '')).replace(/\s+/g, ' ').trim().slice(0, 2000);
  const role = element.getAttribute('role');
  const href = element.closest('a[href]')?.getAttribute('href');
  return {
    selector: selectorOf(element),
    tagName: element.tagName.toLowerCase(),
    ...(role ? {role} : {}),
    ...(text ? {text} : {}),
    ...(image?.alt ? {alt: image.alt} : {}),
    ...(image?.currentSrc || image?.src ? {src: image.currentSrc || image.src, area: rect.width * rect.height} : {}),
    ...(href ? {href} : {}),
  };
}

/** What a loop encloses; `points` is the loop as drawn, closed. */
function regionOf(points: Point[], release: Point): Found | undefined {
  const path = samplePath(points);
  if (!path) return undefined;
  const elements = new Set<Element>();
  for (const {x, y} of samplePoints(path)) {
    for (const element of document.elementsFromPoint(x, y)) {
      if (element === document.documentElement || element === document.body || OWN_TAGS.test(element.tagName)) continue;
      const style = getComputedStyle(element);
      if (!element.isConnected || style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') continue;
      if (isEnclosed(boxOf(element.getBoundingClientRect()), path)) elements.add(element);
    }
  }
  // An element whose descendant is also enclosed adds nothing the descendant does not say.
  const enclosed = [...elements];
  const leaves = enclosed.filter(element => !enclosed.some(other => other !== element && element.contains(other)));
  const described = describeRegion(leaves.map(recordOf));
  if (!described) return undefined;
  const {text, ...region} = described;
  // What was circled is the outermost of the elements mostly inside the loop (a card, not the text pieces in it, nor the
  // row it sits in); a loop drawn inside one element circles its innermost pieces.
  const loopBox = boundsOf(path);
  const within = enclosed.filter(element => isWithin(boxOf(element.getBoundingClientRect()), loopBox));
  const roots = outermost(within.length ? within : leaves).sort(inPageOrder);
  // A region is placed bottom-right, at the point where the loop was released; after a scroll it follows its elements (regionAnchor).
  return {text, selectionKind: 'region', sourceKind: 'region', canApply: false, anchor: {left: release.x, top: release.y, right: release.x, bottom: release.y}, placement: 'bottom-right', region: {...region, hasCode: roots.length > 0}, nodes: leaves, roots};
}

// ---- The feature

defineFeature('selection', ({chrome, send}: FeatureContext) => {
  const page = framePage(chrome.runtime);
  let kinds = enabledKinds(undefined);
  let accountId: number | undefined;
  let found: Found | undefined;
  let requestKey: string | undefined;
  let reported: string | null = null;
  let handle: FrameHost | undefined;
  let handleSize = HANDLE_SIZE;
  let isHandleSynced = false;
  let popup: FrameHost | undefined;
  let popupSize = POPUP_SIZE;
  let focusPolicy = 'preserve-selection';
  let press: Point | undefined;
  let isPointerSelecting = false;
  let pending: {timer?: ReturnType<typeof setTimeout>; frame?: number} = {};
  let docsPoll: ReturnType<typeof setTimeout> | undefined;
  const measurer = new OffscreenCanvas(1, 1).getContext('2d')!;
  const docs = createDocs({
    document,
    timer(fire, ms) {
      const id = setTimeout(fire, ms);
      return () => clearTimeout(id);
    },
    url: () => location.href,
    measure(text, font) {
      measurer.font = font;
      return measurer.measureText(text).width;
    },
    isMac: navigator.platform.startsWith('Mac'),
  });
  let drag: {press: Point; release: Point} | undefined;
  let armedUntil = 0;
  /** The armed guard and, once a primary press starts it, the stroke being drawn. */
  type Loop = {guard: HTMLElement; drawing: SVGSVGElement; paths: SVGPathElement[]; points: Point[]; pointerId?: number; isDrawn: boolean; frame?: number; stopWheel(): void};
  let loop: Loop | undefined;
  /** Finished loops' guards, kept while their drawing fades into the highlight. */
  const leaving = new Set<HTMLElement>();
  let highlight: HTMLElement | undefined;
  let hasScrolled = false;
  const stops: (() => void)[] = [];
  const observer = new MutationObserver(() => (handle || popup) && schedule());

  const isOwn = (target: EventTarget | null) => target instanceof Element && OWN_TAGS.test(target.tagName);

  function cancelPending() {
    clearTimeout(pending.timer);
    if (pending.frame !== undefined) cancelAnimationFrame(pending.frame);
    pending = {};
  }
  /** One look at the selection on the next animation frame, after `delay`. */
  function schedule(delay = 0) {
    cancelPending();
    const onFrame = () => (pending.frame = requestAnimationFrame(look));
    if (delay) pending.timer = setTimeout(onFrame, delay);
    else onFrame();
  }

  function hide() {
    handle?.remove();
    popup?.remove();
    highlight?.remove();
    handle = popup = highlight = undefined;
    focusPolicy = 'preserve-selection';
    isHandleSynced = false;
    observer.disconnect();
  }

  function place(isEased: boolean) {
    if (!found) return;
    const at = handlePosition(found.anchor, found.placement, handleSize, viewport());
    handle?.moveTo(at.x, at.y, isEased);
    const from = found.placement === 'bottom-right' ? {...found.anchor, left: found.anchor.right} : found.anchor;
    const below = popupPosition(from, popupSize, viewport());
    popup?.moveTo(below.x, below.y, isEased);
  }

  const syncPopup = () => popup?.post({type: 'SELECTION_POPUP_SYNC', text: found?.text ?? '', selectionKind: found?.selectionKind ?? 'text', canApply: found?.canApply ?? false, sourceKind: found?.sourceKind ?? 'document', ...(found?.kind ? {kind: found.kind} : {}), requestKey, focusPolicy, ...found?.region});

  async function apply(key: unknown, replacement: unknown): Promise<{success: boolean; error?: string}> {
    const target = found?.target;
    if (!target || !found?.canApply || !requestKey || key !== requestKey || typeof replacement !== 'string' || !replacement.trim()) return {success: false, error: 'This selection cannot be replaced.'};
    const stale = {success: false, error: 'The selection changed. Select the text again.'};
    if ('docs' in target) {
      const current = docs.read();
      if (!current?.canApply || !sameDocsSelection(target.docs, current)) return stale;
      return docs.replace(current, replacement);
    }
    if ('field' in target) {
      const {field, start, end} = target;
      // Focus can synchronously change a controlled input or replace it with another node.
      const valid = () => key === requestKey && field.isConnected && field.ownerDocument === document && isField(field) &&
        !field.readOnly && !field.disabled && field.selectionStart === start && field.selectionEnd === end && field.value.slice(start, end) === found?.text;
      if (!valid()) return stale;
      field.focus({preventScroll: true});
      if (!valid() || document.activeElement !== field) return stale;
      field.setRangeText(replacement, start, end, 'select');
      field.dispatchEvent(new InputEvent('input', {bubbles: true, composed: true, inputType: 'insertReplacementText', data: replacement}));
      return {success: true};
    }
    const selection = getSelection();
    const {range, original} = target;
    const valid = () => key === requestKey && range.commonAncestorContainer.isConnected && range.commonAncestorContainer.ownerDocument === document &&
      !range.collapsed && editable(range) && range.toString() === original;
    if (!selection || !valid() || (!selection.isCollapsed && !sameRange(range, selection.getRangeAt(0)))) return stale;
    selection.removeAllRanges();
    selection.addRange(range.cloneRange());
    if (!valid() || !selection.rangeCount || !sameRange(range, selection.getRangeAt(0))) return stale;
    // The one call that replaces a selection in an editable element with undo and the page's own input events.
    return document.execCommand('insertText', false, replacement) ? {success: true} : {success: false, error: 'The page did not accept the text.'};
  }

  function onPopupMessage(message: FrameMessage) {
    if (message.type === 'SELECTION_POPUP_READY') {
      popupSize = {width: Number(message.width), height: Number(message.height)};
      popup?.resize(popupSize.width, popupSize.height);
      place(false);
      popup?.setVisible(true);
      syncPopup();
    } else if (message.type === 'SELECTION_POPUP_FOCUS_POLICY') focusPolicy = String(message.focusPolicy);
    else if (message.type === 'SELECTION_POPUP_APPLY') {
      const sender = popup;
      const reply = (result: {success: boolean; error?: string}) => {
        if (popup === sender) sender?.post({type: 'SELECTION_POPUP_APPLY_RESULT', requestKey: message.requestKey, ...result});
      };
      void apply(message.requestKey, message.replacement).then(reply, () => reply({success: false, error: 'The page did not accept the text.'}));
    } else if (message.type === 'SELECTION_POPUP_COPY_CODE') {
      // Only the code: the region's markup as the page has it now, never the agent's prompt about it.
      const code = found?.roots?.length ? regionMarkup(found.roots, document).markup : '';
      if (!code) popup?.post({type: 'SELECTION_POPUP_COPY_CODE_RESULT', success: false, error: 'This region has no code to copy.'});
      else
        void navigator.clipboard.writeText(code).then(
          () => popup?.post({type: 'SELECTION_POPUP_COPY_CODE_RESULT', success: true}),
          (failure: unknown) => popup?.post({type: 'SELECTION_POPUP_COPY_CODE_RESULT', success: false, error: failure instanceof Error ? failure.message : 'Failed to copy.'}),
        );
    }
    else if (message.type === 'SELECTION_POPUP_CODE_READ') {
      const region = found;
      void codeOf(region, message).then(code => (found === region ? popup?.post({type: 'SELECTION_POPUP_CODE', id: message.id, ...code}) : undefined));
    }
    else if (message.type === 'SELECTION_POPUP_CLOSE') closePopup();
  }

  /** A region is only what Lasso drew, so closing its popup ends it: the highlight and the handle go too, and the chat stops
   * offering it. A text selection is the page's own and stays, with its handle to open the popup again. */
  function closePopup() {
    if (found?.selectionKind === 'region') return show(undefined);
    popup?.remove();
    popup = undefined;
    focusPolicy = 'preserve-selection';
  }

  /** What the popup asks of a region's code, built now: for a link, as much markup as fits its `room` measured as an
   * address; else the agent's record, which reads the page's own world for React. */
  async function codeOf(region: Found | undefined, ask: FrameMessage): Promise<{markup?: string; isCut?: boolean; code?: object}> {
    const roots = region?.roots ?? [];
    if (!roots.length) return {};
    if (typeof ask.room === 'number') return regionMarkup(roots, document, {room: ask.room, size: linkSize, note: typeof ask.note === 'string' ? ask.note : undefined});
    const selectors = [...roots.map(selectorOf), ...(region?.region?.elements ?? []).map(element => element.selector)];
    const info = await send({type: 'region-code:read', selectors}).catch(() => undefined);
    const snippet = regionMarkup(roots, document, {room: SNIPPET_LIMIT, size: markup => markup.length});
    return {code: regionCode(info as ReactInfo | undefined, {url: location.href, selector: selectors[0] ?? '', snippet})};
  }

  function openPopup() {
    if (popup) return;
    popup = createFrameHost({tag: 'aux-selection-popup', page, route: 'lasso', parameters: accountId === undefined ? {} : {accountId}, size: popupSize, onMessage: onPopupMessage, allow: 'clipboard-write'});
  }

  function onHandleMessage(message: FrameMessage) {
    if (message.type === 'SELECTION_HANDLE_READY') {
      handleSize = Number(message.width) || HANDLE_SIZE;
      handle?.resize(handleSize, Number(message.height) || handleSize);
      handle?.post({type: 'SELECTION_HANDLE_SYNC', handlePlacement: found?.placement, requestKey});
    } else if (message.type === 'SELECTION_HANDLE_SYNCED' && message.requestKey === requestKey) {
      // Only once the handle faces the right way is it moved into place and shown.
      place(isHandleSynced);
      isHandleSynced = true;
      handle?.setVisible(true);
    } else if (message.type === 'SELECTION_HANDLE_CLICK') openPopup();
  }

  function show(next: Found | undefined) {
    const key = next ? `${next.sourceKind}\n${next.text}` : null;
    const isNew = next !== undefined && !sameSelection(found, next);
    // The key names this selection to the handle, the popup and the chat; one merely re-anchored after a scroll keeps it.
    if (isNew) requestKey = randomId();
    if (key !== reported || isNew) {
      reported = key;
      void send({type: 'page-selection-context:update', selection: next ? {text: next.text, selectionKind: next.selectionKind, sourceKind: next.sourceKind, requestKey, ...next.region} : null});
    }
    if (!next) {
      found = requestKey = undefined;
      return hide();
    }
    const placementChanged = found?.placement !== next.placement;
    const applyChanged = found?.canApply !== next.canApply;
    found = next;
    if (!handle) {
      handle = createFrameHost({tag: 'aux-selection-handle', page, route: 'selection-handle', parameters: {handlePlacement: next.placement}, size: {width: handleSize, height: handleSize}, onMessage: onHandleMessage});
      observer.observe(document.documentElement, {childList: true, subtree: true, characterData: true});
    } else if (isNew || placementChanged) handle.post({type: 'SELECTION_HANDLE_SYNC', handlePlacement: next.placement, requestKey});
    else place(true);
    if (isNew || applyChanged) syncPopup();
  }

  /** Google Docs: its own text, overlay and positions. */
  function lookDocs(given: {press: Point; release: Point} | undefined) {
    const read = docs.read();
    if (!read) return show(undefined);
    const placement = placementOf(given, false);
    show({text: read.text, kind: 'google-docs', selectionKind: 'text', sourceKind: 'document', canApply: read.canApply, anchor: (placement === 'top-left' ? read.rects[0] : read.rects.at(-1))!, placement, target: {docs: read}});
  }

  function look() {
    pending = {};
    if (found?.selectionKind === 'region') {
      // After a scroll the region is where its elements are: the handle follows them, and hides while they are out of view.
      const followed = regionAnchor((found.nodes ?? []).filter(node => node.isConnected).map(node => boxOf(node.getBoundingClientRect())), viewport());
      if (followed) {
        const {box: union, isInView} = followed;
        if (hasScrolled) found.anchor = union;
        handle?.setVisible(isInView && isHandleSynced);
        if (highlight) Object.assign(highlight.style, placed(union));
      }
      return place(true);
    }
    const isOn = kinds.text;
    if (isOn && docs.isDocsPage()) {
      lookDocs(drag);
      // While Docs shows a selection the look repeats every 300 ms: Docs changes it without telling the page.
      clearTimeout(docsPoll);
      if (document.querySelector('.kix-selection-overlay')) docsPoll = setTimeout(look, DOCS_POLL_MS);
      return;
    }
    // A frame takes focus before its policy message can arrive. During the handoff the active
    // element can be the body or the frame's closed shadow host. Keep measuring the original
    // control or range on scroll, resize and page mutations (including search suggestions).
    const active = document.activeElement;
    const inFrame = handle?.contains(active) || popup?.contains(active) || (popup && active === document.body && found?.sourceKind !== 'document');
    const next = isOn ? readSelection(drag, inFrame ? found : undefined) : undefined;
    // caretBox synchronously inserts and removes a mirror. Observing that measurement would
    // schedule another measurement every frame for the lifetime of a field selection.
    observer.takeRecords();
    show(next);
  }

  // ---- Lasso drawing
  //
  // One continuous stroke, as with a pen: the primary press on the guard captures the pointer, every sample the pointer
  // reports (its coalesced events, not one per frame) is kept, and the smoothed line is drawn once per animation frame.
  // On release the loop closes along a curve, what it encloses is read from that same closed shape, and the drawing
  // settles into the region's highlight.

  function disarm() {
    armedUntil = 0;
    if (loop?.frame !== undefined) cancelAnimationFrame(loop.frame);
    loop?.stopWheel();
    loop?.guard.remove();
    loop = undefined;
  }

  function arm(until: number) {
    if (!kinds.lasso || loop) return;
    armedUntil = until;
    const guard = document.createElement('aux-selection-guard');
    guard.style.cssText = `all:initial;position:fixed;inset:0;z-index:${GUARD_LAYER};pointer-events:auto;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;touch-action:none;cursor:crosshair`;
    const drawing = document.createElementNS(SVG, 'svg');
    const paths = ['fill', 'halo', 'line'].map(name => {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('class', name);
      return path;
    });
    drawing.append(...paths);
    const lasso = document.createElement('aux-selection-lasso');
    lasso.append(drawing);
    const shadow = guard.attachShadow({mode: 'open'});
    // A constructed sheet, which a page's content security policy does not refuse.
    if (!loopSheet) (loopSheet = new CSSStyleSheet()).replaceSync(LOOP_CSS);
    shadow.adoptedStyleSheets = [loopSheet];
    shadow.append(lasso);
    const blockWheel = (event: WheelEvent) => loop === mine && mine.pointerId !== undefined && event.preventDefault();
    const mine: Loop = {guard, drawing, paths, points: [], isDrawn: false, stopWheel: () => guard.removeEventListener('wheel', blockWheel)};
    const isMine = (event: PointerEvent) => loop === mine && event.pointerId === loop.pointerId;
    guard.addEventListener('pointerdown', event => {
      if (loop !== mine || mine.pointerId !== undefined || event.button !== 0) return;
      // The press is the pen touching down: the page keeps its focus and selection, and every move until the release
      // comes here, even outside the window.
      event.preventDefault();
      guard.setPointerCapture(event.pointerId);
      Object.assign(mine, {pointerId: event.pointerId, points: [{x: event.clientX, y: event.clientY}]});
      // Attached only mid-stroke so compositor scrolling stays unobstructed while armed.
      guard.addEventListener('wheel', blockWheel, {passive: false});
      // The line keeps its width on screen under a pinch zoom.
      drawing.style.setProperty('--aux-scale', String(1 / (visualViewport?.scale || 1)));
    });
    guard.addEventListener('pointermove', event => {
      if (!isMine(event)) return;
      const samples = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [];
      for (const sample of samples.length ? samples : [event]) addPoint({x: sample.clientX, y: sample.clientY});
      mine.frame ??= requestAnimationFrame(drawStroke);
    });
    guard.addEventListener('pointerup', event => isMine(event) && finishLoop({x: event.clientX, y: event.clientY}));
    // Cancelled, or the capture taken away mid-stroke (after a release `loop` is already gone): the region is cancelled.
    guard.addEventListener('pointercancel', event => isMine(event) && disarm());
    guard.addEventListener('lostpointercapture', event => isMine(event) && disarm());
    document.documentElement.append(guard);
    loop = mine;
    setTimeout(() => loop === mine && mine.pointerId === undefined && Date.now() >= armedUntil && disarm(), Math.max(0, until - Date.now()));
  }

  function addPoint(next: Point) {
    if (!loop || !isNewPoint(loop.points.at(-1), next)) return;
    loop.points.push(next);
    const [start] = loop.points;
    // Drawn once the pointer has gone 16 px from where it started, so a click leaves no mark.
    if (!loop.isDrawn && start && Math.hypot(next.x - start.x, next.y - start.y) >= LOOP.drawAfter) {
      loop.isDrawn = true;
      loop.drawing.dataset.state = 'drawing';
    }
  }

  function drawStroke() {
    if (!loop) return;
    loop.frame = undefined;
    if (!loop.isDrawn) return;
    const shape = curvePath(smoothPath(loop.points, false), false);
    for (const path of loop.paths) path.setAttribute('d', shape);
  }

  /** The stroke closes: its closing edge draws in from where the pen lifted to where it started, and the fill deepens. */
  function closeStroke(drawn: Loop, shape: Point[]) {
    const line = drawn.paths.at(-1)!;
    const open = drawn.isDrawn && line.getAttribute('d') ? line.getTotalLength() : 0;
    const closed = curvePath(shape, true);
    for (const path of drawn.paths) path.setAttribute('d', closed);
    drawn.drawing.dataset.state = 'closed';
    const total = line.getTotalLength();
    const edge = total - open;
    if (!open || edge <= 0 || isCalm()) return;
    const duration = Math.min(CLOSE_MS.max, Math.max(CLOSE_MS.min, edge * CLOSE_MS.perPixel));
    const dashes = `${total} ${total}`;
    for (const path of drawn.paths.slice(1)) path.animate([{strokeDasharray: dashes, strokeDashoffset: `${edge}`}, {strokeDasharray: dashes, strokeDashoffset: '0'}], {duration, easing: EASE_OUT});
  }

  /** A finished loop's drawing fades away, then its guard goes. */
  function retire(guard: HTMLElement, drawing: SVGSVGElement) {
    const done = () => (guard.remove(), leaving.delete(guard));
    if (isCalm()) return done();
    leaving.add(guard);
    drawing.animate([{opacity: 1}, {opacity: 0}], {...SETTLE_INTO_MS, easing: 'ease-in', fill: 'forwards'}).finished.then(done, done);
  }

  function finishLoop(release: Point) {
    const drawn = loop!;
    loop = undefined;
    armedUntil = 0;
    drawn.stopWheel();
    if (drawn.frame !== undefined) cancelAnimationFrame(drawn.frame);
    if (isNewPoint(drawn.points.at(-1), release)) drawn.points.push(release);
    // The guard stops taking input at once (the release's click lands on it, not on the page); its drawing stays a moment.
    drawn.guard.style.pointerEvents = 'none';
    if (!isLoop(drawn.points)) return void drawn.guard.remove();
    // The loop as drawn, closed, is the loop that selects.
    const shape = smoothPath(drawn.points, true);
    const region = regionOf(shape, release);
    closeStroke(drawn, shape);
    retire(drawn.guard, drawn.drawing);
    if (!region) return;
    hasScrolled = false;
    // The highlight grows out of the loop: from the loop's bounds, round, to the box of what it selected.
    const from = boundsOf(shape);
    const to = regionAnchor((region.nodes ?? []).map(node => boxOf(node.getBoundingClientRect())), viewport())?.box ?? from;
    // The new region replaces the one shown before it, highlight and all.
    highlight?.remove();
    highlight = document.createElement('aux-selection-highlight');
    highlight.style.cssText = `all:initial;position:fixed;z-index:${GUARD_LAYER};pointer-events:none;border-radius:8px;outline:2px solid rgb(14 165 233/.7);background:rgb(14 165 233/.08)`;
    Object.assign(highlight.style, placed(to));
    document.documentElement.append(highlight);
    // One keyframe at offset 0: the animation runs from the loop to the highlight's own style, which a scroll keeps moving.
    if (!isCalm()) highlight.animate([{...placed(from), borderRadius: '50%', opacity: 0, offset: 0}], {...SETTLE_INTO_MS, easing: EASE_OUT, fill: 'backwards'});
    show(region);
    openPopup();
  }

  // ---- Listeners, while a feature is on

  function listen(target: EventTarget, type: string, listener: (event: never) => void, options: AddEventListenerOptions = {capture: true, passive: true}) {
    target.addEventListener(type, listener as EventListener, options);
    stops.push(() => target.removeEventListener(type, listener as EventListener, options));
  }

  function attach() {
    listen(document, 'selectionchange', () => isPointerSelecting || loop || schedule());
    listen(window, 'pointerdown', (event: PointerEvent) => {
      // While armed the guard takes every press; one on Aux's own frames is not a press on the page.
      if (loop || isOwn(event.target)) return;
      // A press on the page: what was showing goes at once, and a pointer selection begins.
      cancelPending();
      found = requestKey = undefined;
      hide();
      press = {x: event.clientX, y: event.clientY};
      isPointerSelecting = true;
    });
    listen(window, 'pointerup', (event: PointerEvent) => {
      if (!isPointerSelecting) return;
      isPointerSelecting = false;
      drag = press && {press, release: {x: event.clientX, y: event.clientY}};
      schedule(SETTLE_MS);
    });
    listen(window, 'pointercancel', () => void (isPointerSelecting = false));
    listen(window, 'keyup', () => isPointerSelecting || loop || ((drag = undefined), schedule()));
    listen(window, 'keydown', (event: KeyboardEvent) => event.key === 'Escape' && (loop ? disarm() : popup && onPopupMessage({type: 'SELECTION_POPUP_CLOSE'})));
    listen(window, 'blur', () => {
      // Focus going into Aux's own popup is not the person leaving the selection.
      if (document.hidden) disarm();
      else if (focusPolicy !== 'popup-focused') schedule();
    });
    listen(window, 'resize', () => (handle || popup) && schedule());
    listen(window, 'scroll', () => (handle || popup) && ((hasScrolled = true), schedule()));
  }

  function detach() {
    clearTimeout(docsPoll);
    for (const stop of stops.splice(0)) stop();
    cancelPending();
    disarm();
    for (const guard of leaving) guard.remove();
    leaving.clear();
  }

  return {
    /** The Lasso settings and the account they are this profile's for, at load and whenever either changes: with both
     * kinds off, every listener is removed. */
    configure(next: LassoSettings | undefined, account: number | undefined) {
      accountId = account;
      kinds = enabledKinds(next);
      if (!kinds.lasso) disarm();
      const isOn = kinds.text || kinds.lasso;
      if (isOn && stops.length === 0) attach();
      if (!isOn) {
        detach();
        show(undefined);
      } else if (!kinds.text && found?.selectionKind === 'text') show(undefined);
    },
    /** The selection that made the core load this feature, with the drag that made it. */
    look(given?: {press: Point; release: Point}) {
      drag = given;
      schedule(SETTLE_MS);
    },
    arm,
    dispose() {
      detach();
      hide();
    },
  };
});
