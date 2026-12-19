/* See THIRD_PARTY.md for applicable source credits. */
import {choiceAnswer} from './choice-answer.mjs';
import {randomUUID} from 'node:crypto';
import {PARSERS, acpName, acpRunFolder} from './stream.mjs';
import {choicesOf, controlsFor} from './acp-controls.mjs';
import {launch} from './process.mjs';
import {STDIO_MCP_BRIDGE, writeStdioMcpBridge} from './mcp-process.mjs';
import {acpChanges} from './approval.mjs';
import {acpNative} from './acp-native.mjs';
import {MCP_SERVER_NAME, autonomous, unconfined, isAuxTool, deny, dropWarm, hostFor, imagesNotice, modelNotice, probe, settleHost, resumeFailed, startFailed, unsupported, watchTurn} from './rpc.mjs';

export {STDIO_MCP_BRIDGE as STDIO_BRIDGE};

/* See THIRD_PARTY.md for applicable source credits. */
const ACP_VERSION = 2;
const supportedVersion = value => value === 1 || value === 2;
const acpInit = peer => peer.request('initialize', {protocolVersion: ACP_VERSION, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
  clientInfo: {name: 'aux', title: 'Aux', version: '1.0.0'}});

/** A native session list is an explicit request. It only initializes the agent; it creates no session or MCP server. */
export function acpNativeSessions(file, args, {env, cwd, cursor, auth, timeoutMs = 20000} = {}) {
  return probe(file, args, {env, cwd, timeoutMs, jsonrpc: true, strict: true}, undefined, async peer => {
    const init = await acpInit(peer);
    if (!supportedVersion(init?.protocolVersion)) throw Error('The agent answered with an unsupported ACP version.');
    if (!init?.agentCapabilities?.sessionCapabilities?.list) return {supported: false, canReplay: false, canResume: false, sessions: [], nextCursor: null};
    if (auth && (init.authMethods ?? []).some(method => method?.id === auth)) await peer.request('authenticate', {methodId: auth});
    const result = await peer.request('session/list', {cwd, ...(cursor ? {cursor} : {})});
    const sessions = (Array.isArray(result?.sessions) ? result.sessions : []).filter(row => typeof row?.sessionId === 'string' && row.sessionId.length <= 256)
      .map(row => ({sessionId: row.sessionId, cwd: typeof row.cwd === 'string' ? row.cwd : cwd,
        title: typeof row.title === 'string' ? row.title : '', updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null}));
    return {supported: true, canReplay: !!init.agentCapabilities.loadSession,
      canResume: !!(init.agentCapabilities.loadSession || init.agentCapabilities.sessionCapabilities?.resume), sessions,
      nextCursor: typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null};
  });
}

/** An ACP agent's options of `category`. An agent can have two model options (Fx: its provider, then
 * the model), so the model list is the one named `model`, else the longest. */
const acpOptions = (options, category) => (options ?? []).filter(option => option?.category === category);
const acpOption = (options, category) => {
  const found = acpOptions(options, category);
  return found.find(option => option.id === category) ?? found.sort((a, b) => choicesOf(b).length - choicesOf(a).length)[0];
};
const acpChoices = (options, category) => choicesOf(acpOption(options, category));
/** The model a session is on, by the agent's name for it: its model option's current choice, else ACP v1's `models`. */
function acpCurrentModel(host) {
  const option = acpOption(host.configOptions, 'model'), current = option ? option.currentValue : host.models?.currentModelId;
  const named = option ? choicesOf(option).find(choice => choice?.value === current) : (host.models?.availableModels ?? []).find(model => model?.modelId === current);
  return [named?.name, current].find(text => typeof text === 'string' && text);
}

/* See THIRD_PARTY.md for applicable source credits. */
export function acpModels(file, args, {env, cwd, timeoutMs = 20000, auth, strict = false, turnsOverAcp = true, effortsPerModel = false, selectMs = 10_000, forget} = {}) {
  return probe(file, args, {env, cwd, timeoutMs, jsonrpc: true, strict}, [], async (peer, {allow}) => {
    const init = await peer.request('initialize', {protocolVersion: ACP_VERSION, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
      clientInfo: {name: 'aux', title: 'Aux', version: '1.0.0'}});
    if (!supportedVersion(init?.protocolVersion)) return [];
    const method = typeof auth === 'function' ? auth(init) : auth;
    if (method && (init?.authMethods ?? []).some(entry => entry?.id === method)) await peer.request('authenticate', {methodId: method});
    const opened = await peer.request('session/new', {cwd, mcpServers: []});
    const levelsOf = configOptions => acpChoices(configOptions, 'thought_level').map(choice => choice?.value).filter(value => typeof value === 'string');
    const efforts = levelsOf(opened?.configOptions);
    const modelOption = acpOption(opened?.configOptions, 'model'), options = choicesOf(modelOption), described = new Map((opened?.models?.availableModels ?? []).map(model => [model?.modelId, model]));
    const listed = options.length ? options.map(choice => ({id: choice?.value, name: choice?.name}))
      : (opened?.models?.availableModels ?? []).map(model => ({id: model?.modelId, name: model?.name}));
    const ownLevels = new Map();
    if (effortsPerModel && modelOption && opened?.sessionId) {
      for (const {id} of listed.filter(model => typeof model.id === 'string' && model.id)) {
        // Explicit per-model facts (including an empty list) already win below.
        // Probing those would mutate the discovery session to learn nothing.
        if (modelFacts(described.get(id)).efforts || ownLevels.has(id)) continue;
        if (id === modelOption.currentValue) { ownLevels.set(id, efforts); continue; }
        allow(selectMs);
        // A model the agent won't select has no levels of its own to offer.
        const set = await peer.request('session/set_config_option', {sessionId: opened.sessionId, configId: modelOption.id, value: id}).catch(() => undefined);
        ownLevels.set(id, levelsOf(set?.configOptions));
      }
      allow(timeoutMs);
    }
    const ending = init?.agentCapabilities?.sessionCapabilities;
    if (opened?.sessionId && (ending?.delete || ending?.close))
      await peer.request(ending.delete ? 'session/delete' : 'session/close', {sessionId: opened.sessionId}).catch(() => {});
    if (opened?.sessionId && !ending?.delete && forget) await forget(opened.sessionId);
    const plan = !!acpPlanMode({configOptions: opened?.configOptions, modes: opened?.modes}).plan;
    const images = !turnsOverAcp || init?.agentCapabilities?.promptCapabilities?.image === true;
    return listed.filter(model => typeof model.id === 'string' && model.id).map(model => {
      // The session's effort choices are its current model's; a model that names its own (`modelFacts`) has those.
      const own = modelFacts(described.get(model.id)), levels = own.efforts ?? ownLevels.get(model.id) ?? efforts;
      return {id: model.id, name: typeof model.name === 'string' && model.name ? model.name : model.id, ...(levels.length ? {efforts: levels} : {}),
        ...(own.contextWindow ? {contextWindow: own.contextWindow} : {}), ...(plan ? {plan} : {}), ...(images ? {} : {vision: false})};
    });
  });
}

/** What an ACP agent says of one model beyond ACP's fields, in its `_meta`: its effort levels and context window. Grok Build
 * (1.0.70) gives `reasoningEfforts` [{value}] and `totalContextTokens`, Factory Droid (1.13.0) `factory.supportedReasoningEfforts`. */
function modelFacts(model) {
  const meta = model?._meta ?? {}, given = meta.reasoningEfforts ?? meta.factory?.supportedReasoningEfforts;
  const efforts = Array.isArray(given) ? given.map(level => typeof level === 'string' ? level : level?.value).filter(level => typeof level === 'string') : undefined;
  return {...(efforts ? {efforts} : {}), ...(Number.isSafeInteger(meta.totalContextTokens) && meta.totalContextTokens > 0 ? {contextWindow: meta.totalContextTokens} : {})};
}

/** Whether a command answers ACP's `initialize`. It starts the program, once, after the person
 * confirmed the exact command; no session or prompt. */
export function acpAnswers(file, args, {env, cwd, timeoutMs = 15000} = {}) {
  return probe(file, args, {env, cwd, timeoutMs, jsonrpc: true}, false, async peer => {
    const init = await peer.request('initialize', {protocolVersion: ACP_VERSION, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
      clientInfo: {name: 'aux', title: 'Aux', version: '1.0.0'}});
    return supportedVersion(init?.protocolVersion);
  });
}

/** An ACP form (a flat JSON Schema) as questions for Aux's ask_user_question card: one per field,
 * its choices from `oneOf`/`enum` (or yes and no), several for an array. A field is never judged by its words ("max
 * token budget" and "design token" are fields like any other). One that is secret by its type (`format: 'password'`,
 * `writeOnly`, or `x-secret`) is asked with `secret: true`, for the card to take it masked and out of the transcript. */
export const secretField = field => field?.format === 'password' || field?.writeOnly === true || field?.['x-secret'] === true;
function formChoices(field) {
  const source = field?.type === 'array' ? field.items : field;
  const choices = field?.type === 'array' ? source?.anyOf ?? source?.oneOf : source?.oneOf ?? source?.anyOf;
  return (choices ?? (source?.enum ?? []).map(value => ({const: value}))).filter(choice => String(choice?.title ?? choice?.const ?? ''));
}
export function elicitationQuestions(schema = {}, message = '') {
  const fields = Object.entries(schema?.properties ?? {});
  if (!fields.length) return [];
  const header = (key, field) => String(field?.title ?? key).slice(0, 30);
  return fields.map(([key, field]) => {
    const choices = formChoices(field);
    const options = field?.type === 'boolean' ? [{label: 'Yes', description: ''}, {label: 'No', description: ''}]
      : (choices ?? []).map(choice => ({label: String(choice?.title ?? choice?.const ?? ''), description: ''})).filter(option => option.label);
    const asked = [fields.length === 1 ? message : '', field?.description ?? ''].filter(Boolean).join('\n\n');
    return {key, question: asked || String(field?.title ?? key),
      header: header(key, field), options, ...(field?.type === 'array' ? {multiple: true} : {}), ...(secretField(field) ? {secret: true} : {})};
  });
}
/** The card's answers (one per question, in order) as the form's content, choices mapped back to their values. */
export function elicitationContent(schema = {}, questions, answers) {
  const content = {};
  for (const [index, question] of questions.entries()) {
    const field = schema.properties?.[question.key] ?? {};
    const {text, picks} = choiceAnswer(question, answers[index]);
    const choices = formChoices(field);
    const picked = picks.map(i => choices[i] && Object.hasOwn(choices[i], 'const') ? choices[i].const : question.options[i].label);
    if (!text && !picked.length) continue;
    if (field.type === 'boolean') content[question.key] = picks.length ? picks[0] === 0 : /^(yes|true)$/i.test(text.trim());
    else if (field.type === 'array') content[question.key] = picked.length ? picked : choices.length ? [text] : text.split(/,\s*/).filter(Boolean);
    else if (picked.length) content[question.key] = picked[0];
    else if (field.type === 'number' || field.type === 'integer') { const number = Number(text); if (Number.isFinite(number)) content[question.key] = number; }
    else content[question.key] = text;
  }
  return content;
}

/** A form question (ACP's elicitation/create, Codex's mcpServer/elicitation/request) answered on Aux's question card:
 * the form's content, or declined when nobody can be asked or the person left it. A link to open (`mode: 'url'`, an MCP
 * server's sign-in) is shown with the link for the person to open; once they say they did, it is accepted, and the
 * server goes on when its page finishes. */
export const OPENED = 'I opened it';
export async function formAnswer({mode, requestedSchema, message, url}, ask) {
  if (mode === 'url' && typeof url === 'string' && /^https?:\/\//i.test(url)) {
    const [answer] = ask ? await ask([{question: [message, url].filter(Boolean).join('\n\n'), header: 'Open a link',
      options: [{label: OPENED, description: 'Finish there, then go on'}, {label: 'Not now', description: ''}]}]) ?? [] : [];
    return answer === OPENED ? {action: 'accept'} : {action: 'decline'};
  }
  const questions = mode === 'form' ? elicitationQuestions(requestedSchema, message) : [];
  const answers = questions.length && ask ? await ask(questions, {structured: true}) : null;
  return answers ? {action: 'accept', content: elicitationContent(requestedSchema, questions, answers)} : {action: 'decline'};
}

const ACP_KINDS = {execute: 'command', edit: 'write', delete: 'write', move: 'write', read: 'read', search: 'read', fetch: 'fetch'};
function acpPermissionRequest(call = {}, cwd) {
  const input = call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {};
  const kind = ACP_KINDS[call.kind] ?? 'tool';
  const changes = acpChanges(call.content), paths = (call.locations ?? []).map(location => location?.path).filter(Boolean);
  /* See THIRD_PARTY.md for applicable source credits. */
  const folder = kind === 'command' ? acpRunFolder(input, cwd, true) : undefined;
  // The command: its input's (Antigravity's run_command names it `CommandLine`), else the title, which Gemini CLI, sending
  // no input, makes the command itself.
  return {kind, name: call.title ?? 'tool', input, command: [].concat(input.command ?? input.CommandLine ?? call.title ?? '').join(' '),
    path: paths[0] ?? input.path ?? input.file_path, url: input.url, ...(folder ? {cwd: folder} : {}),
    ...(changes.length ? {changes} : {}), ...(paths.length > 1 || (paths.length && kind === 'read') ? {patterns: paths} : {})};
}
const acpAllowsOnce = (options = []) => options.some(entry => entry.kind === 'allow_once');
/** The option for Aux's answer. A yes takes allow_once where the agent offers it, so the agent asks again next time and
 * Aux's own "Always for this chat" (which holds while the chat keeps its access) answers it with no card. An agent that
 * offers only allow_always gets that, once the person said yes on a card that told them it is a standing grant. */
export function acpChoice(options = [], allowed) {
  const kinds = allowed ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  const option = kinds.map(kind => options.find(entry => entry.kind === kind)).find(Boolean);
  return option ? {outcome: {outcome: 'selected', optionId: option.optionId}} : {outcome: {outcome: 'cancelled'}};
}
/** What the card says when the agent offers only a standing approval. */
export const STANDING_REASON = product => `${product} offers only to allow this from now on in this session, so a yes stands for its later requests like this one.`;

/** MCP over stdio for an agent that advertises neither MCP-over-ACP nor HTTP MCP: a persistent keep-alive
 * Node bridge on Aux's bundled runtime (`mcp-process.mjs`), zero per-call forks. */
function stdioBridge(request, host) {
  // An agent on an SSH Project's host gets the host's own bridge, in the turn's run folder there (drivers.mjs hostBridge).
  if (request.stdioMcp) return request.stdioMcp();
  const {file, server} = writeStdioMcpBridge(request.runDir ?? request.cwd, request.mcp, {name: MCP_SERVER_NAME});
  host.files.push(file);
  return server;
}

/** Whether an ACP agent advertised MCP-over-ACP tunneling in its `initialize` response. */
const supportsMcpOverAcp = init => init?.agentCapabilities?.mcpCapabilities?.acp === true
  || init?.agentCapabilities?.mcp?.acp === true
  || init?._meta?.mcp?.overAcp === true;

/** Forwards one MCP JSON-RPC payload tunneled over ACP directly to Aux's turn handler (in-process when
 * available, else via loopback HTTP to the turn's MCP endpoint). */
async function forwardMcpOverAcp(request, payload) {
  if (typeof request.mcp?.answer === 'function') return request.mcp.answer(payload);
  // On an SSH Project's host `url` is the host's way back; this side reaches Aux where it is (`localUrl`).
  const response = await fetch(request.mcp.localUrl ?? request.mcp.url, {method: 'POST',
    headers: {authorization: `Bearer ${request.mcp.token}`, 'content-type': 'application/json'}, body: JSON.stringify(payload)});
  if (response.status === 202) return null;
  const text = await response.text();
  return text.trim() ? JSON.parse(text) : null;
}

const invalidParams = message => Object.assign(Error(message), {rpcCode: -32602});

/* See THIRD_PARTY.md for applicable source credits. */
export async function runAcp(entry, request, ctx, env) {
  // Live can warm the transport before there is a turn. Only initialize is safe here:
  // even opening a session can persist a chat or start a tool process.
  const preparing = request.prepareLive === true;
  if (preparing && (request.resume || request.woken)) return ctx.feed(ctx.attempt, [{type: 'done'}]);
  // Full access starts an agent in its own full-autonomy mode where configured (`request.fullAccessArgs` or `fullAccess.acpArgs`).
  // A tool-less quick call starts it with its tools dropped where configured (`request.noToolsArgs` or `noTools.acpArgs`).
  const args = (request.noTools ? (request.noToolsArgs ?? entry.noTools?.acpArgs) : undefined)
    ?? (autonomous(request) ? (request.fullAccessArgs ?? entry.fullAccess?.acpArgs) : undefined)
    ?? (request.plan && entry.id === 'gemini' && !request.acpArgs ? ['--acp', '--approval-mode=plan'] : undefined)
    ?? request.acpArgs ?? entry.acpArgs;
  // An agent with a way back of its own (acp-native.mjs) moves its session before the prompt, in a process that hasn't
  // opened it yet: a parked one holding the session as it was goes.
  const native = acpNative(entry.id), moves = !!native && !!request.resume && !!(request.rewind || request.fork);
  if (moves && request.warm) dropWarm(request.warm.chat);
  const {host} = hostFor(request, () => launch(request.file, args, {cwd: request.cwd, env, stdin: 'pipe', unconfined: unconfined(request)}), true);
  const {child, peer} = host;
  // `woken`: the agent went on by itself after its last turn (listenIdle); this turn shows that and sends no prompt.
  const woken = !!request.woken;
  const parser = PARSERS.acp({woken});
  const approve = request.approve ?? deny;
  const opensSession = !host.session;
  let sessionId = host.session, prompting = false, loading = false, marker;
  // What was declined while the prompt ran: an agent that ends its turn on a declined call (OpenCode 2.5.1 answers its
  // prompt `cancelled`: its ACP reply has no way to say "go on") is prompted on with what was declined, so a decline
  // refuses that call alone, as it does for Aux's own agent.
  const declined = [];
  const early = [];
  const updateControls = (message, update) => {
    if (!update || !['current_mode_update', 'config_option_update', 'available_commands_update'].includes(update.sessionUpdate)) return false;
    if (!sessionId) {
      if (early.length < 16) early.push(message);
      return true;
    }
    if (message.params?.sessionId !== sessionId) return true;
    if (update.sessionUpdate === 'current_mode_update') host.mode = update.currentModeId ?? host.mode;
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) host.configOptions = update.configOptions;
    host.controls?.update(update);
    return true;
  };

  // A process kept after a Stop may still send something of the stopped prompt: until this turn's prompt goes out it is
  // not this turn's, and nothing it asks is granted.
  const stale = () => host.stopped && !prompting && !woken;
  host.handlers = {
    request: async ({method, params = {}}) => {
      if (preparing) return method === 'session/request_permission' ? {outcome: {outcome: 'cancelled'}} : unsupported();
      if (stale()) return method === 'session/request_permission' ? acpChoice(params.options, false) : unsupported();
      if (method === 'session/request_permission') {
        // One of Aux's own tools is asked when it reaches Aux (isAuxTool): no second card for the agent's own check.
        if (!ACP_KINDS[params.toolCall?.kind] && isAuxTool(acpName(params.toolCall ?? {}), request.auxTools?.())) return acpChoice(params.options, true);
        // An agent that offers only a standing approval is asked as any other, and its card says the yes stands.
        const asked = acpPermissionRequest(params.toolCall, request.cwd);
        const answer = await approve(acpAllowsOnce(params.options) ? asked : {...asked, reason: STANDING_REASON(entry.product)});
        // A Stop settles what is still asked as ACP says a cancelled prompt's requests are: `cancelled`, not a refusal.
        if (request.signal?.aborted) return {outcome: {outcome: 'cancelled'}};
        if (!answer.allow && prompting) declined.push(declineNote(asked, answer.reason));
        return acpChoice(params.options, answer.allow);
      }
      /* See THIRD_PARTY.md for applicable source credits. */
      if (method === 'elicitation/create') return formAnswer(params, request.ask);
      // MCP-over-ACP: direct in-process MCP tunneling over the ACP stdio channel (zero subprocesses, zero sockets).
      if (host.mcpOverAcp && (method === 'mcp/connect' || method === '_mcp/connect')) {
        const expectedUrl = `acp:${host.mcpOverAcp.uuid}`;
        if ((params.acp_url && params.acp_url !== expectedUrl) || (params.acpId && params.acpId !== host.mcpOverAcp.uuid)
            || (params.uuid && params.uuid !== host.mcpOverAcp.uuid)
            || (params.serverId && params.serverId !== MCP_SERVER_NAME && params.serverId !== host.mcpOverAcp.uuid))
          throw invalidParams('Unknown MCP-over-ACP server.');
        host.mcpOverAcp.prefix = method.startsWith('_mcp/') ? '_mcp' : 'mcp';
        const connectionId = randomUUID();
        host.mcpOverAcp.connections.add(connectionId);
        return {connectionId};
      }
      if (host.mcpOverAcp && (method === 'mcp/disconnect' || method === '_mcp/disconnect')) {
        host.mcpOverAcp.connections.delete(params.connectionId);
        return {};
      }
      if (host.mcpOverAcp && request.mcp && (method === 'mcp/message' || method === '_mcp/message')) {
        host.mcpOverAcp.prefix = method.startsWith('_mcp/') ? '_mcp' : 'mcp';
        if (params.connectionId !== undefined && !host.mcpOverAcp.connections.has(params.connectionId))
          throw invalidParams('Unknown MCP-over-ACP connection.');
        const wrapped = params.message && typeof params.message === 'object';
        const inner = wrapped ? params.message : {jsonrpc: '2.0', ...(params.id !== undefined ? {id: params.id} : {}),
          method: params.method, ...(params.params !== undefined ? {params: params.params} : {})};
        const reply = await forwardMcpOverAcp(request, inner);
        return wrapped ? (reply ? {message: reply} : {}) : (reply ?? {});
      }
      return unsupported();
    },
    // session/load replays the stored conversation as updates; Aux already shows it.
    notification: message => {
      if (preparing) return [];
      if (host.mcpOverAcp && request.mcp && (message.method === 'mcp/message' || message.method === '_mcp/message')) {
        host.mcpOverAcp.prefix = message.method.startsWith('_mcp/') ? '_mcp' : 'mcp';
        const params = message.params ?? {};
        const inner = params.message && typeof params.message === 'object' ? params.message : params;
        if (inner?.method) forwardMcpOverAcp(request, inner).catch(() => {});
        return [];
      }
      const update = message.method === 'session/update' ? message.params?.update : undefined;
      if (prompting && message.params?.sessionId === sessionId) marker?.seen(update);
      if (updateControls(message, update)) return [];
      return loading || stale() ? [] : parser.push(message);
    },
  };
  // What the agent did while it waited for this turn (listenIdle) is this turn's, first.
  const backlog = host.backlog ?? [];
  Object.assign(host, {backlog: [], idle: null});
  /* See THIRD_PARTY.md for applicable source credits. */
  const steer = ({prompt, images}) => sessionId ? peer.request('_session/steering', {sessionId, prompt: promptBlocks(host.capabilities, prompt, images)})
    .then(answer => answer?.outcome === 'injected', () => false) : false;
  Object.assign(ctx.current, {child, host, canSteer: () => !!sessionId && !!(prompting || woken),
    interrupt: () => sessionId && prompting ? peer.notify('session/cancel', {sessionId}) : ctx.stop(), ...(host.steering ? {steer} : {})});
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  const stop = () => { ctx.stop(); };
  const start = (async () => {
    if (opensSession) {
      const init = host.acpInit ?? await peer.request('initialize', {protocolVersion: ACP_VERSION, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false,
        ...(request.ask ? {elicitation: {form: {}}} : {}), ...(request.mcp?.url ? {_meta: {mcp: {overAcp: true}}} : {})},
        ...(request.mcp?.url ? {_meta: {mcp: {overAcp: true}}} : {}),
        clientInfo: {name: 'aux', title: 'Aux', version: request.clientVersion ?? '1.0.0'}});
      if (!supportedVersion(init?.protocolVersion)) throw Error(`${entry.product} answered with an unsupported ACP version.`);
      if (!ctx.live()) return stop();
      if (preparing) {
        host.acpInit = init;
        host.mcpStatus = 'none';
        ctx.dispatch({type: 'ready', attempt: ctx.attempt});
        return ctx.feed(ctx.attempt, [{type: 'done'}]);
      }
      host.acpInit = undefined;
      // An agent that signs in only when asked (Antigravity, or custom local agent `auth`): before any session.
      const configuredAuth = request.acpAuth ?? entry.acpAuth;
      const auth = typeof configuredAuth === 'function' ? configuredAuth(init) : configuredAuth;
      if (auth && (init?.authMethods ?? []).some(method => method?.id === auth)) {
        await peer.request('authenticate', {methodId: auth});
        if (!ctx.live()) return stop();
      }
      host.capabilities = init?.agentCapabilities ?? {};
      host.mcpOverAcp = supportsMcpOverAcp(init) ? {uuid: randomUUID(), connections: new Set(), prefix: 'mcp'} : null;
      if (entry.acpImageRequired && !host.capabilities.promptCapabilities?.image) throw Error(`${entry.product} did not enable image prompts. Update the CLI and try again.`);
      if (init?._meta?.steering?.supported === true) {
        host.steering = true;
        ctx.current.steer = steer;
      }
    }
    ctx.dispatch({type: 'ready', attempt: ctx.attempt});
    for (const {message, resolve} of backlog) message.id === undefined ? ctx.feed(ctx.attempt, host.handlers.notification(message)) : resolve(host.handlers.request(message));
    // A woken turn sends nothing: it ends once the agent has been quiet a while (stream.mjs acpParser `woken`).
    if (woken) return parser.pending() || ctx.feed(ctx.attempt, [{type: 'settle', event: {type: 'done', reason: 'end'}}]);
    const capabilities = host.capabilities ?? {};
    if (opensSession) {
      // Aux's tools over MCP-over-ACP when advertised, else HTTP when supported, else the persistent keep-alive Node stdio bridge.
      const mcpServers = !request.mcp?.url ? [] : host.mcpOverAcp
        ? [{type: 'acp', name: MCP_SERVER_NAME, uuid: host.mcpOverAcp.uuid}]
        : capabilities.mcpCapabilities?.http
          ? [{type: 'http', name: MCP_SERVER_NAME, url: request.mcp.url, headers: [{name: 'Authorization', value: `Bearer ${request.mcp.token}`}]}]
          : [stdioBridge(request, host)];
      host.mcpStatus = !request.mcp?.url ? 'none' : (host.mcpOverAcp || capabilities.mcpCapabilities?.http) ? 'connected' : 'bridged';
      const directories = entry.additionalDirectories && capabilities.sessionCapabilities?.additionalDirectories
        ? (request.folders ?? []).filter(folder => folder !== request.cwd) : [];
      const where = {cwd: request.cwd, mcpServers, ...(directories.length ? {additionalDirectories: directories} : {})};
      let opened;
      // Where the session goes back to, or the fork it goes on in (a new session, which the chat keeps).
      const moved = moves ? await native.move({peer, request, env, where, capabilities}) : {resume: request.resume};
      if (!ctx.live()) return stop();
      if (moved.opened) {
        opened = moved.opened;
        sessionId = opened.sessionId;
      } else if (request.resume) {
        // session/resume continues without replaying the conversation; session/load replays it.
        if (capabilities.sessionCapabilities?.resume) {
          opened = await peer.request('session/resume', {sessionId: moved.resume, ...where}).catch(error => { throw resumeFailed(error); });
        } else {
          if (!capabilities.loadSession) throw resumeFailed(Error(`${entry.product} cannot resume a session.`));
          loading = true;
          opened = await peer.request('session/load', {sessionId: moved.resume, ...where}).catch(error => { throw resumeFailed(error); });
          loading = false;
        }
        sessionId = moved.resume;
        // A rewind in place: the session no longer holds what went (native-history.mjs recordFailure).
        if ((await moved.after?.(sessionId))?.reverted) ctx.feed(ctx.attempt, [{type: 'reverted'}]);
      } else {
        opened = await peer.request('session/new', where);
        sessionId = opened?.sessionId;
      }
      if (!ctx.live()) return stop();
      ctx.feed(ctx.attempt, [{type: 'session', id: sessionId}]);
      Object.assign(host, {configOptions: opened?.configOptions, models: opened?.models, modes: opened?.modes, mode: opened?.modes?.currentModeId});
    }
    if (!sessionId) throw Error(`${entry.product} opened no ACP session.`);
    host.controls ??= controlsFor(host, sessionId);
    for (const message of early) updateControls(message, message.params?.update);
    const settings = [];
    for (const option of request.threadOptions ?? []) {
      const before = host.configOptions?.find(row => row.id === option.id);
      const advertised = choicesOf(before).some(row => row?.value === option.value);
      const sent = advertised && before?.currentValue !== option.value;
      let status = 'confirmed';
      try { await host.controls.set(option.id, option.value); }
      catch (error) { status = error?.code === 'unconfirmed' ? 'unconfirmed' : advertised ? 'rejected' : 'unavailable'; }
      settings.push({id: option.id, requested: option.value, advertised, sent, status,
        confirmed: status === 'unconfirmed' ? null : host.configOptions?.find(row => row.id === option.id)?.currentValue ?? null});
      if (!ctx.live()) return stop();
    }

    /* See THIRD_PARTY.md for applicable source credits. */
    const keptModel = error => { throw Error(`${entry.product} could not switch to ${request.model}: ${error.message}`); };
    let modelOption = false;
    for (const [category, value] of [['model', request.model], ['thought_level', request.effort ?? request.requestedEffort]]) {
      const option = value && acpOptions(host.configOptions, category).find(entry => choicesOf(entry).some(choice => choice?.value === value));
      if (option && category === 'model') modelOption = true;
      const fact = {id: category, requested: value ?? null, advertised: !!option, sent: false,
        confirmed: option?.currentValue ?? acpOption(host.configOptions, category)?.currentValue ?? null,
        status: !value ? 'inherited' : !option ? 'unavailable' : 'confirmed'};
      settings.push(fact);
      if (!option || option.currentValue === value) continue;
      fact.sent = true;
      const before = host.configOptions;
      let set;
      try { set = await peer.request('session/set_config_option', {sessionId, configId: option.id, value}); }
      catch (error) {
        if (category === 'model') keptModel(error);
        fact.status = 'rejected';
        request.log?.warn?.(`[provider-cli] ${entry.product} kept its own effort`, error.message);
        continue;
      }
      if (host.configOptions === before && Array.isArray(set?.configOptions)) host.configOptions = set.configOptions;
      const current = host.configOptions?.find(row => row.id === option.id);
      fact.confirmed = host.configOptions === before ? null : current?.currentValue ?? null;
      fact.status = fact.confirmed === null ? 'unconfirmed' : fact.confirmed === value ? 'confirmed' : 'different';
      if (!ctx.live()) return stop();
    }
    const modelSetting = settings.findLast(setting => setting.id === 'model');
    const models = host.models, listed = (models?.availableModels ?? []).some(model => model?.modelId === request.model);
    if (request.model && !modelOption && listed && models.currentModelId !== request.model) {
      modelSetting.sent = true;
      await peer.request('session/set_model', {sessionId, modelId: request.model}).catch(keptModel);
      models.currentModelId = request.model;
      if (!ctx.live()) return stop();
    }
    // A model the agent doesn't offer (its list changed since Aux read it) can't be switched to: the agent runs
    // the one its session is on, and the chat says which, where it would otherwise read as the chosen model's turn.
    if (request.model && !modelOption && !listed) ctx.feed(ctx.attempt, modelNotice(entry.product, request.model, acpCurrentModel(host)));
    await setPlanMode(peer, host, sessionId, !!request.plan, request.log, entry.product);
    if (listed && !modelOption) Object.assign(modelSetting, {advertised: true, status: modelSetting.sent ? 'unconfirmed' : 'confirmed',
      confirmed: modelSetting.sent ? null : models.currentModelId});
    request.onSettings?.(settings);
    host.controls.configure(request.controls);
    if (!ctx.live()) return stop();
    const prompt = [
      // ACP has no system-prompt field; a new session opens with Aux's instructions, and a resumed one is told them again
      // when they changed (aux-daemon.mjs `instructionsChanged`).
      ...(request.systemPrompt && ((!request.resume && opensSession) || (request.resume && request.instructionsChanged)) ? [{type: 'text', text: `<aux-instructions>\n${request.systemPrompt}\n</aux-instructions>`}] : []),
      ...(request.resume && request.planDirective ? [{type: 'text', text: `<aux-instructions>\n${request.planDirective}\n</aux-instructions>`}] : []),
      ...promptBlocks(capabilities, request.prompt, request.images),
    ];
    // An agent that takes no images (its prompt capabilities, read at initialize) gets the text alone, and the chat says so.
    if (request.images?.length && !capabilities.promptCapabilities?.image) ctx.feed(ctx.attempt, imagesNotice(entry.product));
    // The turn's own mark, which a later rewind or fork goes back to (native-history.mjs), before its end is told.
    marker = await native?.marker(peer, sessionId);
    if (!ctx.live()) return stop();
    prompting = true;
    ctx.steeringReady?.();
    host.stopped = false;
    ctx.feed(ctx.attempt, [{type: 'prompted'}]);
    let result = await peer.request('session/prompt', {sessionId, prompt});
    // A turn the agent ended itself on a decline, not one the person stopped, goes on, its usage counted whole.
    while (result?.stopReason === 'cancelled' && declined.length && ctx.live() && ctx.cause() !== 'cancelled' && !host.stopped) {
      const note = declined.splice(0).join('\n');
      const next = await peer.request('session/prompt', {sessionId, prompt: [{type: 'text', text: `<aux-instructions>\n${note}\n</aux-instructions>`}]});
      result = {...next, ...(result.usage || next?.usage ? {usage: addUsage(result.usage, next?.usage)} : {})};
    }
    const mark = await marker?.mark();
    if (mark) ctx.feed(ctx.attempt, [{type: 'native', id: mark}]);
    ctx.feed(ctx.attempt, parser.push({method: 'aux/prompt-result', result}));
  })();
  start.catch(startFailed(entry, ctx, child, !!request.resume));
  const unwatchMcp = preparing ? undefined : request.mcp?.onToolsChanged?.(() => {
    if (!host.mcpOverAcp) return;
    const notifyMethod = `${host.mcpOverAcp.prefix ?? 'mcp'}/message`;
    const note = {jsonrpc: '2.0', method: 'notifications/tools/list_changed'};
    if (host.mcpOverAcp.connections.size) {
      for (const connectionId of host.mcpOverAcp.connections) peer.notify(notifyMethod, {connectionId, message: note});
    } else {
      peer.notify(notifyMethod, {serverId: MCP_SERVER_NAME, uuid: host.mcpOverAcp.uuid, message: note});
    }
  });
  let ended;
  try {
    ({ended} = await watchTurn(host, parser, peer.receive, ctx, opensSession && !!request.resume));
  } finally {
    unwatchMcp?.();
  }
  if (!ended) return void (host.handlers = null);
  // Work still running when the turn ended (a background shell or subagent) keeps the agent up while it lasts.
  await settleHost(host, request, ctx, sessionId, {ms: parser.pending() ? BACKGROUND_MS : undefined, busy: parser.pending()});
  // What an agent sends after a Stop is the stopped turn's trailing output, not work of its own: it starts no turn.
  if (host.warm && !preparing) listenIdle(host, sessionId, ctx.cause() === 'cancelled' ? undefined : request.warm.wake, updateControls);
}

/** What the agent is told of a call Aux declined: the call, and why where Aux said (plan mode, Read only, the person's reply). */
function declineNote(asked, reason) {
  const what = asked.kind === 'command' ? `the command \`${asked.command}\`` : asked.path ? `${asked.name} on ${asked.path}` : asked.url ?? asked.name;
  return `The person declined ${what}${reason ? `: ${reason}` : ''}. It did not run. Go on with the task without it, or say what you need.`;
}
/** Two ACP usage records as one: each count summed. */
const addUsage = (a = {}, b = {}) => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])]
  .filter(key => Number.isFinite(a[key] ?? 0) && Number.isFinite(b[key] ?? 0)).map(key => [key, (a[key] ?? 0) + (b[key] ?? 0)]));

/** A prompt's text and images, as far as the agent takes images. */
const promptBlocks = (capabilities = {}, text, images = []) => {
  const taken = capabilities.promptCapabilities?.image ? images : [];
  return [{type: 'text', text: text + (images.length > taken.length ? '\n[image omitted]' : '')}, ...taken.map(image => ({type: 'image', data: image.data, mimeType: image.mimeType}))];
};

// How long a parked agent with work still running stays up with nothing from it (a warm one otherwise goes after rpc.mjs
// WARM_MS): each thing it does meanwhile (`ACTIVITY`) starts the 30 minutes again, so long background work is never cut off.
const BACKGROUND_MS = 30 * 60000;
// What a parked agent sends that is work of its own: what it says, thinks and runs. Its housekeeping (usage, modes,
// titles, commands) is not.
const ACTIVITY = new Set(['agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'agent_thought', 'tool_call', 'tool_call_update', 'plan']);
/** After a turn the agent can go on by itself: OpenCode wakes its session when a background shell or subagent it
 * started finishes (its ACP turn.ts followBackground), with no prompt open. What it sends then is kept, and the
 * chat is asked once for a turn of its own (`wake`, the session's), which takes this process up and plays it first
 * (runAcp `woken`). A question it asks meanwhile waits for that turn's card. */
function listenIdle(host, sessionId, wake, updateControls) {
  host.idle = message => {
    if (message.method === 'session/update' && updateControls(message, message.params?.update)) return undefined;
    const asks = message.id !== undefined, works = message.method === 'session/update' && message.params?.sessionId === sessionId && ACTIVITY.has(message.params.update?.sessionUpdate);
    if (asks || works) host.touch?.();
    if (!wake) return undefined;
    if (!asks && !works) return undefined;
    const answer = asks ? new Promise(resolve => host.backlog.push({message, resolve})) : void host.backlog.push({message});
    // Due while it waits parked: a turn that takes the process up plays it (runAcp), so a later wake has nothing to show.
    if (host.backlog.length === 1) wake(() => host.warm && host.backlog.length > 0);
    return answer;
  };
}

/* See THIRD_PARTY.md for applicable source credits. */
const planModeId = id => typeof id === 'string' && ['plan', 'architect'].includes(id.slice(id.lastIndexOf('#') + 1));
/** An ACP agent's plan mode: its `mode` config option, else ACP v1's session modes. */
export function acpPlanMode(host) {
  const option = acpOptions(host.configOptions, 'mode').find(entry => entry.type === undefined || entry.type === 'select');
  if (option) {
    const choices = choicesOf(option).map(choice => choice?.value).filter(value => typeof value === 'string');
    return {plan: choices.find(planModeId), current: option.currentValue, option};
  }
  const modes = (host.modes?.availableModes ?? []).map(mode => mode?.id).filter(value => typeof value === 'string');
  return {plan: modes.find(planModeId), current: host.mode ?? host.modes?.currentModeId};
}
async function setPlanMode(peer, host, sessionId, on, log, product) {
  const {plan, current: observed, option} = acpPlanMode(host);
  // Remember the last sent mode for restoration only. Never write it into the provider's catalog.
  const current = option && host.pendingMode?.options === host.configOptions ? host.pendingMode.value : observed;
  if (!plan) return;
  const wanted = on ? plan : planModeId(current) ? host.beforePlan : current;
  if (!wanted || wanted === current) return;
  if (on) host.beforePlan = current;
  try {
    if (option) {
      const before = host.configOptions;
      const set = await peer.request('session/set_config_option', {sessionId, configId: option.id, value: wanted});
      if (host.configOptions === before && Array.isArray(set?.configOptions)) host.configOptions = set.configOptions;
      host.pendingMode = host.configOptions === before ? {options: before, value: wanted} : undefined;
    } else {
      await peer.request('session/set_mode', {sessionId, modeId: wanted});
      host.mode = wanted;
    }
  } catch (error) {
    // A turn asked to plan doesn't run with the agent free to act on its own judgement of the mode.
    if (on) throw Error(`${product} did not switch to plan mode: ${error.message}`);
    log?.warn?.(`[provider-cli] ${product} kept plan mode`, error.message);
  }
}
