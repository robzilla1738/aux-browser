import {randomUUID} from 'node:crypto';
import {growAssistant} from '../../shared/assistant-stream.ts';
import {buildUserMessageContent} from './attachments.mjs';

const RECONNECT_WAITS_MS = [500, 1000, 2000, 4000, 8000], LATER_WAIT_MS = 15_000;
const PROTOCOL = {protocolVersion: 1};
/** How the daemon closes the stream of a chat that is gone: 1008 opened for an unknown chat, 1001 deleted. */
const GONE = new Set([1008, 1001]);

/**
 * `transport`: `{query(path, input), mutate(path, input), socket(path, handlers) → {send, close}}` (local.mjs, or the
 * sealed link's for a paired Mac). `onChange` runs after every change of `state`.
 */
export function openChat(transport, chatId, {onChange = () => {}, now = Date.now, later = setTimeout, cancel = clearTimeout} = {}) {
  const state = {
    chatId, session: undefined, messages: [], rows: [], live: null, running: false, liveTools: new Map(),
    connection: 'connecting', gone: false, error: undefined,
    followUp: 'queue', retry: undefined, compacting: false, runStartedAt: undefined,
    usage: undefined, telemetry: undefined,
  };
  const scoped = (input = {}) => ({sessionId: chatId, ...input});
  let closed = false, stream, bus, attempts = 0, retryTimer, cursor, changeQueued = false;
  const awaiting = new Map();
  const changed = () => {
    if (changeQueued || closed) return;
    changeQueued = true;
    queueMicrotask(() => { changeQueued = false; if (!closed) onChange(state); });
  };

  // ---- the record and the transcript ----------------------------------------------------------------------------
  const setSession = session => {
    if (!session) return;
    state.session = {...state.session, ...session};
    if (session.status === 'running' && !state.runStartedAt) state.runStartedAt = now();
    else if (session.status && session.status !== 'running' && session.status !== 'suspended' && !state.running) state.runStartedAt = undefined;
    changed();
  };
  const refreshSession = async () => {
    try { setSession(await transport.query('sessions.get', scoped())); }
    catch (error) { if (!closed) fail(error); }
  };
  const refreshUsage = async () => {
    try {
      const usage = await transport.query('sessions.contextUsage', scoped());
      if (!closed && usage && typeof usage === 'object') {
        state.usage = usage;
        changed();
      }
    } catch {
      // Optional on older daemons or minimal test fakes.
    }
  };
  const setRows = rows => {
    state.rows = rows;
    state.messages = rows.map(row => row.msg);
    changed();
  };
  /** The newest page of the transcript; an older Mac answers the whole list. */
  async function readTranscript() {
    try {
      let page = await transport.query('sessions.transcriptPage', scoped());
      if (page?.changed) page = await transport.query('sessions.transcriptPage', scoped());
      if (page?.rows) { setRows(page.rows); state.olderMessages = page.nextBefore !== undefined; return; }
    } catch (error) {
      if (!/No procedure|NOT_FOUND/.test(`${error?.code} ${error?.message}`)) throw error;
    }
    const messages = await transport.query('sessions.messages', scoped());
    setRows(messages.map((msg, index) => ({id: `m${index}`, msg})));
  }
  /** A snapshot's rows over the page already read: the page up to where the snapshot starts, then the snapshot. */
  function acceptSnapshot(frame) {
    const first = frame.rows[0]?.id;
    const at = first === undefined ? -1 : state.rows.findIndex(row => row.id === first);
    if (!frame.truncated) setRows(frame.rows);
    else if (at >= 0) setRows([...state.rows.slice(0, at), ...frame.rows]);
    else void readTranscript().catch(fail);
    const checkpoint = frame.checkpoint ?? {};
    state.live = checkpoint.live ?? null;
    state.retry = checkpoint.retry;
    state.compacting = checkpoint.compaction?.status === 'running';
    for (const [id, activity] of Object.entries(checkpoint.cliAgents ?? {})) state.liveTools.set(id, activity);
    cursor = checkpoint.runId ? {runId: checkpoint.runId, afterSeq: checkpoint.seq} : undefined;
    changed();
  }
  /** A finished message, in place of the one it repeats (a reconnect may hand the same one again). */
  function appendMessage(message) {
    const same = state.rows.findLastIndex(row => row.msg?.role === message.role && row.msg?.timestamp === message.timestamp);
    const row = {id: `live-${message.role}-${message.timestamp}`, msg: message};
    if (same >= Math.max(0, state.rows.length - 8)) state.rows = state.rows.toSpliced(same, 1, {...state.rows[same], msg: message});
    else state.rows = [...state.rows, row];
    state.messages = state.rows.map(each => each.msg);
  }

  function applyEvent(event) {
    switch (event?.type) {
      case 'agent_start':
        state.running = true;
        state.runStartedAt = now();
        state.error = undefined;
        break;
      case 'agent_end':
        state.running = false;
        state.runStartedAt = undefined;
        state.live = null;
        state.retry = undefined;
        state.liveTools.clear();
        if (event.telemetry && typeof event.telemetry === 'object') state.telemetry = event.telemetry;
        void refreshSession();
        void refreshUsage();
        break;
      case 'message_start':
        if (event.message?.role === 'assistant') state.live = event.message;
        break;
      case 'message_update':
        if (state.live && event.assistantMessageEvent) state.live = growAssistant(state.live, event.assistantMessageEvent);
        if (event.telemetry && typeof event.telemetry === 'object') state.telemetry = event.telemetry;
        break;
      case 'message_end':
        if (event.message) appendMessage(event.message);
        if (event.message?.auxTelemetry && typeof event.message.auxTelemetry === 'object') state.telemetry = event.message.auxTelemetry;
        else if (event.telemetry && typeof event.telemetry === 'object') state.telemetry = event.telemetry;
        if (event.message?.role === 'assistant') state.live = null;
        break;
      case 'tool_execution_update': {
        const activity = event.partialResult?.details?.cliAgent;
        if (event.toolCallId && activity) state.liveTools.set(event.toolCallId, {args: event.args ?? {}, cliAgent: activity});
        break;
      }
      case 'auto_retry_start':
        state.retry = {attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs, errorMessage: event.errorMessage, at: now()};
        break;
      case 'auto_retry_end':
        state.retry = undefined;
        break;
      case 'auto_compaction_start':
        state.compacting = true;
        break;
      case 'auto_compaction_end':
        state.compacting = false;
        if (event.errorMessage) state.error = event.errorMessage;
        break;
      case 'agent_error':
        state.error = event.errorMessage;
        break;
      default:
        return;
    }
    changed();
  }

  // ---- the stream ---------------------------------------------------------------------------------------------
  function received(frame) {
    if (closed || !frame || typeof frame !== 'object') return;
    switch (frame.op) {
      case 'ready':
        state.running = !!frame.running;
        changed();
        return;
      case 'snapshot':
        if (frame.checkpoint) acceptSnapshot(frame);
        return;
      case 'event':
        if (cursor?.runId !== frame.runId || cursor.afterSeq + 1 === frame.seq) cursor = {runId: frame.runId, afterSeq: frame.seq};
        applyEvent(frame.event);
        return;
      case 'ack':
        awaiting.get(frame.commandId)?.settle();
        return;
      case 'error': {
        const waiting = frame.commandId ? awaiting.get(frame.commandId) : undefined;
        if (waiting) waiting.settle(frame.message);
        else { state.error = frame.message; changed(); }
        return;
      }
      default:
    }
  }
  function connect() {
    if (closed) return;
    const query = new URLSearchParams({checkpoint: '1', ...cursor ? {runId: cursor.runId, afterSeq: String(cursor.afterSeq)} : {}});
    stream = transport.socket(`/agents/chat/${encodeURIComponent(chatId)}?${query}`, {
      onOpen() {
        attempts = 0;
        state.connection = 'open';
        for (const pending of awaiting.values()) pending.send();
        changed();
      },
      onMessage: received,
      onClose(code) {
        stream = undefined;
        if (closed) return;
        if (GONE.has(code)) {
          state.gone = true;
          state.connection = 'closed';
          for (const pending of [...awaiting.values()]) pending.settle('This chat was deleted.');
          changed();
          return;
        }
        state.connection = 'reconnecting';
        changed();
        retryTimer = later(connect, RECONNECT_WAITS_MS[attempts++] ?? LATER_WAIT_MS);
      },
    });
  }
  /** The chat's record as other surfaces change it (its title, model, access, what it waits on). */
  function listen() {
    if (closed) return;
    bus = transport.socket('/ws/event-bus?pattern=session:updated&pattern=session:status-changed&ready=1', {
      onMessage(frame) {
        if (frame?.op === 'ready') return void refreshSession();
        if (frame?.op !== 'event' || frame.data?.sessionId !== chatId) return;
        if (frame.name === 'session:updated' && frame.data.session) setSession(frame.data.session);
        else if (frame.name === 'session:status-changed') setSession({status: frame.data.to});
      },
      onClose() { if (!closed) later(listen, LATER_WAIT_MS / 5); },
    });
  }
  /** A command, sent again on the next socket until the daemon answers it (it runs each id once). */
  const command = body => new Promise((resolve, reject) => {
    const commandId = randomUUID(), frame = {op: 'command', ...PROTOCOL, commandId, command: body};
    const settle = error => {
      cancel(deadline);
      awaiting.delete(commandId);
      if (error) reject(new Error(error)); else resolve();
    };
    const send = () => { try { stream?.send(frame); } catch { /* sent again on the next socket */ } };
    const deadline = later(() => settle('Aux couldn’t confirm this message. Check the chat before sending it again.'), 25_000);
    awaiting.set(commandId, {send, settle});
    if (state.connection === 'open') send();
  });

  function fail(error) {
    state.error = error?.message ?? String(error);
    changed();
  }

  // ---- what the person does ------------------------------------------------------------------------------------
  const status = () => state.session?.status ?? (state.running ? 'running' : 'idle');
  const api = {
    state,
    /** Sends `text` as the chat's page does (composer/send.ts): a prompt when idle; while it runs, a steer or a queued
     * message by the Follow-up setting (or the other one with `other`); after a stop, a steer that resumes. */
    async send(text, {other = false, attachments = []} = {}) {
      const content = buildUserMessageContent(text, attachments);
      const message = {role: 'user', content, timestamp: now()};
      state.error = undefined;
      const current = status();
      if (current === 'running' || state.running) {
        const steer = (state.followUp === 'steer') !== other;
        await command(steer ? {type: 'steer', message} : {type: 'queue', message});
        return steer ? 'steered' : 'queued';
      }
      if (current === 'interrupted') { await command({type: 'steer', message, interrupt: true}); return 'sent'; }
      await command({type: 'prompt', message});
      return 'sent';
    },
    /** Stop: the run ends as interrupted, as the page's Stop button does. */
    interrupt: () => transport.mutate('sessions.interrupt', scoped()).then(setSession),
    answer: (waiting, response) => transport.mutate('sessions.resolveSuspension', scoped({toolCallId: waiting.toolCallId,
      ...(waiting.suspensionId ?? waiting.id) ? {suspensionId: waiting.suspensionId ?? waiting.id} : {}, response})).then(setSession),
    decline: (waiting, error = 'Declined') => transport.mutate('sessions.rejectSuspension', scoped({toolCallId: waiting.toolCallId,
      ...(waiting.suspensionId ?? waiting.id) ? {suspensionId: waiting.suspensionId ?? waiting.id} : {}, error})).then(setSession),
    setModel: model => transport.mutate('sessions.update', scoped({model})).then(setSession),
    /** Access as the chat's menu sets it, with whether it asks before acting (never for Read only, which cannot act). */
    setAccess: (permissionMode, finalConfirm = state.session?.runtimeConfig?.finalConfirm === true) =>
      transport.mutate('sessions.update', scoped({permissionMode, runtimeConfig: {finalConfirm: permissionMode !== 'read-only' && finalConfirm}})).then(setSession),
    setPlan: async on => {
      await transport.mutate('models.providerCliSetPlan', scoped({on}));
      const {plan: _plan, ...rest} = state.session?.toolState ?? {};
      setSession({toolState: on ? {...rest, plan: true} : rest});
    },
    refresh: refreshSession,
    close() {
      closed = true;
      cancel(retryTimer);
      for (const pending of [...awaiting.values()]) pending.settle('The chat closed.');
      stream?.close();
      bus?.close();
    },
    /** Loads the chat and opens its streams. */
    async start() {
      const [session, settings] = await Promise.all([
        transport.query('sessions.get', scoped()),
        transport.query('settings.getAll', {}).catch(() => undefined),
        readTranscript(),
      ]);
      setSession(session);
      if (settings?.followUpBehavior === 'steer') state.followUp = 'steer';
      state.running = session?.status === 'running';
      connect();
      listen();
      void refreshUsage();
      return api;
    },
  };
  return api;
}
