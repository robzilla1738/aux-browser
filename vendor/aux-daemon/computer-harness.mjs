import {readFileSync} from 'node:fs';

export const contract = JSON.parse(readFileSync(new URL('./computer/test-protocol.json', import.meta.url), 'utf8'));
const live = table => Object.keys(table).filter(key => table[key] === 'live');
const callError = (code, detail) => Object.assign(Error(detail ? `${code}: ${detail}` : code), {code, detail});
const INPUT = new Set(['click', 'type', 'select', 'scroll', 'key', 'drag', 'upload']);
/** What revision 12 added to getVersion's lists (contract: getVersion). */
export const REVISION_12 = Object.freeze({methods: ['setViewport', 'clipboard'], actions: ['key', 'upload'], events: ['downloadStarted', 'downloadDone', 'fileChooserOpened', 'authRequired'],
  waitUntil: ['navigation', 'urlIncludes', 'titleIncludes', 'text', 'present', 'gone', 'networkIdle']});
/** Revision 11's caps, which revision 12 removed. */
const CAPS_11 = Object.freeze({surfacesPerChat: 64, actionsPerAct: 1024, waitMs: 30000, allowedOrigins: 64});
const fold = value => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const matches = (node, {role, name, scopeRole, scopeText}) => (!role || fold(node.role) === fold(role)) && (!name || fold(node.name) === fold(name))
  && (!(scopeRole || scopeText) || (node.scopes ?? []).some(scope => (!scopeRole || fold(scope.role) === fold(scopeRole)) && (!scopeText || fold(scope.text).includes(fold(scopeText)))));
const originOf = url => { try { const {origin} = new URL(url); return origin === 'null' ? null : origin; } catch { return null; } };

export function fakeActor(pages, {spaces = ['main', 'work'], noWindow = [], noProfile = [], activeSpace = 'main', sensitive = [], approveOrigin = false, revision = contract.revision, scopedRefIdentity = false, scopedPresence = false} = {}) {
  const surfaces = new Map(), calls = [], dispatched = [], stops = [], failures = [], listeners = new Set(), waiting = new Map(), responds = [], resumes = [], setOriginScopes = [], created = [];
  const legacy = revision < 12, listed = (table, added) => live(table).filter(name => !legacy || !added.includes(name));
  const waitUntil = listed(contract.enums.waitUntil, REVISION_12.waitUntil), clipboards = new Map(), choosers = new Map(), viewports = new Map();
  let next = 1, stopping = false;
  const emit = (event, params) => { for (const listener of listeners) listener(event, params); };
  const answer = (dialogId, granted, by) => {
    const asked = waiting.get(dialogId);
    waiting.delete(dialogId);
    emit('confirmationAnswered', {surfaceId: asked.surfaceId, dialogId, origin: asked.origin, granted, by});
    asked.resolve(granted);
  };
  const confirmation = (surfaceId, origin) => new Promise(resolve => {
    const dialogId = `dialog-${next++}`;
    waiting.set(dialogId, {surfaceId, origin, resolve});
    emit('confirmationRequested', {surfaceId, dialogId, origin, reason: 'sensitive-origin'});
  });
  const owned = ({chat, surfaceId}) => {
    const surface = surfaces.get(surfaceId);
    if (!surface || surface.chat !== chat) throw callError('surface-unknown');
    return surface;
  };
  /** The page's content as the bridge would send it, and whether it is what `since` named (revision 12 `unchanged`). */
  const content = surface => { const page = pages[surface.url] ?? {title: '', nodes: {}}; return JSON.stringify([surface.url, page.title, page.text, page.nodes]); };
  const VIEWPORT = {width: 1280, height: 800, scrollX: 0, scrollY: 0, deviceScaleFactor: 2};
  /** A new observation of the page; or, from revision 12, the latest again marked `unchanged` (no apc) when `since` names it
   * and the content is the same. */
  const newObservation = (surface, since) => {
    if (!legacy && since === surface.observationId && surface.content === content(surface))
      return {observationId: since, url: surface.url, title: pages[surface.url]?.title ?? '', origin: originOf(surface.url), settled: true, unchanged: true, viewport: VIEWPORT, redactions: []};
    surface.observationId += 1;
    return observation(surface);
  };
  const observation = surface => {
    surface.content = content(surface);
    const page = pages[surface.url] ?? {title: '', nodes: {}};
    const redactions = Object.entries(page.nodes).filter(([, n]) => n.redacted).map(([ref, n]) => ({ref, reason: n.redacted}));
    const shown = Object.fromEntries(Object.entries(page.nodes).map(([ref, n]) => [ref, {...n, value: n.redacted ? '' : n.value, onClick: undefined}]));
    return {observationId: surface.observationId, url: surface.url, title: page.title, origin: originOf(surface.url), settled: true,
      viewport: VIEWPORT, apc: Buffer.from(JSON.stringify({title: page.title, nodes: shown, text: page.text})).toString('base64'), redactions};
  };
  const methods = {
    getVersion: () => ({kinds: live(contract.kinds), actions: listed(contract.actions, REVISION_12.actions), events: listed(contract.events, REVISION_12.events),
      methods: [...listed(contract.methods, REVISION_12.methods), ...approveOrigin ? contract.capabilities : []], ...!legacy && {waitUntil},
      ...(scopedRefIdentity || scopedPresence) && {features: ['refIdentity', 'nativeExpect', 'since',
        ...scopedRefIdentity ? ['scopedRefIdentity'] : [], ...scopedPresence ? ['scopedPresence'] : []]}}),
    createSurface({chat, spaceId: asked, kind, url = 'about:blank', allowedOrigins = [], navigation = 'scoped', confirmations = 'refuse', dialogs = 'dismiss'}) {
      if (!(kind in contract.kinds)) throw callError('invalid-params', 'kind');
      if (!['ask', 'refuse'].includes(confirmations)) throw callError('invalid-params', 'confirmations');
      if (contract.kinds[kind] !== 'live') throw callError('unsupported', kind);
      // Absent: the chat's newest live surface's Space, else the active Space of the newest window.
      const newest = [...surfaces.values()].filter(s => s.chat === chat).at(-1)?.spaceId;
      const spaceId = asked ?? newest ?? (noWindow.includes(activeSpace) ? null : activeSpace);
      if (!spaceId) return {needsWindow: {}};
      if (!spaces.includes(spaceId)) throw callError('space-unknown');
      // A background tab needs a window showing the Space; a headless page only its profile, loaded (revision 7).
      if (kind === 'headless' ? noProfile.includes(spaceId) : noWindow.includes(spaceId)) return {needsWindow: {spaceId}};
      const scope = new Set(allowedOrigins.length ? allowedOrigins : [originOf(url)].filter(Boolean));
      if (url !== 'about:blank' && !scope.has(originOf(url))) throw callError('blocked-origin');
      if (legacy && [...surfaces.values()].filter(s => s.chat === chat).length >= CAPS_11.surfacesPerChat) throw callError('surface-limit');
      const surfaceId = `${next++}${Math.random().toString(16).slice(2)}`.toUpperCase();
      const targetId = `TARGET-${Math.random().toString(16).slice(2).toUpperCase()}`;
      surfaces.set(surfaceId, {chat, kind, spaceId, url, scope, navigation, confirmations, targetId, granted: new Set(), observationId: 1, busy: false, paused: ''});
      created.push({surfaceId, navigation, dialogs});
      return {surface: {surfaceId, kind, spaceId, url, origin: originOf(url), state: 'idle', targetId}};
    },
    // AuxActor.pdl setOriginScope: replaces the surface's sites (and its navigation mode when given).
    setOriginScope(params) {
      const surface = owned(params), {allowedOrigins, navigation = surface.navigation} = params;
      if (!Array.isArray(allowedOrigins) || legacy && allowedOrigins.length > CAPS_11.allowedOrigins) throw callError('invalid-params', 'allowedOrigins');
      if (!['scoped', 'any'].includes(navigation)) throw callError('invalid-params', 'navigation');
      surface.scope = new Set(allowedOrigins.map(originOf).filter(Boolean));
      surface.navigation = navigation;
      setOriginScopes.push(params);
      return {allowedOrigins: [...surface.scope], navigation};
    },
    destroySurface(params) { try { owned(params); } catch { return {destroyed: false}; } closed(params.surfaceId, 'destroyed'); return {destroyed: true}; },
    respond(params) {
      owned(params);
      responds.push(params);
      // A page dialog (native2's `js-` ids) the page is holding: the fake page takes any answer.
      if (String(params.dialogId).startsWith('js-')) return {handled: params.dialogId !== 'js-gone'};
      // A held file chooser or sign-in prompt (revision 12).
      if (/^(file|auth)-/.test(params.dialogId)) { const held = choosers.delete(params.dialogId); return {handled: held}; }
      const asked = waiting.get(params.dialogId);
      if (!asked || asked.surfaceId !== params.surfaceId) return {handled: false};
      if (params.accept && params.origin !== asked.origin) { answer(params.dialogId, false, 'origin-mismatch'); return {handled: false}; }
      answer(params.dialogId, params.accept === true, 'respond');
      return {handled: true};
    },
    listSurfaces: ({chat}) => ({surfaces: [...surfaces].filter(([, s]) => s.chat === chat).map(([surfaceId, s]) => ({surfaceId, kind: s.kind, spaceId: s.spaceId, url: s.url, origin: originOf(s.url), state: s.paused || 'idle', targetId: s.targetId}))}),
    // AuxActor.pdl: observe returns {contract, observation}; act returns {contract, results, timing, observation}.
    observe(params) {
      const surface = owned(params);
      if (legacy && ('since' in params || 'scope' in params)) throw callError('invalid-params', 'since');
      return {contract: contract.contract, observation: newObservation(surface, params.since)};
    },
    setViewport(params) {
      const surface = owned(params);
      // A background tab is sized as a headless page is; a tab showing in the person's window is the window's size.
      if (surface.shown) throw callError('unsupported', "the person's window shows this tab, so its viewport is the window's");
      viewports.set(params.surfaceId, {width: params.width, height: params.height});
      return {};
    },
    clipboard(params) {
      owned(params);
      if ('text' in params || 'html' in params) clipboards.set(params.surfaceId, {text: params.text ?? '', html: params.html ?? ''});
      return clipboards.get(params.surfaceId) ?? {text: '', html: ''};
    },
    stop({chat, surfaceId}) {
      const ids = [...surfaces].filter(([id, s]) => s.chat === chat && (!surfaceId || id === surfaceId)).map(([id]) => id);
      stops.push(...ids); stopping = true;
      return {surfaceIds: ids};
    },
    pause({chat, surfaceId, reason}) {
      if (!contract.enums.pauseReason.includes(reason)) throw callError('invalid-params', 'reason');
      const ids = [...surfaces].filter(([id, s]) => s.chat === chat && (!surfaceId || id === surfaceId)).map(([id]) => id);
      for (const id of ids) if (!surfaces.get(id).paused) setPaused(id, reason === 'user' ? 'paused-user' : 'paused-approval', 'paused');
      return {surfaceIds: ids};
    },
    resume({chat, surfaceId}) {
      const ids = [...surfaces].filter(([id, s]) => s.chat === chat && (!surfaceId || id === surfaceId)).map(([id]) => id);
      for (const id of ids) setPaused(id, '', 'resumed');
      resumes.push(...ids);
      return {surfaceIds: ids};
    },
    async act(params) {
      const surface = owned(params), {actions, observationId, stopOnFailure = true, approvedOrigin, observe: closing = 'page', since = false} = params;
      const pausedAtStart = !!surface.paused;
      if (legacy && (actions.length > CAPS_11.actionsPerAct || 'observe' in params || 'since' in params)) throw callError('invalid-params', 'actions');
      if (approvedOrigin && (!approveOrigin || actions.length !== 1 ||
        approvedOrigin !== originOf(actions[0].type === 'navigate' ? actions[0].url : surface.url))) throw callError('invalid-params', 'approvedOrigin');
      for (const [i, action] of actions.entries()) {
        if (typeof action.id !== 'string' || !action.id) throw callError('invalid-params', `actions[${i}].id`);
        if (!(action.type in contract.actions)) throw callError('invalid-params', `actions[${i}].type`);
        if (contract.actions[action.type] !== 'live') throw callError('unsupported', action.type);
        if (action.type === 'wait' && !('until' in action)) throw callError('invalid-params', `actions[${i}].until`);
        if (action.type === 'wait' && !waitUntil.includes(action.until)) throw callError('unsupported', action.until);
        if (action.type === 'wait' && legacy && action.ms > CAPS_11.waitMs) throw callError('invalid-params', `actions[${i}].ms`);
        if (legacy && REVISION_12.actions.includes(action.type)) throw callError('unsupported', action.type);
        if (legacy && 'expect' in action) throw callError('unsupported', 'expect');
      }
      const all = (status, code) => actions.map(a => ({id: a.id, status, dispatched: false, ms: 0, error: {code}}));
      if (surface.busy) return {contract: contract.contract, results: all('failed', 'surface-busy'), timing: {actMs: 0, settleMs: 0, settleReason: 'stable', observeMs: 1}, observation: observation(surface)};
      // Revision 12: a batch whose every ref says what control it names is checked against the page as it is, from any reading.
      const refs = actions.flatMap(action => ['target', 'from', 'to'].map(key => action[key]).filter(at => at?.ref));
      const hasIdentity = at => !!(at?.role || at?.name || (scopedRefIdentity && (at?.scopeRole || at?.scopeText)));
      const described = !legacy && !approvedOrigin && refs.length > 0 && refs.every(hasIdentity);
      if (observationId !== surface.observationId && !described) return {contract: contract.contract, results: all('failed', 'stale-ref'), timing: {actMs: 0, settleMs: 0, settleReason: 'stable', observeMs: 1}, observation: newObservation(surface)};
      const planned = observationId, checkIdentity = !legacy && !approvedOrigin;
      if (checkIdentity && refs.some(hasIdentity)) {
        surface.observationId += 1;
        surface.content = content(surface);
      }
      stopping = false;
      const results = [];
      let failed = false;
      for (const action of actions) {
        if (stopping) { results.push({id: action.id, status: 'cancelled', dispatched: false, ms: 0}); continue; }
        // Paused before this act: it fails. Paused during it (the user selected the tab): the rest wait.
        if (surface.paused) { results.push({id: action.id, status: pausedAtStart ? 'failed' : 'cancelled', dispatched: false, ms: 0, error: {code: 'paused'}}); continue; }
        if (failed && stopOnFailure) { results.push({id: action.id, status: 'skipped', dispatched: false, ms: 0}); continue; }
        const origin = originOf(surface.url);
        if (INPUT.has(action.type) && sensitive.includes(origin) && !surface.granted.has(origin)) {
          if (surface.confirmations !== 'ask' || !(await confirmation(params.surfaceId, origin))) {
            results.push({id: action.id, status: 'failed', dispatched: false, ms: 0, error: {code: 'blocked-origin', detail: 'sensitive origin'}});
            failed = true;
            continue;
          }
          surface.granted.add(origin);
        }
        // Chromium checks each action against the live document, including changes its earlier steps made.
        const replacements = {};
        const nodes = pages[surface.url]?.nodes ?? {};
        let missing = false;
        for (const key of ['target', 'from', 'to']) {
          const at = action[key];
          if (!checkIdentity || !at?.ref || !hasIdentity(at) || (nodes[at.ref] && matches(nodes[at.ref], at))) continue;
          const document = at.ref.slice(0, at.ref.lastIndexOf(':') + 1);
          const matching = Object.entries(nodes).filter(([ref, node]) => ref.startsWith(document) && matches(node, at));
          if (matching.length !== 1) { missing = true; break; }
          replacements[key] = {...at, ref: matching[0][0]};
        }
        if (missing) { results.push({id: action.id, status: 'failed', dispatched: false, ms: 0, error: {code: 'target-moved'}}); failed = true; continue; }
        const sent = {...action, ...replacements};
        const before = surface.url, result = run(surface, sent, approvedOrigin);
        if (result.status === 'ok' && action.expect) {
          const missed = !expectation(surface, action.expect, before);
          Object.assign(result, missed ? {status: 'failed', error: {code: 'expectation-unmet'}, expectation: 'unmet'} : {expectation: 'met'});
        }
        failed ||= result.status === 'failed';
        results.push({id: action.id, ms: 4, ...result, ...!legacy && {url: surface.url}, ...replacements.target && {ref: replacements.target.ref}});
      }
      const timing = {actMs: 4 * results.length, settleMs: 12, settleReason: 'stable', observeMs: 3};
      if (closing === 'none') return {contract: contract.contract, results, timing};
      return {contract: contract.contract, results, timing, observation: newObservation(surface, since ? planned : undefined)};
    },
  };
  /** Revision 12's `expect`, and the condition a wait waits for, on the page as it is (the fake page doesn't change by itself). */
  const pageText = surface => { const page = pages[surface.url] ?? {nodes: {}}; return [page.title, page.text, ...Object.values(page.nodes).map(n => `${n.name ?? ''} ${n.value ?? ''}`)].join('\n'); };
  function expectation(surface, {urlIncludes, urlChanged, titleIncludes, textIncludes}, before) {
    return (urlIncludes === undefined || surface.url.includes(urlIncludes)) && (urlChanged === undefined || (surface.url !== before) === urlChanged)
      && (titleIncludes === undefined || (pages[surface.url]?.title ?? '').includes(titleIncludes)) && (textIncludes === undefined || pageText(surface).includes(textIncludes));
  }
  function condition(surface, {until, value, target}) {
    const count = () => Object.values(pages[surface.url]?.nodes ?? {}).filter(node => matches(node, target ?? {})).length;
    switch (until) {
      case 'urlIncludes': return surface.url.includes(value);
      case 'titleIncludes': return (pages[surface.url]?.title ?? '').includes(value);
      case 'text': return pageText(surface).includes(value);
      case 'present': return count() === 1;
      case 'gone': return count() === 0;
      default: return true;
    }
  }
  function run(surface, action, approvedOrigin) {
    const failure = failures.shift();
    if (failure) { if (failure.dispatched) dispatched.push(action); return {status: 'failed', dispatched: failure.dispatched, error: {code: failure.code, ...(failure.detail && {detail: failure.detail})}}; }
    if (INPUT.has(action.type) && !surface.scope.has(originOf(surface.url)) && approvedOrigin !== originOf(surface.url)) return {status: 'failed', dispatched: false, error: {code: 'blocked-origin'}};
    if (action.type === 'navigate') {
      if (surface.navigation === 'scoped' && !surface.scope.has(originOf(action.url)) && approvedOrigin !== originOf(action.url)) return {status: 'failed', dispatched: false, error: {code: 'blocked-origin'}};
      dispatched.push(action); surface.url = action.url; return {status: 'ok', dispatched: true};
    }
    if (action.type === 'wait') { dispatched.push(action); return condition(surface, action) ? {status: 'ok', dispatched: true} : {status: 'failed', dispatched: true, error: {code: 'timeout'}}; }
    if (action.type === 'key') { dispatched.push(action); return {status: 'ok', dispatched: true}; }
    if (action.type === 'upload' && !action.target) {
      const held = [...choosers.keys()].findLast(id => id.startsWith('file-'));
      if (!held) return {status: 'failed', dispatched: false, error: {code: 'no-effect'}};
      choosers.delete(held); dispatched.push(action);
      return {status: 'ok', dispatched: true, readBack: {files: action.files.map(file => file.split('/').at(-1))}};
    }
    const page = pages[surface.url], ref = action.target?.ref, node = ref && page.nodes[ref];
    if (ref && !node) return {status: 'failed', dispatched: false, error: {code: 'stale-ref'}};
    if (node?.covered) return {status: 'failed', dispatched: false, error: {code: 'covered'}};
    dispatched.push(action);
    if (action.type === 'type') {
      const text = node.transform ? node.transform(action.text) : action.text, mode = action.mode ?? 'replace';
      node.value = mode === 'append' ? `${node.value ?? ''}${text}` : mode === 'prepend' ? `${text}${node.value ?? ''}` : text;
      return {status: 'ok', dispatched: true, readBack: node.redacted ? {value: '', redacted: true} : {value: node.value}};
    }
    if (action.type === 'select') {
      node.value = action.value;
      for (const option of node.options ?? []) option.is_selected = (option.value ?? '') === node.value;
      return {status: 'ok', dispatched: true, readBack: {value: node.value}};
    }
    if (action.type === 'upload') return {status: 'ok', dispatched: true, readBack: {files: action.files.map(file => file.split('/').at(-1))}};
    if (action.type === 'click') {
      node.onClick?.({navigate: url => { surface.url = url; }, stop: () => { stopping = true; }, select: () => userSelects(surface)});
      return {status: 'ok', dispatched: true, ...(pages[surface.url] === page && {readBack: {reachedTarget: true}})};
    }
    return {status: 'ok', dispatched: true};
  }
  function setPaused(surfaceId, state, reason) {
    const surface = surfaces.get(surfaceId);
    if (surface.paused === state) return;
    surface.paused = state;
    emit('taskStateChanged', {surfaceId, state: state || 'idle', reason});
  }
  // Revision 12 (D-4): selecting the tab only shows it.
  const userSelects = surface => { const id = [...surfaces].find(([, s]) => s === surface)?.[0]; surface.shown = true; if (legacy) { if (id && !surface.paused) setPaused(id, 'paused-user', 'user-activated'); } };
  /** The page holds a file chooser or a sign-in prompt (revision 12), as the bridge raises it. */
  function holds(surfaceId, event, params) {
    const dialogId = `${event === 'authRequired' ? 'auth' : 'file'}-${next++}`;
    choosers.set(dialogId, surfaceId);
    emit(event, {surfaceId, dialogId, ...params});
    return dialogId;
  }
  function closed(surfaceId, reason) {
    for (const [dialogId, asked] of waiting) if (asked.surfaceId === surfaceId) answer(dialogId, false, 'closed');
    surfaces.delete(surfaceId);
    emit('surfaceClosed', {surfaceId, reason});
  }
  return {
    calls, dispatched, stops, responds, resumes, setOriginScopes, created, emit, viewports, clipboards,
    /** The page opens a file chooser no upload action answered (`fileChooserOpened`), or asks for an HTTP sign-in (`authRequired`). */
    opensChooser: (surfaceId, params = {mode: 'open', accept: []}) => holds(surfaceId, 'fileChooserOpened', params),
    asksSignIn: (surfaceId, params) => holds(surfaceId, 'authRequired', params),
    held: () => [...choosers.keys()],
    onEvent: listener => (listeners.add(listener), () => listeners.delete(listener)),
    /** What is waiting for respond: [{dialogId, surfaceId, origin}]. */
    waiting: () => [...waiting].map(([dialogId, {surfaceId, origin}]) => ({dialogId, surfaceId, origin})),
    timeOut() { for (const dialogId of [...waiting.keys()]) answer(dialogId, false, 'timeout'); },
    /** The user closes the surface's tab. */
    userCloses(surfaceId) { closed(surfaceId, 'user-closed'); },
    /** The user selects the surface's tab: a take-over. */
    userSelects(surfaceId) { userSelects(surfaces.get(surfaceId)); },
    surfaceIds: () => [...surfaces.keys()],
    /** The next action fails with this action error; dispatched says whether it reached the page. */
    failNext(code, {dispatched: reached = false, detail = `fake ${code}`} = {}) { failures.push({code, dispatched: reached, detail}); },
    busy(surfaceId, value = true) { surfaces.get(surfaceId).busy = value; },
    async call(method, params) {
      calls.push(method);
      if (!(method in contract.methods)) throw callError('internal', `'AuxActor.${method}' wasn't found`);
      if (contract.methods[method] !== 'live' || legacy && REVISION_12.methods.includes(method)) throw callError('unsupported', method);
      if (method !== 'getVersion' && !new RegExp(contract.limits.chatPattern).test(params.chat ?? '')) throw callError('invalid-params', 'chat');
      return {contract: contract.contract, ...(await methods[method](params))};
    },
  };
}

/** CU-2's renderer, for fake observations: text lines the model reads, and each ref's target
 * description in the shape of the contract's describe result. */
export function renderFake(observation) {
  const {title, nodes, text} = JSON.parse(Buffer.from(observation.apc, 'base64').toString('utf8'));
  const lines = [`# ${title}`, ...Object.entries(nodes).map(([ref, n]) => `- ${n.role} "${n.name ?? ''}" [${ref}]${n.value ? ` value=${JSON.stringify(n.value)}` : ''}`), ...(text ? [text] : [])];
  const targets = new Map(Object.entries(nodes).map(([ref, n]) => [ref, {found: true, ref, role: n.role, name: n.name, tag: n.tag ?? 'div', formAction: n.formAction,
    ...(n.options && !n.redacted && {options: n.options}), isSubmit: n.isSubmit === true, autofillTypes: n.autofillTypes ?? [], origin: observation.origin, editable: n.role === 'textbox', disabled: !!n.disabled, checked: n.checked, scopes: n.scopes ?? [], redacted: !!n.redacted,
    // How the browser's own check names the control (revision 12); a scroll area isn't one of its controls.
    ...n.role !== 'scrollarea' && {browser: {role: n.role, name: n.name ?? ''}}}]));
  return {text: lines.join('\n'), targets};
}
