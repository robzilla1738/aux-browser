/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import {logIllegalMoves} from './code-moves.mjs';
import {EMPTY_TREE, baseOf, baseRef, clearRepositoryViews, commandReceipts, compareUrl, defaultBase, git, launcher, ok, run, safeRef, supervised, toolEnv, which} from './code-git.mjs';
import {createRepositoryStatus} from './code-status.mjs';
import {commitComparison, searchComparison} from './code-commit-diff.mjs';
import {batchUpdateRefs, changedFiles, compareWithBase, createTurns, invalidateSnapshot, isSideChat, snapshotTree} from './code-checkpoints.mjs';
import {createPtySidecarClient, resolveSidecarRuntime} from './code-pty-sidecar.mjs';
import {createScriptRuns} from './code-scripts.mjs';
import {createWorktrees} from './code-worktrees.mjs';
import {createOpenIn} from './code-open.mjs';
import {createQuickOpen} from './code-files.mjs';
import {NOT_UTF8, repoFilePath, writeRepoFile} from './code-files.mjs';
import {batchReadBlobs} from './code-checkpoints.mjs';
import {createGitActions} from './code-git-actions.mjs';
import {createPullRequestLinks, gitHubPullRequestLink} from './code-pr-links.mjs';
import {detectBranchStack, mergeStack, rebaseStack} from './code-pr-stack.mjs';
import {branchOf as quickBranchOf} from '../stores/recentSessions.mjs';
import {createGitHubInbox, GITHUB_INBOX_PROJECT_LIMIT, GITHUB_INBOX_VIEWS} from './code-github-inbox.mjs';
import {createGitHubRoutineTriggers} from './code-github-routines.mjs';
import {createGitHubOpenedEvents} from './code-github-opened-events.mjs';
import {createProjectRepositoryReview, MAX_REVIEW_REPOSITORIES} from './code-project-repositories.mjs';
import {createPullRequestWatch} from './code-pull-request-watch.mjs';
import {createFolderWatch} from './code-watch.mjs';
import {createGitHub, fetchGitHubTaskHead, githubBranch, githubFetchRemote, parseGitHubTask} from './code-github.mjs';
import {createCodeHosts} from './code-hosts-client.mjs';
import {createSimulatorStreams} from './code-simulator-stream.mjs';
import {createAdbLocator} from './code-simulator-android.mjs';
import {createSimulator, simulatorDeviceIdSchema, simulatorInput} from './code-simulator.mjs';
import {isTerminalTab, terminalSlots} from './code-terminal-slots.mjs';
import {createTerminalSessions} from './code-terminal.mjs';
import {createAgentCode} from './code-agent.mjs';
import {createSshProcedures} from './code-ssh.mjs';
import {createSshCard} from './code-ssh-card.mjs'; // SSH Projects: the Code card on the host
import {createSshHosting, routeAgent} from './code-ssh-hosting.mjs'; // SSH Projects: pull requests, reviews, issues and code hosts on the host
import {createProjectPlaces} from './code-project-place.mjs'; // SSH Projects: a Project's repository, here or on its host
import {createSshRuns} from './code-ssh-runs.mjs'; // SSH Projects: dev servers and setup runs on the host, ports forwarded here
import {createSshWorktrees, hostHasGit, prepareGitHubTaskOnHost} from './code-ssh-worktrees.mjs'; // SSH Projects: New branch, worktrees and PR tasks on the host
import {availableMobilePreviews, pairedPreviewId, pairedPreviews} from './code-mobile-preview.mjs';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError} from '../own-layer/packages/trpc.mjs';

// Every module's own pieces, for their readers (the tests among them).
export * from './code-git.mjs';
export * from './code-status.mjs';
export * from './code-checkpoints.mjs';
export * from './code-scripts.mjs';
export * from './code-open.mjs';
export * from './code-files.mjs';
export * from './code-index-stat.mjs';
export * from './code-fuzzy-index.mjs';
export * from './code-pty-sidecar.mjs';
export {SETUP_STAGES, addWorktreeFast, cloneDirectory, ensureWorktreeCacheEntry, worktreeCacheEligibility} from './code-worktrees.mjs';
export {TERMINAL_START, TERMINAL_PIPE, TERMINAL_MARK, terminalEnv, stripTerminalQueries, terminalBuffer, TERMINAL_PHASES, TERMINAL_MOVES, terminalNext,
  TERMINAL_HISTORY_KEEP, neutralizeInheritedHistory, cleanTerminalOutput, searchTerminalBuffer} from './code-terminal.mjs';
export {checkOf, isFailedCheck, checksState, evaluatePullRequestWatch, pullRequestWatchMessage, limitSection, sanitizeCommitSubject, sanitizePrTitle, jsonReply, commitPrompt, pullRequestPrompt,
  actionsJob, failingPart, issueReferences, withReferences} from './code-pull-requests.mjs';
export {pullRequestText, issueText} from './code-agent.mjs';

/** The account's own terminal's `sessionId` (the module comment). No chat has it: a chat's id is a UUID or `n_<hash>`. */
export const HOME_TERMINAL = '~';

export function create(bindings) {
  const {accountProcedure, logger, code: services} = bindings;
  if (logger?.warn) logIllegalMoves((message, details) => logger.warn(message, details));
  const previews = new Map(), mobileReady = new Map(), terminals = new Map();
  const key = (accountId, sessionId) => `${accountId}:${sessionId}`;
  const once = commandReceipts();
  const receipt = (ctx, input, work) => once(input.commandId && `${key(ctx.accountId, input.sessionId)}\0${input.commandId}`, work);
  // What the chat page hears about at once, with the poll as its fallback: something in a chat's code changed.
  const notify = (accountId, sessionId) => { try { services.EventBus?.emit?.('code:changed', {accountId, sessionId})?.catch?.(() => {}); } catch {} };
  const refuse = (code, message) => new TRPCError({code, message});
  // The agent is working or waiting on the user: what would change the files waits.
  const agentBusy = (accountId, chat) => chat.status === 'running' || chat.status === 'suspended' || services.GlobalAgentSessionServer.isRunning(accountId, chat.id);

  const github = createGitHub({services, run, refuse});
  // GitLab and Bitbucket beside GitHub.
  const hosts = createCodeHosts({run, git});
  const prLinks = createPullRequestLinks({store: services.prLinks, sessions: services.SessionStore, github, hosts, run, refuse, notify});
  // SSH Projects: a Project's repository is read where it is, here or on its host.
  const placeOf = createProjectPlaces({git, ssh: services.ssh ?? null});
  const inbox = createGitHubInbox({services, git, github, run, prLinks, refuse, placeOf});
  const githubCheckRoutines = services.githubRoutines ? createGitHubRoutineTriggers({services, git, github, run, refuse, placeOf,
    onSaved: rule => { if (rule.kind === 'pullRequestOpened') githubOpened?.start(); }}) : null;
  const githubOpened = githubCheckRoutines && services.githubRoutineEvents ? createGitHubOpenedEvents({
    rules: githubCheckRoutines, accountIds: services.githubRoutines.accounts, store: services.githubRoutineEvents, run, github, logger,
  }) : null;
  const repo = createRepositoryStatus({services, logger, key, github});
  const {knownRoot, chatRoots, rootIn, rootOf, ownFolder, changed} = repo;
  repo.onChanged(root => invalidateSnapshot(root));
  const turns = createTurns({services, logger, key, rootOf, knownRoot, ownFolder, changed, statusOf: root => Promise.resolve(repo.rootStatus.peek(root)), agentBusy, refuse});
  // The process groups the chat (and each chat it is a sub-agent of) started: its servers are the ones listening in them.
  const previewDirectories = new Map();
  // `folders`: where a server left running by the chat's program is the chat's by its working folder (a CLI's private run
  // folder, and the folder Aux made for the chat): a CLI that starts each command detached leaves a backgrounded server
  // in no group of the chat's. A folder two chats claim is neither's.
  const ownProcess = (accountId, sessionId, pid, folders = []) => {
    if (!pid) return;
    const id = key(accountId, sessionId);
    for (const folder of folders) {
      const previous = previewDirectories.get(folder);
      previewDirectories.set(folder, previous === undefined || previous === id ? id : null);
    }
    for (let chat = sessionId, depth = 0; chat && depth < 8; chat = services.SessionStore.get(accountId, chat)?.parentId, depth++) repo.groups.add(key(accountId, chat), pid);
  };
  const mobileServersOf = id => repo.mobileServersOf(id, [...previewDirectories].filter(([, owner]) => owner === id).map(([directory]) => directory));
  const scriptRuns = createScriptRuns({key, notify, refuse, ownProcess, records: services.serverRecords});
  void scriptRuns.ready().then(count => count && logger?.info?.('[code] servers an earlier daemon left running were ended', {count}),
    error => logger?.warn?.('[code] the servers an earlier daemon left could not be read', {error: error.message}));
  /** How long `dev_server` waits for a new server to listen (or end) before it answers; one slower to listen is said to
   * run with no port yet, and the chat's line shows its port once it listens. A test that checks the port it answers
   * with waits for as long as the server takes (`devServerWaitMs`), never on how busy the Mac is. */
  const DEV_SERVER_WAIT_MS = services.devServerWaitMs ?? 15_000;
  // ── SSH Projects, runs on the host: begin ── A host chat's servers run there; their ports are forwarded to this Mac.
  const sshRuns = createSshRuns({ssh: services.ssh ?? null, services, scriptRuns, notify, logger, waitMs: DEV_SERVER_WAIT_MS});
  // ── SSH Projects, runs on the host: end ──
  const devServersOf = id => Promise.all(scriptRuns.serversFor(id).map(async ({group, ...server}) =>
    ({...server, ports: (await sshRuns.portsOf(server.id))?.here ?? (await repo.serversInGroups([group])).map(listening => listening.port)})));
  // Terminals (SM-12). A chat's screen is saved in its account's task home (<task root>/cache/terminals), so
  // it survives a daemon restart (OC-13); the ids are the chat's account and id.
  const owners = new Map(), closingTerminals = new Map();
  const terminalKey = (accountId, sessionId, slot) => slot ? `${key(accountId, sessionId)}\0${slot}` : key(accountId, sessionId);
  const historyFile = (accountId, sessionId, slot) => {
    if (sessionId === HOME_TERMINAL || isTerminalTab(sessionId)) return null;
    const name = slot ? `${safeRef(sessionId)}.${slot}` : safeRef(sessionId);
    try { return path.join(repo.taskRootOf(accountId, {id: sessionId}), 'cache', 'terminals', `${name}.log`); } catch { return null; }
  };
  // Keep split numbering available through a daemon restart, without creating
  // chat files or writing the account's standalone shell output to disk.
  const slots = terminalSlots({refuse, historyFile: (accountId, sessionId) =>
    isTerminalTab(sessionId) ? path.join(services.getAccountRoot(accountId), 'cache', 'terminal-tabs', sessionId + '.log')
      : historyFile(accountId, sessionId)});
  const historyOf = id => owners.has(id) ? historyFile(...owners.get(id)) : null;
  const hasNativeHost = (() => {
    try { return !!process._linkedBinding?.('aux_owned_native'); } catch { return false; }
  })();
  const sidecarRuntime = resolveSidecarRuntime();
  const sidecarDir = services.ptySidecarDir
    ?? (((hasNativeHost && sidecarRuntime.nodePath && process.env.AUX_PTY_SIDECAR !== '0') || process.env.AUX_PTY_SIDECAR === '1')
      ? (() => { try { return path.join(services.getAccountRoot(0), 'cache', 'pty-sidecar'); } catch { return null; } })()
      : null);
  const sidecar = services.ptySidecar ?? (sidecarDir ? createPtySidecarClient({
    dir: sidecarDir,
    nodePath: sidecarRuntime.nodePath,
    nativeAddonPath: sidecarRuntime.nativeAddonPath,
    ...(hasNativeHost ? {launchProcess: (file, args, opts) => launcher().launch(file, args, opts)} : {}),
    logger,
  }) : null);
  const terminal = createTerminalSessions({terminals, processes: launcher, run, toolEnv, which, historyOf, logger, sidecar,
    // Under a supervised launcher a raw openpty spawn is refused, with or without the native binding (a dev daemon on plain node).
    useCustomLauncher: supervised()});
  const {closeTerminal, waitFor, resizeTerminal, startTerminal, writeTerminal, subscribeTerminal, searchTerminal, folderOf, followFolder} = terminal;
  const supportsInputAck = term => !!term.child && (!term.sidecarKey || term.sidecarInputAck);
  const inputAck = (term, writerId) => writerId && supportsInputAck(term) ? {ackSeq: term.input.ack(writerId)} : {};
  async function sendInput(accountId, sessionId, slot, data, {writerId, seq, terminal: expected} = {}) {
    const term = terminals.get(terminalKey(accountId, sessionId, slot?.toLowerCase()));
    if (term?.phase === 'starting') await term.ready;
    if (term?.phase !== 'running' || !term.child) throw refuse('PRECONDITION_FAILED', 'The terminal isn’t running.');
    if (expected !== undefined && term.id !== expected) throw refuse('PRECONDITION_FAILED', 'The terminal has been replaced.');
    if (seq === undefined || !supportsInputAck(term)) return writeTerminal(term, data);
    if (!writerId || !Number.isSafeInteger(seq) || seq < 1) throw refuse('BAD_REQUEST', 'Invalid terminal input sequence.');
    return {...await writeTerminal(term, data, {writerId, seq}), terminal: term.id};
  }
  const worktrees = createWorktrees({services, logger, key, notify, refuse, agentBusy, repo, turns, scriptRuns, followFolder(id, cwd) {
    for (const terminalId of terminals.keys()) if (terminalId === id || terminalId.startsWith(`${id}\0`)) followFolder(terminalId, cwd);
  }});
  // Join a live setup, but re-read Git after it finishes. A cached success would
  // still describe the old checkout after the owner switched branches or bases.
  const pendingSetups = new Map();
  function createBranch(ctx, input) {
    return setupReceipt(ctx, input, () => worktrees.branch(ctx.accountId, input.sessionId, input, repoOf));
  }
  async function setupReceipt(ctx, input, start) {
    if (!input.commandId?.startsWith('worktree-setup:')) return receipt(ctx, input, start);
    const id = key(ctx.accountId, input.sessionId);
    const request = JSON.stringify([input.commandId, input.name, input.base, input.setup ?? true]);
    const pending = pendingSetups.get(id);
    if (pending) {
      if (pending.request !== request) throw refuse('CONFLICT', 'This chat is already moving to another branch.');
      return pending.promise;
    }
    const promise = start().finally(() => pendingSetups.delete(id));
    pendingSetups.set(id, {request, promise});
    return promise;
  }
  const repositoryReview = createProjectRepositoryReview({store: services.projectRepositoryReviews, projects: services.ProjectStore, sessions: services.SessionStore,
    sessionOf: (accountId, sessionId) => sessionOf(accountId, sessionId), worktrees, turns, agentBusy, refuse});
  const {watches, unwatch, startWatch, stop: stopWatches} = createPullRequestWatch({run, services: {...services, githubCheckRoutines}, logger, github, hosts, notify});
  const {watchFolder, unwatch: unwatchFolder, isWatching: isWatchingFolder, stop: stopFolderWatches} = createFolderWatch({
    changed, notify, key, ...services.watchFs !== undefined ? {watchFs: services.watchFs} : {},
  });
  const {openTargets, openIn} = createOpenIn({refuse});
  const quickOpen = createQuickOpen({onChanged: repo.onChanged, isWatching: isWatchingFolder, lspSymbols: services.lspSymbols});
  const findInput = async () => which('axe', (await toolEnv()).PATH);
  const findAdb = createAdbLocator({which, toolEnv});
  const simulator = createSimulator({run, refuse, findInput, findAdb, processes: launcher, toolEnv});
  const simulatorStreams = createSimulatorStreams({
    list: simulator.list, findInput, captureAndroidPng: simulator.captureAndroidPng, processes: launcher, toolEnv, refuse,
  });
  const simulatorSelections = new Map();
  async function simulatorAct(accountId, sessionId, input, fromAgent) {
    const frame = await simulator.act(fromAgent ? {...input, capture: true} : input);
    simulatorStreams.poke(input.deviceId);
    if (frame.applied || !frame.device) return frame;
    const id = key(accountId, sessionId);
    simulatorSelections.set(id, {selectedId: frame.device.id, capturedAt: frame.capturedAt});
    if (fromAgent) await services.EventBus?.emit?.('code:simulator-open', {accountId, sessionId, deviceId: frame.device.id});
    return frame;
  }
  function simulatorChat(ctx, input) {
    if (ctx.clientKind !== 'agent-manager-extension') throw refuse('FORBIDDEN', 'Open the Simulator pane in Aux to read a device.');
    sessionOf(ctx.accountId, input.sessionId);
  }
  const {canWrite, stagedFilesOf, stageHunk, conflictsOf, contextDiff, contextCommits, commitPreview, commitSelection, writeCommitMessage, preparePullRequest, doCommit, doPush, doPull, doPullRequest} = createGitActions({services, logger, refuse, git, ok, run, snapshotTree, baseRef, baseOf,
    hasGh: repo.hasGh, setPr: repo.setPr, compareUrl, EMPTY_TREE, github, hosts,
    rememberPullRequest: async (accountId, chat, root, url, login, env) => {
      if (!services.prLinks) return;
      const link = await prLinks.resolve(root, login, url, env);
      prLinks.remember(accountId, chat.id, link);
      notify(accountId, chat.id);
    }, references: (...args) => agent.references(...args)});
  // SSH Projects: a host chat's agent is its host's (code-ssh-hosting.mjs).
  const agent = routeAgent(createAgentCode({services, run, git, refuse, key, notify, repo, repoOf: (...args) => repoOf(...args), watches, startWatch, unwatch, baseOf,
    commitPreview, commitSelection, doCommit, doPush, doPullRequest, github}), () => sshHosting);

  // A chat that's deleted or archived (D-10): its terminal, script runs and pull request watch stop, what Aux
  // kept for it goes (its saved screen too), and its checkpoints and restore copies are pruned from its
  // repository. Its worktree stays: removing one is the user's click (decision 3). Pruning waits a moment and
  // then takes one listing per repository, so archiving many chats at once costs one git call there, plus one
  // per ref that goes.
  const lastCwd = new Map(), archived = new Set(), pruning = new Map();
  const prune = (root, sessionId) => {
    const queued = pruning.get(root);
    if (queued) return void queued.add(safeRef(sessionId));
    pruning.set(root, new Set([safeRef(sessionId)]));
    setTimeout(async () => {
      const chats = pruning.get(root);
      pruning.delete(root);
      const refs = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/aux/']);
      const stale = refs.stdout.split('\n').filter(ref => ref && chats.has(ref.split('/').at(-2)));
      if (stale.length) await batchUpdateRefs(root, stale.map(ref => ({type: 'delete', ref}))).catch(() => {});
    }, 1000).unref?.();
  };
  function forgetTerminal(accountId, sessionId, slot) {
    const id = terminalKey(accountId, sessionId, slot);
    const closing = closingTerminals.get(id);
    if (closing) return closing;
    const term = terminals.get(id);
    terminals.delete(id);
    terminal.stopSaving(term);
    const work = (async () => {
      if (term) await closeTerminal(term, {dropHistory: true}), await term.saving;
      else if (sidecar) await sidecar.closePty(id, true).catch(() => {});
      owners.set(id, [accountId, sessionId, slot]);
      await terminal.dropHistory(id);
      owners.delete(id);
      if (slot) await slots.remove(accountId, sessionId, slot);
      return {closed: !!term};
    })().finally(() => closingTerminals.delete(id));
    closingTerminals.set(id, work);
    return work;
  }
  /** A chat archived or deleted lets go of its terminals, runs and watches; only a deleted one's checkpoints and other
   * refs go, since an archived chat can come back and rewind. */
  const forgetChat = async (accountId, sessionId, {deleted = false, cwd: given} = {}) => {
    const id = key(accountId, sessionId), cwd = lastCwd.get(id) ?? given;
    const cleanup = Promise.all([undefined, ...slots.list(accountId, sessionId).map(entry => entry.slot)].map(slot => forgetTerminal(accountId, sessionId, slot)));
    cleanup.catch(error => logger?.warn?.('[code] terminal cleanup failed', {error: error.message}));
    scriptRuns.forget(id);
    previews.delete(id);
    mobileReady.delete(id);
    for (const [directory, owner] of previewDirectories) {
      if (owner === id) previewDirectories.delete(directory);
    }
    lastCwd.delete(id);
    turns.forgetStaged(accountId, sessionId);
    unwatch(id);
    unwatchFolder(accountId, sessionId);
    agent.forget(id);
    const root = chatRoots.get(id) ?? (cwd && await rootIn(cwd));
    chatRoots.delete(id);
    // A chat's own worktree has pull request entries nobody else reads.
    if (root && path.basename(root) === safeRef(sessionId) && path.basename(path.dirname(root)) === 'aux-worktrees') repo.forgetWorktree(root);
    if (!root) return;
    turns.forgetMark(root, sessionId);
    if (deleted) prune(root, sessionId);
  };
  /** A chat whose folder moved to another repository (a Project move, a worktree, a folder set again): what it staged
   * there is deleted at the move, so the old repository keeps nothing of it, and its Redo brings back the turns alone,
   * as the files it put back stay in the folder it left. A move within one repository keeps it. */
  const movedChat = async (accountId, sessionId, from, to) => {
    const id = key(accountId, sessionId), chat = services.SessionStore.get(accountId, sessionId);
    if (!chat || !from) return;
    const before = ownFolder(accountId, {...chat, cwd: from}) ? null : await rootIn(from);
    const after = ownFolder(accountId, {...chat, cwd: to}) ? null : await rootIn(to);
    if (!before || before === after) return;
    if (chatRoots.get(id) === before) chatRoots.delete(id);
    turns.forgetMark(before, sessionId);
    await turns.leaveStaged(accountId, sessionId, before);
    services.SessionStore.forgetRewindFiles?.(accountId, sessionId);
  };
  const subscribe = (tries = 0) => {
    const bus = services.EventBus;
    if (!bus?.on) {
      if (tries < 50) setTimeout(() => subscribe(tries + 1), 200).unref?.();
      else logger?.warn?.('[code] the event bus never started; turn checkpoints and chat cleanup are off');
      return;
    }
    const quietly = work => work.catch(error => logger?.warn?.('[code] event handling failed', {error: error.message}));
    bus.on('message:added', ({data}) => { quietly(turns.capture(data ?? {})); });
    bus.on('session:deleted', ({data}) => {
      if (!data?.sessionId) return;
      quietly(forgetChat(data.accountId, data.sessionId, {deleted: true, cwd: data.cwd}));
      services.prLinks?.removeChat(data.accountId, data.sessionId);
    });
    bus.on('session:updated', ({data}) => {
      const chat = data?.session, id = chat && key(data.accountId, data.sessionId);
      if (!chat) return;
      if (chat.cwd) lastCwd.set(id, chat.cwd);
      if (!chat.archivedAt) archived.delete(id);
      else if (!archived.has(id)) { archived.add(id); quietly(forgetChat(data.accountId, data.sessionId)); }
    });
    // A run that starts or ends changes files, and may have made a pull request: the next reads are fresh.
    // An archived or deleted Project's ready worktrees go (`project:updated` follows each).
    bus.on('project:updated', ({data}) => {
      const project = data?.projectId && services.ProjectStore?.get?.(data.accountId, data.projectId);
      if (data?.projectId && (!project || project.archivedAt)) quietly(worktrees.dropProjectSpares(data.accountId, data.projectId));
    });
    bus.on('session:status-changed', ({data}) => {
      // A turn that ended (not one waiting on an approval): where its changes stop.
      if (data?.from === 'running' && data.to !== 'running' && data.to !== 'suspended') quietly(turns.turnEnds(data));
      const root = data && chatRoots.get(key(data.accountId, data.sessionId));
      if (!root || (data.from !== 'running' && data.to !== 'running')) return;
      changed(root);
      if (data.from === 'running') repo.setPr(services.SessionStore.get(data.accountId, data.sessionId)?.cwd ?? root, null);
    });
  };
  subscribe();

  // At shutdown (the daemon's onStop, when it gives one): every shell ends and its screen is kept, so the chat's
  // terminal is drawn again after a restart (OC-13), and every script run ends. Nothing is pruned or forgotten.
  const stop = async () => {
    stopWatches();
    stopFolderWatches();
    quickOpen.stop();
    clearRepositoryViews();
    await Promise.allSettled([simulatorStreams.stop(), simulator.stop()]);
    githubOpened?.stop();
    if (sidecar) {
      // Leave persistent out-of-process sidecar shells alive across daemon restarts; flush local clients cleanly.
      sidecar.disconnect();
    }
    await Promise.all([...terminals.values()].filter(term => !term.sidecarKey).map(async term => {
      await term.ready;
      if (term.phase !== 'exited') await closeTerminal(term);
      await terminal.saveHistory(term);
      await term.saving;
    }));
    await scriptRuns.stopAll();
    if (globalThis.__auxCode === own) delete globalThis.__auxCode;
  };
  services.onStop?.('code: terminals and script runs', stop);

  // The agent's preview(url): the chat page opens it beside itself. The Library reads pull requests here, and
  // the agent server asks for a turn's checkpoint before the turn runs (turnReady, bounded on its side). The chat
  // store asks for a user message's (turnCaptured) as it appends one, and the run waits for the answer, so the
  // checkpoint is recorded before the turn's first model or tool call, whether or not this module had loaded
  // when the message was added: the same capture message:added starts, made once.
  const subjectOf = (accountId, sessionId, {pr = null, issues} = {}) => {
    if (pr && pr.number && pr.url) {
      return {
        kind: 'pull',
        number: pr.number,
        title: pr.title || `PR #${pr.number}`,
        url: pr.url,
        state: pr.state || 'open',
        checks: pr.checks ?? null,
        review: pr.review ?? null,
        unresolvedComments: typeof pr.unresolvedComments === 'number' ? pr.unresolvedComments : 0,
      };
    }
    const linkedPr = prLinks.list(accountId, sessionId)?.links?.[0];
    if (linkedPr?.number && linkedPr?.url) {
      return {
        kind: 'pull',
        number: linkedPr.number,
        title: linkedPr.title || `PR #${linkedPr.number}`,
        url: linkedPr.url,
        state: linkedPr.state || 'open',
        checks: linkedPr.checks ?? null,
        review: linkedPr.review ?? null,
        unresolvedComments: typeof linkedPr.unresolvedComments === 'number' ? linkedPr.unresolvedComments : 0,
      };
    }
    const linkedIssue = (issues ?? agent.linksOf(accountId, sessionId))?.[0];
    if (linkedIssue?.number && linkedIssue?.url) {
      return {
        kind: 'issue',
        number: linkedIssue.number,
        title: linkedIssue.title || `Issue #${linkedIssue.number}`,
        url: linkedIssue.url,
        state: linkedIssue.state || 'open',
      };
    }
    return null;
  };

  // Git isn't run in Aux's own task folders (`ownFolder`), though an agent ran git init there: the launcher refuses it.
  const prForSession = (accountId, chat) => {
    if (!chat?.cwd || ownFolder(accountId, chat)) return null;
    const branch = quickBranchOf(chat.cwd);
    if (!branch) return null;
    return repo.prOf(chat.cwd, branch, github.accountOf(accountId, chat)) ?? null;
  };

  // What the rest of the daemon reaches this module by. It goes with the daemon that made it (`stop`), so a daemon started
  // again in one process (the tests' restart) loads its own on its first turn, as a new process does, and never takes a
  // turn's checkpoint through a stopped one's stores.
  const own = globalThis.__auxCode = Object.freeze({
    prFor: (cwd, branch, accountId, chat) => chat && ownFolder(accountId, chat) ? null : repo.prOf(cwd, branch, chat ? github.accountOf(accountId, chat) : null),
    prForSession,
    onThreadSettled: (accountId, sessionId) => worktrees.onThreadSettled(accountId, sessionId),
    hasBackgroundWork: (accountId, sessionId) => watches.has(key(accountId, sessionId)) ||
      scriptRuns.isRunning(key(accountId, sessionId)),
    requestPreview(accountId, sessionId, url) {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('preview() opens an http or https address.');
      const request = {id: globalThis.crypto.randomUUID(), url: parsed.href, at: Date.now()};
      const id = key(accountId, sessionId);
      previews.set(id, request);
      mobileReady.set(id, request);
      services.previewReady?.(accountId, sessionId, request.id);
      return request;
    },
    async readyPairedPreview(accountId, sessionId, requestId) {
      const chat = services.SessionStore.get(accountId, sessionId), id = key(accountId, sessionId), ready = mobileReady.get(id);
      if (!chat || chat.archivedAt || ready?.id !== requestId || worktrees.missingFolder(accountId, chat)) return undefined;
      const servers = await mobileServersOf(id);
      if (mobileReady.get(id) !== ready) return undefined;
      return pairedPreviews(sessionId, servers, ready).find(preview => preview.readyURL);
    },
    async resolvePairedPreview(accountId, sessionId, previewId) {
      const chat = services.SessionStore.get(accountId, sessionId);
      if (!chat || chat.archivedAt || worktrees.missingFolder(accountId, chat)) return undefined;
      const servers = await mobileServersOf(key(accountId, sessionId));
      return servers.find(server => pairedPreviewId(server) === previewId)?.port;
    },
    turnReady: turn => turns.turnStarts(turn),
    startTurnCheckpoint: turn => turns.startTurnCheckpoint(turn),
    awaitTurnCheckpoint: (accountId, sessionId, options) => turns.awaitTurnCheckpoint(accountId, sessionId, options),
    /** A program the chat started outside this module (its CLI's process, a shell command through Aux's tools), by its
     * process group's id; `lookAtProcesses()` before such a group goes, so what it left running stays the chat's. */
    ownProcess,
    lookAtProcesses: repo.lookAtProcesses,
    turnCaptured: message => turns.capture(message ?? {}),
    /** WebSocket terminal streaming bridge (routes/terminal-socket.ts). */
    terminal: Object.freeze({
      async open(accountId, sessionId, {slot, cols = 80, rows = 24, create = false} = {}) {
        const {started, terminal: id, term} = await openTerminal(accountId, sessionId, {cols, rows}, slot?.toLowerCase(), create);
        return {started, terminal: id, ...(started && term.restored ? {restored: true} : {})};
      },
      async snapshot(accountId, sessionId, slot, since = 0, replay = true, writerId) {
        const id = terminalKey(accountId, sessionId, slot?.toLowerCase());
        const term = terminals.get(id);
        if (!term) return {open: false, terminal: null, running: false, exitCode: null, data: '', offset: 0, reset: since > 0, command: null, last: null};
        await terminal.refreshFolder(term);
        const read = term.buffer.since(since, replay);
        return {open: true, terminal: term.id, ...inputAck(term, writerId), running: term.phase !== 'exited', exitCode: term.exitCode, cwd: term.currentCwd, ...read, ...terminal.chips(term)};
      },
      subscribe(accountId, sessionId, slot, listener) {
        const term = terminals.get(terminalKey(accountId, sessionId, slot?.toLowerCase()));
        return term ? subscribeTerminal(term, listener) : () => {};
      },
      write: sendInput,
      async resize(accountId, sessionId, slot, nextSize) {
        const term = terminals.get(terminalKey(accountId, sessionId, slot?.toLowerCase()));
        if (!term || term.phase === 'exited') return {resized: false};
        return {resized: await resizeTerminal(term, nextSize)};
      },
      close: (accountId, sessionId, slot) => forgetTerminal(accountId, sessionId, slot?.toLowerCase()),
      search(accountId, sessionId, slot, options) {
        const term = terminals.get(terminalKey(accountId, sessionId, slot?.toLowerCase()));
        return term ? searchTerminal(term, options) : {matches: [], total: 0};
      },
    }),
    // A chat's transcript rewritten (a restore over it, a picture fetched later): its checkpoints follow their messages.
    messagesMoved: (accountId, sessionId, offsets) => turns.messagesMoved(accountId, sessionId, offsets),
    async devServer(accountId, sessionId, {action = 'start', command, id: runId, tail, sandboxed}) {
      const chat = sessionOf(accountId, sessionId);
      const chatKey = key(accountId, sessionId);
      const place = sshRuns.placeOf(accountId, chat);
      const cwd = place ? place.folder : (chat.cwd ?? '');
      const host = place?.workspace.label;
      const portsForEntry = async entry => {
        if (place) {
          const remotePorts = await sshRuns.portsOf(entry.id);
          return {ports: remotePorts?.host ?? [], localPorts: remotePorts?.here ?? []};
        }
        if (!entry.group) return {ports: []};
        const found = (await repo.serversInGroups([entry.group])).map(server => server.port);
        return {ports: found};
      };

      if (action === 'status') {
        const entries = scriptRuns.serverEntriesFor(chatKey);
        const servers = await Promise.all(entries.map(async entry => {
          const {ports, localPorts} = await portsForEntry(entry);
          return {
            id: entry.id,
            command: entry.command,
            running: entry.running,
            exitCode: entry.exitCode,
            ports,
            ...(localPorts ? {localPorts} : {}),
            startedAt: entry.startedAt,
            cwd,
            ...(host ? {host} : {}),
            outputLength: entry.outputLength,
          };
        }));
        return {
          action: 'status',
          existing: servers.length > 0,
          running: servers.some(server => server.running),
          exitCode: null,
          ports: servers[0]?.ports ?? [],
          ...(servers[0]?.localPorts ? {localPorts: servers[0].localPorts} : {}),
          cwd,
          ...(host ? {host} : {}),
          output: '',
          servers,
        };
      }

      if (action === 'logs') {
        const entry = scriptRuns.findServer(chatKey, {runId, command});
        const maxChars = Math.min(100_000, Math.max(100, Number.isFinite(tail) ? Math.trunc(tail) : 8000));
        if (!entry) {
          return {action: 'logs', existing: false, running: false, exitCode: null, ports: [], cwd, ...(host ? {host} : {}), command: command ?? '', output: ''};
        }
        const {ports, localPorts} = await portsForEntry({id: entry.id, group: entry.child?.pid ?? null});
        return {
          id: entry.id,
          action: 'logs',
          command: entry.name,
          existing: true,
          running: entry.phase !== 'exited',
          exitCode: entry.exitCode,
          ports,
          ...(localPorts ? {localPorts} : {}),
          cwd,
          ...(host ? {host} : {}),
          output: entry.output.slice(-maxChars),
        };
      }

      if (action === 'stop') {
        if (runId || command) {
          const entry = scriptRuns.findServer(chatKey, {runId, command});
          if (!entry) {
            return {action: 'stop', stopped: false, existing: false, running: false, exitCode: null, ports: [], cwd, ...(host ? {host} : {}), command: command ?? '', output: ''};
          }
          await scriptRuns.stopRunById(chatKey, entry.id);
          notify(accountId, sessionId);
          return {id: entry.id, action: 'stop', stopped: true, existing: true, running: false, exitCode: entry.exitCode, ports: [], cwd, ...(host ? {host} : {}), command: entry.name, output: ''};
        }
        const live = scriptRuns.serverEntriesFor(chatKey);
        if (!live.length) {
          return {action: 'stop', stopped: false, existing: false, running: false, exitCode: null, ports: [], cwd, ...(host ? {host} : {}), command: '', output: ''};
        }
        await Promise.all(live.map(entry => scriptRuns.stopRunById(chatKey, entry.id)));
        notify(accountId, sessionId);
        return {action: 'stop', stopped: true, existing: true, running: false, exitCode: null, ports: [], cwd, ...(host ? {host} : {}), command: live.map(entry => entry.command).join(', '), output: ''};
      }

      let startCommand = command;
      if (action === 'restart') {
        const existingEntry = scriptRuns.findServer(chatKey, {runId, command});
        if (!startCommand) startCommand = existingEntry?.name;
        if (!startCommand) throw refuse('PRECONDITION_FAILED', 'No running dev server to restart; specify a `command` to start one.');
        if (existingEntry) {
          await scriptRuns.stopRunById(chatKey, existingEntry.id);
          notify(accountId, sessionId);
        }
      }

      if (!startCommand) throw refuse('BAD_REQUEST', 'A dev server command is required.');
      if (chat.archivedAt) throw refuse('PRECONDITION_FAILED', 'Restore this chat to start a server in it.');
      // ── SSH Projects: begin ── A chat in an SSH Project runs it in its folder on the host (code-ssh-runs.mjs).
      if (place) {
        try {
          const started = await sshRuns.devServer(accountId, sessionId, chat, place, {command: startCommand});
          return {...started, action};
        } finally {
          notify(accountId, sessionId);
        }
      }
      // ── SSH Projects: end ──
      if (!chat.cwd || !existsSync(chat.cwd)) throw refuse('PRECONDITION_FAILED', 'This chat has no folder to run a server in.');
      const {entry, existing} = await scriptRuns.startRun(accountId, sessionId, chat.cwd, {name: startCommand, command: startCommand, runner: 'shell'}, {server: true, sandboxed});
      notify(accountId, sessionId);
      let ports = [];
      for (const deadline = Date.now() + DEV_SERVER_WAIT_MS; entry.phase !== 'exited' && entry.child?.pid && Date.now() < deadline;) {
        ports = (await repo.serversInGroups([entry.child.pid])).map(server => server.port);
        if (ports.length) break;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      notify(accountId, sessionId);
      return {id: entry.id, action, command: startCommand, existing: !!existing, running: entry.phase !== 'exited', exitCode: entry.exitCode, ports, cwd: chat.cwd, output: entry.output.slice(-4000)};
    },
    /** The chat's dev servers and other runs stop, and this waits until they have ended (its folder is about to go). */
    stopDevServers: (accountId, sessionId) => scriptRuns.stopChat(key(accountId, sessionId)).then(() => notify(accountId, sessionId)),
    /** The chat's agent at work on its pull request and issues (code-agent.mjs): the daemon's `pull_request` and `issue`
     * tools, `ask(reason, args)` being the chat's approval card. */
    agent: Object.freeze({pullRequest: agent.pullRequest, issue: agent.issue, async simulator(accountId, sessionId, input) {
      sessionOf(accountId, sessionId);
      if (input.action === 'list') {
        const inventory = await simulator.list();
        return {content: [{type: 'text', text: JSON.stringify({...inventory, ...simulatorSelections.get(key(accountId, sessionId)), inputAvailable: !!await findInput()})}]};
      }
      const {image, ...frame} = await simulatorAct(accountId, sessionId, input, true);
      return {content: [{type: 'text', text: JSON.stringify(frame)}, ...(image ? [{type: 'image', mimeType: 'image/png', data: image}] : [])]};
    }}),
    /** A sub-agent asked for its own worktree, or a compared chat needs one: the chat, made and not yet run, moves onto a
     * new branch in one (`branch`), named `input.name` where given. */
    newBranch: (accountId, sessionId, input = {}) => sshCard.newBranch(accountId, sessionId, input) ?? worktrees.branch(accountId, sessionId, input, repoOf),
    /** New worktree at a chat's start: a ready worktree kept per repository (code-worktrees.mjs), claimed
     * for the chat about to be made with its id, and let go when that chat never is. */
    warmWorktree: worktrees.warmSpare, claimWorktree: worktrees.claimSpare, releaseWorktree: worktrees.releaseSpare,

    async prepareGitHubTask(accountId, sessionId, url) {
      const task = parseGitHubTask(url);
      if (task?.kind !== 'pull') throw refuse('BAD_REQUEST', 'Open a GitHub pull request for this task.');
      // ── SSH Projects: begin ── A chat in a Project on a host: its head fetched and its worktree made with the host's git.
      const onHost = await sshCard.locate(accountId, sessionId);
      if (onHost) return prepareGitHubTaskOnHost({accountId, sessionId, url, task, located: onHost, refuse, github,
        place: placeOf(accountId, services.ProjectStore.get(accountId, onHost.chat.projectId)), run, prLinks: services.prLinks ? prLinks : null,
        newBranch: input => sshCard.newBranch(accountId, sessionId, input)});
      // ── SSH Projects: end ──
      const {session, root} = await repoOf(accountId, sessionId);
      const name = `aux/pr-${task.number}-${sessionId.slice(-12).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
      const prepared = (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim() === name && root === session.cwd;
      const login = github.accountOf(accountId, session);
      const env = await github.environment(root, login);
      if (!prepared) {
        const review = await fetchGitHubTaskHead(root, task, git, run, env, refuse);
        await worktrees.branch(accountId, sessionId, {name, review}, repoOf);
        const link = services.prLinks ? gitHubPullRequestLink(review.pullRequest, login ?? await github.viewer(root, env)) : null;
        if (link) prLinks.remember(accountId, sessionId, link);
      } else if (services.prLinks && !prLinks.read(accountId, sessionId).length) {
        const link = await prLinks.resolve(root, login, url, env).catch(() => null);
        if (link) prLinks.remember(accountId, sessionId, link);
      }
    },
    async projectsForGitHubTask(url, projects, accountId) {
      const task = parseGitHubTask(url);
      if (!task) return [];
      // A Project on an SSH host matches by its host's remotes; one whose host can't be reached doesn't.
      const matches = await Promise.all(projects.map(async project => {
        const place = accountId === undefined ? {root: project.workspacePath, git} : placeOf(accountId, project);
        return place && await (place.host ? githubFetchRemote(place.root, task, place.git).catch(() => null) : githubFetchRemote(place.root, task, place.git)) ? project.id : null;
      }));
      return matches.filter(Boolean);
    },
    /** SSH Projects: whether a Project on a host is in a git repository there, by the host's git; undefined for a Project
     * here (sessions.mjs `compare` reads that folder's git itself). A host that can't be reached is the caller's refusal. */
    async projectHasGit(accountId, project) {
      return services.ssh?.parseHostIdentity?.(project?.workspacePath) ? hostHasGit(placeOf(accountId, project)) : undefined;
    },
    /** Takes that back for a chat whose start failed, as far as nothing would be lost (`discard`). */
    discardBranch: (accountId, sessionId) => sshCard.discardBranch(accountId, sessionId) ?? worktrees.discard(accountId, sessionId),
    /** A chat's folder moved (`session:moved`, routed by the daemon's chat store, which loads this module for it). */
    chatMoved: (accountId, sessionId, from, to) => movedChat(accountId, sessionId, from, to),
  });

  const sessionOf = (accountId, sessionId) => {
    const chat = services.SessionStore.get(accountId, sessionId);
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found'});
    return chat;
  };
  const repoOf = async (accountId, sessionId) => {
    const chat = sessionOf(accountId, sessionId), root = await rootOf(accountId, chat);
    if (!root) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This chat’s folder is not a git repository.'});
    return {session: chat, root};
  };
  /** The chat's terminal, started (or joined) at `size` in the chat's folder: a shell left in a folder the chat
   * moved away from starts again in the new one. */
  // The account's private task storage is not a shell workspace.
  const shellFolder = (_accountId, chat) => folderOf(chat);
  const openTerminal = async (accountId, sessionId, size, slot, create = false) => {
    const id = terminalKey(accountId, sessionId, slot);
    const closing = closingTerminals.get(id);
    if (closing) await closing;
    const isHome = sessionId === HOME_TERMINAL || isTerminalTab(sessionId);
    const chat = isHome ? null : sessionOf(accountId, sessionId), launch = isHome ? undefined : sshCard.terminalLaunch(accountId, chat);
    const cwd = isHome ? userInfo().homedir : launch?.cwd ?? shellFolder(accountId, chat);
    if (slot && sessionId !== HOME_TERMINAL) {
      if (chat?.archivedAt) throw refuse('PRECONDITION_FAILED', 'Restore this chat to open its terminal.');
      if (create) slots.remember(accountId, sessionId, slot);
      else if (!slots.has(accountId, sessionId, slot)) throw refuse('NOT_FOUND', 'That terminal has closed.');
    }
    owners.set(id, [accountId, sessionId, slot]);
    let term = terminals.get(id);
    if (term && term.phase !== 'exited' && term.cwd === cwd) {
      await term.ready;
      if (term.phase !== 'exited') return (resizeTerminal(term, size), {started: false, terminal: term.id, term});
    }
    if (term && term.phase !== 'exited') closeTerminal(term);
    term = startTerminal(id, cwd, size, launch);
    await term.ready;
    if (!isHome) ownProcess(accountId, sessionId, term.child?.pid);
    return {started: true, terminal: term.id, term};
  };
  const session = z.object({sessionId: z.string()});
  // Files, search and one file read a chat's repository, or a Project's when the phone browses it from the Project's page.
  const fileScope = z.object({sessionId: z.string().optional(), projectId: z.string().min(1).max(96).optional()});
  const filesRootOf = async (accountId, input) => {
    if (input.sessionId) return (await repoOf(accountId, input.sessionId)).root;
    if (!input.projectId) throw refuse('BAD_REQUEST', 'Name a chat or a Project.');
    const project = services.ProjectStore?.get(accountId, input.projectId);
    if (!project) throw refuse('NOT_FOUND', 'Project not found');
    // A Project in Aux's own task folders has no repository, and git isn't run there, as for a chat (ownFolder).
    const own = !project.workspacePath || ownFolder(accountId, {id: input.projectId, cwd: project.workspacePath});
    const root = own ? null : await rootIn(project.workspacePath);
    if (!root) throw refuse('PRECONDITION_FAILED', 'This Project’s folder is not a git repository.');
    return root;
  };
  const reviewRepositoryId = z.string().regex(/^(?:primary|[a-f\d]{64})$/);
  const reviewProjectId = z.string().min(1).max(96).optional();
  const reviewCheckout = {projectId: reviewProjectId, checkoutId: z.string().regex(/^[a-f\d]{64}$/).optional()};
  const reviewHead = z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/).optional();
  const command = {commandId: z.string().max(200).optional()};
  const issueNames = z.array(z.string().min(1).max(100)).max(20).optional();
  const issueEdit = z.object({action: z.enum(['create', 'edit', 'comment', 'close', 'reopen']), number: z.number().int().min(1).optional(),
    title: z.string().min(1).max(256).optional(), body: z.string().max(65_536).optional(), reason: z.enum(['completed', 'not planned']).optional(),
    addLabels: issueNames, removeLabels: issueNames, addAssignees: issueNames, removeAssignees: issueNames});
  const commitScope = z.union([
    z.object({all: z.literal(true)}).strict(),
    z.object({staged: z.literal(true)}).strict(),
    z.object({paths: z.array(z.string().min(1).max(4096)).min(1)}).strict(),
  ]);
  const commitReview = {scope: commitScope, revision: z.string().regex(/^[\da-f]{64}$/)};
  const procedure = schema => accountProcedure.input(schema);
  const terminalSlot = z.uuid().optional();
  const size = {cols: z.number().int().min(10).max(1000), rows: z.number().int().min(2).max(500)};
  // ── SSH Projects: begin ── A chat in an SSH Project: its card's calls answered on the host, its terminal an ssh session.
  const sshHosting = createSshHosting({services, logger, refuse, notify, key, run, hasGh: repo.hasGh, prLinks, watches, startWatch, unwatch,
    locate: (accountId, sessionId) => sshCard.locate(accountId, sessionId)});
  const sshWorktrees = createSshWorktrees({services, ssh: services.ssh ?? null, refuse, notify, key, agentBusy, moveChat: worktrees.moveChat, runs: sshRuns, logger});
  const sshCard = createSshCard({accountProcedure, services, ssh: services.ssh ?? null, refuse, notify, receipt, setupReceipt, agentBusy, hosting: sshHosting, worktreesOnHost: sshWorktrees, runs: sshRuns,
    ownOf: async (accountId, sessionId) => {
      const id = key(accountId, sessionId), devServers = await devServersOf(id);
      return {runs: scriptRuns.runsFor(id), preview: previews.get(id) ?? null, setup: sshWorktrees.setupOf(accountId, sessionId), ...devServers.length ? {devServers} : {}};
    }});
  // ── SSH Projects: end ──

  return sshCard.dispatch({
    status: procedure(session.extend({worktreeCommandId: z.string().optional(), setupOnly: z.literal(true).optional(), mobilePreviews: z.literal(true).optional(), previewOnly: z.literal(true).optional(), serversOnly: z.literal(true).optional()})).query(async ({ctx, input}) => {
      const chat = sessionOf(ctx.accountId, input.sessionId), id = key(ctx.accountId, input.sessionId);
      if (input.setupOnly && input.worktreeCommandId) {
        const root = isSideChat(chat) ? null : await rootOf(ctx.accountId, chat);
        return root ? await worktrees.verifySetup(ctx.accountId, chat, root, input.worktreeCommandId) ?? {} : {};
      }
      const devServers = await devServersOf(id);
      if (input.serversOnly) return devServers.length ? {devServers} : {};
      const own = {runs: scriptRuns.runsFor(id), terminal: [...terminals].some(([terminalId, term]) => term.phase !== 'exited' && (terminalId === id || terminalId.startsWith(`${id}\0`))), preview: previews.get(id) ?? null,
        setup: worktrees.setupOf(id),
        ...devServers.length ? {devServers} : {}};
      const missing = worktrees.missingFolder(ctx.accountId, chat);
      if (missing) {
        const missingRecovery = await worktrees.missingFolderInfo(ctx.accountId, chat).catch(() => null);
        return {repo: false, missing, ...(missingRecovery ? {missingRecovery} : {}), ...own};
      }
      if (input.mobilePreviews || input.previewOnly) {
        const servers = chat.archivedAt ? [] : await mobileServersOf(id), ready = mobileReady.get(id);
        own.pairedPreviews = pairedPreviews(input.sessionId, servers, ready);
        own.mobilePreviews = await availableMobilePreviews(servers, ready);
      }
      if (input.previewOnly) return {repo: false, ...own};
      // A side chat works in its chat's folder and keeps no checkpoints; its chat's card is the one to show.
      const root = isSideChat(chat) ? null : await rootOf(ctx.accountId, chat);
      if (!root) {
        const broken = await worktrees.missingFolderInfo(ctx.accountId, chat).catch(() => null);
        if (broken) return {repo: false, missing: {cwd: broken.cwd, checkout: broken.checkout}, missingRecovery: broken, ...own};
        const subject = subjectOf(ctx.accountId, input.sessionId);
        return {repo: false, ...(subject ? {subject} : {}), ...own};
      }
      const [shared, mark, servers, gh, rewound] = await Promise.all([input.worktreeCommandId ? repo.freshStatus(root) : repo.rootStatus.get(root), turns.checkpointOf(root, input.sessionId).catch(() => null), repo.serversOf(id), repo.hasGh(),
        turns.stagedOf(ctx.accountId, input.sessionId, root).catch(() => undefined)]);
      const project = scriptRuns.scriptsOf(root);
      const login = github.accountOf(ctx.accountId, chat);
      const pr = gh ? repo.prOf(chat.cwd, shared.branch, login, {visible: true}) : null;
      const issues = agent.linksOf(ctx.accountId, input.sessionId).map(({number, title, url}) => ({number, title, url}));
      const subject = subjectOf(ctx.accountId, input.sessionId, {pr, issues});
      const stack = shared.branch && shared.branch !== 'HEAD'
        ? await detectBranchStack({root, branch: shared.branch, git, prOf: (c, b, l) => (gh ? repo.prOf(c, b, l) : null), cwd: chat.cwd, login}).catch(() => null)
        : null;
      const setupIdentity = input.worktreeCommandId && await worktrees.completedSetup(ctx.accountId, chat, root, shared, input.worktreeCommandId);
      return {repo: true, root, cwd: chat.cwd, branch: shared.branch, worktree: shared.worktree, base: shared.base, ...setupIdentity, upstream: shared.upstream, ahead: shared.ahead,
        behind: shared.behind, dirty: shared.dirty, fingerprint: shared.fingerprint, remote: shared.remote, github: shared.github, worktrees: shared.worktrees, aheadOfBase: shared.aheadOfBase,
        checkpoint: mark ? {at: mark.at, messageId: mark.messageId} : null, scripts: project.scripts, setupScript: project.scripts.find(script => script.runOnWorktreeCreate)?.name ?? null,
        servers, gh, pr,
        ...(shared.github && chat.projectId ? {githubAccount: {login}} : {}),
        prWatch: watches.has(id), issues,
        ...(subject ? {subject} : {}),
        ...(stack?.stacked ? {stack} : {}),
        canWrite: canWrite(), watching: watchFolder(root, ctx.accountId, input.sessionId),
        staged: rewound?.root === root ? {messageId: rewound.messageId, steps: turns.depthOf(rewound)} : null, ...own};
    }),
    /** This turn's changes: since the checkpoint taken when it started (or the last commit, without one); `against: 'head'`,
     * what isn't committed, checkpoint or not. */
    changes: procedure(session.extend({against: z.enum(['turn', 'head']).optional()}))
      .query(async ({ctx, input}) => turns.changes(ctx.accountId, input.sessionId, (await repoOf(ctx.accountId, input.sessionId)).root, input.against)),
    /** The turns this chat can diff or rewind to, newest first. */
    checkpoints: procedure(session).query(async ({ctx, input}) => turns.checkpoints((await repoOf(ctx.accountId, input.sessionId)).root, input.sessionId)),
    /** The files and diffs between two turns' checkpoints (see the contract at the top). */
    diff: procedure(session.extend({from: z.string().max(200), to: z.string().max(200).optional(), paths: z.array(z.string().max(4096)).max(50).optional()}))
      .query(async ({ctx, input}) => turns.diff((await repoOf(ctx.accountId, input.sessionId)).root, input.sessionId, input)),
    /** The branch against the branch it came from: its commits, and every file that differs. `paths` asks for those
     * files' patch and both versions' text in the same answer, as diff's does (code-compare-paths-v1). */
    compare: procedure(session.extend({paths: z.array(z.string().max(4096)).max(50).optional()})).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      const base = await baseOf(root, (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim());
      if (!base) return {base: null, files: [], commits: []};
      const peek = repo.rootStatus.peek(root);
      const {mergeBase, to, files, commits} = await compareWithBase(root, base, {scope: input.sessionId, ...(peek?.fingerprint && Array.isArray(peek.dirtyPaths) ? {fingerprint: peek.fingerprint, dirtyPaths: peek.dirtyPaths} : {})});
      const wanted = new Set(input.paths ?? []);
      if (!wanted.size || !mergeBase) return {base, files, commits};
      return {base, commits, files: await Promise.all(files.map(async file => wanted.has(file.path) ? {...file, ...await turns.versions(root, mergeBase, to, file)} : file))};
    }),
    /** Branches to start a new one from, most recently used first, and the usual one. */
    branches: procedure(session).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      const [current, list, base] = await Promise.all([git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
        git(root, ['for-each-ref', '--sort=-committerdate', '--count=40', '--format=%(refname:short)', 'refs/heads']), defaultBase(root)]);
      return {current: current.stdout.trim(), base, branches: list.stdout.split('\n').filter(Boolean)};
    }),
    /** One changed file on the Code card: its patch and both versions' text, for the diff renderer (OC-06). */
    commitDiff: procedure(session.extend({revision: z.string().min(1).max(2048)})).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      const {from, to, commit} = await commitComparison(root, input.revision, refuse);
      return {commit, files: await changedFiles(root, from, to)};
    }),
    searchDiff: procedure(session.extend({query: z.string().min(1).max(200), against: z.enum(['turn', 'head', 'base']).optional(), commit: z.string().max(64).optional()})).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      const comparison = await turns.comparisonOf(ctx.accountId, input.sessionId, root, input, true);
      const files = comparison.files ?? await changedFiles(root, comparison.from, comparison.to);
      return searchComparison(root, comparison, files, input.query, refuse);
    }),
    fileDiff: procedure(session.extend({path: z.string(), previous: z.string().optional(), against: z.enum(['turn', 'head', 'base']).optional(), includeRevisions: z.literal(true).optional(), commit: z.string().max(64).optional()}))
      .query(async ({ctx, input}) => turns.fileDiff(ctx.accountId, input.sessionId, (await repoOf(ctx.accountId, input.sessionId)).root, input)),
    /** The repository's files, for quick open (OC-20): a chat's, or a Project's without a chat (code-project-files-v1). */
    files: procedure(fileScope).query(async ({ctx, input}) => quickOpen.filesOf(await filesRootOf(ctx.accountId, input))),
    /** Daemon-side ranked fuzzy file + optional `@symbol` + `:line` search (returns top ranked hits without shipping 100k paths). */
    searchFiles: procedure(fileScope.extend({query: z.string().max(500).optional(), limit: z.number().int().min(1).max(200).optional()}))
      .query(async ({ctx, input}) => quickOpen.searchFiles(await filesRootOf(ctx.accountId, input), {query: input.query ?? '', limit: input.limit ?? 50})),
    /** One of them as text, for the Code card's file view (OC-20). */
    file: procedure(fileScope.extend({path: z.string().min(1).max(4096)})).query(async ({ctx, input}) => {
      const result = await quickOpen.fileOf(await filesRootOf(ctx.accountId, input), input.path);
      if (result.refused) throw refuse('BAD_REQUEST', input.sessionId ? 'That file isn’t in this chat’s repository.' : 'That file isn’t in this Project’s repository.');
      return result;
    }),
    restore: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return turns.restoreTurn(ctx.accountId, chat, root);
    })),
    /** What Rewind to before a message would put back, or why it can't (OC-03). */
    rewindPlan: procedure(session.extend({messageId: z.string().max(200)})).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return turns.rewindPlan(ctx.accountId, chat, root, input.messageId);
    }),
    /** Puts the files back to before a message's turn, staged until the chat's next message (OC-03). */
    rewind: procedure(session.extend({messageId: z.string().max(200), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return turns.rewind(ctx.accountId, chat, root, input.messageId);
    })),
    /** Takes back a staged rewind: the files it replaced return (OC-03). */
    undoRewind: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return turns.undoRewind(ctx.accountId, chat, root);
    })),
    /* See THIRD_PARTY.md for applicable source credits. */
    branch: procedure(session.extend({name: z.string().max(200).optional(), base: z.string().max(200).optional(), setup: z.boolean().optional(), ...command}))
      .mutation(({ctx, input}) => createBranch(ctx, input)),
    /** Stops New branch at its next stage. */
    cancelSetup: procedure(session).mutation(({ctx, input}) => worktrees.cancelSetup(key(ctx.accountId, input.sessionId))),
    /** The card no longer shows a finished setup. */
    dismissSetup: procedure(session).mutation(({ctx, input}) => worktrees.dismissSetup(key(ctx.accountId, input.sessionId))),
    worktrees: procedure(session).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.worktrees(ctx.accountId, chat, root);
    }),
    /** Removes one, on the user's click: never forced, so git keeps refusing what it would lose. A chat
     * still there goes back to the repository's checkout; the branch stays. */
    removeWorktree: procedure(session.extend({path: z.string().max(4096), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.removeWorktree(ctx.accountId, chat, root, input.path);
    })),
    /** Moves a chat whose folder is gone to another one: the repository's checkout, or one the user picked (OC-19). */
    relocate: procedure(session.extend({cwd: z.string().max(4096), ...command})).mutation(({ctx, input}) =>
      receipt(ctx, input, () => worktrees.relocate(ctx.accountId, sessionOf(ctx.accountId, input.sessionId), input.cwd))),
    /** Recovers a missing or externally deleted worktree/branch (`recreate` | `checkout` | `relocate`). */
    recoverWorktree: procedure(session.extend({
      mode: z.enum(['recreate', 'checkout', 'relocate']),
      branch: z.string().max(200).optional(),
      cwd: z.string().max(4096).optional(),
      ...command,
    })).mutation(({ctx, input}) =>
      receipt(ctx, input, () => worktrees.recoverWorktree(ctx.accountId, sessionOf(ctx.accountId, input.sessionId), input))),
    /** Applies `aux.json` `worktreeCleanup` policy to clean merged/missing/archived-idle worktrees. */
    cleanupWorktrees: procedure(session.extend(command)).mutation(({ctx, input}) =>
      receipt(ctx, input, async () => {
        const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
        return worktrees.cleanupWorktrees(ctx.accountId, chat, root);
      })),
    /** Linked PR or Issue pinned to this thread's header (`null` when unlinked). */
    subject: procedure(session).query(async ({ctx, input}) => {
      const chat = sessionOf(ctx.accountId, input.sessionId);
      const root = isSideChat(chat) ? null : await rootOf(ctx.accountId, chat);
      let pr = null;
      if (root) {
        const [shared, gh] = await Promise.all([repo.rootStatus.get(root), repo.hasGh()]);
        pr = gh ? repo.prOf(chat.cwd, shared.branch, github.accountOf(ctx.accountId, chat), {visible: true}) : null;
      }
      return {subject: subjectOf(ctx.accountId, input.sessionId, {pr})};
    }),
    /** Detects whether this branch is part of a stacked branch chain (`base <- child`). */
    stackStatus: procedure(session).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      const [shared, gh] = await Promise.all([repo.rootStatus.get(root), repo.hasGh()]);
      const login = github.accountOf(ctx.accountId, chat);
      return detectBranchStack({root, branch: shared.branch, git, prOf: (c, b, l) => (gh ? repo.prOf(c, b, l) : null), cwd: chat.cwd, login});
    }),
    /** Restacks stacked branches bottom-up cleanly with conflict reporting and safe abort. */
    stackRebase: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      if (agentBusy(ctx.accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before restacking branches.');
      const [shared, gh] = await Promise.all([repo.rootStatus.get(root), repo.hasGh()]);
      const login = github.accountOf(ctx.accountId, chat);
      const stack = await detectBranchStack({root, branch: shared.branch, git, prOf: (c, b, l) => (gh ? repo.prOf(c, b, l) : null), cwd: chat.cwd, login});
      if (!stack.stacked) throw refuse('PRECONDITION_FAILED', 'This branch is not part of a stack.');
      try {
        return await rebaseStack({root, layers: stack.layers, rootBase: stack.rootBase, git, refuse});
      } finally {
        changed(root);
      }
    })),
    /** Merges stacked branches bottom-up (GitHub PRs or local Git), stripping AI Co-Authored-By trailers by default. */
    stackMerge: procedure(session.extend({
      method: z.enum(['squash', 'merge', 'rebase']).optional(),
      upToBranch: z.string().max(200).optional(),
      ...command,
    })).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      if (agentBusy(ctx.accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before merging stacked branches.');
      const [shared, gh] = await Promise.all([repo.rootStatus.get(root), repo.hasGh()]);
      const login = github.accountOf(ctx.accountId, chat);
      const stack = await detectBranchStack({root, branch: shared.branch, git, prOf: (c, b, l) => (gh ? repo.prOf(c, b, l) : null), cwd: chat.cwd, login});
      if (!stack.stacked) throw refuse('PRECONDITION_FAILED', 'This branch is not part of a stack.');
      const stripAiTrailers = services.settings(ctx.accountId).get('stripAiCoAuthoredBy') !== false;
      const target = shared.github ? await githubBranch(root, shared.branch, shared.base, git).catch(() => null) : null;
      const env = target ? await github.environment(root, login).catch(() => null) : null;
      try {
        return await mergeStack({
          root,
          layers: stack.layers,
          rootBase: stack.rootBase,
          method: input.method ?? 'squash',
          upToBranch: input.upToBranch,
          stripAiTrailers,
          git,
          github: target && env ? github : null,
          env,
          target,
          refuse,
        });
      } finally {
        changed(root);
      }
    })),
    githubAccounts: procedure(session).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return {login: github.accountOf(ctx.accountId, chat), accounts: await github.accounts(root)};
    }),
    setGithubAccount: procedure(session.extend({login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,100}$/).nullable()})).mutation(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      const setting = await github.setAccount(ctx.accountId, chat, root, input.login);
      for (const [id, watch] of watches) {
        if (watch.accountId === ctx.accountId && services.SessionStore.get(ctx.accountId, watch.sessionId)?.projectId === chat.projectId) unwatch(id);
      }
      changed(root);
      notify(ctx.accountId, input.sessionId);
      return setting;
    }),
    commitPreview: procedure(session).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      const {files, revision, stagedFiles} = await commitPreview(root);
      return {files, revision, stagedFiles};
    }),
    /** Staged vs unstaged index status per changed file, plus the flat list of staged paths. */
    stagedFiles: procedure(session).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      return stagedFilesOf(root);
    }),
    /** Stages or unstages an explicit unified diff patch, a hunk by index, a line range, or a whole file. */
    stageHunk: procedure(session.extend({
      path: z.string().min(1).max(4096),
      action: z.enum(['stage', 'unstage']),
      patch: z.string().max(1_000_000).optional(),
      hunkIndex: z.number().int().min(0).max(10_000).optional(),
      lineRange: z.object({start: z.number().int().min(1), end: z.number().int().min(1)}).optional(),
      ...command,
    })).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      if (agentBusy(ctx.accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before staging changes.');
      try {
        return await stageHunk(root, input);
      } finally {
        changed(root);
      }
    })),
    /** PR CI check runs for the current branch or explicit PR number (with GitHub Actions runId/jobId metadata). */
    prChecks: procedure(session.extend({number: z.number().int().min(1).optional()})).query(({ctx, input}) =>
      agent.prChecks(ctx.accountId, input.sessionId, input)),
    /** Failing (or requested) CI job log for one PR check, tailored for UI drawer & "Fix CI". */
    prCheckLog: procedure(session.extend({
      number: z.number().int().min(1).optional(),
      check: z.string().max(300).optional(),
      runId: z.string().regex(/^\d+$/).optional(),
      jobId: z.string().regex(/^\d+$/).optional(),
      maxLines: z.number().int().min(10).max(2000).optional(),
      maxChars: z.number().int().min(500).max(120_000).optional(),
    })).query(({ctx, input}) => agent.prCheckLog(ctx.accountId, input.sessionId, input)),
    /** Active checkout or worktree-vs-base conflict details + ready-to-send prompt for 1-click conflict resolution. */
    conflicts: procedure(session.extend({worktree: z.string().max(4096).optional()})).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      const active = await conflictsOf(root);
      if (active.hasConflicts && !input.worktree) return active;
      const plan = await worktrees.mergePlan(ctx.accountId, chat, root, input.worktree).catch(() => null);
      return conflictsOf(root, {worktreeMergePlan: plan});
    }),
    /** Composer `@diff` / `@staged` context fetcher: file stats and bounded unified diff. */
    contextDiff: procedure(session.extend({
      scope: z.enum(['unstaged', 'staged', 'all', 'branch']).optional(),
      paths: z.array(z.string().min(1).max(4096)).max(100).optional(),
      maxChars: z.number().int().min(1_000).max(250_000).optional(),
    })).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      return contextDiff(root, input);
    }),
    /** Composer `@commits` context fetcher: recent commit list and optional full commit detail for `sha`. */
    contextCommits: procedure(session.extend({
      limit: z.number().int().min(1).max(100).optional(),
      query: z.string().max(200).optional(),
      sha: z.string().min(4).max(64).optional(),
    })).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      return contextCommits(root, input);
    }),
    suggestCommit: procedure(session.extend(commitReview)).mutation(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      const preview = await commitPreview(root);
      if (preview.revision !== input.revision) throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
      return writeCommitMessage(ctx.accountId, chat, root, input.scope, preview);
    }),
    gitAction: procedure(session.extend({action: z.enum(['commit', 'commit_push', 'commit_push_pr', 'push', 'create_pr', 'pull']), message: z.string().max(65_536).optional(),
      scope: commitScope.optional(), revision: commitReview.revision.optional(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId), result = {};
      if (agentBusy(ctx.accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before committing.');
      try {
        if (input.action.startsWith('commit')) {
          if (!input.scope) throw refuse('BAD_REQUEST', 'Choose files to commit, or choose Commit all.');
          const preview = await commitPreview(root);
          if (preview.revision !== input.revision) throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
          const message = input.message?.trim() || (await writeCommitMessage(ctx.accountId, chat, root, input.scope, preview)).message;
          result.commit = await doCommit(root, message, input.scope, input.revision);
        }
        if (input.action === 'pull') result.pulled = await doPull(root);
        if (['commit_push', 'commit_push_pr', 'push', 'create_pr'].includes(input.action)) result.pushed = await doPush(chat, root);
        if (input.action === 'commit_push_pr' || input.action === 'create_pr') result.prDraft = await preparePullRequest(ctx.accountId, chat, root);
        return result;
      } finally {
        changed(root);
      }
    })),
    commit: procedure(session.extend({message: z.string().min(1).max(65_536), ...commitReview, ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      if (agentBusy(ctx.accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before committing.');
      try {
        return {commit: await doCommit(root, input.message, input.scope, input.revision)};
      } finally {
        changed(root);
      }
    })),
    push: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      try {
        return {pushed: await doPush(chat, root)};
      } finally {
        changed(root);
      }
    })),
    pullRequest: procedure(session.extend({title: z.string().max(300).optional(), body: z.string().max(65_536).optional(),
      head: z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/).optional(), reviewedBranch: z.string().max(4096).optional(), reviewedBase: z.string().max(4096).optional(),
      reviewedRepository: z.string().max(300).optional(), reviewedHeadRepository: z.string().max(300).optional(), reviewedLogin: z.string().max(101).nullable().optional(),
      draft: z.boolean().optional(), ...command})).mutation(({ctx, input}) =>
      receipt(ctx, input, async () => {
        const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
        if (input.head && (!input.title?.trim() || !input.reviewedBranch || !input.reviewedBase))
          throw refuse('BAD_REQUEST', 'Review the pull request title and description before opening it.');
        return doPullRequest(ctx.accountId, chat, root, input);
      })),
    pullRequestLinks: procedure(session).query(({ctx, input}) => {
      sessionOf(ctx.accountId, input.sessionId);
      return prLinks.list(ctx.accountId, input.sessionId);
    }),
    linkPullRequest: procedure(session.extend({url: z.string().max(2048), ...command})).mutation(({ctx, input}) => receipt(ctx, input, () =>
      prLinks.add(ctx.accountId, input.sessionId, input.url))),
    unlinkPullRequest: procedure(session.extend({repositoryId: z.string().min(1).max(300), pullRequestId: z.string().min(1).max(300), ...command}))
      .mutation(({ctx, input}) => receipt(ctx, input, () => {
        sessionOf(ctx.accountId, input.sessionId);
        return prLinks.remove(ctx.accountId, input.sessionId, input);
      })),
    relatedPullRequestChats: procedure(z.object({url: z.string().max(2048), projectId: z.string().max(96).optional()})).query(({ctx, input}) =>
      prLinks.related(ctx.accountId, input.url, input.projectId)),
    githubInbox: procedure(z.object({})).query(({ctx}) => inbox.config(ctx.accountId)),
    setGithubInbox: procedure(z.object({view: z.enum(GITHUB_INBOX_VIEWS).optional(),
      projectIds: z.array(z.string().min(1).max(96)).max(GITHUB_INBOX_PROJECT_LIMIT).optional()})).mutation(({ctx, input}) => inbox.save(ctx.accountId, input)),
    githubInboxItems: procedure(z.object({view: z.enum(GITHUB_INBOX_VIEWS), more: z.object({projectId: z.string().min(1).max(96),
      cursor: z.string().min(1).max(2048), scope: z.string().regex(/^[a-f0-9]{64}$/)}).optional()})).query(({ctx, input}) =>
      inbox.items(ctx.accountId, input.view, input.more)),
    projectReviewRepositories: procedure(session.extend({projectId: reviewProjectId})).query(({ctx, input}) =>
      repositoryReview.projectState(ctx.accountId, input.sessionId, input.projectId)),
    addProjectReviewRepository: procedure(session.extend({path: z.string().min(1).max(4096)})).mutation(({ctx, input}) =>
      repositoryReview.add(ctx.accountId, input.sessionId, input.path)),
    removeProjectReviewRepository: procedure(session.extend({repositoryId: reviewRepositoryId})).mutation(({ctx, input}) =>
      repositoryReview.remove(ctx.accountId, input.sessionId, input.repositoryId)),
    selectProjectReviewRepositories: procedure(session.extend({repositoryIds: z.array(reviewRepositoryId).max(MAX_REVIEW_REPOSITORIES + 2), projectId: reviewProjectId})).mutation(({ctx, input}) =>
      repositoryReview.select(ctx.accountId, input.sessionId, input.repositoryIds, input.projectId)),
    openProjectRepositoryWorktree: procedure(session.extend({repositoryId: reviewRepositoryId, ...reviewCheckout, head: reviewHead})).mutation(({ctx, input}) =>
      repositoryReview.openWorktree(ctx.accountId, input.sessionId, input.repositoryId, input)),
    projectReviewChanges: procedure(session.extend({repositoryId: reviewRepositoryId.optional(), ...reviewCheckout})).query(({ctx, input}) =>
      repositoryReview.groups(ctx.accountId, input.sessionId, input.repositoryId, input)),
    projectReviewFile: procedure(session.extend({repositoryId: reviewRepositoryId, path: z.string().min(1).max(4096), ...reviewCheckout, head: reviewHead})).query(({ctx, input}) =>
      repositoryReview.diff(ctx.accountId, input.sessionId, input.repositoryId, input.path, input)),
    githubCheckTrigger: procedure(z.object({routineId: z.string().min(1).max(96)})).query(({ctx, input}) =>
      githubCheckRoutines?.get(ctx.accountId, input.routineId) ?? {available: false, trigger: null}),
    setGithubCheckTrigger: procedure(z.object({routineId: z.string().min(1).max(96), trigger: z.object({
      kind: z.enum(['check', 'pullRequestOpened']).optional(), outcome: z.enum(['success', 'failure']).optional(), eventOnly: z.boolean().optional(),
      check: z.string().max(256).optional(), branch: z.string().max(256).optional()}).nullable()})).mutation(({ctx, input}) =>
      githubCheckRoutines?.save(ctx.accountId, input.routineId, input.trigger)),
    reviewSnapshot: procedure(session.extend({number: z.number().int().min(1), path: z.string().max(4096).optional()})).query(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, input)),
    reviewGuide: procedure(session.extend({number: z.number().int().min(1)})).query(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, {...input, guide: true})),
    generateReviewGuide: procedure(session.extend({number: z.number().int().min(1),
      head: z.string().regex(/^[\da-f]{40}$/i), base: z.string().regex(/^[\da-f]{40}$/i)})).mutation(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, {...input, guide: true, generate: true})),
    reviewStack: procedure(session.extend({number: z.number().int().min(1),
      head: z.string().regex(/^[\da-f]{40}$/i), base: z.string().regex(/^[\da-f]{40}$/i)})).query(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, {...input, stack: true})),
    reviewDraft: procedure(session.extend({number: z.number().int().min(1), action: z.enum(['save', 'publish', 'discard']),
      draftId: z.string().uuid().optional(), head: z.string().regex(/^[\da-f]{40}$/i).optional(), base: z.string().regex(/^[\da-f]{40}$/i).optional(),
      body: z.string().max(65_536).optional(), verdict: z.enum(['comment', 'approve', 'requestChanges']).optional(),
      notes: z.array(z.object({path: z.string().min(1).max(4096), side: z.enum(['LEFT', 'RIGHT']), line: z.number().int().min(1),
        startLine: z.number().int().min(1).optional(), body: z.string().min(1).max(65_536)})).optional()})).mutation(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, input)),
    reviewActivity: procedure(session.extend({number: z.number().int().min(1)})).query(({ctx, input}) =>
      agent.reviewInApp(ctx.accountId, input.sessionId, {...input, activity: true})),
    reviewOperation: procedure(session.extend({number: z.number().int().min(1), action: z.enum(['markViewed', 'markUnviewed', 'replyThread', 'resolveThread', 'reopenThread']),
      head: z.string().regex(/^[\da-f]{40}$/i), base: z.string().regex(/^[\da-f]{40}$/i), path: z.string().max(4096).optional(),
      threadId: z.string().max(300).optional(), body: z.string().max(65_536).optional(), ...command})).mutation(({ctx, input}) =>
      receipt(ctx, input, () => agent.reviewInApp(ctx.accountId, input.sessionId, input))),
    watchPullRequest: procedure(session.extend({watch: z.boolean()})).mutation(async ({ctx, input}) => {
      const id = key(ctx.accountId, input.sessionId);
      if (!input.watch) return (unwatch(id), {watching: false});
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId), branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      const pr = repo.prOf(chat.cwd, branch, github.accountOf(ctx.accountId, chat), {visible: true});
      if (!pr || (pr.state !== 'open' && pr.state !== 'draft')) throw refuse('PRECONDITION_FAILED', 'This branch has no open pull request to watch.');
      const target = await githubBranch(root, branch, await baseOf(root, branch), git);
      const watching = await startWatch(id, {accountId: ctx.accountId, sessionId: input.sessionId, root, number: pr.number, url: pr.url, login: github.accountOf(ctx.accountId, chat), target});
      return {watching};
    }),
    /** The Code card's issue picker: the repository's open issues, or those matching `query`, each marked linked or not. */
    issues: procedure(session.extend({query: z.string().max(200).optional(), state: z.enum(['open', 'closed', 'all']).optional()})).query(({ctx, input}) =>
      agent.issues(ctx.accountId, input.sessionId, input.query, input.state)),
    /** The composer's `#` list: the pull requests of the chat's repository, or of a new chat's Project, the chat's own first. */
    pullRequests: procedure(z.object({sessionId: z.string().optional(), projectId: z.string().min(1).max(96).optional(), query: z.string().max(200).optional()})).query(async ({ctx, input}) => {
      if (!input.sessionId && !input.projectId) throw refuse('BAD_REQUEST', 'Give the chat’s `sessionId` or a Project’s `projectId`.');
      const chat = input.sessionId ? sessionOf(ctx.accountId, input.sessionId) : {projectId: input.projectId, cwd: services.ProjectStore?.get(ctx.accountId, input.projectId)?.workspacePath};
      const root = input.sessionId ? await rootOf(ctx.accountId, chat) : chat.cwd && await rootIn(chat.cwd);
      if (!root) return {pullRequests: [], reason: 'no-repository'};
      const branch = chat.id ? repo.prOf(chat.cwd, (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), github.accountOf(ctx.accountId, chat)) : null;
      const linked = [...chat.id ? prLinks.read(ctx.accountId, chat.id) : [], ...branch?.number ? [{number: branch.number}] : []];
      return agent.pullRequests(ctx.accountId, chat, root, input.query, linked);
    }),
    issueDetails: procedure(session.extend({number: z.number().int().min(1)})).query(({ctx, input}) =>
      agent.issueWrites.detail(ctx.accountId, input.sessionId, input.number)),
    issuePreview: procedure(session.extend({draft: issueEdit})).mutation(({ctx, input}) =>
      agent.issueWrites.preview(ctx.accountId, input.sessionId, input.draft)),
    issuePublish: procedure(session.extend({draft: issueEdit, revision: z.string().regex(/^[a-f0-9]{64}$/), ...command})).mutation(({ctx, input}) =>
      receipt(ctx, input, () => agent.issueWrites.publish(ctx.accountId, input.sessionId, input.draft, input.revision))),
    /** Links an issue of the chat's repository to the chat, or unlinks it: the card's rows, and what its pull requests name. */
    linkIssue: procedure(session.extend({number: z.number().int().min(1), link: z.boolean(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () =>
      ({issues: await agent.setLink(ctx.accountId, input.sessionId, input.number, input.link, 'user')}))),
    openTargets: procedure(session).query(async () => ({targets: (await openTargets()).map(({id, label, kind}) => ({id, label, kind}))})),
    /** Opens the chat's folder, or a file in it at a line, in an editor, Finder or a terminal. */
    openIn: procedure(session.extend({target: z.string().max(100), path: z.string().max(4096).optional(), line: z.number().int().min(1).optional(),
      column: z.number().int().min(1).optional()})).mutation(async ({ctx, input}) => openIn(folderOf(sessionOf(ctx.accountId, input.sessionId)), input)),
    runScript: procedure(session.extend({name: z.string().min(1).max(200), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const chat = sessionOf(ctx.accountId, input.sessionId), root = await rootOf(ctx.accountId, chat) ?? chat.cwd;
      return scriptRuns.runScript(ctx.accountId, input.sessionId, root, input.name);
    })),
    stopScript: procedure(session.extend({id: z.string()})).mutation(({ctx, input}) => scriptRuns.stopScript(key(ctx.accountId, input.sessionId), input.id)),
    clearScript: procedure(session.extend({id: z.string()})).mutation(({ctx, input}) => scriptRuns.clearScript(key(ctx.accountId, input.sessionId), input.id)),
    /** A run's output after `from` (its `outputLength` as last read), for the run the Code card shows. */
    runOutput: procedure(session.extend({id: z.string(), from: z.number().int().min(0)})).query(({ctx, input}) => scriptRuns.runOutput(key(ctx.accountId, input.sessionId), input.id, input.from)),
    /** Its default shell and each additional shell, including saved shells after the daemon restarts. */
    terminalSlots: procedure(session).query(async ({ctx, input}) => {
      const {accountId} = ctx, {sessionId} = input;
      const chat = isTerminalTab(sessionId) ? null : sessionOf(accountId, sessionId);
      const entries = [{slot: undefined, number: 1}, ...slots.list(accountId, sessionId)];
      return {terminals: await Promise.all(entries.map(async ({slot, number}) => {
        const term = terminals.get(terminalKey(accountId, sessionId, slot));
        if (term) await terminal.refreshFolder(term);
        return {slot: slot ?? null, number, cwd: term?.currentCwd ?? (chat ? shellFolder(accountId, chat) : userInfo().homedir), running: !!term && term.phase !== 'exited', command: term ? terminal.chips(term).command : null};
      }))};
    }),
    /** Starts the chat's terminal, or joins the one starting or running: the user's login shell in the chat's
     * folder. A shell left in a folder the chat moved away from starts again in the new one. `restored`: the
     * chat's saved screen was drawn ahead of the new shell. */
    terminalOpen: procedure(session.extend({...size, slot: terminalSlot, create: z.literal(true).optional()})).mutation(async ({ctx, input}) => {
      const {started, terminal: id, term} = await openTerminal(ctx.accountId, input.sessionId, {cols: input.cols, rows: input.rows}, input.slot?.toLowerCase(), input.create);
      return {started, terminal: id, ...(started && term.restored ? {restored: true} : {})};
    }),
    /** The terminal's output after `since` (an offset from an earlier read of `terminal`). With `wait`, holds
     * the request until there is some, or the job in front changes, up to that long. `reset`: this is
     * everything kept, because the reader fell behind or the chat's shell started again (its `terminal`
     * changed). `replay`: the reader attached to a shell that was already running, so what it reads first is
     * old output. `command` and `last` are the terminal's chips. */
    terminalRead: procedure(session.extend({since: z.number().int().min(0), wait: z.number().int().min(0).max(15_000).optional(),
      terminal: z.number().int().optional(), writerId: z.string().min(1).optional(), replay: z.boolean().optional(), slot: terminalSlot})).query(async ({ctx, input}) => {
      const id = terminalKey(ctx.accountId, input.sessionId, input.slot?.toLowerCase());
      let term = terminals.get(id);
      const closed = {open: false, terminal: null, running: false, exitCode: null, data: '', offset: 0, reset: input.since > 0};
      if (!term) return closed;
      if (input.wait && term.phase !== 'exited' && (input.terminal === undefined || input.terminal === term.id) && input.since === term.buffer.end) await waitFor(term, input.wait);
      term = terminals.get(id);
      if (!term) return closed;
      await terminal.refreshFolder(term);
      const moved = input.terminal !== undefined && input.terminal !== term.id;
      const read = term.buffer.since(moved ? term.buffer.base : input.since, !moved && !!input.replay);
      return {open: true, terminal: term.id, ...inputAck(term, input.writerId), running: term.phase !== 'exited', exitCode: term.exitCode, ...read, reset: read.reset || moved, ...terminal.chips(term)};
    }),
    terminalWrite: procedure(session.extend({data: z.string().max(65_536), slot: terminalSlot, writerId: z.string().min(1).optional(),
      seq: z.number().int().positive().optional(), terminal: z.number().int().optional()}))
      .mutation(({ctx, input}) => sendInput(ctx.accountId, input.sessionId, input.slot, input.data, input)),
    terminalResize: procedure(session.extend({...size, slot: terminalSlot})).mutation(async ({ctx, input}) => {
      const term = terminals.get(terminalKey(ctx.accountId, input.sessionId, input.slot?.toLowerCase()));
      if (!term || term.phase === 'exited') return {resized: false};
      return {resized: await resizeTerminal(term, {cols: input.cols, rows: input.rows})};
    }),
    /** Ends the chat's shell, on the user's click: its saved screen goes with it. */
    terminalClose: procedure(session.extend({slot: terminalSlot})).mutation(({ctx, input}) => forgetTerminal(ctx.accountId, input.sessionId, input.slot?.toLowerCase())),
    /** Shell mode (OC-18): a composer message that starts with ! runs in the chat's terminal, started if it
     * isn't, once the shell is at its prompt. Refused while another command runs in front. */
    terminalRun: procedure(session.extend({command: z.string().min(1).max(10_000), ...size, slot: terminalSlot})).mutation(async ({ctx, input}) => {
      if (/[\r\n]/.test(input.command.trim())) throw refuse('BAD_REQUEST', 'Shell mode runs one line.');
      const slot = input.slot?.toLowerCase();
      await openTerminal(ctx.accountId, input.sessionId, {cols: input.cols, rows: input.rows}, slot, !!slot);
      try {
        return await terminal.shellRun(terminalKey(ctx.accountId, input.sessionId, slot), input.command.trim());
      } catch (error) {
        throw refuse(error.busy ? 'CONFLICT' : 'PRECONDITION_FAILED', error.message);
      }
    }),
    /** A shell-mode command: its output so far, and its exit status once it's done (null when the shell didn't say). */
    terminalRunResult: procedure(session.extend({id: z.string().max(100), wait: z.number().int().min(0).max(15_000).optional(), slot: terminalSlot})).query(({ctx, input}) =>
      terminal.shellRunOf(terminalKey(ctx.accountId, input.sessionId, input.slot?.toLowerCase()), input.id, input.wait ?? 0)),
    simulatorDevices: procedure(session).query(({ctx, input}) => {
      simulatorChat(ctx, input);
      return Promise.all([simulator.list(), findInput(), simulator.canRotate()]).then(([inventory, tool, rotationAvailable]) => ({
        ...inventory, ...simulatorSelections.get(key(ctx.accountId, input.sessionId)), inputAvailable: !!tool, rotationAvailable,
      }));
    }),
    simulatorBezel: procedure(session.extend({deviceId: simulatorDeviceIdSchema})).query(({ctx, input}) => {
      simulatorChat(ctx, input);
      return simulator.bezel(input.deviceId);
    }),
    simulatorAct: procedure(session.extend(simulatorInput.shape)).mutation(({ctx, input}) => {
      simulatorChat(ctx, input);
      return simulatorAct(ctx.accountId, input.sessionId, input, false);
    }),
    simulatorStream: procedure(session.extend({deviceId: simulatorDeviceIdSchema, viewerId: z.uuid(), after: z.number().int().nonnegative().optional(), close: z.boolean().optional(), highRes: z.boolean().optional()})).mutation(({ctx, input}) => {
      simulatorChat(ctx, input);
      return simulatorStreams.read(key(ctx.accountId, input.sessionId), input);
    }),
    simulatorCapture: procedure(session.extend({deviceId: simulatorDeviceIdSchema})).mutation(({ctx, input}) => {
      simulatorChat(ctx, input);
      return simulatorAct(ctx.accountId, input.sessionId, {action: 'observe', deviceId: input.deviceId}, false);
    }),
    /** The chat page claims the agent's preview request: only the first page to ask opens it (SM-16). */
    previewClaim: procedure(session.extend({id: z.string()})).mutation(({ctx, input}) => {
      const id = key(ctx.accountId, input.sessionId), request = previews.get(id);
      if (request?.id !== input.id) return {claimed: false};
      previews.delete(id);
      return {claimed: true, url: request.url};
    }),
    // ── Merge a worktree and other code hosts: begin ──
    /** What merging a worktree (the chat's own when none is named) into its base would do, and what stands in its way. */
    mergeWorktreePlan: procedure(session.extend({worktree: z.string().max(4096).optional()})).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.mergePlan(ctx.accountId, chat, root, input.worktree);
    }),
    /** A squash commit's message, written as the commit dialog's is: by the chat's model, from the squashed change. */
    mergeWorktreeMessage: procedure(session.extend({worktree: z.string().max(4096).optional()})).mutation(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.mergeMessage(ctx.accountId, chat, root, input.worktree, canWrite() ? preview => writeCommitMessage(ctx.accountId, chat, root, null, preview) : null);
    }),
    /** Merges a worktree's branch into its base by a merge commit, one squashed commit or a rebase, then removes the
     * worktree when asked (its chat goes back to the repository's checkout). A conflict changes nothing. */
    mergeWorktree: procedure(session.extend({worktree: z.string().max(4096).optional(), strategy: z.enum(['merge', 'squash', 'rebase']),
      message: z.string().max(65_536).optional(), remove: z.boolean().optional(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.mergeWorktree(ctx.accountId, chat, root, input);
    })),
    /** Puts the base back where a merge found it, while nothing else has moved it. */
    undoMergeWorktree: procedure(session.extend({undo: z.string().max(64), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {root} = await repoOf(ctx.accountId, input.sessionId);
      return worktrees.undoMerge(ctx.accountId, root, input.undo);
    })),
    /** The code host the repository is on, and, on GitLab or Bitbucket, the branch's merge or pull request in the card's
     * model (GitHub's comes with `status`). `ready`: glab is installed, or git has a Bitbucket login. */
    codeHost: procedure(session).query(async ({ctx, input}) => {
      const {root} = await repoOf(ctx.accountId, input.sessionId), host = await hosts.of(root);
      const named = host && {kind: host.kind, host: host.host, path: host.path, url: host.url};
      if (!host || host.kind === 'github') return {host: named, ready: true, pr: null, watching: false};
      const [ready, branch] = await Promise.all([hosts.ready(root, host), ok(root, ['rev-parse', '--abbrev-ref', 'HEAD']).then(name => name.trim())]);
      let failure = null;
      const pr = ready && branch !== 'HEAD' ? await hosts.pullRequest(root, host, branch).catch(error => (failure = error.message, null)) : null;
      return {host: named, ready, pr, failure, watching: !!watches.get(key(ctx.accountId, input.sessionId))?.host};
    }),
    /** The GitLab or Bitbucket repository's issues, each marked linked to this chat or not; `available: false` where the
     * repository keeps none. */
    hostIssues: procedure(session.extend({query: z.string().max(200).optional(), state: z.enum(['open', 'closed', 'all']).optional()})).query(async ({ctx, input}) => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId), host = await hosts.of(root);
      if (!host || host.kind === 'github') throw refuse('PRECONDITION_FAILED', 'This repository isn’t on GitLab or Bitbucket.');
      const issues = await hosts.issues(root, host, {query: input.query, state: input.state}).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); });
      const links = (chat.toolState?.code?.issues ?? []).filter(issue => issue.repo.toLowerCase() === host.path.toLowerCase());
      return {available: !!issues, issues: (issues ?? []).map(issue => ({...issue, linked: links.some(link => link.number === issue.number)}))};
    }),
    /** Links one of the host's issues to the chat, or unlinks it: the card's rows, and what its merge or pull requests name. */
    hostLinkIssue: procedure(session.extend({number: z.number().int().min(1), link: z.boolean(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const {session: chat, root} = await repoOf(ctx.accountId, input.sessionId), host = await hosts.of(root);
      if (!host || host.kind === 'github') throw refuse('PRECONDITION_FAILED', 'This repository isn’t on GitLab or Bitbucket.');
      const same = issue => issue.number === input.number && issue.repo.toLowerCase() === host.path.toLowerCase(), current = chat.toolState?.code?.issues ?? [];
      const found = input.link && !current.some(same) ? await hosts.issue(root, host, input.number).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); }) : null;
      const issues = !input.link ? current.filter(issue => !same(issue))
        : found ? [...current, {repo: host.path, number: found.number, title: found.title, url: found.url, source: 'user', linkedAt: new Date().toISOString()}] : current;
      services.SessionStore.update(ctx.accountId, input.sessionId, {toolState: {...chat.toolState, code: {...chat.toolState?.code, issues}}});
      notify(ctx.accountId, input.sessionId);
      return {issues};
    })),
    /** Watches the branch's open GitLab merge request or Bitbucket pull request, as `watchPullRequest` does on GitHub. */
    hostWatchPullRequest: procedure(session.extend({watch: z.boolean()})).mutation(async ({ctx, input}) => {
      const id = key(ctx.accountId, input.sessionId);
      if (!input.watch) return (unwatch(id), {watching: false});
      const {root} = await repoOf(ctx.accountId, input.sessionId), host = await hosts.of(root);
      if (!host || host.kind === 'github') throw refuse('PRECONDITION_FAILED', 'This repository isn’t on GitLab or Bitbucket.');
      const branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      hosts.forget(host, branch);
      const pr = await hosts.pullRequest(root, host, branch).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); });
      if (!pr || (pr.state !== 'open' && pr.state !== 'draft')) throw refuse('PRECONDITION_FAILED', 'This branch has no open pull request to watch.');
      const watching = await startWatch(id, {accountId: ctx.accountId, sessionId: input.sessionId, root, number: pr.number, url: pr.url,
        host: {kind: host.kind, host: host.host, path: host.path, url: host.url}});
      return {watching};
    }),
    // ── Merge a worktree and other code hosts: end ──
    // ── The Files editor and a turn's problems: begin ──
    ...(() => {
      const editor = services.editor, filePath = z.string().min(1).max(4096), place = {line: z.number().int().min(1), character: z.number().int().min(0)};
      /** The chat's repository and the file's real path in it; a path outside it is refused, as reading one is. */
      const fileOf = async (ctx, input) => {
        const {root} = await repoOf(ctx.accountId, input.sessionId), file = await repoFilePath(root, input.path);
        if (!file) throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s repository.');
        return {root, file};
      };
      const buffer = schema => procedure(session.extend({path: filePath, text: z.string(), ...schema})).mutation;
      return {
        /** What the editor can offer for a file: the Project's formatter, whether saving formats, and its language server. */
        editorTools: procedure(session.extend({path: filePath})).query(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor?.tools(root, file) ?? {formatter: null, formatOnSave: false, languageServer: null};
        }),
        /** Saves the editor's text, formatted first when the Project's editor settings ask for it. With `baseSha` (the
         * version the editor read) a file that changed on disk since comes back as the conflict, not overwritten. */
        saveFile: procedure(session.extend({path: filePath, text: z.string(), baseSha: z.string().regex(/^[\da-f]{64}$/).nullable().optional()})).mutation(async ({ctx, input}) => {
          const {root} = await repoOf(ctx.accountId, input.sessionId);
          const saved = await writeRepoFile(root, input.path, input.text, {...input.baseSha !== undefined ? {baseSha: input.baseSha} : {},
            ...editor ? {prepare: (file, text) => editor.formatOnSave(root, file, text)} : {}});
          if (saved.refused) throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s repository.');
          if (saved.notUtf8) throw refuse('BAD_REQUEST', NOT_UTF8);
          if (!saved.conflict) (repo.changed(root, {metadata: false}), notify(ctx.accountId, input.sessionId));
          return saved;
        }),
        /** The editor's text through the Project's formatter (unchanged when none applies); nothing is written. */
        formatFile: buffer({})(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor ? editor.format(root, file, input.text) : {text: input.text, formatter: null, changed: false};
        }),
        /** The open buffer's diagnostics from the language server the agent uses; `server` null when none is installed. */
        lspDiagnostics: buffer({})(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor ? editor.diagnostics(root, file, input.text) : {server: null, fresh: true, diagnostics: []};
        }),
        lspHover: buffer(place)(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor ? editor.hover(root, file, input.text, input.line, input.character) : {contents: null};
        }),
        lspDefinition: buffer(place)(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor ? editor.definition(root, file, input.text, input.line, input.character) : {server: null, locations: []};
        }),
        lspReferences: buffer(place)(async ({ctx, input}) => {
          const {root, file} = await fileOf(ctx, input);
          return editor ? editor.references(root, file, input.text, input.line, input.character) : {server: null, locations: []};
        }),
        /** The errors and warnings this turn's changes brought in, per changed file, against the turn's checkpoint. */
        turnProblems: procedure(session).query(async ({ctx, input}) => {
          const {root} = await repoOf(ctx.accountId, input.sessionId);
          if (!editor) return {files: []};
          const {from, to, files} = await turns.comparisonOf(ctx.accountId, input.sessionId, root, {}, true);
          return editor.turnProblems(root, {from, to, files}, specs => batchReadBlobs(root, specs));
        }),
      };
    })(),
    // ── The Files editor and a turn's problems: end ──
    ...createSshProcedures({accountProcedure, services, ssh: services.ssh ?? null, refuse, notify}),
  });
}
