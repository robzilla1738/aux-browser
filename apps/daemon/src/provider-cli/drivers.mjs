/* See THIRD_PARTY.md for applicable source credits. */
import {randomBytes, randomUUID} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync, symlinkSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {CURSOR_SDK_PROVIDER, installCommandFor, providerById} from './catalog.mjs';
import {PARSERS} from './stream.mjs';
import {launch, lines, settled, terminate, capture, groupAlive, onHostTurn} from './process.mjs';
import {hostFolder, hostProgram, onHost, runOnHost, whenHostConnects} from '../ssh/remote-workspace.ts';
import {shellQuote} from '../ssh/config.ts';
import {STDIO_MCP_BRIDGE} from './mcp-process.mjs';
import {ATTACHMENT_COPIES} from './workspace.mjs';

import {createTurnMachine, exitFailure, DEFAULTS as TURN_LIMITS} from './turn.mjs';
import {claudeChanges} from './approval.mjs';
import {MCP_SERVER_NAME, autonomous, dropWarm, processHost, settleHost, takeWarmHost, unconfined, watch, watchTurn} from './rpc.mjs';
export {autonomous};
import {runCodex} from './codex.mjs';
import {runAcp} from './acp.mjs';
import {grokForkOverAcp, grokLastPromptIndex} from './acp-native.mjs';
import {runMuse} from './muse.mjs';
import {runOpenCodeServer} from './opencode-server.mjs';
import {runPi} from './pi.mjs';

export const MCP_TOKEN_ENV = 'AUX_MCP_TOKEN';
/** Aux's MCP tool that answers Claude Code's permission prompts. */
export const PERMISSION_TOOL = 'permission';
// An approval card can stay open as long as the user leaves it; the CLI must not give up first.
const APPROVAL_WAIT_S = 86400;
/** macOS allows 1 MiB for argv and the environment together, so longer text travels in a file. */
export const ARGV_TEXT_LIMIT = 128 * 1024;
/** The mark a driver feeds once the turn's request has gone to the CLI, so its session holds it (aux-daemon.mjs). */
export const PROMPTED = Object.freeze({type: 'prompted'});
// One of Aux's own tools, as a CLI names it (rpc.mjs isAuxTool's forms): it runs in the daemon, never in the CLI's group.
const AUX_TOOL = new RegExp(`^(?:mcp__${MCP_SERVER_NAME}__|mcp_${MCP_SERVER_NAME}_|${MCP_SERVER_NAME}_{2,3}|${MCP_SERVER_NAME}[./:-])`);
// What a CLI says when the session it was asked to resume is gone.
// Claude Code's "No message found with message.uuid of" is a rewind's resume point that its session lacks.
const LOST_SESSION = /no conversation found|no rollout found|no message found with message\.uuid|session (?:[\w-]+ )?(?:was )?not found|could not (?:find|load) (?:the )?session|unknown session/i;

/** Per-turn private working directory (0700). Holds Aux's files for the turn: MCP config,
 * instructions, images. A CLI in Aux's private mode also works there. */
export function prepareRunDirectory(root, turnId) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(turnId)) throw Error('Invalid turn id');
  const directory = path.join(root, turnId);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  chmodSync(directory, 0o700);
  return directory;
}
/** Removes a run folder off the event loop: one where a CLI built a project can hold a large tree. */
export const removeRunDirectory = directory => rm(directory, {recursive: true, force: true});

const writePrivate = (file, content) => { mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}); writeFileSync(file, content, {mode: 0o600}); return file; };
const runDirOf = request => request.runDir ?? request.cwd;

/** MCP wiring for each CLI, kept in Aux's run folder (`runDir`), never the user's. The token
 * travels in the environment wherever the CLI's config supports env interpolation; Grok's config
 * takes a literal header. It is on no command line, where any process on the Mac could read it.
 * `files` are removed when the turn ends. */
export function mcpSetup(driver, {url, token, runDir, home = homedir(), full = false, sshHost = false}) {
  if (!url && driver !== 'grok-streaming-json') return {args: driver === 'claude-stream-json' ? ['--permission-prompts', 'none'] : [], env: {}, setup: [], files: []};
  const env = url ? {[MCP_TOKEN_ENV]: token} : {};
  switch (driver) {
    case 'codex-app-server': {
      // Codex merges dotted overrides into the user's config. A stdio server named aux would
      // inherit our HTTP URL alongside its command, invalidating the entire configuration.
      const name = MCP_SERVER_NAME + randomBytes(6).toString('hex');
      const server = `mcp_servers.${name}`;
      return {name, env, setup: [], files: [], args: ['-c', `${server}.url=${JSON.stringify(url)}`, '-c', `${server}.bearer_token_env_var=${JSON.stringify(MCP_TOKEN_ENV)}`,
        // Aux's own approvals gate these tools, as with the other CLIs; Codex would otherwise ask itself and refuse.
        '-c', `${server}.default_tools_approval_mode="approve"`,
        '-c', `${server}.tool_timeout_sec=${APPROVAL_WAIT_S}`,
        // The person's own Codex stays as they set it up: its web search, plugins, apps, MCP servers and config. Outside Full
        // access Codex's own browsers and computer use are off: they act on a second browser and the screen with no way
        // to ask Aux first. In Full access they are on, as the person set them.
        ...(full ? [] : CODEX_OFF_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`]))]};
    }
    case 'claude-stream-json':
      // --mcp-config takes the JSON itself, so nothing is written for it.
      // Aux's server joins the person's own (their user and local MCP servers, and the project's .mcp.json servers they
      // approved, in a project they trust): no --strict-mcp-config. Claude Code's own web tools stay on.
      return {env, setup: [], files: [], args: ['--mcp-config', JSON.stringify({mcpServers: {[MCP_SERVER_NAME]: {type: 'http', url,
        headers: {Authorization: `Bearer \${${MCP_TOKEN_ENV}}`}, timeout: APPROVAL_WAIT_S * 1000}}}), '--allowedTools', `mcp__${MCP_SERVER_NAME}`,
        '--permission-prompt-tool', `mcp__${MCP_SERVER_NAME}__${PERMISSION_TOOL}`]};
    case 'cursor-stream-json':
      return {env, setup: [], args: ['--approve-mcps'],
        files: [writePrivate(path.join(runDir, '.cursor', 'mcp.json'), JSON.stringify({mcpServers: {[MCP_SERVER_NAME]: {url, headers: {Authorization: `Bearer \${env:${MCP_TOKEN_ENV}}`}}}}))]};
    case 'grok-streaming-json': {
      // Grok loads MCP servers from its home's config.toml, and Aux can't add a server there without rewriting the person's
      // file or putting the token on a command line (`grok mcp add --header`). So the turn's home is the person's own Grok
      // home seen through a private one (grokHome): their config.toml with Aux's server added, and their skills, agents,
      // plugins and instructions linked in. Their other clients' servers (~/.claude.json, ~/.cursor/mcp.json) load as Grok
      // loads them anywhere: no allow list.
      // On an SSH host (`sshHost`) the person's Grok home is the host's: the turn's config.toml holds Aux's server alone,
      // and the host builds the rest from its own ~/.grok as Grok starts (grokHomeOnHost).
      const grokDir = path.join(runDir, '.grok-home'), own = path.join(home, '.grok');
      const aux = url ? `[mcp_servers.${MCP_SERVER_NAME}]\nurl = ${JSON.stringify(url)}\nenabled = true\n\n`
        + `[mcp_servers.${MCP_SERVER_NAME}.headers]\nAuthorization = ${JSON.stringify(`Bearer ${token}`)}\n` : '';
      const config = sshHost ? writePrivate(path.join(grokDir, 'config.toml'), aux) : grokHome(grokDir, own, aux);
      return {env: {...env, GROK_HOME: grokDir, GROK_AUTH_PATH: path.join(own, 'auth.json')},
        args: ['--allow', `mcp__${MCP_SERVER_NAME}`], files: [config], setup: [], ...sshHost ? {hostSetup: grokHomeOnHost(grokDir)} : {}};
    }
    case 'amp-stream-json': {
      const config = writePrivate(path.join(runDir, 'amp-mcp.json'), JSON.stringify({
        mcpServers: {[MCP_SERVER_NAME]: {url, headers: {Authorization: `Bearer ${token}`}}},
      }));
      return {env, setup: [], files: [config], args: ['--mcp-config', config]};
    }
  }
  // ACP agents get the server and its header in session/new.
  return {env: {}, setup: [], args: [], files: []};
}

/** Codex features that act outside Aux's approvals: its own browsers and computer use, off outside Full access (mcpSetup). */
export const CODEX_OFF_FEATURES = Object.freeze(['browser_use', 'browser_use_external', 'in_app_browser', 'computer_use']);
export const CURSOR_ASKING_TOOLS = Object.freeze(['Write(**)', 'Shell(*)']);

/** Grok's tools that act with no permission check outside bypassPermissions (buildArgs). */
export const GROK_UNCHECKED_TOOLS = 'monitor';
/** A tool-less quick call's Grok tools: its todo list alone (an empty `--tools` keeps them all), without the two that reach
 * the rest. */
const GROK_QUICK_TOOLS = 'todo_write', GROK_TOOL_GATEWAYS = 'search_tool,use_tool';

/** What an earlier Aux wrote in a turn's Grok home to start Aux's server alone; removed so the person's servers load. */
const OLD_GROK_ALLOW_LIST = `[[allowed_mcp_servers]]\nserver_name = ${JSON.stringify(MCP_SERVER_NAME)}\n`;
/** A turn's Grok home (`home`, in Aux's run folder): the person's Grok home (`own`, ~/.grok) seen through it. Every entry of theirs is linked
 * in (skills, agents, plugins, hooks, instructions, memory, sessions), except config.toml, which is theirs with Aux's
 * server (`auxServer`) added. An entry the home already holds as a real one (sessions an earlier turn kept here) stays.
 * A server of theirs named like Aux's is renamed for the turn, so the two tables don't clash. Returns config.toml. */
export function grokHome(home, own, auxServer) {
  mkdirSync(home, {recursive: true, mode: 0o700});
  const stale = path.join(home, 'requirements.toml');
  try { if (lstatSync(stale).isFile() && readFileSync(stale, 'utf8') === OLD_GROK_ALLOW_LIST) rmSync(stale); } catch {}
  let names = [];
  try { names = readdirSync(own); } catch {}
  for (const name of names) {
    if (name === 'config.toml') continue;
    const link = path.join(home, name), target = path.join(own, name);
    try {
      const found = lstatSync(link);
      if (!found.isSymbolicLink() || readlinkSync(link) === target) continue;
      rmSync(link);
    } catch {}
    try { if (!lstatSync(target).isSocket()) symlinkSync(target, link); } catch {}
  }
  let theirs = '';
  try { theirs = readFileSync(path.join(own, 'config.toml'), 'utf8'); } catch {}
  if (auxServer) theirs = theirs.replace(new RegExp(`^(\\s*\\[\\s*mcp_servers\\.)${MCP_SERVER_NAME}(?=[\\].])`, 'gm'), `$1${MCP_SERVER_NAME}-own`);
  return writePrivate(path.join(home, 'config.toml'), `${[theirs.trimEnd(), auxServer.trimEnd()].filter(Boolean).join('\n\n')}\n`);
}

/* See THIRD_PARTY.md for applicable source credits. */
const claudeInput = (prompt, images = [], extra = {}) => JSON.stringify({type: 'user', message: {role: 'user', content: [{type: 'text', text: prompt},
  ...images.map(image => ({type: 'image', source: {type: 'base64', media_type: image.mimeType, data: image.data}}))]}, parent_tool_use_id: null, ...extra}) + '\n';
const oversize = text => Buffer.byteLength(text ?? '') > ARGV_TEXT_LIMIT;

/** argv for the line-oriented drivers. Returns {args, stdin, files} (stdin text or null). `cwd` is
 * where the CLI works; Aux's own files go in `runDir` (the same folder in private mode). */
export function buildArgs(driver, request, mcp = {args: []}) {
  const {prompt, images, model, effort, cwd, systemPrompt, resume, keep, folders = []} = request, runDir = runDirOf(request);
  const optional = (flag, value) => value ? [flag, value] : [];
  switch (driver) {
    case 'claude-stream-json': {
      // The person's user settings always. The folder's own project and local settings (allow rules, saved "Always allow"
      // grants, hooks, plugins, its .mcp.json servers they approved, and its CLAUDE.md) load where they trust the folder in
      // Claude Code (`projectTrusted`, workspace.mjs claudeTrusted): print mode skips Claude Code's own trust prompt, so
      // Aux applies the answer they gave it. In a folder they never trusted (a repository they cloned), those stay off and
      // its CLAUDE.md travels in Aux's instructions instead (aux-daemon.mjs).
      const instructions = systemPrompt ? writePrivate(path.join(runDir, `aux-instructions-${randomBytes(6).toString('hex')}.md`), systemPrompt) : null;
      // Full access runs Claude Code in its own bypassPermissions mode; otherwise each of its own actions asks Aux
      // (--permission-prompt-tool), which decides under the chat's access.
      const mode = request.plan ? 'plan' : autonomous(request) ? 'bypassPermissions' : 'manual';
      // Its stdin stays open for steering; it echoes what Aux writes (--replay-user-messages), which
      // tells a steer it has taken up from one still waiting.
      return {stdin: claudeInput(prompt, images), keepStdin: true, files: instructions ? [instructions] : [], args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--include-partial-messages', '--replay-user-messages', ...(keep ? [] : ['--no-session-persistence']), '--permission-mode', mode,
        '--setting-sources', request.projectTrusted ? 'user,project,local' : 'user', ...mcp.args,
        // A tool-less quick call: no built-in tool, and no MCP server, the person's included (2.1.332's init lists none).
        ...(request.noTools ? ['--tools', '', '--strict-mcp-config'] : []),
        ...(request.suggest && (resume || (keep && request.warm)) ? ['--prompt-suggestions', 'true'] : []),
        ...folders.filter(folder => folder !== cwd).flatMap(folder => ['--add-dir', folder]),
        ...optional('--model', model), ...optional('--effort', effort), ...optional('--resume', resume),
        // Where Aux's history of the session stands (native-history.mjs): resumed at that turn's last message, and a
        // fork in a session of its own.
        ...(resume ? optional('--resume-session-at', request.rewind?.at) : []), ...(resume && request.fork ? ['--fork-session'] : []),
        ...optional('--append-system-prompt-file', instructions)]};
    }
    case 'cursor-stream-json': {
      const full = autonomous(request);
      // A chat imported from Cursor's own chats goes on where it was made (`nativeCwd`): Cursor keeps a chat under its
      // workspace and finds it only there. Its MCP servers come only from that workspace's .cursor/mcp.json and
      // ~/.cursor/mcp.json, and its permissions and rules from that workspace's .cursor, all the person's: Aux writes into
      // neither (cursor-agent 2026.12.02 has no flag or variable for another config), so such a turn has none of Aux's
      // tools. Its own writes and commands, which outside Full access would otherwise act unasked, stay off there: it
      // reads in its `ask` mode. Aux's instructions travel in the request.
      const native = request.nativeCwd, workspace = native ?? runDir;
      const files = native ? [] : [writePrivate(path.join(runDir, '.cursor', 'cli.json'), JSON.stringify({permissions: {allow: [], deny: full ? [] : CURSOR_ASKING_TOOLS}})),
        ...(systemPrompt ? [writePrivate(path.join(runDir, '.cursor', 'rules', 'aux.mdc'), `---\ndescription: Aux\nalwaysApply: true\n---\n\n${systemPrompt}\n`)] : [])];
      const mode = request.plan ? ['--mode', 'plan'] : full || (request.access === 'guard' && !native) ? [] : ['--mode', 'ask'];
      const told = native && systemPrompt && (!resume || request.instructionsChanged) ? `<aux-instructions>\n${systemPrompt}\n</aux-instructions>\n\n` : '';
      return {stdin: told + prompt, files, args: ['-p', '--output-format', 'stream-json', '--stream-partial-output', '--workspace', workspace,
        ...folders.filter(folder => folder !== workspace).flatMap(folder => ['--add-dir', folder]),
        '--trust', ...mode, ...(full ? ['--force'] : []), '--sandbox', 'disabled', ...mcp.args, ...optional('--model', model), ...optional('--resume', resume)]};
    }
    case 'grok-streaming-json': {
      const rules = systemPrompt && !oversize(systemPrompt) ? systemPrompt : undefined;
      const text = systemPrompt && !rules ? `<aux-instructions>\n${systemPrompt}\n</aux-instructions>\n\n${prompt}` : prompt;
      const file = writePrivate(path.join(runDir, 'prompt.txt'), text);
      // Only Full access, plan mode and a tool-less quick call reach here (runAttempt sends every other turn over ACP). A
      // tool-less call keeps only todo_write: `--tools ""` is ignored, and its search_tool and use_tool (which reach the rest)
      // go by name (1.0.100, checked live: it then lists todo_write alone, and neither runs a command nor writes).
      const mode = request.noTools ? 'default' : request.plan ? 'plan' : 'bypassPermissions';
      return {stdin: null, files: [file], args: ['--prompt-file', file, '--output-format', 'streaming-messages-json', '--include-partial-messages',
        '--cwd', cwd, '--permission-mode', mode, ...(request.plan ? ['--disallowed-tools', GROK_UNCHECKED_TOOLS] : []),
        ...(request.noTools ? ['--tools', GROK_QUICK_TOOLS, '--disallowed-tools', GROK_TOOL_GATEWAYS, '--disable-web-search', '--no-subagents'] : []),
        ...mcp.args, ...optional('--model', model), ...optional('--reasoning-effort', effort),
        ...optional('--resume', resume), ...optional('--rules', rules)]};
    }
    case 'amp-stream-json': {
      const text = systemPrompt ? `<aux-instructions>\n${systemPrompt}\n</aux-instructions>\n\n${prompt}` : prompt;
      const baseArgs = resume ? ['threads', 'continue', resume] : [];
      const modeArgs = model === 'rush' ? ['--mode', 'rush'] : [];
      return {
        stdin: text,
        files: [],
        args: [
          ...baseArgs, '--execute', '--stream-json', '--stream-json-thinking',
          ...(autonomous(request) ? ['--dangerously-allow-all'] : []),
          ...modeArgs,
          ...mcp.args,
        ],
      };
    }
    case 'aider-cli': {
      const files = [];
      const promptFile = writePrivate(path.join(runDir, 'aider-prompt.txt'), prompt);
      files.push(promptFile);
      const args = [
        '--message-file', promptFile,
        '--no-auto-commits', '--no-pretty', '--no-fancy-input', '--stream',
        '--no-check-update', '--no-show-release-notes',
        '--chat-history-file', path.join(runDir, 'aider.chat.history.md'),
      ];
      if (systemPrompt) {
        const sysFile = writePrivate(path.join(runDir, 'aider-instructions.md'), systemPrompt);
        files.push(sysFile);
        args.push('--read', sysFile);
      }
      if (request.plan || request.access === 'read-only' || request.noTools) {
        args.push('--chat-mode', 'ask', '--dry-run');
      } else if (autonomous(request)) {
        args.push('--yes-always');
      } else {
        args.push('--no-suggest-shell-commands', '--yes-always');
      }
      if (model && model !== 'default') args.push('--model', model);
      return {stdin: null, files, args};
    }
  }
  throw Error(`No line driver for ${driver}`);
}

/** Small push/pull queue so the generator can await child events. */
function queue() {
  const items = [];
  let wake, closed = false;
  return {
    push(item) { if (!closed) { items.push(item); wake?.(); } },
    close() { closed = true; wake?.(); },
    async *drain() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
      }
    },
  };
}

export async function* runTurn(options) {
  const entry = providerById(options.provider);
  if (!entry?.driver) throw Error(`No Aux driver for ${options.provider}`);
  const limits = {...TURN_LIMITS, ...(options.idleTimeoutMs ? {idleMs: options.idleTimeoutMs} : {}), ...(options.toolIdleTimeoutMs ? {toolIdleMs: options.toolIdleTimeoutMs} : {}),
    ...(options.settleMs ? {settleMs: options.settleMs} : {})};
  const machine = createTurnMachine({limits, strict: options.strictTurn === true, log: options.log});
  const out = queue(), files = [], clock = options.clock ?? {setTimeout, clearTimeout};
  let timer, current = {attempt: 0}, ended;
  // The turn's end, which a warm-capable driver waits on beside its process (rpc.mjs watchTurn).
  const whenEnded = new Promise(resolve => { ended = resolve; });
  // What the CLI started is looked at once more before its group goes, so a server it left running stays the chat's:
  // a teardown looks first (stop() here, and the drivers' own after the CLI exits, rpc.mjs). Looking after a Stop's
  // SIGTERM came too late: the shell above a server had gone, or the group was killed. The look is a scan of the
  // machine, so it runs only where something can be left (CLI-7): a group with members after its CLI exited, a CLI
  // stopped mid-turn, or one still up after a turn in which it ran tools of its own (Claude Code waits on its input).
  // A CLI that exited leaving nothing, one that ran only Aux's tools, and a warm process kept for the chat (its group
  // stays) report their end without it.
  const look = attempt => attempt.looked ??= Promise.resolve(options.processes?.ending()).catch(() => {});
  const exited = child => child.exitCode !== null || child.signalCode !== null;
  const lookIfLeft = attempt => attempt.child && groupAlive(attempt.child)
    && (exited(attempt.child) || machine.state.cause !== 'done' || attempt.ranTools) ? look(attempt) : Promise.resolve();
  // An attempt being torn down is never kept warm (rpc.mjs settleHost), though a late answer of its CLI lands first.
  const stop = attempt => attempt.child ? (attempt.terminating = true, lookIfLeft(attempt).then(() => terminate(attempt.child))) : Promise.resolve();
  const lookNow = () => Promise.resolve(options.processes?.ending()).catch(() => {});
  const run = effect => {
    switch (effect.type) {
      case 'arm':
        clock.clearTimeout(timer);
        timer = clock.setTimeout(() => dispatch({type: 'idle', generation: effect.generation, held: options.paused?.() === true}), effect.ms);
        break;
      case 'disarm': clock.clearTimeout(timer); break;
      case 'interrupt': if (effect.attempt === current.attempt) Promise.resolve(current.interrupt?.()).catch(() => {}); break;
      case 'terminate': if (effect.attempt === current.attempt) stop(current); break;
      case 'end': out.push(effect.event); out.close(); ended(); break;
      // 'respawn' is read from the state by the attempt loop below.
    }
  };
  const canSteer = () => !!current.steer && (machine.state.phase === 'streaming' || machine.state.phase === 'awaiting-approval')
    && (current.canSteer?.() ?? true);
  const steeringReady = () => {
    if (!options.control?.onSteerReady || current.announcedSteering || !canSteer()) return;
    current.announcedSteering = true;
    queueMicrotask(options.control.onSteerReady);
  };
  if (options.control) Object.assign(options.control, {
    native: () => !!current.steer,
    readyToSteer: canSteer,
    steer: async input => canSteer() && !!(await current.steer(input)),
    restart: () => { if (machine.state.phase !== 'ended') dispatch({type: 'cancel', steer: true}); },
    pauseGoal: () => current.pauseGoal?.(),
  });
  const dispatch = event => {
    if (event.type === 'spawned') options.processes?.started(current.child?.pid, [options.runDir, options.chatFolder].filter(Boolean));
    for (const effect of machine.dispatch(event)) run(effect);
    steeringReady();
  };
  /** The parser's events for one attempt: progress for the machine, terminal ones through it. */
  const feed = (attempt, events, resuming = false) => {
    for (const event of events) {
      if (attempt !== machine.state.attempt || machine.state.phase === 'ended') return;
      if (event.type === 'done') dispatch({type: 'done', attempt, event});
      else if (event.type === 'settle') dispatch({type: 'settle', attempt, event: event.event});
      // What the CLI was given and did to its own session, for the caller (aux-daemon.mjs): not the turn's progress.
      else if (event.type === 'prompted' || event.type === 'reverted') out.push(event);
      else if (event.type === 'error') {
        const lost = resuming && (event.code === 'resume' || LOST_SESSION.test(event.message ?? ''));
        dispatch(lost ? {type: 'resume-lost', attempt, error: event} : {type: 'fail', attempt, error: event});
      } else {
        out.push(event);
        if (event.type === 'tool' && event.phase === 'start' && !event.notice && !AUX_TOOL.test(event.name ?? '')) current.ranTools = true;
        if (event.type === 'tool' && event.phase !== 'progress') dispatch({type: 'tool', attempt, open: event.phase === 'start'});
        // A retry the CLI announced holds the turn past its wait (no idle kill before the retry).
        else if (event.type === 'retry') dispatch({type: 'retry', attempt, waitMs: event.waitMs, cleared: event.cleared});
        // A goal's next round beginning is progress: the result that ended the round before it was not the end. So is
        // `busy`, work the CLI says it does with nothing to show yet (Pi's next loop or a compaction after its agent_end).
        else dispatch({type: 'output', attempt, progress: ['text', 'reasoning', 'todos', 'busy'].includes(event.type) || (event.type === 'goal' && event.round !== undefined)});
      }
    }
  };
  const abort = () => dispatch({type: 'cancel'});
  options.signal?.addEventListener('abort', abort, {once: true});

  // A Stop before anything started: nothing is spawned and no prompt is sent.
  if (options.signal?.aborted) abort();
  const unwatch = options.watchHolds?.(holds => dispatch({type: 'hold', ...holds}));
  const attempts = (async () => {
    let request = options;
    while (machine.state.phase !== 'ended') {
      const attempt = machine.state.attempt;
      current = {attempt};
      const ctx = {attempt, current, stop: () => stop(ctx.current), look: () => lookIfLeft(ctx.current), lookNow, dispatch, feed, steeringReady, files, whenEnded, product: entry.product, cause: () => machine.state.cause,
        live: () => machine.state.attempt === attempt && !['cancelling', 'ended'].includes(machine.state.phase),
        ended: () => machine.state.attempt !== attempt || machine.state.phase === 'ended'};
      try {
        await runAttempt(entry, request, ctx);
      } catch (error) {
        // A launch refused at once (spawn EPERM, a missing program) says so as an exit would.
        dispatch({type: 'fail', attempt, error: exitFailure({error}, entry.product) ?? {type: 'error', code: 'spawn', message: error.message}});
      }
      if (machine.state.phase !== 'retrying') break;
      request = {...options, ...options.fresh?.(), resume: undefined};
    }
    // Every attempt reports its end; this only guards the queue against a turn left open.
    if (machine.state.phase !== 'ended') dispatch({type: 'fail', attempt: machine.state.attempt, error: {type: 'error', code: 'exit', message: `${entry.product} ended unexpectedly.`}});
  })();
  try {
    for await (const event of out.drain()) yield event;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    unwatch?.();
    // The caller left early: the process group goes now, without waiting on the CLI. After a turn that ended,
    // a JSON-RPC driver (`current.host`) decides first whether its process stays warm for the chat (OC-08).
    const early = machine.state.phase !== 'ended';
    if (early) dispatch({type: 'cancel'});
    if (current.child && (early || !current.host)) await stop(current);
    await attempts;
    if (current.child && !current.host?.warm) await stop(current);
    clock.clearTimeout(timer);
    for (const file of files) rmSync(file, {force: true});
  }
}

/** Grok's environment: the person's own, with the turn's Grok home and their login. Grok's token is in its home's
 * config, so the turn's token variable stays out of the commands Grok runs. */
const grokEnvironment = (env, mcp) => {
  const {[MCP_TOKEN_ENV]: _token, ...rest} = env;
  return {...rest, GROK_HOME: mcp.env.GROK_HOME, GROK_AUTH_PATH: mcp.env.GROK_AUTH_PATH};
};

// ── SSH Projects: begin ──
// A chat in an SSH Project runs its CLI on the host, over the host's one ssh connection, speaking the same protocol on
// stdin and stdout as here. Aux's turn files live at one path on both machines (the chat's private folder under /tmp,
// `hostRun`, written here by the driver and copied there as each program starts), so every path the driver names, in
// arguments, settings or protocol messages, is right on the host. Its variables (Aux's MCP token, the CLI's settings) go
// in on the program's stdin before the program starts, never on a command line; Aux's MCP server is the host's way back
// to this Mac (`ssh -R`). A CLI that isn't on the host fails the turn in one line with how to install it; nothing runs
// here instead. A warm CLI (OC-08) is its ssh client kept open, so it ends with the connection.

/** What the host gets of the turn's environment: what Aux set beyond the daemon's own, a path in the person's home as
 * the same path in theirs on the host, and nothing that only means something on this Mac (its PATH, its home, Aux's
 * own folders under ~/Library such as a Claude Code login Aux keeps: the host uses its own). */
export function hostEnvironment(env, {runDir, home, hostHome}) {
  const local = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'PWD', 'OLDPWD', 'SSH_AUTH_SOCK']);
  return Object.fromEntries(Object.entries(env ?? {}).flatMap(([name, value]) => {
    if (typeof value !== 'string' || local.has(name) || /^(?:__CF|XPC_)/.test(name) || process.env[name] === value) return [];
    if (!value.startsWith('/') || value === runDir || value.startsWith(`${runDir}/`)) return [[name, value]];
    const inHome = home && value.startsWith(`${home}/`) && !value.startsWith(`${home}/Library/`);
    return inHome ? [[name, `${hostHome}/${value.slice(home.length + 1)}`]] : [];
  }));
}

/** The run folder on the host, made private, or the program doesn't start: /tmp is every user's there, and a folder of
 * that name someone else made (or a link) is not Aux's. */
const hostRunGuard = runDir => `d=${shellQuote(runDir)}; if [ -L "$d" ] || { [ -e "$d" ] && [ ! -O "$d" ]; }; then echo "$d isn’t Aux’s." >&2; exit 1; fi; `
  + 'mkdir -p "$d" && chmod 700 "$d" || exit 1';

/** The lines the host's shell evaluates before the program starts: the variables, the turn's files, each as base64 (no
 * byte of a file is ever shell syntax), then what the driver asked the host to set up (`setup`, mcpSetup `hostSetup`).
 * `files`: [path, bytes] pairs. */
export function hostPreamble({env = {}, files = [], runDir, setup = []}) {
  return [hostRunGuard(runDir), 'if printf "" | base64 -d >/dev/null 2>&1; then d="base64 -d"; else d="base64 -D"; fi',
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    ...files.flatMap(([file, bytes]) => [`mkdir -p ${shellQuote(path.dirname(file))} || exit 1`,
      `printf %s ${shellQuote(bytes.toString('base64'))} | $d > ${shellQuote(file)} || exit 1`]), ...setup].join('\n');
}

/** The program's start on the host: read and evaluate the preamble up to `end` (sh's `read` takes no byte past its line,
 * so the program's own input is untouched), go to `cwd`, note the group's id where Aux can end it, and become the
 * program. `input`: whether the program reads Aux's stdin. */
export function hostCommand(argv, {cwd, runDir, path: searchPath, end, pidFile, input}) {
  return [`export PATH=${shellQuote(searchPath)}`, 'umask 077', 'e=',
    `while IFS= read -r l; do [ "$l" = ${shellQuote(end)} ] && break; e="$e$l\n"; done`, 'eval "$e" || exit 1',
    `cd ${hostFolder(cwd)} || exit 1`, `printf %s "$$" > ${shellQuote(pidFile)}`,
    `exec ${argv.map(shellQuote).join(' ')}${input ? '' : ' </dev/null'}`].join('\n');
}

/** The one line a turn says when its CLI isn't on the host: how to install it there (catalog.mjs `installCommandFor`), or
 * where to read how. */
export function missingOnHost(entry, label, os) {
  const how = installCommandFor(entry, os) ?? entry.install?.url;
  return `${entry.product} isn’t installed on ${label}.${how ? ` Install it there: ${how}` : ''}`;
}

/** A turn's Grok home on the host (mcpSetup `sshHost`), built there as Grok starts: the host's own Grok home (~/.grok there)
 * seen through it as grokHome does here, every entry linked in, and its config.toml with Aux's server (the turn's
 * config.toml, which the preamble wrote) added after it; a server of theirs named like Aux's is renamed for the turn. */
export function grokHomeOnHost(home) {
  return [`g=${shellQuote(home)}; o="$HOME/.grok"`,
    'if [ -d "$o" ]; then for f in "$o"/* "$o"/.[!.]* "$o"/..?*; do { [ -e "$f" ] || [ -L "$f" ]; } || continue; n=${f##*/}',
    '[ "$n" = config.toml ] || [ -S "$f" ] && continue; if [ -L "$g/$n" ]; then rm -f "$g/$n"; elif [ -e "$g/$n" ]; then continue; fi',
    'ln -s "$f" "$g/$n" || exit 1; done; fi',
    'if [ -f "$o/config.toml" ]; then { if [ -s "$g/config.toml" ]; then',
    `sed -E 's/^([[:space:]]*\\[[[:space:]]*mcp_servers\\.)${MCP_SERVER_NAME}([].])/\\1${MCP_SERVER_NAME}-own\\2/' "$o/config.toml"; else cat "$o/config.toml"; fi`,
    'printf "\\n\\n"; cat "$g/config.toml"; } > "$g/.config.toml.aux" && mv -f "$g/.config.toml.aux" "$g/config.toml" || exit 1; fi'].join('\n');
}

/** Aux's tools for an ACP agent on a host with no node, that takes MCP servers only as programs it starts (acp.mjs
 * stdioBridge): each JSON-RPC line it writes goes to Aux's HTTP endpoint (`AUX_MCP_URL`, the `ssh -R` port) through curl,
 * and each answer comes back as one line, as the Node bridge does (mcp-process.mjs STDIO_MCP_BRIDGE): calls run side by
 * side, one line is written at a time, and a server that announces changing tools gets its notifications stream. The
 * token goes into a private curl config, never a command line. */
export const HOST_SH_MCP_BRIDGE = String.raw`u=$AUX_MCP_URL
[ -n "$u" ] || exit 1
umask 077
t=$TMPDIR; [ -n "$t" ] || t=/tmp
d=$(mktemp -d "$t/aux-mcp.XXXXXX") || exit 1
trap 'rm -rf "$d"' EXIT
trap 'exit 1' HUP INT TERM
printf 'header = "Authorization: Bearer %s"\n' "$AUX_MCP_TOKEN" > "$d/auth"
unset AUX_MCP_TOKEN
say() {
  until mkdir "$d/lock" 2>/dev/null; do sleep 0.01 2>/dev/null || sleep 1; done
  cat "$1"; rmdir "$d/lock"
}
id_of() {
  awk '{ i = index($0, "\"id\""); if (!i) exit; r = substr($0, i + 4); sub(/^[ \t]*:[ \t]*/, "", r)
    if (match(r, /^"([^"\\]|\\.)*"/) || match(r, /^-?[0-9]+/)) print substr(r, 1, RLENGTH); exit }' "$1"
}
config() {
  s=$(cat "$d/session" 2>/dev/null)
  { cat "$d/auth"; [ -z "$s" ] || printf 'header = "Mcp-Session-Id: %s"\n' "$s"; } > "$1"
}
# One pipeline per session. Keep a single reader across stream reconnects,
# including when every subsequent client request is a parallel tools/call.
notifications() {
  while [ ! -f "$d/closing" ]; do
    config "$d/listen.conf"
    curl -sS -N -K "$d/listen.conf" -D "$d/headers" -H 'Accept: text/event-stream' "$u" 2>/dev/null &
    stream=$!
    # Publish a complete PID, then check for a close that raced startup.
    if ! echo "$stream" > "$d/starting" || ! mv "$d/starting" "$d/stream" || [ -f "$d/closing" ]; then
      kill "$stream" 2>/dev/null
      wait "$stream"
      return
    fi
    wait "$stream"
    rm -f "$d/stream"
    [ ! -f "$d/closing" ] || return
    # Retry servers without a notification endpoint only on fresh input.
    grep -qi '^content-type:[[:space:]]*text/event-stream' "$d/headers" || return
    sleep 1
  done
}
read_notes() {
  while IFS= read -r l; do
    case $l in data:*) l=$(printf %s "$l" | tr -d '\r' | sed 's/^data:[[:space:]]*//'); [ -z "$l" ] || { printf '%s\n' "$l" > "$d/note"; say "$d/note"; } ;; esac
  done
}
reader=
listening() {
  [ -f "$d/listen" ] || return 0
  if [ -n "$reader" ] && kill -0 "$reader" 2>/dev/null; then return 0; fi
  notifications | read_notes &
  reader=$!
}
cleanup() {
  if [ -n "$reader" ]; then
    : > "$d/closing"
    p=$(cat "$d/stream" 2>/dev/null) && kill "$p" 2>/dev/null
    wait "$reader"
  fi
  rm -rf "$d"
}
trap cleanup EXIT
call() {
  q="$d/q$1" h="$d/h$1" b="$d/b$1" o="$d/o$1" e="$d/e$1" k="$d/k$1"
  config "$k"; : > "$h"; : > "$b"; : > "$o"
  c=$(curl -sS -K "$k" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -D "$h" -o "$b" -w '%{http_code}' --data-binary @"$q" "$u" 2>"$e") || c=0
  i=$(tr -d '\r' < "$h" | sed -n 's/^[Mm][Cc][Pp]-[Ss][Ee][Ss][Ss][Ii][Oo][Nn]-[Ii][Dd]:[[:space:]]*//p' | tail -n 1)
  [ -z "$i" ] || printf %s "$i" > "$d/session"
  if grep -qi '^content-type:[[:space:]]*text/event-stream' "$h"; then
    tr -d '\r' < "$b" | sed -n 's/^data:[[:space:]]*//p' | grep . > "$o"
  elif grep -q . "$b" && { { [ "$c" -ge 200 ] && [ "$c" -lt 300 ]; } || grep -q '"jsonrpc"' "$b"; }; then
    { tr '\r\n' '  ' < "$b"; echo; } > "$o"
    ! grep -q '"listChanged"[[:space:]]*:[[:space:]]*true' "$b" || : > "$d/listen"
  elif [ "$c" -lt 200 ] || [ "$c" -ge 300 ]; then
    n=$(id_of "$q")
    w=$(tr '\r\n\t"\\' '     ' < "$e" | cut -c1-200)
    [ -n "$w" ] || w="Aux’s tools answered HTTP $c."
    [ -z "$n" ] || printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"%s"}}\n' "$n" "$w" > "$o"
  fi
  [ ! -s "$o" ] || say "$o"
  rm -f "$q" "$h" "$b" "$o" "$e" "$k"
}
n=0 calls=
while IFS= read -r line || [ -n "$line" ]; do
  case $line in *[![:space:]]*) ;; *) continue ;; esac
  n=$((n + 1)); printf '%s\n' "$line" > "$d/q$n"
  case $line in
    *'"tools/call"'*) listening; call "$n" & calls="$calls $!" ;;
    *) call "$n"; listening ;;
  esac
done
for j in $calls; do wait "$j"; done
exit 0
`;

/** What a CLI keeps in its run folder to go on with a session later: Pi's sessions (pi.mjs `--session-dir`). On a host it
 * stays with the chat's run folder there for as long as the chat does; it is copied back to the chat's run folder here
 * after every turn and put back there before a turn when the host lost it (its /tmp cleared by a restart), so Pi always
 * resumes its own session. It is sent only that way, never in a program's preamble (turnFiles). */
const KEPT = Object.freeze({pi: ['.pi-sessions']});
const KEPT_NAMES = new Set(Object.values(KEPT).flat());

/** The chats' run folders on hosts, kept across restarts in a ledger beside the chats' run folders here
 * (`.aux-host-runs.json`: the host, the folder, the chat's run folder here and what was copied back). A chat's lasts while
 * the chat does and goes when it is deleted (forgetHostRuns); a quick call's goes when the call ends. One whose removal
 * didn't reach its host, or whose chat is gone (deleted while Aux wasn't running), goes the next time that host connects
 * (sweepHostRuns). */
const LEDGER = '.aux-host-runs.json';
const ledgerRoots = new Set();
/** Where the chats' run folders are (aux-daemon.mjs start), so a restarted daemon still knows what it left on hosts. */
export const keepHostRunsIn = root => { if (root) ledgerRoots.add(root); };
const readLedger = root => { try { return JSON.parse(readFileSync(path.join(root, LEDGER), 'utf8')).runs ?? []; } catch { return []; } };
const updateLedger = (root, change) => {
  const runs = readLedger(root), next = change(runs) ?? runs;
  if (next.length || existsSync(path.join(root, LEDGER))) writePrivate(path.join(root, LEDGER), JSON.stringify({runs: next}));
};

/** A folder of Aux's in this Mac's /tmp, made private when missing; one that is a link or someone else's isn't used. */
const ownFolder = dir => {
  try {
    const found = lstatSync(dir);
    if (!found.isDirectory() || found.uid !== process.getuid()) return false;
    chmodSync(dir, 0o700);
    return true;
  } catch {
    try { mkdirSync(dir, {mode: 0o700}); return true; } catch { return false; }
  }
};

/** The chat's run folder on its host, keyed by its run folder here (`from`): one private folder at the same path on both
 * machines (/tmp/aux-cli-…). A chat (`keep`) has the one the ledger names for that host, so its kept sessions are
 * there after a restart; a quick call gets a new one. `sent`: attachments already there; `kept`: what was copied back;
 * `stopping`: programs of the chat that ended here and are still being stopped there. */
const hostRuns = new Map();
function hostRun(from, workspace, keep) {
  const known = hostRuns.get(from);
  if (known?.workspace.hostId === workspace.hostId) return Object.assign(known, {workspace});
  const root = path.dirname(from);
  ledgerRoots.add(root);
  let found;
  updateLedger(root, runs => {
    for (const entry of runs) {
      if (entry.from !== from) continue;
      // A run folder the chat had on another host (its Project moved) goes when that host connects.
      if (!found && keep && entry.hostId === workspace.hostId && !entry.gone && ownFolder(entry.dir)) found = entry;
      else entry.gone = true;
    }
    if (!found) runs.push(found = {hostId: workspace.hostId, dir: mkdtempSync('/tmp/aux-cli-'), from, kept: {}});
  });
  const run = {from, root, workspace, dir: found.dir, keep, kept: found.kept ?? {}, sent: new Map(), holds: 0, stopping: new Set()};
  hostRuns.set(from, run);
  return run;
}
/** Holds `run` until the returned release is called (once); a quick call's run folder goes with its last release. */
function holdRun(run) {
  run.holds++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (!--run.holds && !run.keep) void dropHostRun(run);
  };
}
/** Removes a run folder from both machines; the ledger keeps it until the host has removed it. */
function dropHostRun(run) {
  if (hostRuns.get(run.from) === run) hostRuns.delete(run.from);
  rmSync(run.dir, {recursive: true, force: true});
  updateLedger(run.root, runs => { for (const entry of runs) if (entry.dir === run.dir) entry.gone = true; });
  return runOnHost(run.workspace.shell, onHost(`rm -rf ${shellQuote(run.dir)}`), {timeoutMs: 15_000}).then(result => result.exitCode === 0, () => false)
    .then(removed => { if (removed) updateLedger(run.root, runs => runs.filter(entry => entry.dir !== run.dir)); });
}
/** Chats deleted (aux-daemon.mjs forget: their run folders here, `froms`): their run folders on hosts go, now where the
 * host answers, else the next time it connects. */
export function forgetHostRuns(froms) {
  const gone = new Set(froms);
  const removing = [...hostRuns.values()].filter(run => gone.has(run.from)).map(dropHostRun);
  for (const root of new Set(froms.map(from => path.dirname(from)))) updateLedger(root, runs => {
    for (const entry of runs) if (gone.has(entry.from)) { entry.gone = true; rmSync(entry.dir, {recursive: true, force: true}); }
  });
  return Promise.all(removing);
}
/** The run folders a host still holds of deleted chats, or that couldn't be removed before: removed now it answers. */
export async function sweepHostRuns(workspace) {
  const dead = [];
  for (const root of ledgerRoots) for (const entry of readLedger(root)) {
    if (entry.hostId === workspace.hostId && (entry.gone || !existsSync(entry.from)) && hostRuns.get(entry.from)?.dir !== entry.dir) dead.push([root, entry.dir]);
  }
  if (!dead.length) return;
  const result = await runOnHost(workspace.shell, onHost(`rm -rf ${dead.map(([, dir]) => shellQuote(dir)).join(' ')}`), {timeoutMs: 15_000}).catch(() => undefined);
  if (result?.exitCode !== 0) return;
  for (const [root, dir] of dead) {
    rmSync(dir, {recursive: true, force: true});
    updateLedger(root, runs => runs.filter(entry => entry.dir !== dir));
  }
}
whenHostConnects(workspace => void sweepHostRuns(workspace).catch(() => {}));

/** The files under `names` in the run folder on the host, each with its checksum and size (`cksum`), by path in it. */
async function keptOnHost(run, names) {
  const script = `cd ${shellQuote(run.dir)} 2>/dev/null || exit 0\nfor n in ${names.map(shellQuote).join(' ')}; do [ -d "$n" ] && find "$n" -type f -exec cksum {} +; done\nexit 0`;
  const result = await runOnHost(run.workspace.shell, onHost(script), {timeoutMs: 30_000});
  if (result.exitCode !== 0) throw Error(result.stderr.toString('utf8').trim() || 'The host didn’t list the kept files.');
  const listed = new Map();
  for (const line of result.stdout.toString('utf8').split('\n')) {
    const [crc, size, ...rest] = line.split(' '), file = rest.join(' ');
    if (file && names.some(name => file.startsWith(`${name}/`)) && !file.split('/').includes('..')) listed.set(file, `${crc} ${size}`);
  }
  return listed;
}
/** Every regular file under `names` in `root`, by path in it. */
const keptHere = (root, names) => names.flatMap(name => {
  const found = [], walk = relative => {
    let entries = [];
    try { entries = readdirSync(path.join(root, relative), {withFileTypes: true}); } catch {}
    for (const entry of entries) {
      const at = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(at); else if (entry.isFile()) found.push(at);
    }
  };
  walk(name);
  return found;
});
/** Before a turn: the copy here into the run folder here (where the driver looks, pi.mjs hasSession), and onto the host
 * where the host lacks a file (the host's own copy, newer once its CLI wrote, always wins). */
async function restoreKept(run, names) {
  for (const name of names) if (existsSync(path.join(run.from, name))) cpSync(path.join(run.from, name), path.join(run.dir, name), {recursive: true, force: true});
  const there = await keptOnHost(run, names);
  for (const file of keptHere(run.from, names)) if (!there.has(file)) await run.workspace.files.write(path.join(run.dir, file), readFileSync(path.join(run.from, file)));
}
/** After a turn: what the CLI kept on the host, copied back here (the chat's run folder, and the run folder here). */
async function pullKept(run, names) {
  const there = await keptOnHost(run, names);
  for (const [file, stamp] of there) {
    if (run.kept[file] === stamp && existsSync(path.join(run.from, file))) continue;
    const bytes = await run.workspace.files.read(path.join(run.dir, file));
    for (const base of [run.from, run.dir]) writePrivate(path.join(base, file), bytes);
    run.kept[file] = stamp;
  }
  updateLedger(run.root, runs => { for (const entry of runs) if (entry.dir === run.dir) entry.kept = run.kept; });
}

/** Codex's generated image on the host (codex-images.mjs `readSaved`), read by the rules it is read by here: only from
 * this thread's folder in the host's Codex home, or the chat folder's `generated_images`, each where it really is (no
 * link out of it), never through a link itself, and at most `max` bytes. */
export async function hostCodexImage(workspace, {file, thread, cwd, env, max}) {
  const facts = workspace.facts ?? await workspace.ready(), own = env?.CODEX_HOME, home = env?.HOME ?? homedir();
  // The CLI's CODEX_HOME there (hostEnvironment): a folder in the person's home is the same folder in theirs on the host.
  const codexHome = own && home && own.startsWith(`${home}/`) && !own.startsWith(`${home}/Library/`) ? `${facts.home}/${own.slice(home.length + 1)}` : `${facts.home}/.codex`;
  const folder = cwd === '~' ? facts.home : cwd.startsWith('~/') ? `${facts.home}/${cwd.slice(2)}` : cwd;
  const script = [`p=${shellQuote(path.posix.dirname(path.posix.normalize(file)))} n=${shellQuote(path.posix.basename(file))} max=${Number(max)}`,
    `set -- ${[codexHome, `generated_images/${thread}`, folder, 'generated_images'].map(shellQuote).join(' ')}`,
    'while [ $# -ge 2 ]; do root=$1 suffix=$2; shift 2; dir="$root/$suffix"',
    'real=$(cd -P -- "$dir" 2>/dev/null && pwd -P) || continue; [ "$dir" = "$p" ] || [ "$real" = "$p" ] || continue',
    'base=$(cd -P -- "$root" 2>/dev/null && pwd -P) || continue; [ "$real" = "$base/$suffix" ] || continue',
    'f="$real/$n"; [ -f "$f" ] && [ ! -L "$f" ] || continue; s=$(wc -c < "$f" | tr -d " ")',
    '[ "$s" -ge 1 ] && [ "$s" -le "$max" ] || continue; exec cat -- "$f"', 'done', 'exit 1'].join('\n');
  const result = await runOnHost(workspace.shell, onHost(script), {timeoutMs: 60_000});
  return result.exitCode === 0 && result.stdout.length ? result.stdout : undefined;
}

/** The chat's attachments (aux-daemon.mjs shareAttachments: copies in its run folder here) in its run folder there, with
 * the exact bytes through the host's connection; one already there unchanged isn't sent again. One that can't be sent
 * (removed meanwhile) doesn't hold up the turn: reading it fails in the CLI as a missing file does. */
async function shareOnHost(run) {
  const here = path.join(run.from, ATTACHMENT_COPIES), there = path.join(run.dir, ATTACHMENT_COPIES);
  let names = [];
  try { names = readdirSync(here, {withFileTypes: true}).filter(entry => entry.isFile()).map(entry => entry.name); } catch {}
  for (const name of names) {
    const file = path.join(here, name);
    try {
      const {size, mtimeMs} = statSync(file), stamp = `${size}:${mtimeMs}`;
      if (run.sent.get(name) === stamp) continue;
      await run.workspace.files.write(path.join(there, name), readFileSync(file));
      run.sent.set(name, stamp);
    } catch {}
  }
}

/** Aux's tools for an ACP agent on the host that starts MCP servers only as programs (acp.mjs stdioBridge): a bridge in
 * the turn's run folder, there before the agent starts, that speaks to Aux over HTTP through the `ssh -R` port. The Node
 * bridge on the host's node, else the shell one on its curl; with neither, the turn says what to install. */
function hostBridge(runDir, {node, curl}, mcp, {product, label}) {
  const file = node ? writePrivate(path.join(runDir, 'aux-mcp-bridge.mjs'), STDIO_MCP_BRIDGE)
    : curl ? writePrivate(path.join(runDir, 'aux-mcp-bridge.sh'), HOST_SH_MCP_BRIDGE) : undefined;
  return () => {
    if (!file) throw Error(`${product} on ${label} reaches Aux’s tools only through a program it starts there, which needs curl or node. Install curl there.`);
    return {name: MCP_SERVER_NAME, command: node || '/bin/sh', args: [file],
      env: [{name: 'AUX_MCP_URL', value: mcp.url}, {name: 'AUX_MCP_TOKEN', value: mcp.token}]};
  };
}

const warn = (request, what, error) => (request.log ?? console).warn?.(`[provider-cli] ${what}`, error?.message ?? error);

/** A turn on the host (`request.remote`: {workspace, hostPort(localPort), env}, `env` the person's own key when they sent it
 * there): connects, finds the CLI, opens Aux's way back,
 * then runs the attempt with every program it starts going there, in the chat's run folder there (hostRun). */
async function onHostAttempt(entry, request, ctx) {
  const {workspace, hostPort} = request.remote, fail = message => ctx.dispatch({type: 'fail', attempt: ctx.attempt, error: {type: 'error', code: 'remote', message}});
  let facts;
  try {
    facts = await workspace.ready();
  } catch (error) {
    return fail(`Couldn’t reach ${workspace.label}: ${error.message}`);
  }
  await sweepHostRuns(workspace);
  // The CLI, and the host's node and curl for an agent's MCP bridge (hostBridge).
  const wanted = request.file ? [hostProgram(request.file)] : entry.commands ?? [];
  const probe = 'f=; for c; do command -v "$c" >/dev/null 2>&1 && { f=$c; break; }; done; [ -n "$f" ] || exit 1; '
    + 'printf "%s\\0%s\\0%s\\0" "$f" "$(command -v node)" "$(command -v curl)"';
  const look = () => workspace.capture('/bin/sh', ['-c', probe, 'aux', ...wanted], {cwd: facts.root})
    .catch(error => ({exitCode: -1, stdout: '', stderr: error.message}));
  let found = await look();
  // Not on the PATH Aux learned when it connected: the person may have installed it since, so the login PATH is learned
  // again (and kept) and it is looked for once more before the turn says it is missing.
  if (found.exitCode !== -1 && (found.exitCode !== 0 || !found.stdout.split('\0')[0])) {
    const learned = await workspace.refresh?.().catch(() => undefined);
    if (learned) { facts = learned; found = await look(); }
  }
  if (found.exitCode === -1) return fail(`Couldn’t reach ${workspace.label}: ${found.stderr}`);
  const [program, node, curl] = found.stdout.split('\0');
  if (found.exitCode !== 0 || !program) return fail(missingOnHost(entry, workspace.label, facts.os));
  if (ctx.ended()) return;
  const url = request.mcp?.url && new URL(request.mcp.url);
  try {
    if (url) url.port = String(await hostPort(Number(url.port)));
  } catch (error) {
    return fail(error.message);
  }
  const from = runDirOf(request), run = hostRun(from, workspace, !!request.keep);
  // A program of the chat that ended here may still be being stopped there: the turn starts once it has.
  while (run.stopping.size) await Promise.all(run.stopping);
  if (ctx.ended()) return;
  const idle = !run.holds, release = holdRun(run), runDir = run.dir;
  const kept = request.keep ? KEPT[entry.id] ?? [] : [];
  // What earlier turns left there (their configs, extensions, bridges: each program is sent its own), cleared while
  // nothing of the chat runs; what a CLI keeps and the chat's attachments stay.
  const stay = [...KEPT_NAMES, ATTACHMENT_COPIES].map(name => `! -name ${shellQuote(name)}`).join(' ');
  const clear = idle ? `; find "$d" -mindepth 1 -maxdepth 1 ${stay} -exec rm -rf {} + || exit 1` : '';
  try {
    // The run folder there, private, what the CLI keeps there (put back if the host lost it), the chat's attachments.
    const made = await runOnHost(workspace.shell, onHost(`umask 077; ${hostRunGuard(runDir)}${clear}`), {timeoutMs: 30_000}).catch(error => ({exitCode: -1, stderr: Buffer.from(error.message)}));
    if (made.exitCode !== 0) return fail(`Couldn’t reach ${workspace.label}: ${made.stderr.toString('utf8').trim()}`);
    if (kept.length) await restoreKept(run, kept).catch(error => warn(request, 'kept files weren’t put back on the host', error));
    await shareOnHost(run);
    if (ctx.ended()) return;
    const moved = text => text?.replaceAll(from, runDir), setup = [];
    const host = {
      setup: lines => { if (lines && !setup.includes(lines)) setup.push(lines); },
      wrap(file, args, {cwd, env, stdin = 'ignore'}) {
        const end = `__aux_${randomBytes(9).toString('hex')}__`, pidFile = `${runDir}/.aux-${randomBytes(6).toString('hex')}.pid`;
        // `remote.env`: the person's own key, when they chose to send it to this host (ssh/host-agents.ts), always sent.
        const files = turnFiles(runDir), sent = {...hostEnvironment(env, {runDir, home: request.env?.HOME ?? homedir(), hostHome: facts.home}), ...request.remote.env};
        const script = hostCommand([file === request.file || file === program ? program : hostProgram(file), ...args],
          {cwd: cwd === runDir || !cwd ? runDir : cwd, runDir, path: facts.path, end, pidFile, input: stdin === 'pipe'});
        const ssh = workspace.shell.argv(onHost(script));
        const kept = Object.fromEntries(Object.entries(env ?? process.env).filter(([name]) => !Object.hasOwn(sent, name)));
        // The host can't be fenced by Aux's sandbox on this Mac; its ssh client needs the person's keys and agent.
        return {file: ssh.file, args: ssh.args, cwd: runDir, env: kept, stdin: 'pipe', unconfined: true,
          input: `${hostPreamble({env: sent, files, runDir, setup})}\n${end}\n`, closeInput: stdin !== 'pipe', pidFile};
      },
      started(child, {input, closeInput, pidFile}) {
        child.stdin.on('error', () => {});
        child.stdin.write(input);
        if (closeInput) child.stdin.end();
        // The program holds the run folder (a warm one past its turn). Stopped here (Stop, the turn's end, a warm one
        // dropped: its ssh client killed, so the watchdog exits above 128) or cut off (ssh's own 255), it is stopped there
        // too: its group, by the id it noted.
        const released = holdRun(run);
        child.once('exit', (code, signal) => {
          const stop = signal || code === null || code > 128
            ? `p=$(cat ${shellQuote(pidFile)} 2>/dev/null) && { kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }; ` : '';
          const stopping = runOnHost(workspace.shell, onHost(`${stop}rm -f ${shellQuote(pidFile)}`), {timeoutMs: 15_000}).catch(() => {})
            .finally(() => { run.stopping.delete(stopping); released(); });
          run.stopping.add(stopping);
        });
      },
    };
    // A message the person steers in names the attachments where the host has them, as the prompt does.
    let steer;
    Object.defineProperty(ctx.current, 'steer', {configurable: true, enumerable: true,
      get: () => steer && (input => steer({...input, prompt: moved(input.prompt)})), set: value => { steer = value; }});
    const mcp = url ? {...request.mcp, url: url.toString(), localUrl: request.mcp.url} : request.mcp;
    const remoteRequest = {...request, remote: undefined, sshHost: host, runDir, cwd: request.cwd, file: program,
      folders: [request.cwd], prompt: moved(request.prompt), systemPrompt: moved(request.systemPrompt), mcp,
      ...entry.driver === 'acp' && url ? {stdioMcp: hostBridge(runDir, {node, curl}, mcp, {product: entry.product, label: workspace.label})} : {}};
    await onHostTurn(host, () => runAttempt(entry, remoteRequest, ctx));
    if (kept.length) await pullKept(run, kept).catch(error => warn(request, 'kept files weren’t copied back from the host', error));
  } finally {
    release();
  }
}

/** The turn's files as the host gets them: every regular file in the run folder (a link stays here), but what a CLI
 * keeps there, which goes its own way (restoreKept). */
function turnFiles(root) {
  const found = [];
  const walk = folder => {
    for (const entry of readdirSync(folder, {withFileTypes: true})) {
      const at = path.join(folder, entry.name);
      if (folder === root && KEPT_NAMES.has(entry.name)) continue;
      if (entry.isDirectory()) walk(at);
      else if (entry.isFile() && !/^\.aux-[0-9a-f]+\.pid$/.test(entry.name)) found.push([at, readFileSync(at)]);
    }
  };
  walk(root);
  return found;
}
// ── SSH Projects: end ──

/** One process attempt: Aux's MCP wiring, then the driver. Resolves once the process has ended,
 * its output is read and its group is gone; the machine has been told how it ended. */
async function runAttempt(entry, request, ctx) {
  if (request.remote) return onHostAttempt(entry, request, ctx);
  if (entry.driver === CURSOR_SDK_PROVIDER) return (await import('./cursor-sdk.mjs')).runCursorSdk(request, ctx);
  // A Cursor chat in its own workspace can't load Aux's server (buildArgs): nothing is written or approved for it.
  const mcp = mcpSetup(entry.driver, {...request.mcp, ...(entry.driver === 'cursor-stream-json' && request.nativeCwd ? {url: undefined} : {}),
    runDir: runDirOf(request), full: autonomous(request), sshHost: !!request.sshHost, ...(request.env?.HOME ? {home: request.env.HOME} : {})});
  // What the host sets up before the CLI starts there (SSH Projects, onHostAttempt).
  request.sshHost?.setup(mcp.hostSetup);
  // An ACP agent's Full access settings (catalog `fullAccess`), or a tool-less quick call's (catalog `noTools`), take the place
  // of its asking ones.
  const environment = {...request.env, ...mcp.env,
    ...((request.noTools ? entry.noTools?.acpEnv : undefined) ?? (autonomous(request) ? entry.fullAccess?.acpEnv : undefined) ?? entry.acpEnv ?? {}),
    ...(request.projectTrusted ? {} : entry.untrustedEnv ?? {})};
  const env = entry.id === 'grok' ? grokEnvironment(environment, mcp) : environment;
  ctx.files.push(...mcp.files);
  for (const args of mcp.setup) {
    const result = await capture(request.file, args, {cwd: request.cwd, env, timeoutMs: 15000});
    if (result.exitCode !== 0) {
      ctx.dispatch({type: 'fail', attempt: ctx.attempt, error: {type: 'error', code: 'mcp-setup', message: `Could not connect Aux tools to ${entry.product}.`}});
      return;
    }
  }
  // A Stop during setup ends the turn here, before the CLI starts.
  if (ctx.ended()) return;
  if (entry.driver === 'codex-app-server') return runCodex(entry, request, ctx, env, mcp);
  if (entry.driver === 'acp') {
    if (!request.prepareLive && entry.id === 'opencode' && await runOpenCodeServer(entry, request, ctx, env)) return;
    return runAcp(entry, request, ctx, env);
  }
  if (entry.driver === 'muse-msp') return runMuse(entry, request, ctx, env);
  if (entry.driver === 'pi-rpc') return runPi(entry, request, ctx, env);
  if (entry.driver === 'aider-cli') return runAider(entry, request, ctx, env, mcp);
  if (entry.id === 'grok' && !request.noTools && (request.images?.length || (!autonomous(request) && !request.plan))) {
    // Grok over its ACP mode, which has an approval channel, for every turn outside Full access and plan mode (its own
    // tools and the person's MCP servers ask Aux through session/request_permission, under the chat's access) and for a
    // turn with an image (when tools are permitted), which its headless mode can't take (Full access starts it with
    // --always-approve; Plan mode stays gated without --always-approve and adds plan instructions). Headless Grok has
    // no way to ask, so it serves Full access and plan mode without images, plus tool-less quick calls. It resumes the
    // same session either way. Aux's server comes from the turn's Grok home (mcpSetup), so session/new names none.
    const runDir = runDirOf(request);
    const planRule = request.plan ? '\n\nAux Plan Mode is on. Research and plan without making file edits or running mutating commands.' : '';
    const profile = writePrivate(path.join(runDir, 'aux-grok-agent.md'), `---\nname: aux\ndescription: Aux chat\n---\n${request.systemPrompt ?? ''}${planRule}\n`);
    if (!request.warm) ctx.files.push(profile);
    const acpArgs = ['--no-auto-update', 'agent', '--no-leader', '--agent-profile', profile, ...(autonomous(request) ? ['--always-approve'] : []),
      ...(request.model ? ['--model', request.model] : []), ...(request.effort ? ['--reasoning-effort', request.effort] : []), 'stdio'];
    // The user's existing CLI login (catalog `acpAuth`), with no interactive authentication from a chat.
    return runAcp({...entry, acpArgs, acpImageRequired: !!request.images?.length},
      {...request, acpArgs, mcp: undefined, model: undefined, effort: undefined, systemPrompt: undefined}, ctx, env);
  }
  // Headless Grok can't take its session back: a turn that goes back goes on in a fork made over its ACP mode, through
  // the prompt before the first one that went (acp-native.mjs). It keeps no mark of its own, since its print mode
  // doesn't say which prompt it was: a later rewind past it starts afresh with Aux's handoff.
  if (entry.id === 'grok' && request.resume && (request.fork || request.rewind)) {
    let resume;
    try { resume = await grokForkOverAcp({file: request.file, env, cwd: request.cwd, auth: entry.acpAuth, request}); }
    catch (error) { return ctx.feed(ctx.attempt, [{type: 'error', code: 'resume', message: error.message}], true); }
    if (ctx.ended()) return;
    request = {...request, resume, moved: true};
  }
  if (entry.driver === 'claude-stream-json') return runClaude(entry, request, ctx, env, mcp);
  return runLines(entry, request, ctx, env, mcp);
}

/** Claude Code over persistent stream-json (`--input-format stream-json --output-format stream-json`, keepStdin: true):
 * parks the live process in rpc.mjs's warm pool between turns (WARM_MS) and sends follow-up user messages over the
 * open stdin, avoiding cold spawn + MCP reconnect overhead. A rewind (`--resume-session-at`), fork (`--fork-session`),
 * abort, or key change drops any parked host and launches cleanly. */
async function runClaude(entry, request, ctx, env, mcp) {
  const canReuse = !request.rewind?.at && !request.fork;
  if (!canReuse && request.warm) dropWarm(request.warm.chat);
  const reused = canReuse ? takeWarmHost(request) : undefined;
  let host, child, stdinPayload, fresh = !reused;
  if (reused) {
    host = reused;
    child = host.child;
    stdinPayload = claudeInput(request.prompt, request.images);
  } else {
    const {args, stdin, files} = buildArgs(entry.driver, request, mcp);
    try {
      child = launch(request.file, args, {cwd: request.cwd, env, stdin: 'pipe', unconfined: unconfined(request)});
    } catch (error) {
      ctx.files.push(...files);
      throw error;
    }
    child.stdin.on('error', () => {});
    host = processHost(child);
    host.files.push(...files);
    stdinPayload = stdin;
  }
  // Claude Code makes no suggestion on a session's first turn, so only a resumed one waits for it.
  const parser = PARSERS[entry.driver]({suggestions: !!request.suggest && !!request.resume});
  let sessionId = fresh ? undefined : host.session;
  Object.assign(ctx.current, {child, host, interrupt: ctx.stop,
    steer: ({prompt, images}) => {
      if (!child.stdin.writable) return false;
      const uuid = randomUUID();
      parser.steered(uuid);
      child.stdin.write(claudeInput(prompt, images, {uuid, priority: 'now'}));
      return true;
    }});
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  if (!fresh) ctx.dispatch({type: 'ready', attempt: ctx.attempt});
  if (!fresh && sessionId) ctx.feed(ctx.attempt, [{type: 'session', id: sessionId}]);
  if (child.stdin.writable) child.stdin.write(stdinPayload);
  ctx.feed(ctx.attempt, [PROMPTED]);
  const {ended} = await watchTurn(host, parser, record => {
    const events = parser.push(record);
    for (const event of events) if (event.type === 'session' && event.id) sessionId = event.id;
    return events;
  }, ctx, fresh && !!request.resume);
  if (ended) await settleHost(host, request, ctx, request.keep ? sessionId : undefined, {busy: ctx.cause() === 'cancelled' || parser.pending()});
}

async function runLines(entry, request, ctx, env, mcp) {
  const {args, stdin, keepStdin, files} = buildArgs(entry.driver, request, mcp);
  ctx.files.push(...files);
  const child = launch(request.file, args, {cwd: request.cwd, env, stdin: stdin === null ? 'ignore' : 'pipe', unconfined: unconfined(request)});
  // Claude Code makes no suggestion on a session's first turn, so only a resumed one waits for it.
  const parser = PARSERS[entry.driver]({suggestions: !!request.suggest && !!request.resume});
  Object.assign(ctx.current, {child, interrupt: ctx.stop});
  if (keepStdin) ctx.current.steer = ({prompt, images}) => {
    if (!child.stdin.writable) return false;
    const uuid = randomUUID();
    parser.steered(uuid);
    child.stdin.write(claudeInput(prompt, images, {uuid, priority: 'now'}));
    return true;
  };
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  // A session moved before the CLI started (runAttempt's Grok fork) is the chat's from now on.
  if (request.moved) ctx.feed(ctx.attempt, [{type: 'session', id: request.resume}]);
  if (stdin !== null) { child.stdin.on('error', () => {}); if (keepStdin) child.stdin.write(stdin); else child.stdin.end(stdin); }
  // The request is the CLI's from its start: on stdin, or in the prompt file its arguments name (Grok).
  ctx.feed(ctx.attempt, [PROMPTED]);
  let grokSessionId = request.resume, sawNative = false;
  await watch(child, parser, record => {
    const events = parser.push(record);
    if (entry.id !== 'grok') return events;
    const out = [];
    for (const event of events) {
      if (event.type === 'session') grokSessionId = event.id;
      else if (event.type === 'native') sawNative = true;
      else if (event.type === 'done' && !sawNative && grokSessionId) {
        const mark = grokLastPromptIndex(env, grokSessionId);
        if (mark !== undefined) { sawNative = true; out.push({type: 'native', id: mark}); }
      }
      out.push(event);
    }
    return out;
  }, ctx, !!request.resume);
}

/** Aider CLI runner: streams plain-text stdout lines directly into `aiderParser` without requiring JSONL. */
async function runAider(entry, request, ctx, env, mcp) {
  const {args, files} = buildArgs(entry.driver, request, mcp);
  ctx.files.push(...files);
  const child = launch(request.file, args, {cwd: request.cwd, env, stdin: 'ignore', unconfined: unconfined(request)});
  const parser = PARSERS['aider-cli']();
  Object.assign(ctx.current, {child, interrupt: ctx.stop});
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  ctx.feed(ctx.attempt, [PROMPTED]);
  const stderr = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr.push(chunk); while (stderr.length > 1 && stderr.join('').length > 8192) stderr.shift(); });
  const reader = (async () => {
    for await (const line of lines(child.stdout)) {
      ctx.dispatch({type: 'output', attempt: ctx.attempt});
      const events = parser.pushLine(line);
      if (events.length) ctx.feed(ctx.attempt, events, false);
    }
  })().catch(() => {});
  const result = await settled(child);
  await reader;
  const died = exitFailure({...result, stderr: stderr.join('')}, entry.product);
  if (died) ctx.feed(ctx.attempt, [died], false);
  else ctx.feed(ctx.attempt, parser.finish({exitCode: result.exitCode, product: entry.product, stderr: stderr.join('')}), false);
  await ctx.look?.();
  await terminate(child);
  ctx.dispatch({type: 'exit', attempt: ctx.attempt});
}

/** Claude Code's permission-prompt input as an Aux approval request (approval.mjs payload: the
 * command and where it runs, an edit's old and new text, the patterns a search uses), and
 * Claude's expected answer. */
export function claudePermissionRequest({tool_name: name = '', input = {}} = {}, cwd) {
  if (name === 'Bash') return {kind: 'command', command: input.command ?? '', ...(cwd ? {cwd} : {}), ...(input.description ? {reason: input.description} : {})};
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return {kind: 'write', path: input.file_path ?? input.notebook_path, changes: claudeChanges(name, input, cwd)};
  if (['Read', 'Glob', 'Grep', 'LS'].includes(name)) return {kind: 'read', path: input.file_path ?? input.path ?? '.', ...(input.pattern ? {patterns: [input.pattern]} : {})};
  if (name === 'WebFetch') return {kind: 'fetch', url: input.url, patterns: input.url ? [input.url] : []};
  return {kind: 'tool', name, input};
}
export const claudePermissionAnswer = (allowed, input, reason) =>
  JSON.stringify(allowed ? {behavior: 'allow', updatedInput: input ?? {}} : {behavior: 'deny', message: reason || 'Aux did not allow this action.'});
