/** Muse Code over its session host (`muse serve`, MSP v1): the turn, its approvals and questions answered by
 * Aux, and its model catalog. */
import {choiceAnswer} from './choice-answer.mjs';
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {cliToolNames} from '../prompts/cli.ts';
import {PARSERS} from './stream.mjs';
import {launch} from './process.mjs';
import {acpModels} from './acp.mjs';
import {MCP_SERVER_NAME, auxToolOf, deny, hostFor, unconfined, probe, settleHost, resumeFailed, startFailed, unsupported, watchTurn} from './rpc.mjs';

/** A UUIDv7: MSP takes one as every command's idempotency id. */
export function uuidv7(now = Date.now()) {
  const bytes = Buffer.from(randomUUID().replace(/-/g, ''), 'hex');
  for (let index = 0; index < 6; index++) bytes[index] = Math.floor(now / 2 ** (8 * (5 - index))) & 0xff;
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** `muse-ember-1.0` → `Muse Ember 1.0`: the catalog's label is its id. */
const museName = (id, label) => label && label !== id ? label
  : id.split('-').map(word => /^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word).join(' ');

/* See THIRD_PARTY.md for applicable source credits. */
function listedModels(file, {env, cwd, timeoutMs = 20000} = {}) {
  return probe(file, ['serve', '--no-session-log', '--disable-shell', '--disable-write'], {env, cwd, timeoutMs, jsonrpc: true, strict: true}, [], async peer => {
    await peer.request('initialize', {clientInfo: {name: 'aux', title: 'Aux', version: '1.0.0'}, capabilities: {requestedCapabilities: []}});
    peer.notify('initialized');
    const list = await peer.request('model/list', {});
    return (list?.models ?? []).filter(model => typeof model?.modelId === 'string' && model.modelId && (!model.providerId || model.providerId === list.providerId)).map(model => ({
      id: model.modelId, name: museName(model.modelId, model.displayLabel),
      efforts: Array.isArray(model.variants) ? model.variants.filter(level => typeof level === 'string') : [],
      ...(Number.isInteger(model.contextLimit) ? {contextWindow: model.contextLimit} : {})}));
  });
}

/** Muse Code's own model catalog. `muse serve` answers `model/list` only from the provider catalog Muse last
 * saved, and never fetches one: after an update that changes the saved format it lists nothing until Muse is
 * run some other way (1.4.20, meta-models/muse-code-sdk#115). Opening a session over Muse's ACP mode makes Muse
 * fetch its catalog, with no prompt and no model call, so an empty list is read once more after that; the ACP
 * session's own list stands in if `muse serve` still has none. `refresh: false` skips that step. */
export async function museModels(file, {refresh = true, ...options} = {}) {
  const listed = await listedModels(file, options);
  if (listed.length || !refresh) return listed;
  const opened = await acpModels(file, ['acp', '--no-session-log'], {...options, turnsOverAcp: false});
  if (!opened.length) return [];
  const fetched = await listedModels(file, options).catch(() => []);
  return fetched.length ? fetched : opened.map(model => ({...model, name: museName(model.id, model.name)}));
}

export const museProfile = request => request.access === 'full-access' && !request.plan ? ':ask-me' : ':read-only';
const MUSE_APPROVALS = 'promptUnmatched';
const MUSE_CHANGES_MCP = 'In Aux, use Aux\'s write_file and edit_file tools for file changes (your built-in file-writing tools are off in Auto mode).';
const MUSE_CHANGES_SHELL = 'In Aux, make every file change with your shell tool (your file-writing tools are off): Aux asks the person before each command.';
/** A Muse approval as an Aux approval request: a shell command, a file it reads or writes, a host it reaches
 * or a tool it calls. */
export function museApprovalRequest(params = {}, cwd) {
  const subject = params.subject ?? {};
  let input = {};
  try { input = JSON.parse(params.rawArgs ?? '{}') ?? {}; } catch {}
  switch (subject.kind) {
    case 'shell': return {kind: 'command', command: subject.command ?? '', cwd: subject.workspaceRoot ?? cwd};
    case 'fileAccess': return {kind: subject.access === 'write' ? 'write' : 'read', path: subject.path, name: subject.toolName ?? params.toolName, input};
    case 'network': return {kind: 'fetch', url: subject.host ? `${subject.protocol ?? 'https'}://${subject.host}${subject.port ? `:${subject.port}` : ''}` : undefined,
      name: subject.toolName ?? params.toolName, input};
    default: return {kind: 'tool', name: subject.toolName ?? params.toolName ?? 'tool', input};
  }
}
/** The choice for an answer: this once where Muse offers it, so Muse asks again and Aux's own "Always for this chat"
 * answers it with no card; else the narrowest standing choice of that decision, which the person was told of on the card. */
export function museChoice(choices = [], allowed) {
  const wanted = allowed ? ['approved'] : ['denied', 'abort'];
  const fitting = choices.filter(choice => wanted.includes(choice?.decision));
  return fitting.find(choice => choice.scope === 'once') ?? fitting.find(choice => choice.decision === wanted[0]) ?? fitting[0];
}
const offersOnce = choices => (choices ?? []).some(choice => choice?.decision === 'approved' && choice.scope === 'once');
const STANDING_REASON = product => `${product} offers only to allow this from now on in this session, so a yes stands for its later requests like this one.`;

// Muse merges session servers with the host and plugins. Qualify this connection with a private name
// for the lifetime of its host, including every turn the host takes while warm.
function sessionTool(server, name, offered = []) {
  if (!server || typeof name !== 'string') return;
  for (const prefix of [`mcp__${server}__`, `mcp_${server}_`, `${server}___`, `${server}__`, `${server}.`, `${server}/`, `${server}:`]) {
    if (name.startsWith(prefix) && offered.includes(name.slice(prefix.length))) return name.slice(prefix.length);
  }
}

export async function museAnswers(fields, ask) {
  const questions = (fields ?? []).map(question => ({key: question.id, header: String(question.header ?? '').slice(0, 30),
    question: question.question ?? '', options: (question.options ?? []).map(option => ({label: option.label, description: option.description ?? ''})),
    ...(question.isSecret || question.secret ? {secret: true} : {}), ...(question.selection === 'multiple' ? {multiple: true} : {})}));
  const given = questions.length && ask ? await ask(questions, {structured: true}).catch(() => null) : null;
  if (!given) return null;
  return questions.map((question, index) => {
    const {text, picks} = choiceAnswer(question, given[index]);
    const labels = picks.map(i => question.options[i].label);
    return {questionId: question.key, ...(!labels.length ? {freeText: text} :
      question.multiple ? {selectedLabels: labels} : {selectedLabel: labels[0]})};
  });
}

/* See THIRD_PARTY.md for applicable source credits. */
export async function runMuse(entry, request, ctx, env) {
  /* See THIRD_PARTY.md for applicable source credits. */
  const sandbox = request.launcherSandbox ? ['--disable-sandbox'] : [];
  // A tool-less quick call: Muse has no switch for all its tools, so its shell, its writes and its question to the person are
  // off, and an untrusted workspace withholds every MCP server; its reading and searching stay (1.4.28 `serve --help`).
  const posture = request.noTools ? ['--disable-shell', '--disable-write', '--disable-request-user-input'] : ['--trust-workspace'];
  const {host, fresh} = hostFor(request, () => launch(request.file, ['serve', ...posture, ...sandbox], {cwd: request.cwd, env, stdin: 'pipe', unconfined: unconfined(request)}), true);
  const {child, peer} = host;
  const wantsMcp = !!request.mcp?.url;
  if (fresh && wantsMcp) host.auxServer = MCP_SERVER_NAME + randomUUID().replaceAll('-', '').slice(0, 12);
  const server = wantsMcp ? host.auxServer : undefined;
  const ownTool = (name, source) => (source === undefined || source === server) && sessionTool(server, name, request.auxTools?.());
  const parser = PARSERS[entry.driver]();
  const approve = request.approve ?? deny;
  let sessionId = fresh ? undefined : host.session, turnId;
  /** An answer Muse didn't take would leave it waiting on one, so the turn fails with the reason. */
  const answered = error => { if (ctx.live()) ctx.feed(ctx.attempt, [{type: 'error', code: entry.id, message: `${entry.product} did not take Aux's answer: ${error.message}`}]); };
  const decide = async (params, stale = false) => {
    const yes = museChoice(params.availableChoices, true);
    let allowed = false;
    // An earlier turn's request is declined unasked. One that offers only a standing approval is asked as any other,
    // and its card says the yes stands.
    if (stale || !yes) allowed = false;
    else if (sessionId && params.sessionId === sessionId && !['shell', 'fileAccess', 'network'].includes(params.subject?.kind)
      && ownTool(params.subject?.toolName ?? params.toolName, params.subject?.serverName ?? params.serverName)) allowed = true;
    else {
      const asked = museApprovalRequest(params, request.cwd);
      try { allowed = !!(await approve(offersOnce(params.availableChoices) ? asked : {...asked, reason: STANDING_REASON(entry.product)}))?.allow; } catch {}
    }
    const choice = allowed ? yes : museChoice(params.availableChoices, false);
    if (!choice) return;
    await peer.request('approval/decide', {approvalId: params.approvalId, choiceId: choice.choiceId, commandId: uuidv7(),
      requirementId: params.currentRequirementId, sessionId: params.sessionId}).catch(answered);
  };
  const answer = async params => {
    const answers = await museAnswers(params.questions, request.ask);
    if (!answers) {
      await peer.request('userInput/cancel', {commandId: uuidv7(), sessionId: params.sessionId, userInputId: params.userInputId}).catch(answered);
      return;
    }
    await peer.request('userInput/answer', {commandId: uuidv7(), sessionId: params.sessionId, userInputId: params.userInputId, answers}).catch(answered);
  };
  // What a warm host still sends for an earlier turn (one a Stop interrupted) is not this turn's: it is dropped, and
  // nothing it asks is granted.
  const past = params => host.pastTurns?.has(params?.turnId ?? params?.item?.turnId);
  host.handlers = {
    // Both are must-answer requests acknowledged with a receipt; the decision follows as its own command.
    request: ({method, params = {}}) => {
      if (method === 'approval/request') { decide(params, request.prepareMuse || past(params)); return {}; }
      if (method === 'userInput/request') { answer(request.prepareMuse || past(params) ? {...params, questions: []} : params); return {}; }
      return unsupported();
    },
    notification: message => {
      if (past(message.params)) return [];
      if (message.method === 'turn/started') {
        turnId = message.params?.turnId ?? turnId;
        ctx.steeringReady?.();
      }
      // Other CLI adapters use the canonical prefix to join calls to Aux's own MCP results. Preserve
      // the distinction here even when the host has a different server named exactly "aux".
      const item = message.params?.item;
      if (item?.kind === 'toolCall' && typeof item.tool === 'string') {
        const tool = ownTool(item.tool, item.serverName);
        const name = tool ? `mcp__${MCP_SERVER_NAME}__${tool}` : auxToolOf(item.tool) ? `muse:${item.tool}` : item.tool;
        if (name !== item.tool) return parser.push({...message, params: {...message.params, item: {...item, tool: name}}});
      }
      return parser.push(message);
    },
  };
  const input = (prompt, images = []) => [{type: 'text', text: prompt},
    ...images.map(image => ({type: 'image', mediaType: image.mimeType, base64Data: image.data}))];
  Object.assign(ctx.current, {child, host,
    interrupt: () => sessionId && turnId ? peer.request('turn/interrupt', {commandId: uuidv7(), sessionId, turnId}).catch(() => {}) : ctx.stop(),
    // turn/steer adds the message to the running turn; it fails once that turn has ended.
    canSteer: () => !!sessionId && !!turnId,
    steer: ({prompt, images}) => sessionId && turnId
      ? peer.request('turn/steer', {commandId: uuidv7(), sessionId, expectedTurnId: turnId, input: input(prompt, images)}).then(() => true, () => false) : false});
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  const stop = () => { ctx.stop(); };
  const start = (async () => {
    /* See THIRD_PARTY.md for applicable source credits. */
    if (fresh) {
      const init = await peer.request('initialize', {clientInfo: {name: 'aux', title: 'Aux', version: request.clientVersion ?? '1.0.0'},
        capabilities: {requestedCapabilities: wantsMcp ? ['sessionMcp'] : []}});
      if (!ctx.live()) return stop();
      if (wantsMcp && !(init?.grantedCapabilities ?? []).includes('sessionMcp'))
        throw new Error(`Update ${entry.product} to a version that supports session MCP servers.`);
      peer.notify('initialized');
    }
    ctx.dispatch({type: 'ready', attempt: ctx.attempt});
    // Optional: Muse's required default would fail the run whenever Aux's tools are unreachable.
    const config = wantsMcp ? {config: {mcpServers: {[server]: {transport: 'streamableHttp', url: request.mcp.url,
      headers: {Authorization: `Bearer ${request.mcp.token}`}, mode: 'optional'}}}} : {};
    // Muse takes only canonical roots (/private/var, not /var); a folder that is gone stays as given.
    const canonical = folder => { try { return realpathSync(folder); } catch { return folder; } };
    const roots = [...new Set([request.cwd, ...(request.folders ?? [])].map(canonical))];
    let opened;
    if (!fresh) {
      opened = {session: {sessionId}};
      if (request.model && request.model !== host.modelId) {
        await peer.request('session/setModel', {commandId: uuidv7(), sessionId, model: {modelId: request.model}})
          .catch(error => { throw resumeFailed(error); });
        host.modelId = request.model;
      }
    } else if (request.resume) {
      opened = await peer.request('session/resume', {commandId: uuidv7(), sessionId: request.resume, excludeItems: true, permissionProfile: museProfile(request),
        ...config, ...(request.model ? {modelId: request.model} : {})}).catch(error => { throw resumeFailed(error); });
      /* See THIRD_PARTY.md for applicable source credits. */
      await peer.request('session/setApprovalMode', {commandId: uuidv7(), sessionId: opened?.session?.sessionId ?? request.resume, mode: MUSE_APPROVALS})
        .catch(error => { throw resumeFailed(error); });
      host.modelId = opened?.session?.modelId ?? request.model;
    } else {
      // The chat's access picks the profile (museProfile); promptUnmatched sends the rest to Aux's gate.
      opened = await peer.request('session/start', {commandId: uuidv7(), workspaceRoot: roots[0], workspaceRoots: roots, approvalMode: MUSE_APPROVALS,
        permissionProfile: museProfile(request),
        ...config, ...(request.model ? {modelId: request.model} : {})});
      host.modelId = opened?.session?.modelId ?? request.model;
    }
    if (!ctx.live()) return stop();
    sessionId = opened?.session?.sessionId ?? request.resume;
    // A prepared session has never seen instructions or a prompt. Its first real turn owns its ID.
    if (request.prepareMuse) {
      if (!sessionId) throw Error('Muse did not open a session.');
      return ctx.feed(ctx.attempt, [{type: 'done'}]);
    }
    if (fresh || !request.resume) ctx.feed(ctx.attempt, [{type: 'session', id: sessionId}]);
    // MSP has no system-prompt field; a new session opens with Aux's instructions, as over ACP, and a resumed one is told
    // them again when they changed (aux-daemon.mjs `instructionsChanged`).
    const changeHint = museProfile(request) === ':read-only' && !request.plan && !request.noTools && request.access !== 'read-only'
      ? (wantsMcp ? MUSE_CHANGES_MCP : MUSE_CHANGES_SHELL) : '';
    // Replace just Aux's generated naming guide. Never rewrite a user prompt, project instructions or tool arguments.
    const guide = server && cliToolNames(request.auxTools?.() ?? []);
    const system = guide && request.systemPrompt?.includes(guide)
      ? request.systemPrompt.replace(guide, guide.replaceAll(MCP_SERVER_NAME, server)) : request.systemPrompt;
    const instructions = [
      ...(!request.resume || request.instructionsChanged ? [system, changeHint] : []),
      (fresh || !request.resume) && server && (request.resume || !guide) ? `This session's Aux tools are on the MCP server named ${server}.` : '',
      request.resume ? request.planDirective : '',
    ].filter(Boolean).join('\n\n');
    const prompt = instructions ? `<aux-instructions>\n${instructions}\n</aux-instructions>\n\n${request.prompt}` : request.prompt;
    ctx.feed(ctx.attempt, [{type: 'prompted'}]);
    const turn = await peer.request('turn/start', {commandId: uuidv7(), sessionId, input: input(prompt, request.images),
      ...(request.effort ? {reasoningEffort: request.effort} : {})});
    turnId = turn?.turnId ?? turnId;
    ctx.steeringReady?.();
    // A Stop while turn/start was on its way: the turn exists now, so interrupt it.
    if (!ctx.live() && !ctx.ended()) await ctx.current.interrupt();
  })();
  start.catch(startFailed(entry, ctx, child, !!request.resume));
  const {ended} = await watchTurn(host, parser, peer.receive, ctx, fresh && !!request.resume);
  if (turnId) host.pastTurns = new Set([...host.pastTurns ?? [], turnId].slice(-16));
  if (ended) await settleHost(host, request, ctx, sessionId, {busy: parser.pending()});
  else host.handlers = null;
}
