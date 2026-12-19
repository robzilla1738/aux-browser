import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {Window} from 'happy-dom';
import {REPO} from './helpers.mjs';

/** The worker's own list of what it carries for a task (worker/relay.ts `ALLOWED_METHODS`): the stand-in refuses the rest
 * as the worker does, so no test can pass on a method the real browser would never get. */
export const ALLOWED_METHODS = new Set(readFileSync(path.join(REPO, 'apps/agent-extension/src/worker/relay.ts'), 'utf8').match(/ALLOWED_METHODS = new Set\(\s*`([^`]*)`/)[1].trim().split(/\s+/));

export const FIXTURES = path.join(REPO, 'apps/daemon/test/pages');
export const ROUTE = {accountId: 0, profileId: 'Default', browserMode: 'default'};
export const CONTEXT = {accountId: 0, profileId: 'Default', browserContextId: 'ctx-standin', cookieBindingEpoch: 'b1', cookieRestoreEpoch: 'r1', hasAccountSession: false, windowId: 7, userAgent: 'Aux stand-in'};

/** A page's HTML: a fixture by name under https://fixtures.test/, one given by URL, or a page naming the address. */
const htmlFor = (url, pages) => {
  const given = pages[url];
  if (given) return given;
  const name = url.match(/^https:\/\/fixtures\.test\/([\w.-]+\.html)$/)?.[1];
  if (name) return readFileSync(path.join(FIXTURES, name), 'utf8');
  return `<!doctype html><html><head><title>${url}</title></head><body><h1>${url}</h1></body></html>`;
};

/** An iframe's box: right of the page's own rows (x 10 to 310), each iframe of a document in a column of its own, so a point
 * is in one place only, and large enough to hold its document's rows. */
const FRAME_BOX = {left: 400, width: 2000, height: 4000};
const LAYOUTS = new WeakMap();
/** The document an element was last focused in: where typed text and keys go, as a browser sends them to the focused frame. */
const FOCUSED = {document: undefined};
function layOut(window) {
  const proto = window.HTMLElement.prototype;
  if (!proto.auxFocusTracked) {
    const focus = proto.focus;
    proto.focus = function (...args) {
      FOCUSED.document = this.ownerDocument;
      return focus.apply(this, args);
    };
    proto.auxFocusTracked = true;
  }
  const {document} = window, rows = new Map();
  const hidden = element => {
    for (let at = element; at && at.nodeType === 1; at = at.parentElement) {
      const style = window.getComputedStyle(at);
      if (at.hasAttribute('hidden') || style.display === 'none' || style.visibility === 'hidden') return true;
    }
    return false;
  };
  const rowOf = element => {
    if (!rows.has(element)) rows.set(element, [...document.querySelectorAll('*')].indexOf(element));
    return rows.get(element);
  };
  const box = element => element === document.documentElement ? {left: 0, top: 0, width: 1200, height: 4000, right: 1200, bottom: 4000, x: 0, y: 0}
    : hidden(element) ? {left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0}
      : element.tagName === 'IFRAME' ? (left => ({...FRAME_BOX, left, top: 0, right: left + FRAME_BOX.width, bottom: FRAME_BOX.height, x: left, y: 0}))(FRAME_BOX.left + FRAME_BOX.width * iframesOf(document).indexOf(element))
        : (top => ({left: 10, top, width: 300, height: 18, right: 310, bottom: top + 18, x: 10, y: top}))(rowOf(element) * 20);
  // Windows can share element classes, so each element is laid out by its own document's rows.
  LAYOUTS.set(document, box);
  const boxOf = element => LAYOUTS.get(element.ownerDocument)?.(element) ?? {left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0};
  window.Element.prototype.getBoundingClientRect = function () { return boxOf(this); };
  window.Element.prototype.getClientRects = function () { return boxOf(this).width ? [boxOf(this)] : []; };
  window.Element.prototype.scrollIntoView = function () {};
  document.elementFromPoint = (x, y) => [...document.querySelectorAll('*'), ...iframesOf(document).filter(frame => frame.getRootNode() !== document)].reverse().find(element => {
    const at = box(element);
    return element !== document.documentElement && at.width && x >= at.left && x <= at.right && y >= at.top && y <= at.bottom;
  }) ?? document.body;
}

/** The engine's side-effect check (`throwOnSideEffect`), as far as these pages show it: a script that clicks, focuses,
 * submits or sends an event is stopped there, and no `catch` of its own keeps it going. */
const STOPPED = {exceptionDetails: {text: 'Uncaught', exception: {className: 'EvalError', description: 'EvalError: Possible side-effect in debug-evaluate'}}};
function withoutSideEffects(window, run) {
  const acts = [[window.HTMLElement.prototype, 'click'], [window.HTMLElement.prototype, 'focus'], [window.HTMLFormElement.prototype, 'submit'], [window.HTMLFormElement.prototype, 'requestSubmit'],
    [window.EventTarget.prototype, 'dispatchEvent']].map(([holder, name]) => [holder, name, Object.getOwnPropertyDescriptor(holder, name)]);
  let stopped = false;
  for (const [holder, name] of acts) Object.defineProperty(holder, name, {configurable: true, writable: true, value() { stopped = true; throw new EvalError('Possible side-effect in debug-evaluate'); }});
  try {
    const out = run();
    return {stopped, out};
  } catch (error) {
    if (stopped) return {stopped};
    throw error;
  } finally {
    for (const [holder, name, kept] of acts) kept ? Object.defineProperty(holder, name, kept) : delete holder[name];
  }
}

/** A frame's document: the tab's own, or an iframe's. One whose origin differs from its parent's is in another process, as
 * site isolation puts it: its own target and session, announced by `Target.setAutoAttach` on its parent's session. */
/** A document's iframes, those in its open shadow roots included (a page writes one as `data-shadow="<html>"`). */
const iframesOf = document => {
  const found = [], visit = root => {
    for (const element of root.querySelectorAll('*')) {
      if (element.tagName === 'IFRAME') found.push(element);
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return found;
};

class Doc {
  constructor(tab, id, url, parent = null, owner = null) {
    Object.assign(this, {tab, id, url, parent, owner, world: {}, children: []});
    this.window = new Window({url, settings: {disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true,
      navigation: {disableMainFrameNavigation: true, disableChildFrameNavigation: true, disableChildPageNavigation: true}}});
    this.window.document.write(htmlFor(url, tab.browser.pages));
    // A document a test holds as still loading (`browser.loading`, by address): it is never interactive.
    if (tab.browser.loading?.has(url)) Object.defineProperty(this.window.document, 'readyState', {get: () => 'loading'});
    for (const host of this.window.document.querySelectorAll('[data-shadow]')) host.attachShadow({mode: 'open'}).innerHTML = host.getAttribute('data-shadow');
    layOut(this.window);
    this.oopif = !!parent && tab.browser.isolate && new URL(url).origin !== new URL(parent.url).origin;
    if (tab.docs.size > 300) return;
    for (const frame of iframesOf(this.window.document).filter(element => element.hasAttribute('src'))) {
      // Each document's frames have ids of their own, as a navigation gives new frames.
      const child = new Doc(tab, `F-${tab.targetId}-${tab.loads}-${++tab.made}`, new URL(frame.getAttribute('src'), url).href, this, frame);
      tab.docs.set(child.id, child);
      this.children.push(child);
    }
  }
  /** The session this document's commands go to: the nearest document, itself included, that is in a process of its own. */
  get host() {
    let at = this;
    while (at.parent && !at.oopif) at = at.parent;
    return at;
  }
  get sessionId() {
    return this.parent ? `S-${this.id}` : this.tab.sessionId;
  }
}

/** A tab of the stand-in browser. */
class Tab {
  constructor(browser, targetId, url) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = `S-${targetId}`;
    this.nextObject = 0;
    this.load(url);
  }
  load(url) {
    this.url = url;
    // Each page a tab loads is a visit in the browser's history, as Chromium records it.
    this.browser.history?.push({url, visitTime: Date.now()});
    (this.navigations ??= []).push(url);
    // Each document has its own loader id and its own backend node ids (DOM.resolveNode).
    this.loads = (this.loads ?? 0) + 1;
    this.nodes = new Map();
    this.ids = new WeakMap();
    this.objects = new Map();
    this.contexts = new Map();
    this.window?.happyDOM?.abort?.();
    this.docs = new Map();
    this.made = 0;
    this.root = new Doc(this, `F-${this.targetId}`, url);
    this.docs.set(this.root.id, this.root);
    this.window = this.root.window;
    // A link followed by its click is a navigation of this tab, done here (happy-dom does not navigate).
    this.window.document.addEventListener('click', event => {
      const link = event.target?.closest?.('a[href]');
      if (!link || event.defaultPrevented) return;
      event.preventDefault();
      this.leaveTo(new URL(link.getAttribute('href'), this.url).href);
    });
  }
  /** The page leaves for `url` as the browser starts a navigation: just after what started it (a click, `history.back()`). */
  leaveTo(url) {
    this.leaving = url;
    clearTimeout(this.leaveTimer);
    this.leaveTimer = setTimeout(() => {
      this.leaving = undefined;
      this.navigate(url);
    }, 0);
  }
  get world() {
    return this.root.world;
  }
  /** The document a frame's iframe element shows. */
  docOf(element) {
    return [...this.docs.values()].find(doc => doc.owner === element);
  }
  /** The element's backend node id, as DevTools would give it for a pick. */
  backendNodeIdOf(element) {
    let id = this.ids.get(element);
    if (!id) {
      id = this.nodes.size + 1;
      this.ids.set(element, id);
      this.nodes.set(id, element);
    }
    return id;
  }
  navigate(url) {
    this.load(url);
    const address = new URL(url), urlFragment = address.hash;
    address.hash = '';
    // A tab the person chose (`followsMoves`): the browser's session follows it to the new document, and the worker rebinds
    // its reference on the move's first event, before passing that event on (worker/relay.ts checkReference).
    if (this.followsMoves) this.browser.rebind(this, address.href + urlFragment);
    this.browser.emit(this, 'Network.responseReceived', {requestId: `L-${this.loads}`, loaderId: `L-${this.loads}`, frameId: this.root.id, type: 'Document',
      response: {url: address.href, status: this.browser.statuses[address.href] ?? 200}});
    // A page's own frames' documents (`frameDocuments` of them: ads, embeds), each answered on the page's session too.
    for (let frame = 0; frame < (this.browser.frameDocuments[address.href] ?? 0); frame++)
      this.browser.emit(this, 'Network.responseReceived', {requestId: `F-${this.loads}-${frame}`, loaderId: `F-${this.loads}-${frame}`, frameId: `ad-${frame}`, type: 'Document',
        response: {url: `https://ads.test/${frame}`, status: 200}});
    this.browser.emit(this, 'Page.frameNavigated', {frame: {id: this.root.id, url: address.href, urlFragment, loaderId: `L-${this.loads}`}});
    this.browser.emit(this, 'Runtime.executionContextsCleared', {});
    // The new document's frames attach as it is parsed, in document order, each on its parent's session.
    const attach = doc => {
      for (const child of doc.children) {
        this.browser.emit(this, 'Page.frameAttached', {frameId: child.id, parentFrameId: doc.id}, doc.host.sessionId);
        if (!child.oopif) this.browser.emit(this, 'Page.frameNavigated', {frame: {id: child.id, parentId: doc.id, url: child.url, name: child.owner?.getAttribute('name') ?? ''}}, doc.host.sessionId);
      }
      for (const child of doc.children) if (!child.oopif) attach(child);
    };
    attach(this.root);
    if (this.autoAttach) this.announce(this.root);
  }
  navigateWithinDocument(url) {
    this.root.url = this.url = url;
    this.window.history.replaceState(null, '', url);
    this.browser.emit(this, 'Page.navigatedWithinDocument', {frameId: this.root.id, url, navigationType: 'fragment'});
  }
  /** A frame removed from the page: its iframe element gone from its parent, and the browser's frameDetached sent. */
  removeDoc(doc) {
    doc.owner?.remove();
    for (const gone of [...this.docs.values()].filter(candidate => candidate === doc || candidate.parent === doc)) this.docs.delete(gone.id);
    doc.parent.children = doc.parent.children.filter(child => child !== doc);
    this.browser.emit(this, 'Page.frameDetached', {frameId: doc.id, reason: 'remove'}, doc.parent.host.sessionId);
  }
  /** A frame in another process whose iframe isn't in its parent's document (an orphan), announced at once. */
  addOrphan(url) {
    const doc = new Doc(this, `F-${this.targetId}-${this.loads}-${++this.made}`, url, this.root, null);
    doc.oopif = true;
    this.docs.set(doc.id, doc);
    this.root.children.push(doc);
    this.announce(this.root);
    return doc;
  }
  /** The cross-process frames under a session's documents, each announced with a session of its own (auto-attach). */
  announce(host) {
    for (const doc of this.docs.values()) if (doc.oopif && doc.parent.host === host && !this.browser.sessions.has(doc.sessionId)) {
      this.browser.sessions.set(doc.sessionId, {tab: this, doc});
      this.browser.emit(this, 'Target.attachedToTarget', {sessionId: doc.sessionId, targetInfo: {targetId: doc.id, type: 'iframe', url: doc.url, title: ''}, waitingForDebugger: false}, host.sessionId);
    }
  }
  scope(doc, isolated) {
    const {window} = doc, holder = isolated ? doc.world : window;
    return {globalThis: holder, window, document: window.document, getComputedStyle: element => window.getComputedStyle(element), getSelection: () => window.getSelection(),
      MutationObserver: window.MutationObserver, Event: window.Event, Element: window.Element, DataTransfer: window.DataTransfer, File: window.File, history: window.history, location: window.location, innerWidth: 1200, innerHeight: 800, WeakRef};
  }
  /** An object handed out by id, in the world it was made in (`isolated` or the page's own). */
  hold(value, doc, isolated) {
    const objectId = `obj-${++this.nextObject}`;
    this.objects.set(objectId, {value, doc, isolated});
    return {type: 'object', subtype: 'node', objectId};
  }
  /** A dialog the page opens, as Chromium's: its event goes out and the page answers nothing else (each command of the tab
   * waits) until `Page.handleJavaScriptDialog` answers it. Resolves with that answer. */
  dialog(type, message, defaultPrompt = '') {
    const {promise, resolve} = Promise.withResolvers();
    this.shown = {resolve, answered: promise};
    this.browser.emit(this, 'Page.javascriptDialogOpening', {url: this.url, message, type, hasBrowserHandler: true, defaultPrompt});
    return promise;
  }
  /** The dialog answered (by Aux, or by the person in the tab): it closes and the page goes on. */
  closeDialog(answer) {
    const {resolve} = this.shown;
    this.shown = undefined;
    this.browser.emit(this, 'Page.javascriptDialogClosed', {result: answer.accept, userInput: answer.promptText ?? ''});
    resolve(answer);
  }
  /** Where the point lands, down through iframes (each child's point is its own, less the iframe's box). */
  hit(x, y, doc = this.root) {
    const element = doc.window.document.elementFromPoint(x, y), child = element?.tagName === 'IFRAME' ? this.docOf(element) : undefined;
    if (!child) return {element, doc};
    const box = element.getBoundingClientRect();
    return this.hit(x - box.left, y - box.top, child);
  }
  frameTree(doc) {
    const children = doc.children.filter(child => !child.oopif).map(child => this.frameTree(child));
    const hash = doc.url.indexOf('#');
    const address = hash < 0 ? {url: doc.url} : {url: doc.url.slice(0, hash), urlFragment: doc.url.slice(hash)};
    return {frame: {id: doc.id, ...address, loaderId: `L-${this.loads}`, name: doc.owner?.getAttribute('name') ?? '', ...doc.parent ? {parentId: doc.parent.id} : {}}, ...children.length ? {childFrames: children} : {}};
  }
  /** One CDP call on the session of `host` (the tab's own, or a cross-process frame's). */
  async cdp(method, params, host = this.root) {
    const value = (out, byValue = true, doc = host, isolated = false) => byValue || out === null || typeof out !== 'object' ? {result: {value: out === undefined ? undefined : JSON.parse(JSON.stringify(out))}}
      : {result: this.hold(out, doc, isolated)};
    if (method === 'Page.handleJavaScriptDialog') {
      if (!this.shown) throw new Error('No dialog is showing');
      this.browser.dialogAnswers.push(params);
      this.closeDialog(params);
      return {};
    }
    while (this.shown) await this.shown.answered;
    switch (method) {
      case 'Page.getFrameTree': return {frameTree: this.frameTree(host)};
      case 'Page.getNavigationHistory': return {currentIndex: this.navigations.length - 1, entries: this.navigations.map((url, id) => ({id, url, title: ''}))};
      case 'Target.setAutoAttach':
        if (host === this.root) this.autoAttach = true;
        this.announce(host);
        return {};
      case 'DOM.resolveNode': {
        const element = this.nodes.get(params.backendNodeId);
        if (!element) throw new Error('No node with given id found');
        const context = this.contexts.get(params.executionContextId), doc = context?.doc ?? [...this.docs.values()].find(candidate => candidate.window.document.contains(element)) ?? host;
        return {object: {...this.hold(element, doc, !!context), context: params.executionContextId}};
      }
      // The document of this session, its frames in this process within it: each iframe names the frame it shows.
      case 'DOM.getDocument': {
        // As DevTools answers: a frame's document and a shadow root's children only with `pierce`.
        const pierce = !!params.pierce;
        const node = element => {
          const child = element.tagName === 'IFRAME' ? this.docOf(element) : undefined;
          return {nodeId: this.backendNodeIdOf(element), backendNodeId: this.backendNodeIdOf(element), nodeName: element.nodeName, children: [...element.children].map(node),
            ...pierce && element.shadowRoot ? {shadowRoots: [{nodeName: '#document-fragment', shadowRootType: 'open', children: [...element.shadowRoot.children].map(node)}]} : {},
            ...child ? {frameId: child.id, ...child.oopif || !pierce ? {} : {contentDocument: {nodeName: '#document', children: [node(child.window.document.documentElement)]}}} : {}};
        };
        this.browser.getDocuments = (this.browser.getDocuments ?? 0) + 1;
        return {root: {nodeName: '#document', children: [node(host.window.document.documentElement)]}};
      }
      case 'Page.setInterceptFileChooserDialog':
        (this.browser.intercepts ??= []).push({session: host.sessionId, enabled: params.enabled});
        return {};
      // The iframe element of this session's documents that shows the frame.
      case 'DOM.getFrameOwner': {
        const doc = this.docs.get(params.frameId);
        if (!doc?.owner || doc.parent?.host !== host) throw new Error('Frame with the given id was not found.');
        this.browser.frameOwners = (this.browser.frameOwners ?? 0) + 1;
        return {backendNodeId: this.backendNodeIdOf(doc.owner)};
      }
      case 'DOM.describeNode': {
        const held = this.objects.get(params.objectId);
        if (!held) throw new Error('Could not find object with given id');
        const node = held.value, child = node?.tagName === 'IFRAME' ? this.docOf(node) : undefined;
        return {node: {backendNodeId: this.backendNodeIdOf(node), nodeName: node.nodeName, ...child ? {frameId: child.id} : {}}};
      }
      case 'Runtime.releaseObject':
        this.objects.delete(params.objectId);
        return {};
      case 'Runtime.callFunctionOn': {
        const held = this.objects.get(params.objectId);
        if (!held) throw new Error('Could not find object with given id');
        const scope = this.scope(held.doc, held.isolated);
        try {
          const fn = new Function(...Object.keys(scope), `return (${params.functionDeclaration});`)(...Object.values(scope));
          const call = () => fn.call(held.value, ...(params.arguments ?? []).map(argument => argument.value));
          const checked = params.throwOnSideEffect ? withoutSideEffects(held.doc.window, call) : {out: call()};
          if (checked.stopped) return STOPPED;
          return value(await checked.out, params.returnByValue !== false, held.doc, held.isolated);
        } catch (error) {
          return {exceptionDetails: {text: 'Uncaught', exception: {description: `${error.name}: ${error.message}`}}};
        }
      }
      case 'Page.createIsolatedWorld': {
        const doc = this.docs.get(params.frameId);
        if (!doc || doc.host !== host) throw new Error('No frame for given id found');
        const contextId = this.contexts.size + 1;
        this.contexts.set(contextId, {doc, session: host});
        return {executionContextId: contextId};
      }
      case 'Runtime.evaluate': {
        const context = params.contextId === undefined ? undefined : this.contexts.get(params.contextId);
        if (params.contextId !== undefined && context?.session !== host) throw new Error('Cannot find context with specified id');
        const doc = context?.doc ?? host, scope = this.scope(doc, !!context);
        try {
          const evaluate = () => new Function(...Object.keys(scope), `return (${params.expression});`)(...Object.values(scope));
          const checked = params.throwOnSideEffect ? withoutSideEffects(doc.window, evaluate) : {out: evaluate()};
          if (checked.stopped) return STOPPED;
          return value(await checked.out, params.returnByValue !== false, doc, !!context);
        } catch (error) {
          return {exceptionDetails: {text: 'Uncaught', exception: {description: `${error.name}: ${error.message}`}}};
        }
      }
    }
    if (host !== this.root) return {};
    const {document} = this.window, into = [...this.docs.values()].find(candidate => candidate.window.document === FOCUSED.document) ?? this.root, focused = into.window.document;
    switch (method) {
      case 'Input.dispatchMouseEvent':
        this.browser.mouse.push({type: params.type, x: params.x, y: params.y, ...params.buttons === undefined ? {} : {buttons: params.buttons}, ...params.modifiers ? {modifiers: params.modifiers} : {}});
        // A test's hook on each pointer event (a page that changes when the button goes down, a dialog it opens).
        await this.browser.onMouse?.(params, this);
        if (params.type === 'mouseReleased') {
          const {element, doc} = this.hit(params.x, params.y);
          this.browser.clicks.push(element?.tagName?.toLowerCase());
          this.browser.frameClicks.push({frame: doc.id, tag: element?.tagName?.toLowerCase(), text: element?.textContent?.trim() ?? ''});
          element?.click?.();
        }
        return {};
      case 'Input.insertText': {
        const active = focused.activeElement;
        if (active && 'value' in active) {
          const start = active.selectionStart ?? active.value.length, end = active.selectionEnd ?? active.value.length;
          active.value = active.value.slice(0, start) + params.text + active.value.slice(end);
          active.dispatchEvent(new into.window.Event('input', {bubbles: true}));
        }
        return {};
      }
      case 'Input.dispatchKeyEvent':
        this.browser.keys.push(`${params.type}:${params.key}`);
        this.browser.keyModifiers.push(params.modifiers ?? 0);
        focused.activeElement?.dispatchEvent(new into.window.KeyboardEvent(params.type === 'keyUp' ? 'keyup' : 'keydown', {key: params.key, bubbles: true}));
        return {};
      case 'Page.navigate': {
        const frameId = this.root.id;
        if (params.url.includes('#') && params.url.split('#')[0] === this.url.split('#')[0]) {
          setTimeout(() => this.navigateWithinDocument(params.url), 0);
          return {frameId};
        }
        const loaderId = `L-${this.loads + 1}`;
        await this.browser.onNavigate?.(params.url, this);
        setTimeout(() => {
          if (this.browser.tabs.has(this.targetId)) this.navigate(params.url);
        }, this.browser.navigationDelays[params.url] ?? 0);
        return {frameId, loaderId};
      }
      case 'Page.captureScreenshot': {
        // What was drawn over the page when it was taken: annotatedScreenshot's labels (closed shadow root in Aux's world).
        const ann = this.root.world[Symbol.for('aux.annotations')];
        const annRoot = ann?.root ?? document.querySelector('aux-annotations')?.shadowRoot;
        const labels = [...annRoot?.querySelectorAll('span') ?? []].map(label => label.textContent);
        this.browser.shots.push({params, labels});
        return {data: Buffer.from('PNG stand-in').toString('base64')};
      }
      case 'Page.getLayoutMetrics': return {cssContentSize: {width: 1200, height: 40_000}};
      // The tab's cookies, as a test sets them (`tab.cookies`), for every URL asked.
      case 'Network.getCookies': return {cookies: this.cookies ?? []};
      case 'Network.getResponseBody': {
        const body = this.responseBodies?.get(params.requestId);
        if (!body) throw new Error('No resource with the identifier found');
        return body;
      }
      // A frame every 20 ms while the screencast runs, each acknowledged or not (the stand-in doesn't wait).
      case 'Page.startScreencast':
        clearInterval(this.screencast);
        this.browser.screencasts.push(params);
        // A still page sends no frames: a test sets `tab.still` to hold them.
        this.screencast = setInterval(() => !this.still && this.browser.emit(this, 'Page.screencastFrame', {data: Buffer.from(`JPEG ${this.frames = (this.frames ?? 0) + 1}`).toString('base64'), sessionId: this.frames, metadata: {timestamp: Date.now() / 1000}}), 20);
        this.screencast.unref?.();
        return {};
      case 'Page.stopScreencast':
        clearInterval(this.screencast);
        return {};
      case 'Page.printToPDF':
        this.browser.printed.push(params);
        return {data: Buffer.from('%PDF stand-in').toString('base64')};
      default: return {};
    }
  }
}

/** The stand-in browser: `connect(server, token)` opens and registers the profile's socket. */
export function standInBrowser({pages = {}, statuses = {}, frameDocuments = {}, isolate = true, navigationDelays = {}} = {}) {
  const browser = {pages, statuses, frameDocuments, isolate, navigationDelays, tabs: new Map(), sessions: new Map(), clicks: [], frameClicks: [], dialogAnswers: [], openedBy: new Map(), chosen: new Map(),
    // The profile's cookie store ({name, value, domain}), which the worker reads for an https address (worker/fetch-cookies.ts),
    // and a test's own servers that stand in for an https site over plain http.
    cookieJar: [], httpsStandIns: new Set(), screencasts: [], keys: [], keyModifiers: [], mouse: [], shots: [], printed: [], commands: [], next: 1, socket: null, task: null, history: [],
    /** Tasks the worker closed itself (a cancelled step, too many frames): fenced until the daemon's closure finishes them. */
    closingTasks: new Set()};
  /** A tab the user opened (not the agent): `active` and whether its window has focus, as Aux.listTabs reports them. */
  browser.openUserTab = (url, {active = false, focusedWindow, windowId = 7} = {}) => {
    const tab = new Tab(browser, `U${browser.next++}`, url);
    Object.assign(tab, {active, focusedWindow, windowId});
    browser.tabs.set(tab.targetId, tab);
    return tab;
  };
  /** The person chose `tab` for the chat (attached it to their message): the browser issues its document reference, the one
   * a task must name to attach a tab it did not open. */
  browser.choose = tab => {
    const reference = {targetId: tab.targetId, url: tab.url, documentCapability: randomUUID()};
    browser.chosen.set(tab.targetId, reference);
    return reference;
  };
  /** The browser moved a chosen tab's reference on with its document (the agent's own navigation), and tells the task. */
  browser.rebind = (tab, url) => {
    const reference = {targetId: tab.targetId, url, documentCapability: randomUUID()};
    browser.chosen.set(tab.targetId, reference);
    browser.emit(tab, 'Aux.tabReferenceRebound', reference);
    return reference;
  };
  /** A popup `opener` opens: the worker adopts it into each task that holds its opener (and that task's chat), as worker/tasks.ts
   * `adopt` does, and tells of it. */
  browser.openPopup = (opener, url) => {
    const popup = browser.openUserTab(url);
    for (const opened of browser.openedBy.values()) if (opened.has(opener.targetId)) opened.add(popup.targetId);
    browser.emit(opener, 'Target.targetCreated', {targetInfo: {targetId: popup.targetId, type: 'page', url: popup.url, title: '', openerId: opener.targetId}}, null);
    return popup;
  };
  browser.emit = (tab, method, params, sessionId = tab.sessionId) => {
    if (!browser.task) return;
    browser.socket.send(JSON.stringify({method: 'aux.browserActionEvent', taskId: browser.task.taskId, context: browser.task.context, event: {method, params, sessionId}}));
  };
  browser.answer = async command => {
    if (command.method === 'Aux.getBrowserActionContext') return CONTEXT;
    if (command.method === 'Aux.resolveBindingWindow') return {status: 'ok', windowId: 7, via: 'single-window', diagnostics: {windowCount: 1, windowCountByType: {normal: 1}, tabCount: browser.tabs.size}};
    // The extension's named calls: here the history ones (chrome.history.getVisits, search, deleteUrl).
    if (command.method === 'Aux.callExtensionMV3Api') {
      const {method, args: [given = {}] = []} = command.params;
      browser.commands.push(method);
      if (method === 'chrome.history.getVisits') return browser.history.filter(visit => visit.url === given.url).map(visit => ({visitTime: visit.visitTime}));
      if (method === 'chrome.history.search') return [...new Set(browser.history.filter(visit => visit.visitTime >= (given.startTime ?? 0)).map(visit => visit.url))].map(url => ({url}));
      if (method === 'chrome.history.deleteUrl') {
        browser.history = browser.history.filter(visit => visit.url !== given.url);
        return undefined;
      }
      throw new Error(`Chrome MV3 API method is not whitelisted: ${method}`);
    }
    if (command.method !== 'Aux.runBoundBrowserAction') return {};
    browser.task = command.params;
    const {method, params} = command.params.command, tabOf = id => browser.tabs.get(id);
    // A task the worker closed itself answers every command but the daemon's closure so (worker/tasks.ts `ERRORS.closing`),
    // and that closure finishes it.
    if (browser.closingTasks.has(command.params.taskId)) {
      if (method !== 'Aux.debuggerCloseTask') throw new Error('The browser task is closing.');
      browser.closingTasks.delete(command.params.taskId);
    }
    // A task may close or group only a tab it opened, or one its chat's earlier tasks opened (the worker's taskTabs, by
    // owner): worker/tasks.ts OWN_TABS_ONLY. A one-shot task that names no chat owns nothing it did not open.
    const {taskId, owner} = command.params, opened = id => browser.openedBy.get(taskId)?.has(id) || (!!owner && browser.openedBy.get(owner)?.has(id));
    // A close of a tab already gone says so before anything else, as the worker's does (tasks.ts); a tab that is there must be the task's chat's.
    if (method === 'Aux.controlTab' && params.action === 'close' && !browser.quitting && !tabOf(params.targetId)) return {action: 'close', closed: false, gone: true, targetId: params.targetId};
    if (['Aux.controlTab', 'Aux.ensureTabInAiTabsGroup'].includes(method) && !browser.quitting && !opened(params.targetId)) throw new Error('The target is outside its original task window or is not owned by this task.');
    // An attach names the browser's own reference for a tab the person chose, else it may take only a tab the task's chat
    // opened (worker/tasks.ts, attaching without a reference; relay.ts validating one), or one the daemon names as the chat's
    // own agent tab (`agentTab`: a browser_open surface), which is the task's and its chat's from then on.
    if (method === 'Aux.debuggerAttach' && params.reference === undefined && params.agentTab === true && owner && tabOf(params.targetId))
      for (const key of [taskId, owner]) browser.openedBy.set(key, new Set([...browser.openedBy.get(key) ?? [], params.targetId]));
    let minted;
    if (method === 'Aux.debuggerAttach' && params.reference === undefined && params.personTab === true && tabOf(params.targetId)) {
      if (!/^(?:https?|file):\/\//.test(tabOf(params.targetId).url) || tabOf(params.targetId).refusesReference) throw new Error('The tab isn\'t a web page of this profile that can be attached.');
      minted = params.reference = browser.choose(tabOf(params.targetId));
    }
    if (method === 'Aux.debuggerAttach' && tabOf(params.targetId) && (params.reference === undefined ? !opened(params.targetId) : JSON.stringify(params.reference) !== JSON.stringify(browser.chosen.get(params.targetId))))
      throw new Error(params.reference === undefined ? 'The target is outside its original task window or is not owned by this task.' : 'The native selected document reference is unavailable.');
    browser.commands.push(method === 'Aux.debuggerDispatch' ? params.method : method);
    switch (method) {
      case 'Aux.resolveBindingWindow': return {status: 'ok', windowId: 7, via: 'single-window', diagnostics: {windowCount: 1, windowCountByType: {normal: 1}, tabCount: browser.tabs.size}};
      case 'Aux.listTabs': return {items: [...browser.tabs.values()].map(tab => ({id: `tab:${tab.targetId}`, targetId: tab.targetId, url: tab.url, title: tab.window.document.title, faviconUrl: '', active: tab.active === true, windowId: tab.windowId ?? 7,
        ...tab.focusedWindow === undefined ? {} : {focusedWindow: tab.focusedWindow}}))};
      case 'Aux.createAgentTab': {
        const tab = new Tab(browser, `T${browser.next++}`, params.url);
        browser.tabs.set(tab.targetId, tab);
        for (const key of [taskId, owner].filter(Boolean)) browser.openedBy.set(key, new Set([...browser.openedBy.get(key) ?? [], tab.targetId]));
        return {tabId: browser.next, targetId: tab.targetId, windowId: 7};
      }
      case 'Aux.debuggerAttach': return tabOf(params.targetId) ? {sessionId: tabOf(params.targetId).sessionId, ...minted ? {reference: minted} : {}} : Promise.reject(new Error('The task tab is unavailable.'));
      case 'Aux.debuggerDispatch': {
        if (!ALLOWED_METHODS.has(params.method)) throw new Error(`Browser task method is unavailable: ${params.method}`);
        const tab = [...browser.tabs.values()].find(candidate => candidate.sessionId === params.sessionId), child = browser.sessions.get(params.sessionId);
        if (tab && tab.followsMoves) {
          // As the worker refuses a command a chosen tab's move came between (relay.ts `PageMoved`): coded, with the address.
          const moved = (dispatched, url) => Object.assign(new Error(dispatched
            ? `The page moved to ${url} while ${params.method} ran (often that call's own doing, such as a click it made), so its result could not be read back; what it did may have taken effect. Read the page as it is now before repeating it.`
            : `The page changed to ${url} before ${params.method} ran; nothing was done. Read the page as it is now, then go on.`),
          {code: dispatched ? 'AUX_PAGE_MOVED_AFTER_DISPATCH' : 'AUX_PAGE_MOVED_BEFORE_DISPATCH', data: {url, method: params.method}});
          // The tab moves on its own (a redirect, the person's click) just before a command `movesFirst.when` picks: that
          // command never reaches a document.
          const first = tab.movesFirst;
          if (first?.when(params.method, params.params ?? {})) {
            tab.movesFirst = undefined;
            tab.navigate(first.to);
            throw moved(false, first.to);
          }
          // A command the browser answers itself keeps its answer when the tab moves; a script whose document a navigation
          // replaced before its answer came has it withheld.
          const result = await tab.cdp(params.method, params.params), leaving = tab.leaving;
          if (!leaving || /^(?:Page\.(?:navigate|reload)|Input\.)/.test(params.method)) return result;
          clearTimeout(tab.leaveTimer);
          tab.leaving = undefined;
          tab.navigate(leaving);
          throw moved(true, leaving);
        }
        if (tab) return tab.cdp(params.method, params.params);
        if (child && browser.tabs.get(child.tab.targetId) === child.tab && child.tab.docs.get(child.doc.id) === child.doc) return child.tab.cdp(params.method, params.params, child.doc);
        throw new Error('The original task debugger session is unavailable.');
      }
      case 'Aux.controlTab':
        // Chromium refuses every extension function once the browser is quitting (bound-actions.ts BROWSER_QUITTING).
        if (browser.quitting) throw new Error('The browser is shutting down.');
        browser.tabs.delete(params.targetId);
        // The worker's answer (agent-extension worker/commands.ts).
        return {action: 'close', closed: true, targetId: params.targetId};
      case 'Aux.ownsTarget': return {owned: browser.tabs.has(params.targetId)};
      case 'Aux.fetchCookies': {
        const address = URL.parse(params.url);
        if (!address || address.username || address.password || (address.protocol !== 'https:' && !browser.httpsStandIns.has(address.origin))) throw new Error('Only an https address\u2019s cookies can be read.');
        // Reached by a cross-site redirect: only SameSite=None cookies, as the worker reads them then.
        return {cookie: browser.cookieJar.filter(cookie => address.hostname.endsWith(cookie.domain) && (params.crossSite !== true || cookie.sameSite === 'no_restriction'))
          .map(cookie => `${cookie.name}=${cookie.value}`).join('; ')};
      }
      case 'Aux.debuggerCloseTask': return {closed: true};
      // A tab that closed took its debugger with it: the worker dropped the attachment (relay.ts `onDetach`), so a later
      // detach of its session is refused, as the worker's is (relay.ts REFUSALS.session).
      case 'Aux.debuggerDetach':
        if (![...browser.tabs.values()].some(tab => tab.sessionId === params.sessionId) && !browser.sessions.has(params.sessionId)) throw new Error('The original task debugger session is unavailable.');
        return {};
      default: return {};
    }
  };
  /** `connectionId`: a worker that connects again (after a restart) registers a new one, as the real worker does. */
  browser.connect = async (server, token, {connectionId = 'standin'} = {}) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${token}`);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the stand-in socket did not open')); });
    const registered = new Promise(resolve => socket.addEventListener('message', function wait(event) {
      if (JSON.parse(event.data).method === 'registered') { socket.removeEventListener('message', wait); resolve(); }
    }));
    socket.addEventListener('message', async event => {
      const message = JSON.parse(event.data);
      // The bridge's heartbeat (every 5 s; a connection silent for 15 s is closed), answered as the extension does.
      if (message.method === 'ping') return socket.send(JSON.stringify({method: 'pong'}));
      if (message.method !== 'runCommand') return;
      try {
        socket.send(JSON.stringify({id: message.id, result: await browser.answer(message.command) ?? null}));
      } catch (error) {
        socket.send(JSON.stringify({id: message.id, result: null, error: error.message, ...error.code ? {code: error.code} : {}, ...error.data ? {data: error.data} : {}}));
      }
    });
    socket.send(JSON.stringify({method: 'register', connectionId, route: ROUTE}));
    browser.socket = socket;
    await registered;
    return browser;
  };
  browser.close = () => browser.socket?.close();
  return browser;
}
