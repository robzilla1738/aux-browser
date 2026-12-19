
/** A contract call error from a CDP error: `message` is "<code>" or "<code>: <detail>". CDP's own
 * "method not found" (-32601) means this browser has no AuxActor domain at all. */
function callError(error, method) {
  if (error.code === -32601) return Object.assign(Error(`This browser has no AuxActor domain (${method})`), {code: 'not-found', cdpCode: error.code});
  const [code, ...rest] = String(error.message ?? '').split(': ');
  return Object.assign(Error(error.message || code), {code: code || 'internal', detail: rest.join(': ') || undefined, cdpCode: error.code});
}

const CALL_MS = 60_000, ACTION_MS = 10_000;

export function createActorTransport({host, sign, fetch: fetchFn = fetch, WebSocket: Socket = WebSocket, timeoutMs = CALL_MS}) {
  let socket = null, opening = null, openingAbort = null, closedEpoch = 0, next = 1;
  const pending = new Map(), events = new Set(), closes = new Set(), confirmations = new Map();
  /** What a late answer still does, by call id: a createSurface that missed its limit made a surface no handle names,
   * so its answer, if it comes, destroys it. Gone with the session. */
  const late = new Map();

  function waitingFor(ws, surfaceId) {
    return confirmations.get(ws)?.get(surfaceId);
  }
  function noteConfirmation(ws, surfaceId, dialogId) {
    let bySurface = confirmations.get(ws);
    if (!bySurface) confirmations.set(ws, bySurface = new Map());
    let dialogs = bySurface.get(surfaceId);
    if (!dialogs) bySurface.set(surfaceId, dialogs = new Set());
    dialogs.add(dialogId);
    for (const call of pending.values()) {
      if (call.socket === ws && call.surfaceId === surfaceId && call.method !== 'respond') call.pause();
    }
  }
  function clearConfirmation(ws, surfaceId, dialogId) {
    const bySurface = confirmations.get(ws), dialogs = bySurface?.get(surfaceId);
    if (!dialogs) return;
    if (dialogId === undefined) dialogs.clear();
    else dialogs.delete(dialogId);
    if (dialogs.size) return;
    bySurface.delete(surfaceId);
    if (!bySurface.size) confirmations.delete(ws);
    for (const call of pending.values()) {
      if (call.socket === ws && call.surfaceId === surfaceId && call.method !== 'respond') call.resume();
    }
  }

  /** The surface's page dialogs (ids `js-…`, native2), gone unanswered: its confirmations stay. */
  function clearPageDialogs(ws, surfaceId) {
    for (const dialogId of [...waitingFor(ws, surfaceId) ?? []]) if (dialogId.startsWith('js-')) clearConfirmation(ws, surfaceId, dialogId);
  }

  /** After a call missed its limit: the browser is asked getVersion; only silence there retires the
   * session (getVersion's own timeout does). One check at a time per session. */
  const checking = new WeakSet();
  function checkAlive(ws) {
    if (checking.has(ws) || socket !== ws) return;
    checking.add(ws);
    send(ws, 'getVersion', {}).catch(() => {}).finally(() => checking.delete(ws));
  }
  /** An act that missed its limit is stopped where it is, so the surface's next call isn't `surface-busy`; the surface and
   * its handle stay. */
  function stopSurface(ws, chat, surfaceId) {
    clearConfirmation(ws, surfaceId);
    if (socket === ws) send(ws, 'stop', {chat, surfaceId}).catch(() => {});
  }

  function retire(ws) {
    const current = socket === ws;
    if (current) socket = null;
    confirmations.delete(ws);
    for (const [id, hook] of late) if (hook.socket === ws) late.delete(id);
    for (const [id, call] of pending) {
      if (call.socket !== ws) continue;
      pending.delete(id);
      call.clear();
      call.reject(Object.assign(Error('The browser session closed'), {code: 'session-closed'}));
    }
    if (current) for (const listener of closes) listener();
  }

  const sessionClosed = () => Object.assign(Error('The browser session closed'), {code: 'session-closed'});

  async function json(path, init, signal) {
    const combined = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    const response = await fetchFn(`http://${typeof host === 'function' ? host() : host}${path}`, {...init, signal: combined});
    if (signal?.aborted) throw sessionClosed();
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(`${path}: ${response.status} ${body.error?.message ?? body.message ?? ''}`.trim()), {code: response.status === 401 ? 'unauthorized' : 'unreachable', status: response.status});
    return body;
  }

  async function authorize(signal) {
    // No installation key, no session: refused before the browser is asked for a challenge, so a daemon outside Aux
    // (a test's, or one run by hand) never knocks on the browser that is running here.
    if (!sign) throw Object.assign(Error('The installation key is not available outside Aux.'), {code: 'unavailable'});
    const {challengeId, challenge} = await json('/json/challenge', undefined, signal);
    const signedChallenge = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(Error('The installation signer did not answer in time'), {code: 'timeout'})), timeoutMs);
      const onAbort = () => reject(sessionClosed());
      if (signal?.aborted) { clearTimeout(timer); return onAbort(); }
      signal?.addEventListener('abort', onAbort, {once: true});
      Promise.resolve().then(() => sign(challenge)).then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      });
    });
    if (signal?.aborted) throw sessionClosed();
    const session = await json('/json/auth/session', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({challengeId, signedChallenge})}, signal);
    if (session.token_type !== 'AuxSessionToken' || !session.access_token) throw Object.assign(Error('The browser returned no session token'), {code: 'unauthorized'});
    return `${session.token_type} ${session.access_token}`;
  }

  async function open(epoch, signal) {
    const authorization = await authorize(signal);
    const {webSocketDebuggerUrl: url} = await json('/json/version', {headers: {authorization}}, signal);
    if (!url) throw Object.assign(Error('The browser gave no websocket address'), {code: 'unreachable'});
    if (signal.aborted || epoch !== closedEpoch) throw sessionClosed();
    const ws = new Socket(url, {headers: {authorization}});
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        ws.removeEventListener('open', opened);
        ws.removeEventListener('error', failed);
        ws.removeEventListener('close', failed);
        if (error) { reject(error); ws.close(); } else resolve();
      };
      const opened = () => finish();
      const failed = () => finish(Object.assign(Error('The browser websocket did not open'), {code: 'unreachable'}));
      const aborted = () => finish(sessionClosed());
      const timer = setTimeout(() => finish(Object.assign(Error('The browser websocket did not open in time'), {code: 'timeout'})), timeoutMs);
      if (signal.aborted || epoch !== closedEpoch) return aborted();
      signal.addEventListener('abort', aborted, {once: true});
      ws.addEventListener('open', opened, {once: true});
      ws.addEventListener('error', failed, {once: true});
      ws.addEventListener('close', failed, {once: true});
    });
    if (signal.aborted || epoch !== closedEpoch) {
      ws.close();
      throw sessionClosed();
    }
    ws.addEventListener('message', ({data}) => {
      const message = JSON.parse(String(data));
      if (message.id && pending.has(message.id)) {
        const call = pending.get(message.id);
        pending.delete(message.id);
        call.clear();
        if (call.method === 'respond' && call.surfaceId) clearConfirmation(ws, call.surfaceId, call.dialogId);
        message.error ? call.reject(callError(message.error, call.method)) : call.resolve(message.result);
      } else if (message.id && late.has(message.id)) {
        const hook = late.get(message.id);
        late.delete(message.id);
        if (!message.error) hook.answered(message.result);
      } else if (message.method?.startsWith('AuxActor.')) {
        const event = message.method.slice(9), params = message.params ?? {};
        // A held page dialog waits on the chat's answer as a confirmation waits on the person's: the surface's calls don't
        // run out their time meanwhile (the browser dismisses a dialog nobody answers after 60 s, with `dialog-ui`).
        if ((event === 'confirmationRequested' || event === 'dialogOpened') && typeof params.surfaceId === 'string') noteConfirmation(ws, params.surfaceId, String(params.dialogId ?? ''));
        else if (event === 'confirmationAnswered' && typeof params.surfaceId === 'string') clearConfirmation(ws, params.surfaceId, String(params.dialogId ?? ''));
        else if (event === 'interference' && params.kind === 'dialog-ui' && typeof params.surfaceId === 'string') clearPageDialogs(ws, params.surfaceId);
        else if (event === 'surfaceClosed' && typeof params.surfaceId === 'string') clearConfirmation(ws, params.surfaceId);
        for (const listener of events) listener(event, params);
      }
    });
    ws.addEventListener('close', () => retire(ws));
    return ws;
  }

  async function connected() {
    if (socket) return socket;
    if (!opening) {
      const epoch = closedEpoch;
      const abort = new AbortController();
      openingAbort = abort;
      const attempt = open(epoch, abort.signal).then(ws => {
        if (epoch !== closedEpoch || abort.signal.aborted) {
          ws.close();
          throw sessionClosed();
        }
        return (socket = ws);
      }).finally(() => {
        if (opening === attempt) {
          opening = null;
          openingAbort = null;
        }
      });
      opening = attempt;
    }
    return opening;
  }

  /** One AuxActor method on `ws`; contract call errors reject with .code. */
  function send(ws, method, params) {
    const id = next++;
    // Every operational call is bounded: a target that accepts the socket but never
    // answers must not hold a turn forever. Declared wait actions add their wait time;
    // other actions add a per-action allowance.
    // While the browser waits on a user confirmationRequested approval or a held page dialog
    // for this surface, the call's timer pauses and resumes once it is answered.
    const actions = method === 'act' && Array.isArray(params.actions) ? params.actions : [];
    const waitMs = actions.reduce((total, action) =>
      total + (action?.type === 'wait' ? Math.max(0, Number(action.ms ?? 5000) || 0) : 0)
        + (action?.expect?.ms !== undefined ? Math.max(0, Number(action.expect.ms) || 0) : 0), 0);
    const stepMs = actions.length * Math.min(ACTION_MS, timeoutMs);
    const limit = timeoutMs + waitMs + stepMs;
    const surfaceId = typeof params?.surfaceId === 'string' ? params.surfaceId : null;
    const dialogId = typeof params?.dialogId === 'string' ? params.dialogId : '';
    let timer = null, remaining = limit, startedAt = 0;
    const clear = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      if (!pending.has(id)) return;
      clear();
      startedAt = Date.now();
      timer = setTimeout(() => {
        timer = null;
        const call = pending.get(id);
        if (!call) return;
        pending.delete(id);
        const what = method === 'getVersion' ? 'computer-use discovery' : `AuxActor.${method}`;
        call.reject(Object.assign(Error(`The browser did not answer ${what} in time`), {code: 'timeout'}));
        if (method === 'respond' && surfaceId) clearConfirmation(ws, surfaceId, dialogId);
        // An unanswered getVersion is a session that is gone. Any other call fails alone.
        if (method === 'getVersion') {
          retire(ws);
          ws.close();
          return;
        }
        if (surfaceId && method === 'act') stopSurface(ws, params.chat, surfaceId);
        if (method === 'createSurface') late.set(id, {socket: ws, answered: result => {
          const made = result?.surface?.surfaceId;
          if (typeof made === 'string' && socket === ws) send(ws, 'destroySurface', {chat: params.chat, surfaceId: made}).catch(() => {});
        }});
        checkAlive(ws);
      }, remaining);
    };
    const pause = () => {
      if (timer === null) return;
      clear();
      const elapsed = Math.max(0, Date.now() - startedAt);
      remaining = Math.min(limit, Math.max(timeoutMs, remaining - elapsed));
    };
    const resume = () => {
      if (timer !== null || !pending.has(id)) return;
      arm();
    };
    return new Promise((resolve, reject) => {
      pending.set(id, {resolve, reject, method, socket: ws, surfaceId, dialogId, clear, pause, resume});
      if (!(surfaceId && method !== 'respond' && waitingFor(ws, surfaceId)?.size)) arm();
      try { ws.send(JSON.stringify({id, method: `AuxActor.${method}`, params})); }
      catch (error) { clear(); pending.delete(id); reject(error); }
    }).finally(clear);
  }

  return {
    /** One AuxActor method on the browser target; contract call errors reject with .code. */
    async call(method, params = {}) {
      return send(await connected(), method, params);
    },
    onEvent: listener => (events.add(listener), () => events.delete(listener)),
    onClose: listener => (closes.add(listener), () => closes.delete(listener)),
    close() {
      closedEpoch++;
      const abort = openingAbort;
      opening = null;
      openingAbort = null;
      abort?.abort();
      if (!socket) return;
      const ws = socket;
      retire(ws);
      ws.close();
    },
  };
}
