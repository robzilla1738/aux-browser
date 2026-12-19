import {createOperator, CONTRACT} from './operator.mjs';
import {createRenderer} from './render.mjs';
import {createComputerTools, originsFromRequest} from './tools.mjs';
import {sessionTabs} from './session-tabs.mjs';
import {createActorTransport} from './transport.mjs';
import PORTS from '../../../scripts/lib/aux-ports.json' with {type: 'json'};

export const REQUIRED = Object.freeze({kinds: ['background-tab'], actions: ['click', 'type', 'select', 'scroll', 'navigate', 'back', 'forward', 'wait']});
export const TOOL_NAMES = Object.freeze(['browser_open', 'browser_observe', 'browser_act', 'browser_close']);
const RECHECK_MS = 30000;

export {sessionTabs};

export function createComputerUse({typebox, tools: t, enabled, transport, render = createRenderer(), requestOrigins = originsFromRequest, playbooks, onCursor = null, now = Date.now}) {
  let state = {status: 'unchecked'}, checking = null, checkedAt = -Infinity, generation = 0;
  const tabs = sessionTabs(t), operator = createOperator({bridge: transport, render, tabs, onCursor, deferDelivery: true});
  const forContext = createComputerTools({typebox, tools: t, operator, requestOrigins, playbooks});
  // A closed browser session released every surface; the next one may be another build.
  transport.onClose?.(() => { operator.reset(); generation++; checking = null; state = {status: 'unchecked'}; checkedAt = -Infinity; });

  async function handshake() {
    try {
      const version = await transport.call('getVersion', {});
      if (version.contract !== CONTRACT) return {status: 'old', detail: `the browser speaks ${version.contract ?? 'no contract'}, not ${CONTRACT}`};
      const missing = [...REQUIRED.kinds.filter(kind => !version.kinds?.includes(kind)), ...REQUIRED.actions.filter(action => !version.actions?.includes(action))];
      return missing.length ? {status: 'missing', detail: `the browser lacks ${missing.join(', ')}`} : {status: 'ready', version};
    } catch (error) {
      return {status: error.code === 'not-found' ? 'absent' : 'unreachable', detail: error.message};
    }
  }

  /** Starts a handshake unless one is running, the bridge is ready, or the last try is recent. */
  function refresh({onDemand = false} = {}) {
    if (checking || state.status === 'ready' || (!onDemand && now() - checkedAt < RECHECK_MS)) return checking;
    checkedAt = now();
    const current = generation;
    const check = handshake().then(result => {
      if (generation !== current) return;
      // Before any surface of this browser session exists.
      if (result.status === 'ready') tabs.releaseLeftovers();
      state = result;
    }).finally(() => { if (checking === check) checking = null; });
    return (checking = check);
  }

  const allowed = context => enabled(context.accountId);
  return {
    status: () => state,
    // A new CDP session can advertise different optional tools and actions.
    configurationKey: () => state.status === 'ready' ? `ready-${generation}` : 'offline',
    refresh,
    /** AgentSession.create awaits this before any harness constructs its synchronous toolset,
     * including the tool list exported to a local CLI's per-turn MCP server. */
    async prepare(context) {
      if (allowed(context)) await refresh({onDemand: true});
    },
    /** The chat's owned session tabs as the supplied close receives them: its surfaces close here,
     * through the bridge (the extension can't close an agent surface), and a row left with no
     * surface is only removed, since its tab was already given back. Returns the other rows. */
    async closeChatTabs(accountId, sessionId, rows) {
      await operator.closeChat(`chat:${sessionId}`, accountId);
      for (const row of rows) if (row.source === 'computer-use' && t.getSessionTab(accountId, row.id)) t.removeSessionTab(accountId, row.id);
      return rows.filter(row => row.source !== 'computer-use');
    },
    ownedChats: accountId => operator.ownedChats(accountId),
    /** The chat's context was compacted: its surfaces' next acts return the whole view, not only what changed. */
    forgetSeen: sessionId => operator.forgetSeen(`chat:${sessionId}`),
    /** The chat's surface it read last, background tab or headless page, for the phone's live view: {targetId, url, kind}. */
    watchable: sessionId => operator.watchable(`chat:${sessionId}`),
    /** None unless the account opted in and its browser passed the handshake. */
    tools(context) {
      if (!allowed(context)) return [];
      if (state.status !== 'ready') { refresh(); return []; }
      return forContext(context, state.version?.actions, state.version?.methods, state.version?.waitUntil, state.version?.features);
    },
  };
}

// The browser's DevTools port for the kind of build this is: the daemon's build defines AUX_DEVELOPMENT_BUILD, and
// unbundled it is a release build, as the daemon's own config reads it.
const BROWSER_CDP_HOST = `127.0.0.1:${PORTS[typeof AUX_DEVELOPMENT_BUILD === 'boolean' && AUX_DEVELOPMENT_BUILD ? 'development' : 'release'].browserCdp}`;

/** The daemon's real transport: its CDP host (read when connecting, since the supplied config
 * initializes late, and otherwise this build's own) and the installation key's challenge signer, absent outside Aux. */
export const daemonTransport = t => createActorTransport({host: () => t.cdpHost ?? BROWSER_CDP_HOST, sign: t.signInstallationChallenge && (challenge => t.signInstallationChallenge(challenge))});
