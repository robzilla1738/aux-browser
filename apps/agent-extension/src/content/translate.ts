import {createFrameHost, framePage, type FrameHost, type FrameMessage} from './frame-host.ts';
import {popupPosition, type Point} from './geometry.ts';
import {defineFeature, type FeatureContext} from './registry.ts';
import {batches, codeOf, cutSentence, DETECT_CHARS, ERRORS, sourceLanguage, statusSync} from './translate-plan.ts';

type Engine = {translate(text: string): Promise<string>; destroy?(): void};
type TranslatorApi = {availability(pair: object): Promise<string>; create(pair: object): Promise<Engine>};
type Unit = {text: string; write(translation: string): void};
/** One thing changed in the page, and how to put it back. */
type Undo = () => void;

const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA']);
const ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt'];
/** Watched for text that arrives later: the collected attributes, and `value`, which is a button's visible text. */
const WATCHED = [...ATTRIBUTES, 'value'];
const isButtonValue = (element: Element) => element instanceof HTMLInputElement && /^(?:button|submit|reset)$/.test(element.type);
const PILL = {width: 274, height: 60, menuHeight: 304, top: 16};
const OWN = /^AUX-/;

const isShown = (element: Element) => {
  const style = getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden';
};
const isInline = (node: Node): node is HTMLElement => node instanceof HTMLElement && !SKIPPED.has(node.tagName) && getComputedStyle(node).display.startsWith('inline') && [...node.childNodes].every(child => child instanceof Text);

defineFeature('translate', ({chrome, send}: FeatureContext & {chrome: FeatureContext['chrome'] & {runtime: {connect?(info: {name: string}): {disconnect(): void}}; i18n?: {detectLanguage(text: string): Promise<{languages: {language: string}[]}>}}}) => {
  const page = framePage(chrome.runtime);
  let run: {token: string; abort: AbortController; release(): void} | undefined;
  let undos: Undo[] = [];
  let observer: MutationObserver | undefined;
  let pill: FrameHost | undefined;
  /** The worker's last `translate:page-status`, less its type: the languages as codes. */
  let pillState: Parameters<typeof statusSync>[0] | undefined;
  let result: FrameHost | undefined;
  const seen = new Map<string, string>();

  // ---- What is collected

  /** The units under a root, in document order. A parent mixing text with simple inline elements is one sentence. */
  function collect(root: Node): Unit[] {
    const units: Unit[] = [];
    const textUnit = (node: Text): Unit => ({
      text: node.data,
      write(translation) {
        const original = node.data;
        node.data = translation;
        undos.push(() => void (node.data = original));
      },
    });
    const visit = (element: Element) => {
      if (SKIPPED.has(element.tagName) || OWN.test(element.tagName) || !isShown(element)) return;
      for (const name of ATTRIBUTES) {
        const value = element.getAttribute(name);
        if (value?.trim()) units.push({text: value, write: translation => (element.setAttribute(name, translation), void undos.push(() => element.setAttribute(name, value)))});
      }
      const children = [...element.childNodes];
      const texts = children.filter((child): child is Text => child instanceof Text && child.data.trim() !== '');
      const inline = children.filter(isInline);
      if (texts.length && inline.length && children.every(child => child instanceof Text || inline.includes(child as HTMLElement) || child instanceof Comment)) {
        // A sentence: translated whole, and each inline part alone so it can be found again inside it.
        const whole = element.textContent ?? '';
        let seenLength = 0;
        // Each part's place in the original, as a share of the sentence's length.
        const positions = new Map(children.map(child => {
          const at = seenLength / Math.max(1, whole.length);
          seenLength += child.textContent?.length ?? 0;
          return [child, at] as const;
        }));
        const parts = inline.map(part => ({part, text: part.textContent ?? '', translation: '', position: positions.get(part) ?? 0}));
        for (const entry of parts) units.push({text: entry.text, write: translation => void (entry.translation = translation)});
        units.push({
          text: whole,
          write(translation) {
            const originalTexts = [...element.querySelectorAll('*'), element].flatMap(holder => [...holder.childNodes]).filter((child): child is Text => child instanceof Text).map(node => [node, node.data] as const);
            const textNodes = children.filter((child): child is Text => child instanceof Text);
            const {pieces, missing} = cutSentence(translation, parts.map(entry => ({text: entry.translation, position: entry.position})));
            const between = pieces.filter(piece => piece.part === undefined);
            undos.push(() => {
              element.replaceChildren(...children);
              for (const [node, data] of originalTexts) node.data = data;
            });
            if (between.length > textNodes.length || !textNodes.length) {
              // More pieces than places to put them: nothing moves; the whole translation goes in the first text node.
              textNodes.forEach((node, index) => void (node.data = index === 0 ? translation : ''));
              for (const entry of parts) entry.part.replaceChildren();
              return;
            }
            // The text between the parts goes to the sentence's own text nodes, in order; a text node left over is emptied.
            textNodes.forEach((node, index) => void (node.data = between[index]?.text ?? ''));
            for (const [index, entry] of parts.entries()) entry.part.replaceChildren(missing.includes(index) ? '' : (pieces.find(piece => piece.part === index)?.text ?? ''));
            // The elements follow the translation; a comment says the original order (removed with everything on restore).
            let textIndex = 0;
            const ordered = pieces.map(piece => (piece.part === undefined ? textNodes[textIndex++]! : parts[piece.part]!.part));
            const rest = children.filter(child => !ordered.includes(child as Text | HTMLElement) && !(child instanceof Comment));
            const isReordered = ordered.some((node, index) => node !== children.filter(child => ordered.includes(child as Text | HTMLElement))[index]);
            element.replaceChildren(...(isReordered ? [document.createComment(`aux-translate-order ${children.map(child => children.indexOf(child)).join(',')}`)] : []), ...ordered, ...rest);
          },
        });
        return;
      }
      for (const child of children) {
        if (child instanceof Text) child.data.trim() && units.push(textUnit(child));
        else if (child instanceof Element) visit(child);
      }
    };
    if (root instanceof Text) root.data.trim() && root.parentElement && isShown(root.parentElement) && units.push(textUnit(root));
    else if (root instanceof Element) visit(root);
    return units;
  }

  // ---- Translating

  async function translateUnits(units: Unit[], engine: Engine, signal: AbortSignal) {
    for (const batch of batches(units)) {
      // The units of a batch together; batches one after another, each written before the next starts.
      const translations = await Promise.all(batch.map(async unit => seen.get(unit.text) ?? engine.translate(unit.text)));
      if (signal.aborted) return;
      observer?.disconnect();
      batch.forEach((unit, index) => {
        seen.set(unit.text, translations[index]!);
        if (translations[index] !== unit.text) unit.write(translations[index]!);
      });
      watch(engine, signal);
    }
  }

  /** Text that arrives later is translated too. The script's own writes are made while not observing. */
  function watch(engine: Engine, signal: AbortSignal) {
    observer ??= new MutationObserver(records => {
      const added = records.flatMap(record => (record.type === 'characterData' ? [record.target] : record.type === 'childList' ? [...record.addedNodes] : []));
      const units = added.filter(node => node.isConnected && !(node instanceof Element && OWN.test(node.tagName))).flatMap(collect);
      // A changed attribute that carries visible text is translated alone; the page's own value is restored with the rest.
      for (const record of records) {
        const element = record.target;
        const name = record.attributeName;
        if (record.type !== 'attributes' || !(element instanceof Element) || !name || OWN.test(element.tagName) || (name === 'value' && !isButtonValue(element))) continue;
        const value = element.getAttribute(name);
        if (value?.trim()) units.push({text: value, write: translation => (element.setAttribute(name, translation), void undos.push(() => element.setAttribute(name, record.oldValue ?? value)))});
      }
      if (units.length) void translateUnits(units, engine, signal).catch(() => {});
    });
    observer.observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: WATCHED, attributeOldValue: true});
  }

  function restore() {
    observer?.disconnect();
    observer = undefined;
    run?.release();
    run?.abort.abort();
    run = undefined;
    // Last change first, so a node changed twice ends as it began.
    for (const undo of undos.splice(0).reverse()) undo();
    seen.clear();
  }

  async function engineFor(target: string, given: string | undefined): Promise<Engine | undefined> {
    const api = (globalThis as {Translator?: TranslatorApi}).Translator;
    if (!api) throw new Error(ERRORS.unavailable);
    const sample = document.body.innerText.slice(0, DETECT_CHARS);
    const detected = given ? undefined : (await chrome.i18n?.detectLanguage(sample).catch(() => undefined))?.languages[0]?.language;
    const source = sourceLanguage(given, detected, document.documentElement.lang || undefined);
    if (source === target) return undefined;
    const pair = {sourceLanguage: source, targetLanguage: target};
    if ((await api.availability(pair)) === 'unavailable') throw new Error(ERRORS.unsupported(source, target));
    return api.create(pair);
  }

  async function start(token: string, target: string, given: string | undefined): Promise<{token: string; errorMessage?: string}> {
    restore();
    const abort = new AbortController();
    let port: {disconnect(): void} | undefined;
    const release = () => {
      removeEventListener('pagehide', onPageHide);
      port?.disconnect();
      port = undefined;
    };
    const onPageHide = () => {
      release();
      abort.abort();
      observer?.disconnect();
      observer = undefined;
    };
    run = {token, abort, release};
    addEventListener('pagehide', onPageHide, {passive: true});
    try {
      const engine = await engineFor(target, given);
      if (abort.signal.aborted) {
        engine?.destroy?.();
        return {token};
      }
      if (!engine) return {token};
      const units = collect(document.body);
      if (!units.length) throw new Error(ERRORS.noText);
      // Held open only while actively translating, and disconnected on pagehide so BFCache stays eligible.
      port = chrome.runtime.connect?.({name: 'translate-page-keep-alive'});
      await translateUnits(units, engine, abort.signal);
      return {token};
    } catch (failure) {
      return {token, errorMessage: failure instanceof Error ? failure.message : String(failure)};
    } finally {
      release();
    }
  }

  // ---- The status pill

  function onPillMessage(message: FrameMessage) {
    if (message.type === 'TRANSLATE_STATUS_READY') {
      pill?.resize(Math.max(PILL.width, Number(message.width)), Math.max(PILL.height, Number(message.height)));
      pill?.moveTo(Math.max(16, (innerWidth - Math.max(PILL.width, Number(message.width))) / 2), PILL.top);
      pill?.setVisible(true);
      if (pillState) pill?.post(statusSync(pillState));
    } else if (message.type === 'TRANSLATE_STATUS_PREPARE_LANGUAGE_MENU') {
      // The menu needs more room than the pill's frame has: grow first, then tell the frame to open it.
      pill?.resize(PILL.width, PILL.menuHeight);
      pill?.post({type: 'TRANSLATE_STATUS_SET_LANGUAGE_MENU_OPEN', menu: message.menu});
    } else if (message.type === 'TRANSLATE_STATUS_LANGUAGE_MENU_CLOSED') pill?.resize(PILL.width, PILL.height);
    else if (message.type === 'TRANSLATE_STATUS_CHANGE_LANGUAGES') {
      const targetLanguage = codeOf(message.targetLanguage), sourceLanguage = codeOf(message.sourceLanguage);
      if (targetLanguage) void send({type: 'translate:toast-change-languages', targetLanguage, ...(sourceLanguage ? {sourceLanguage} : {})});
    }
    else if (message.type === 'TRANSLATE_STATUS_CLOSE') {
      removePill();
      void send({type: 'translate:toast-close'});
    }
  }
  const closeMenu = () => pill?.post({type: 'TRANSLATE_STATUS_SET_LANGUAGE_MENU_OPEN', menu: null});
  function removePill() {
    removeEventListener('pointerdown', closeMenu, true);
    pill?.remove();
    pill = pillState = undefined;
  }

  return {
    /** Every `translate:*` message from the worker; what it resolves with is the reply. */
    async message(message: Record<string, unknown>, menuAt: Point | undefined): Promise<unknown> {
      const {type, token, targetLanguage, sourceLanguage: source} = message as {type: string; token?: string; targetLanguage?: string; sourceLanguage?: string};
      if (type === 'translate:page-start') return start(String(token), String(targetLanguage), source);
      if (type === 'translate:page-cancel') {
        const current = run;
        if (current && current.token === token) {
          current.release();
          current.abort.abort();
        }
        return {ok: true};
      }
      if (type === 'translate:page-dismiss') {
        restore();
        removePill();
        return {ok: true};
      }
      if (type === 'translate:page-status') {
        const {type: _, ...state} = message;
        pillState = state as Parameters<typeof statusSync>[0];
        if (pill) pill.post(statusSync(pillState));
        else {
          pill = createFrameHost({tag: 'aux-translate-status', page, route: 'translate-status', size: PILL, onMessage: onPillMessage});
          pill.moveTo(Math.max(16, (innerWidth - PILL.width) / 2), PILL.top);
          // A press anywhere on the page closes the frame's open language menu.
          addEventListener('pointerdown', closeMenu, true);
        }
        return {ok: true};
      }
      if (type === 'translate:selection') {
        const text = String(message.selectionText ?? '');
        const response = await engineFor(String(targetLanguage), undefined).then(engine => (engine ? engine.translate(text) : text), failure => (failure instanceof Error ? failure.message : String(failure)));
        // Shown beside where the menu was opened, in the Lasso popup, as one finished exchange.
        result?.remove();
        const size = {width: 336, height: 160};
        const at = menuAt ?? {x: innerWidth / 2, y: innerHeight / 3};
        const host: FrameHost = (result = createFrameHost({
          tag: 'aux-selection-popup', page, route: 'lasso', size,
          onMessage(reply) {
            if (reply.type === 'SELECTION_POPUP_READY') {
              const measured = {width: Number(reply.width), height: Number(reply.height)};
              host.resize(measured.width, measured.height);
              const place = popupPosition({left: at.x + 20, top: at.y, right: at.x, bottom: at.y - 14}, measured, {width: innerWidth, height: innerHeight});
              host.moveTo(place.x, place.y);
              host.setVisible(true);
              host.post({type: 'SELECTION_POPUP_SHOW_RESULT', displayContent: text, response});
            } else if (reply.type === 'SELECTION_POPUP_CLOSE') host.remove();
          },
        }));
        return {ok: true};
      }
      return undefined;
    },
    dispose() {
      restore();
      removePill();
      result?.remove();
    },
  };
});
