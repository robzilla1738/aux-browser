import {randomUUID} from 'node:crypto';
import {Script} from 'node:vm';
import {fetchCoordinatorFor, sessionWatch, type FetchClient, type FetchPolicy, type PausedRequest, type WatchEvent, type WatchPhase} from './machines.ts';
import {dispatchWithin} from '../../browser/bound-actions.ts';
import {answerCoverage, askFirstReason, cardMessage, controlKey, DID_NOT_CONFIRM, followInstead, PAGE_CHANGED, READ_ONLY, READ_ONLY_SCRIPT, Refusal, type Command, type ControlFacts} from './rules.ts';

/** The client Ask first wraps: the chat's bound CDP client's `send` (browser/bound-actions.ts). */
export interface CdpClient {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, options?: import('../../browser/bound-actions.ts').DispatchOptions): Promise<unknown>;
}
export interface Card {id: string; title: string; message: string; offerAlways?: boolean; site?: string; artifact?: {type: 'screenshot'; path: string; alt: string}}
export type AlwaysGrant = {kind: 'action' | 'network'; host: string};
export interface AskFirstContext {
  /** On for this chat now: it exists, `finalConfirm` is set, it is not Read only and not headless (5). */
  active(): boolean;
  /** The chat is Read only now: it reads and navigates, and no input of the agent's reaches a page. */
  readOnly(): boolean;
  /** The REPL step and tool call the command belongs to. */
  step(): {stepId: string; toolCallId: string; signal?: AbortSignal} | undefined;
  /** Raises the card (a suspension of kind `action-confirmation`, one at a time per chat) and waits for the answer. */
  ask?(card: Card, signal?: AbortSignal): Promise<{confirmed: true; always?: boolean} | {confirmed: false; instruction?: string}>;
  /** Whether the person already gave a lasting "Do not ask again" grant for this site/host in this chat. */
  alwaysAllowed?(grant: AlwaysGrant): boolean;
  /** Persists a lasting "Do not ask again" grant when the person checked it on a confirmation card. */
  grantAlways?(grant: AlwaysGrant): void;
  /** Writes the screenshot inside the boundary to the chat's `artifacts/.confirm/confirm-<last 12 of the id>.png`; answers its path. */
  saveScreenshot(cardId: string, png: Buffer): Promise<string>;
  /** Aux's own fixed page reads, by exact text (5.6a 5; `ownScripts().isOwn` in rules.ts): never looked at. */
  ownScript(source: string): boolean;
  /** The page's host for a session. */
  host(sessionId: string | undefined): Promise<string>;
  /** Called once per session watch on an illegal state-machine move in production (5.5). */
  onIllegalWatch?(from: WatchPhase, event: WatchEvent): void;
}

export const CARD_TITLE = 'Confirm before Aux continues', SCREENSHOT_ALT = 'The page Aux is about to act on';
/** The isolated world Aux's page script runs in (browser/world.ts): a call into it is Aux's own (5.6a 5). */
export const AUX_WORLD = 'aux-page-script';
/** Aux's isolated worlds (the page script's, the pointer it draws, the WebMCP listing's): only Aux's own script is sent
 * into one, so script sent there is not looked at. The agent's functions are never among it (browser/world.ts). */
const OWN_WORLDS: ReadonlySet<unknown> = new Set([AUX_WORLD, 'aux-pointer', 'aux-webmcp']);
export const NO_TASK = 'This action needs your confirmation, and no task is here to ask.';

/** One of Aux's page functions that acts for the agent (a click made in the page, an event sent, a value set): `facts`
 * reads the control it acts on. `input` is filling in, which only a Read only chat refuses. */
export type PageAct = {kind: 'input'} | (Exclude<Command, {kind: 'script'}> & {facts?(): Promise<ControlFacts | null>});
// What the browser layer says of the script it sends, on the very params it sends (5.6). A REPL step never holds these
// objects, so agent code cannot claim a mark; script with none is the agent's, and is taken to act.
const marks = new WeakMap<object, 'own' | 'call' | PageAct>();
/** How long a card waits for its picture of the page. */
const CARD_SHOT_MS = 5000;
/** Aux's own script outside its isolated worlds: not looked at. */
export const auxScript = <P extends object>(params: P): P => (marks.set(params, 'own'), params);
/** The agent's function, called: an expression, so it can be run as a read first. */
export const agentCall = <P extends object>(params: P): P => (marks.set(params, 'call'), params);
/** Aux's own page function that acts: looked at as the act it is. */
export const pageAct = <P extends object>(params: P, act: PageAct): P => (marks.set(params, act), params);

/** Run in the page around the agent's call under the side-effect check: its answer as text made inside the check, so
 * nothing of the agent's (a getter on what it returns or throws) runs once the check is over. A value that settles later
 * is not one the check covers. */
const READ_PROBE = String(function auxRead(run: () => unknown) {
  try {
    const value = run() as {then?: unknown} | null | undefined;
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') return '{"later":true}';
    const text = JSON.stringify(value);
    return text === undefined ? '{}' : '{"value":' + text + '}';
  } catch (error) {
    try {
      const thrown = error as {name?: unknown; message?: unknown} | null | undefined;
      const told = thrown !== null && typeof thrown === 'object' && typeof thrown.message === 'string' ? (thrown.message ? thrown.name + ': ' + thrown.message : '' + thrown.name)
        : typeof thrown === 'string' ? thrown : 'The page script failed.';
      return '{"error":' + JSON.stringify(told) + '}';
    } catch {
      return '{"error":"The page script failed."}';
    }
  }
});
/** Whether the text is expressions and nothing more, so that set between brackets it cannot close them and run outside
 * the probe: it compiles as the items of an array. Compiled here, never run. */
const contained = (text: string) => {
  try {
    new Script(`[\n${text}\n]`);
    return true;
  } catch {
    return false;
  }
};
type ScriptReply = {result?: {value?: unknown}; exceptionDetails?: {text?: string; exception?: {description?: string}}};

/**
 * Read in the page: the control at a point, or the focused one, followed into shadow roots and same-origin frames; its
 * facts as 5.1 lists them. Runs as Aux's own script.
 */
export const FACTS_FUNCTION = String(function auxControlFacts(this: Element | undefined, point: {x: number; y: number} | null) {
  const PAYMENT_AUTOCOMPLETE = /^cc-(?:name|given-name|additional-name|family-name|number|exp|exp-month|exp-year|csc|type)$/;
  const PAYMENT_FIELD = /\b(?:cc (?:num(?:ber)?|name|exp(?:ir(?:y|ation))?|csc|cvc|cvv|type|code)|(?:credit|debit|payment) card|card (?:num(?:ber)?|no|exp(?:ir(?:y|ation))?|holder|cvv|cvc|csc|code|sec(?:urity)?)|cvv2?|cvc2?|iban|routing (?:num(?:ber)?|no|code))\b/i;
  const fieldWords = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-zA-Z0-9]+/g, ' ').trim();
  const isPaymentField = (field: HTMLInputElement) => {
    const tokens = (field.getAttribute('autocomplete') ?? field.autocomplete ?? '').toLowerCase().trim().split(/\s+/);
    if (tokens.some(token => PAYMENT_AUTOCOMPLETE.test(token))) return true;
    return PAYMENT_FIELD.test(`${fieldWords(field.getAttribute('name') ?? field.name ?? '')} ${fieldWords(field.getAttribute('id') ?? field.id ?? '')}`);
  };
  let doc: Document = document, at = point, element: Element | null = this instanceof Element ? this : at ? doc.elementFromPoint(at.x, at.y) : doc.activeElement;
  for (let depth = 0; depth < 8 && element; depth++) {
    const root = (element as Element & {shadowRoot?: ShadowRoot | null}).shadowRoot;
    if (root) {
      const inner = at ? root.elementFromPoint(at.x, at.y) : root.activeElement;
      if (inner && inner !== element) { element = inner; continue; }
    }
    if (element.tagName === 'IFRAME') {
      let inner: Document | null = null;
      try { inner = (element as HTMLIFrameElement).contentDocument; } catch { inner = null; }
      if (inner) {
        const box = element.getBoundingClientRect();
        at = at && {x: at.x - box.left, y: at.y - box.top};
        doc = inner;
        element = at ? inner.elementFromPoint(at.x, at.y) : inner.activeElement;
        continue;
      }
    }
    break;
  }
  const up = (node: Element | null): Element | null => (node?.parentElement ?? ((node?.getRootNode() as ShadowRoot | undefined)?.host ?? null));
  let control: Element | null = element;
  const isControl = (node: Element) => /^(BUTTON|INPUT|A|SELECT|TEXTAREA|IFRAME)$/.test(node.tagName) || node.getAttribute('role') === 'button' || node.getAttribute('role') === 'textbox'
    || (node as HTMLElement).isContentEditable;
  while (control && !isControl(control)) control = up(control);
  if (!control) control = element;
  if (!control) return null;
  const html = control as HTMLElement & {form?: HTMLFormElement | null; type?: string; value?: string};
  const form = html.form ?? control.closest('form');
  const fields = form ? [...form.querySelectorAll('input,select,textarea')] as HTMLInputElement[] : [];
  const tag = control.tagName.toLowerCase(), type = (control.getAttribute('type') ?? (tag === 'button' ? 'submit' : '')).toLowerCase();
  const textLike = tag === 'textarea' || (tag === 'input' && !/^(submit|button|image|reset|checkbox|radio|file|hidden|range|color)$/.test(type));
  // aria-label, title, value and text, joined by single spaces, whitespace collapsed, cut to 200 characters (5.6a 1).
  const label = [control.getAttribute('aria-label'), control.getAttribute('title'), tag === 'input' ? html.value : '', (control as HTMLElement).innerText ?? control.textContent]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return {tag, ...type ? {type} : {}, ...control.getAttribute('role') ? {role: control.getAttribute('role')} : {}, inForm: !!form, ...form ? {formMethod: (form.getAttribute('method') || 'get').toLowerCase()} : {},
    editable: textLike || html.isContentEditable === true, formHasPassword: fields.some(field => field.type === 'password'),
    formHasPayment: fields.some(isPaymentField), label,
    ...tag === 'iframe' ? {iframe: {src: control.getAttribute('src') ?? '', title: control.getAttribute('title') ?? ''}} : {}};
});

/** Wraps the client: commands Ask first looks at wait for their card, and are refused in a Read only chat; everything
 * else passes straight through. A client with events also carries its Fetch coordinator as `auxFetch` (`entry-hooks.md`
 * A7), shared with site limits. */
export function askFirstClient<C extends CdpClient>(client: C, context: AskFirstContext, now: () => number = Date.now): C & {auxFetch?: ReturnType<typeof fetchCoordinatorFor>} {
  const coverage = answerCoverage(now), ownContexts = new Set<string>(), alwaysActions = new Set<string>(), alwaysNetwork = new Set<string>();
  type Target = {point: {x: number; y: number} | null} | {read(): Promise<ControlFacts | null>};
  /** A command that puts input into a page: `command` when Ask first judges it, `script` the agent's own text, `call`
   * when that text may be run as a read first. */
  type Looked = {command?: Command; target?: Target; script?: string; call?: boolean};
  // Each read and capture a command makes on its way goes with that command's options: a page's dialog lets them go too.
  type Options = import('../../browser/bound-actions.ts').DispatchOptions | undefined;
  const facts = async (sessionId: string | undefined, target: Target, options: Options): Promise<ControlFacts | null> => {
    try {
      if ('read' in target) return await target.read();
      const reply = await client.send('Runtime.evaluate', {expression: `(${FACTS_FUNCTION}).call(undefined, ${JSON.stringify(target.point)})`, returnByValue: true}, sessionId, options);
      return ((reply as {result?: {value?: ControlFacts | null}}).result?.value) ?? null;
    } catch {
      return null;
    }
  };
  /** The command as input to a page, with where its control is; undefined for everything else. */
  const lookAt = (method: string, params: Record<string, unknown>, sessionId: string | undefined): Looked | undefined => {
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type !== 'mousePressed' && params.type !== 'mouseReleased') return undefined;
      return params.type === 'mousePressed' && (params.button ?? 'left') === 'left'
        ? {command: {kind: 'press'}, target: {point: {x: Number(params.x), y: Number(params.y)}}} : {};
    }
    if (method === 'Input.dispatchKeyEvent') {
      const down = params.type === 'keyDown' || params.type === 'rawKeyDown';
      const actionKey = params.key === 'Enter' || params.key === ' ';
      return down && actionKey ? {command: {kind: 'key', key: params.key as 'Enter' | ' '}, target: {point: null}} : {};
    }
    if (method === 'Input.insertText') return {};
    if (method === 'Page.handleJavaScriptDialog') {
      const mark = marks.get(params);
      return params.accept !== true || mark === 'own' ? undefined : {command: typeof mark === 'object' && mark.kind === 'dialog' ? mark : {kind: 'dialog', message: ''}};
    }
    const source = method === 'Runtime.evaluate' ? params.expression : method === 'Runtime.callFunctionOn' ? params.functionDeclaration : undefined;
    if (typeof source !== 'string') return undefined;
    const mark = marks.get(params);
    if (typeof mark === 'object') {
      if (mark.kind === 'input') return {};
      const {facts: read, ...command} = mark;
      return {command, ...read ? {target: {read}} : {}};
    }
    if (mark === 'own' || ownContexts.has(`${sessionId}:${params.contextId}`) || context.ownScript(source)) return undefined;
    return {command: {kind: 'script'}, script: source, call: mark === 'call'};
  };
  /** The agent's call run as a read: its reply when it came through the side-effect check (its value, or what it threw),
   * undefined when the check stopped it or its value settles later. Such a run leaves nothing behind, so it is the run. */
  const asRead = async (method: string, source: string, params: Record<string, unknown>, sessionId: string | undefined, options: Options): Promise<ScriptReply | undefined> => {
    if (!contained(source)) return undefined;
    const call = method === 'Runtime.evaluate' ? {expression: `(${READ_PROBE})(() => (\n${source}\n))`}
      : {functionDeclaration: `function (...given) { return (${READ_PROBE})(() => (\n${source}\n).apply(this, given)); }`};
    const reply = await client.send(method, {...params, ...call, throwOnSideEffect: true, awaitPromise: false, returnByValue: true}, sessionId, options) as ScriptReply;
    // What does not compile ran nothing: the script's own failure.
    if (reply.exceptionDetails) return /^SyntaxError\b/.test(reply.exceptionDetails.exception?.description ?? '') ? reply : undefined;
    if (typeof reply.result?.value !== 'string') return undefined;
    const read = JSON.parse(reply.result.value) as {value?: unknown; error?: string; later?: boolean};
    if (read.later) return undefined;
    return read.error === undefined ? {result: {value: read.value}} : {exceptionDetails: {text: 'Uncaught', exception: {description: read.error}}};
  };
  /** The card's picture of the page, or none when the page doesn't draw one within CARD_SHOT_MS (a dialog holds it): the
   * capture is let go then, never cancelled, which would close the chat's browser task. */
  const screenshot = async (id: string, sessionId?: string, options?: Options): Promise<Card['artifact']> => {
    let shot: {data?: string} | undefined;
    const late = AbortSignal.timeout(CARD_SHOT_MS);
    try {
      shot = await client.send('Page.captureScreenshot', {format: 'png'}, sessionId && rootOf(sessionId),
        dispatchWithin(CARD_SHOT_MS, options?.release ? AbortSignal.any([options.release, late]) : late)) as {data?: string};
    } catch {
      return undefined;
    }
    if (!shot?.data) return undefined;
    const path = await context.saveScreenshot(id, Buffer.from(shot.data, 'base64'));
    return {type: 'screenshot', path, alt: SCREENSHOT_ALT};
  };
  const ask = async ({command, target, script}: Looked & {command: Command}, sessionId: string | undefined, options: Options) => {
    const step = context.step();
    const host = await context.host(sessionId);
    const read = target ? await facts(sessionId, target, options) : null;
    const reason = askFirstReason(command, read, host);
    if (!reason) return false;
    step?.signal?.throwIfAborted();
    // A script is known again by its text, a dialog by what it asks, a control by its facts.
    const keyOf = (control: ControlFacts | null) => command.kind === 'dialog' ? JSON.stringify([host, 'dialog', command.message])
      : script === undefined ? controlKey(control, host) : JSON.stringify([host, script]);
    const key = keyOf(read);
    if (alwaysActions.has(key) || (host && context.alwaysAllowed?.({kind: 'action', host}) === true)) return true;
    const covered = step ? coverage.covered(step.stepId, step.toolCallId, key) : undefined;
    if (covered === 'confirmed') return true;
    if (covered === 'refused') throw new Refusal(DID_NOT_CONFIRM);
    if (!context.ask || !step) throw new Refusal(NO_TASK);
    const id = `${step.toolCallId}_confirm_${randomUUID().replaceAll('-', '')}`;
    // A page showing a dialog draws nothing new: the card shows the dialog's own words instead.
    const artifact = command.kind === 'dialog' ? undefined : await screenshot(id, sessionId, options);
    step.signal?.throwIfAborted();
    const answer = await context.ask({id, title: CARD_TITLE, message: cardMessage(reason, host), offerAlways: true, ...host ? {site: host} : {}, ...artifact ? {artifact} : {}}, step.signal);
    if (!answer.confirmed) {
      coverage.cancel(step.stepId, key);
      throw new Refusal(answer.instruction ? followInstead(answer.instruction) : DID_NOT_CONFIRM);
    }
    // The page may have changed while the card waited (A-32): the control is read again and must be the one confirmed.
    if (target && !coverage.stillTheSame(key, keyOf(await facts(sessionId, target, options)))) throw new Refusal(PAGE_CHANGED);
    step.signal?.throwIfAborted();
    coverage.confirm(step.toolCallId, key);
    if (answer.always) {
      alwaysActions.add(key);
      if (host) context.grantAlways?.({kind: 'action', host});
    }
    return true;
  };
  // 5.4's request watch: while a looked input or script command runs, and briefly afterwards, the page's Fetch
  // domain is held through the same coordinator site limits use. Network.requestWillBeSent supplies the initiator a
  // paused Fetch request does not carry; a paused request waits up to 300 ms for it.
  const SEND_TYPES: ReadonlySet<string> = new Set(['Document', 'XHR', 'Fetch', 'Ping', 'EventSource', 'CSPViolationReport', 'Other']);
  const IMAGE_TYPES: ReadonlySet<string> = new Set(['Image']);
  const SAFE_DOCUMENT = new Set(['GET', 'HEAD', 'OPTIONS']);
  const NETWORK_INITIATOR_WAIT_MS = 300;
  const FINISH_WATCH_ADAPTIVE_MS = 16, FINISH_WATCH_PENDING_MS = 150;
  type RequestInfo = {initiator?: {type?: string; stack?: {callFrames?: {url?: string}[]}}; documentURL?: string};
  const parentOf = new Map<string, string>(), childKinds = new Map<string, string>(), requestInfo = new Map<string, RequestInfo>();
  const requestWaiters = new Map<string, Set<(info: RequestInfo) => void>>();
  type Hold = {release?: () => Promise<void>; ready?: Promise<void>};
  type Decision = {confirmed: boolean; instruction?: string};
  type Step = ReturnType<AskFirstContext['step']>;
  type DecisionScope = {step: Step; decisions: Map<string, Decision>; asking: Map<string, Promise<Decision>>};
  const newScope = (step?: Step): DecisionScope => ({step, decisions: new Map(), asking: new Map()});
  const sameStep = (a: Step, b: Step) => !!a && !!b && a.stepId === b.stepId && a.toolCallId === b.toolCallId && a.signal === b.signal;
  type WatchedCommandState = {startedAt: number; pending: Set<Promise<unknown>>; scope: DecisionScope; sawActivity?: boolean; refused?: boolean; denial?: Decision};
  type WatchedCommand = {family: Family; command: WatchedCommandState; partialGesture?: boolean};
  type Family = {
    sessions: Set<string>;
    holds: Map<string, Hold>;
    imageHolds: Map<string, Hold>;
    watch: ReturnType<typeof sessionWatch>;
    policy: FetchPolicy;
    imagePolicy: FetchPolicy;
    commands: WatchedCommandState[];
    wakeWaiters: Set<() => void>;
    latestScope: DecisionScope;
    trustedUntil: number;
    scriptRunning: number;
  };
  const families = new Map<string, Family>();
  const eventsClient = typeof (client as unknown as FetchClient).onEvent === 'function' ? client as unknown as FetchClient : undefined;
  const rootOf = (sessionId: string) => {
    let root = sessionId;
    for (let depth = 0; parentOf.has(root) && depth < 32; depth++) root = parentOf.get(root)!;
    return root;
  };
  const wakeFamily = (family: Family | undefined) => {
    if (!family?.wakeWaiters.size) return;
    for (const wake of [...family.wakeWaiters]) wake();
  };
  /** The paused request's network event, awaited event-driven (0 ms wakeup on `Network.requestWillBeSent`, 300 ms cap). */
  const initiatorOf = (event: PausedRequest): Promise<RequestInfo | undefined> => {
    const key = `${event.sessionId}:${event.networkId || event.requestId}`;
    const existing = requestInfo.get(key);
    if (existing) return Promise.resolve(existing);
    return new Promise<RequestInfo | undefined>(resolve => {
      let settled = false;
      const done = (info: RequestInfo | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = requestWaiters.get(key);
        if (set) {
          set.delete(onArrive);
          if (!set.size) requestWaiters.delete(key);
        }
        resolve(info);
      };
      const onArrive = (info: RequestInfo) => done(info);
      let set = requestWaiters.get(key);
      if (!set) requestWaiters.set(key, set = new Set());
      set.add(onArrive);
      const timer = setTimeout(() => done(requestInfo.get(key)), NETWORK_INITIATOR_WAIT_MS);
      timer.unref?.();
    });
  };
  /** Two addresses on the same site: the same host, or the same last two labels of it (`api.example.com`, `example.com`). */
  const sameSite = (url: string, documentUrl: string | undefined) => {
    try {
      const a = new URL(url).hostname, b = new URL(documentUrl ?? '').hostname, site = (host: string) => host.split('.').slice(-2).join('.');
      return !!a && (a === b || (a.includes('.') && site(a) === site(b)));
    } catch {
      return false;
    }
  };
  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  };
  /** One network card per command and host. Confirm covers the same host for that command; anything else refuses it. */
  const askNetwork = async (scope: DecisionScope, event: PausedRequest): Promise<Decision> => {
    const step = scope.step;
    if (!step || step.signal?.aborted || !sameStep(step, context.step())) return {confirmed: false};
    const host = hostOf(event.request.url), key = host || event.request.url;
    if (alwaysNetwork.has(key) || (host && context.alwaysAllowed?.({kind: 'network', host}) === true)) return {confirmed: true};
    const known = scope.decisions.get(key);
    if (known !== undefined) return known;
    const pending = scope.asking.get(key);
    if (pending) return pending;
    const asking = (async (): Promise<Decision> => {
      if (context.ask) {
        const id = `${step.toolCallId}_confirm_${randomUUID().replaceAll('-', '')}`;
        const artifact = await screenshot(id, event.sessionId);
        step.signal?.throwIfAborted();
        if (!sameStep(step, context.step())) return {confirmed: false};
        const answer = await context.ask({id, title: CARD_TITLE, message: `This sends data to ${host || event.request.url}.`,
          offerAlways: true, ...host ? {site: host} : {}, ...artifact ? {artifact} : {}}, step.signal);
        if (step.signal?.aborted || !sameStep(step, context.step())) return {confirmed: false};
        const decision: Decision = answer.confirmed ? {confirmed: true} : {confirmed: false, ...(answer.instruction ? {instruction: answer.instruction} : {})};
        scope.decisions.set(key, decision);
        if (answer.confirmed && answer.always) {
          alwaysNetwork.add(key);
          if (host) context.grantAlways?.({kind: 'network', host});
        }
        return decision;
      }
      const refused: Decision = {confirmed: false};
      scope.decisions.set(key, refused);
      return refused;
    })();
    scope.asking.set(key, asking);
    try {
      return await asking;
    } finally {
      if (scope.asking.get(key) === asking) scope.asking.delete(key);
    }
  };
  /** Whether this request came out of the agent's script, by 5.4's initiator rules. */
  const agentsOwn = (family: Family, event: PausedRequest, info: Awaited<ReturnType<typeof initiatorOf>>) => {
    const frames = info?.initiator?.stack?.callFrames ?? [];
    if (frames.some(frame => !frame?.url)) return true;
    if (family.commands.length > 0 && (childKinds.get(event.sessionId) ?? '').includes('worker')) return true;
    if (!info?.initiator && (family.scriptRunning > 0 || family.commands.length > 0 || family.watch.phase === 'holding')) return true;
    return info?.initiator?.type === 'script' && frames.length === 0 && ['XHR', 'Fetch', 'Ping'].includes(event.resourceType);
  };
  const judgeNetworkInner = async (family: Family, scope: DecisionScope, event: PausedRequest): Promise<{verdict: 'continue' | 'fail'; decision?: Decision}> => {
    const info = await initiatorOf(event), method = event.request.method.toUpperCase();
    if (event.resourceType === 'Document' && !SAFE_DOCUMENT.has(method) && now() >= family.trustedUntil) {
      const decision = await askNetwork(scope, event);
      return {verdict: decision.confirmed ? 'continue' : 'fail', decision};
    }
    if (!agentsOwn(family, event, info)) return {verdict: 'continue'};
    if (event.resourceType === 'Image' && family.scriptRunning === 0) return {verdict: 'continue'};
    if (event.resourceType === 'Document' && SAFE_DOCUMENT.has(method)) return {verdict: 'continue'};
    if (SAFE_DOCUMENT.has(method) && sameSite(event.request.url, (info as {documentURL?: string} | undefined)?.documentURL)) return {verdict: 'continue'};
    const decision = await askNetwork(scope, event);
    return {verdict: decision.confirmed ? 'continue' : 'fail', decision};
  };
  /** A paused request belongs to every command still in flight, so each command's result waits for its answer. */
  const judgeNetwork = (family: Family, event: PausedRequest): Promise<'continue' | 'fail'> => {
    const active = [...family.commands];
    const scope = active.at(-1)?.scope ?? family.latestScope;
    const judgement = judgeNetworkInner(family, scope, event);
    for (const command of active) {
      command.sawActivity = true;
      command.pending.add(judgement);
      void judgement.then(({verdict, decision}) => {
        command.pending.delete(judgement);
        if (verdict === 'fail') {
          command.refused = true;
          if (decision && !command.denial) command.denial = decision;
        }
      }, () => {
        command.pending.delete(judgement);
        command.refused = true;
      });
    }
    wakeFamily(family);
    return judgement.then(({verdict}) => verdict);
  };

  const familyFor = (sessionId: string): Family => {
    const root = rootOf(sessionId);
    let family = families.get(root);
    if (family) {
      family.sessions.add(sessionId);
      return family;
    }
    const sessions = new Set([root]);
    for (const child of parentOf.keys()) if (rootOf(child) === root) sessions.add(child);
    family = {sessions, holds: new Map(), imageHolds: new Map(), commands: [], wakeWaiters: new Set(), latestScope: newScope(), trustedUntil: 0, scriptRunning: 0,
      policy: undefined as never, imagePolicy: undefined as never, watch: undefined as never};
    family.policy = {name: 'ask', types: SEND_TYPES, judge: event => judgeNetwork(family!, event)};
    family.imagePolicy = {name: 'ask', types: IMAGE_TYPES, judge: event => judgeNetwork(family!, event)};
    family.watch = sessionWatch({
      turnRunning: () => { const current = context.step(); return current !== undefined && !current.signal?.aborted; },
      release: () => releaseFamily(family!),
      ...context.onIllegalWatch ? {onIllegal: context.onIllegalWatch} : {},
    });
    families.set(root, family);
    return family;
  };
  const acquireSession = (family: Family, holds: Map<string, Hold>, policy: FetchPolicy, sessionId: string): Promise<void> => {
    if (!eventsClient) return Promise.resolve();
    const existing = holds.get(sessionId);
    if (existing) return existing.ready ?? Promise.resolve();
    const coordinator = wrapped.auxFetch;
    if (!coordinator) return Promise.resolve();
    const hold: Hold = {};
    holds.set(sessionId, hold);
    hold.ready = (async () => {
      const release = await coordinator.hold(sessionId, policy).catch(() => undefined);
      if (!release) {
        if (holds.get(sessionId) === hold) holds.delete(sessionId);
        return;
      }
      if (holds.get(sessionId) !== hold) {
        await release().catch(() => undefined);
        return;
      }
      hold.release = release;
    })();
    return hold.ready;
  };
  const acquireFamily = async (family: Family, holds: Map<string, Hold>, policy: FetchPolicy) => {
    await Promise.all([...family.sessions].map(sessionId => acquireSession(family, holds, policy, sessionId)));
  };
  const releaseSession = (family: Family, holds: Map<string, Hold>, sessionId: string) => {
    const hold = holds.get(sessionId);
    holds.delete(sessionId);
    if (hold?.release) void hold.release().catch(() => undefined);
  };
  const releaseHolds = (family: Family, holds: Map<string, Hold>) => {
    for (const sessionId of [...holds.keys()]) releaseSession(family, holds, sessionId);
  };
  function releaseFamily(family: Family) {
    releaseHolds(family, family.holds);
    releaseHolds(family, family.imageHolds);
  }
  /** Starts the watch for a command Ask first is allowing into the page. */
  const startWatch = async (looked: Looked, method: string, params: Record<string, unknown>, sessionId: string | undefined): Promise<WatchedCommand | undefined> => {
    if (!eventsClient || !sessionId || !context.active()) return undefined;
    const family = familyFor(sessionId);
    const phase = () => family.watch.phase;
    if (phase() === 'closed') return undefined;
    await acquireFamily(family, family.holds, family.policy);
    if (phase() === 'closed') {
      releaseFamily(family);
      return undefined;
    }
    // A press and its release are one gesture: only a fresh acted command starts a fresh one-card-per-host scope,
    // without clearing any earlier concurrent command's isolated scope.
    const step = context.step();
    const scope = looked.command || !sameStep(family.latestScope.step, step) ? (family.latestScope = newScope(step)) : family.latestScope;
    const command: WatchedCommandState = {startedAt: Date.now(), pending: new Set(), scope};
    family.commands.push(command);
    family.watch.commandStarted();
    // First half of a press+release click or key chord: Fetch stays held through `lingering` until the release finishes,
    // so we don't pay a 150 ms sleep between `mousePressed` and `mouseReleased` when no request started on press.
    const partialGesture = (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed')
      || (method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown'));
    return {family, command, partialGesture};
  };
  /** 5.4's answer window: flushes synchronous pauses immediately, skips the sleep on the first half of a compound
   * press+release gesture (Fetch remains held across the gesture), and wakes immediately on request/navigation events
   * instead of paying an unconditional 150 ms sleep per CDP input event. */
  const finishWatch = async (watched: WatchedCommand, agentScriptRan: boolean, rethrowRefusal = true) => {
    const {family, command, partialGesture} = watched;
    const waitBriefly = (ms: number) => new Promise<void>(resolve => {
      if (ms <= 0 || command.pending.size > 0) return resolve();
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        family.wakeWaiters.delete(wake);
        resolve();
      };
      family.wakeWaiters.add(wake);
      const timer = setTimeout(wake, ms);
      timer.unref?.();
    });
    try {
      if (rethrowRefusal) {
        // Yield once so synchronous `Fetch.requestPaused` handlers emitted during `client.send` enter `command.pending`.
        await new Promise<void>(resolve => setImmediate(resolve));
        if (!partialGesture && command.pending.size === 0) {
          const budget = command.sawActivity ? FINISH_WATCH_PENDING_MS : FINISH_WATCH_ADAPTIVE_MS;
          const wait = Math.max(0, budget - (Date.now() - command.startedAt));
          if (wait > 0) await waitBriefly(wait);
          if (command.sawActivity && command.pending.size === 0) {
            const extra = Math.max(0, FINISH_WATCH_PENDING_MS - (Date.now() - command.startedAt));
            if (extra > 0) await waitBriefly(extra);
          }
        }
      }
      while (command.pending.size) await Promise.allSettled([...command.pending]);
    } finally {
      family.commands = family.commands.filter(item => item !== command);
      family.watch.commandEnded({agentScriptRan});
    }
    if (rethrowRefusal && command.refused) {
      const instruction = command.denial?.instruction;
      throw new Refusal(instruction ? followInstead(instruction) : DID_NOT_CONFIRM);
    }
  };

  const wrapped = Object.create(client) as C & {auxFetch?: ReturnType<typeof fetchCoordinatorFor>};
  let stopEvents: (() => void) | undefined;
  if (eventsClient) {
    wrapped.auxFetch = fetchCoordinatorFor(eventsClient);
    stopEvents = eventsClient.onEvent(({method, params, sessionId}) => {
      const values = (params ?? {}) as Record<string, unknown>;
      if (method === 'Target.attachedToTarget' && sessionId && typeof values.sessionId === 'string') {
        const child = values.sessionId;
        parentOf.set(child, sessionId);
        childKinds.set(child, String((values.targetInfo as {type?: string} | undefined)?.type ?? ''));
        const family = families.get(rootOf(sessionId));
        if (family) {
          family.sessions.add(child);
          if (family.watch.phase !== 'idle' && family.watch.phase !== 'closed') void acquireSession(family, family.holds, family.policy, child);
          if (family.scriptRunning > 0 && family.watch.phase !== 'closed') void acquireSession(family, family.imageHolds, family.imagePolicy, child);
        }
        return;
      }
      if (method === 'Target.detachedFromTarget') {
        const detached = typeof values.sessionId === 'string' && values.sessionId ? values.sessionId : sessionId;
        if (!detached) return;
        const root = rootOf(detached);
        const family = families.get(root);
        const gone = new Set<string>([detached]);
        let grew = true;
        while (grew) {
          grew = false;
          for (const [child, parent] of parentOf) {
            if (gone.has(parent) && !gone.has(child)) {
              gone.add(child);
              grew = true;
            }
          }
        }
        for (const id of gone) {
          parentOf.delete(id);
          childKinds.delete(id);
          for (const key of ownContexts) if (key.startsWith(`${id}:`)) ownContexts.delete(key);
          for (const key of requestInfo.keys()) if (key.startsWith(`${id}:`)) requestInfo.delete(key);
          for (const key of requestWaiters.keys()) if (key.startsWith(`${id}:`)) requestWaiters.delete(key);
        }
        if (family) {
          if (detached === root) {
            wakeFamily(family);
            for (const id of family.sessions) {
              parentOf.delete(id);
              childKinds.delete(id);
            }
            family.sessions.clear();
            families.delete(root);
            family.watch.detach();
          } else {
            for (const id of gone) {
              family.sessions.delete(id);
              releaseSession(family, family.holds, id);
              releaseSession(family, family.imageHolds, id);
            }
          }
        }
        return;
      }
      if (!sessionId) return;
      const key = `${sessionId}:${String(values.requestId ?? '')}`;
      if (method === 'Network.requestWillBeSent') {
        const info = values as RequestInfo;
        requestInfo.set(key, info);
        if (requestInfo.size > 4096) requestInfo.delete(requestInfo.keys().next().value!);
        const waiters = requestWaiters.get(key);
        if (waiters) {
          requestWaiters.delete(key);
          for (const wake of [...waiters]) wake(info);
        }
        const family = families.get(rootOf(sessionId));
        if (family) {
          for (const cmd of family.commands) cmd.sawActivity = true;
        }
      } else if (method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
        const family = families.get(rootOf(sessionId));
        if (family) {
          for (const cmd of family.commands) cmd.sawActivity = true;
          wakeFamily(family);
        }
      } else if ((method === 'Network.loadingFinished' || method === 'Network.loadingFailed') && values.requestId) requestInfo.delete(key);
    });
  }
  const closeable = client as unknown as {close?: () => unknown};
  if (typeof closeable.close === 'function') {
    const close = closeable.close.bind(client);
    (wrapped as unknown as {close?: () => Promise<unknown>}).close = async () => {
      try {
        return await close();
      } finally {
        stopEvents?.();
        for (const [root, family] of [...families]) {
          families.delete(root);
          family.sessions.clear();
          family.watch.detach();
        }
        parentOf.clear();
        childKinds.clear();
        requestInfo.clear();
        requestWaiters.clear();
        ownContexts.clear();
      }
    };
  }
  // `options` (the caller's deadline, browser/bound-actions.ts) go with the command as it is sent.
  wrapped.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string, options?: import('../../browser/bound-actions.ts').DispatchOptions) => {
    const looked = lookAt(method, params, sessionId), readOnly = !!looked && context.readOnly();
    let confirmedGesture = false;
    if (looked && (readOnly || context.active())) {
      const read = looked.call && looked.script !== undefined ? await asRead(method, looked.script, params, sessionId, options) : undefined;
      if (read) return read;
      if (readOnly) throw new Refusal(looked.script === undefined ? READ_ONLY : READ_ONLY_SCRIPT);
      if (looked.command) confirmedGesture = await ask({...looked, command: looked.command}, sessionId, options);
    }
    const watched = looked ? await startWatch(looked, method, params, sessionId) : undefined;
    if (!watched) {
      const reply = await client.send(method, params, sessionId, options);
      if (method === 'Page.createIsolatedWorld' && OWN_WORLDS.has(params.worldName)) ownContexts.add(`${sessionId}:${(reply as {executionContextId: number}).executionContextId}`);
      return reply;
    }
    const isScript = looked?.script !== undefined;
    if (confirmedGesture && looked?.command && (looked.command.kind === 'press' || looked.command.kind === 'key')) watched.family.trustedUntil = now() + 1000;
    if (isScript) watched.family.scriptRunning++;
    let failed = false;
    try {
      if (isScript) await acquireFamily(watched.family, watched.family.imageHolds, watched.family.imagePolicy);
      const reply = await client.send(method, params, sessionId, options);
      if (method === 'Page.createIsolatedWorld' && OWN_WORLDS.has(params.worldName)) ownContexts.add(`${sessionId}:${(reply as {executionContextId: number}).executionContextId}`);
      return reply;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (isScript) {
        watched.family.scriptRunning--;
        if (watched.family.scriptRunning === 0) releaseHolds(watched.family, watched.family.imageHolds);
      }
      await finishWatch(watched, isScript, !failed);
    }
  };
  return wrapped;
}
