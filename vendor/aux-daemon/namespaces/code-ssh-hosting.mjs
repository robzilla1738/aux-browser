/** Pull requests, reviews, issues and code hosts for a chat in an SSH Project. Git runs on the
 * host through the Project's workspace (apps/daemon/src/ssh/remote-workspace.ts): the branch, its base, the remote it
 * pushes to, commits and the text a pull request is written from. GitHub (gh), GitLab (glab) and Bitbucket (its REST API
 * and this Mac's git credentials) are asked here on this Mac, as the person, for the repository the host's remote names.
 * Each host gets the code paths a chat on this Mac takes (code-agent.mjs, code-git-actions.mjs, code-hosts-client.mjs),
 * handed the host's git; `routeAgent` sends a host chat's agent tools, review dialog and issue writes to its host's. */
import {createAgentCode} from './code-agent.mjs';
import {createGitActions} from './code-git-actions.mjs';
import {EMPTY_TREE, baseOf, baseRef, compareUrl, githubRepo} from './code-git.mjs';
import {createGitHub, findGitHubPullRequests, githubBase, githubBranch} from './code-github.mjs';
import {createCodeHosts} from './code-hosts-client.mjs';
import {toPr} from './code-status.mjs';

/** Where gh, glab and git's credential helper run here: never in a folder that is a repository of this Mac's. */
const NOWHERE = '/';
const TARGET_MS = 30_000, OPEN_MS = 60_000, PENDING_MS = 45_000, SETTLED_MS = 30 * 60_000, FAILED_MS = 600_000, MADE_MS = 120_000;

/** code-agent.mjs's agent for every chat: a chat in an SSH Project gets its host's (`hostingOf()`'s), any other the one
 * on this Mac. `hostingOf` is read on each call, as the hosting is made after the agent. */
export function routeAgent(local, hostingOf) {
  const pick = async (accountId, sessionId) => await hostingOf().agentOf(accountId, sessionId) ?? local;
  const through = (name, of = agent => agent) => async (accountId, sessionId, ...rest) => of(await pick(accountId, sessionId))[name](accountId, sessionId, ...rest);
  return {
    pullRequest: through('pullRequest'), issue: through('issue'), setLink: through('setLink'), reviewInApp: through('reviewInApp'), issues: through('issues'),
    prChecks: through('prChecks'), prCheckLog: through('prCheckLog'),
    linksOf: local.linksOf,
    references: async (accountId, chat, ...rest) => (await pick(accountId, chat.id)).references(accountId, chat, ...rest),
    issueWrites: {...local.issueWrites, ...Object.fromEntries(['detail', 'preview', 'publish'].map(name => [name, through(name, agent => agent.issueWrites)]))},
    forget: id => (local.forget(id), hostingOf().forget(id)),
  };
}

/** `run` is code-git's (this Mac's processes) and `hasGh` code-status's; `watches`, `startWatch` and `unwatch` the pull
 * request watch's; `prLinks` the chat's pull request links (code-pr-links.mjs). `locate(accountId, sessionId)` is the
 * card's (code-ssh-card.mjs): a host chat's repository there and the card's git on it, or undefined for a chat on this Mac. */
export function createSshHosting({services, logger, refuse, notify, key, run, hasGh, prLinks, watches, startWatch, unwatch, locate, fetch = globalThis.fetch}) {
  const here = (command, args, options = {}) => run(command, args, {...options, cwd: NOWHERE});
  // gh as code-github runs it, in no repository of this Mac's: the repository is always named (`--repo`, `--hostname`).
  const github = createGitHub({services, run: here, refuse});
  const loginOf = (accountId, chat) => github.accountOf(accountId, chat);
  const watchHere = (id, watch) => startWatch(id, {...watch, root: NOWHERE});

  // What the card last read of a branch's pull request on GitHub, and the one Aux just opened (shown until GitHub lists it).
  const prs = new Map(), made = new Map(), targets = new Map();
  const forget = prefix => {
    for (const id of prs.keys()) if (id.startsWith(prefix)) prs.get(id).at = -Infinity;
  };

  /** The host's git, in the code modules' shape (`{code, stdout, stderr}`), and what is built on it, per workspace: git's
   * own environment (`GIT_*`) goes with it, nothing else of this Mac's. */
  const tools = new WeakMap(), agents = new Set();
  const toolsOf = workspace => {
    if (tools.has(workspace)) return tools.get(workspace);
    const onHost = async (cwd, file, args, {env, input, timeout} = {}) => {
      const pairs = Object.entries(env ?? {}).filter(([name]) => name.startsWith('GIT_')).map(([name, value]) => `${name}=${value}`);
      const result = await workspace.capture(pairs.length ? 'env' : file, pairs.length ? [...pairs, file, ...args] : args,
        {cwd, ...input !== undefined ? {input} : {}, timeoutMs: timeout ?? 60_000});
      return {code: result.exitCode, stdout: result.stdout, stderr: result.stderr};
    };
    const git = (cwd, args, options) => onHost(cwd, 'git', ['-c', 'core.quotePath=false', ...args], options);
    const ok = async (cwd, args, options) => {
      const result = await git(cwd, args, options);
      if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `git ${args[0]} failed on ${workspace.label}.`);
      return result.stdout;
    };
    // git runs on the host; gh, glab and the rest here.
    const runOn = (command, args, options = {}) => command === 'git' ? onHost(options.cwd, 'git', args, options) : here(command, args, options);
    // gh in no folder names the repository: the branch's (a target) when it has one, else the host's origin on GitHub.
    const githubOn = {...github, command: async (root, env, target, args, timeout) =>
      github.command(NOWHERE, env, target ?? (root && root !== NOWHERE ? await githubBase(root, git).then(base => base && {base}) : null), args, timeout)};
    const using = {baseOf: (root, branch, settings) => baseOf(root, branch, settings, git), baseRef: (root, name) => baseRef(root, name, git)};
    // The card's commit and push for a repository of this host's, as the chat that last asked for it reached it.
    const reached = new Map(), at = root => reached.get(root) ?? (() => { throw refuse('CONFLICT', 'This chat’s repository on the host changed. Try again.'); })();
    const hosts = createCodeHosts({run: here, git, fetch});
    const entry = {git, ok, hosts};
    entry.actions = createGitActions({services, logger, refuse, git, ok, run: runOn, EMPTY_TREE, compareUrl, hasGh, github: githubOn, hosts, ...using,
      setPr: (cwd, branch, value, login) => {
        const id = `${workspace.hostId}\0${cwd}\0${branch}\0`;
        if (value) made.set(`${id}${login ?? ''}`, {value, until: Date.now() + MADE_MS});
        forget(id);
      },
      references: (...args) => entry.agent.references(...args),
      rememberPullRequest: async (accountId, chat, _root, url, login, env) => {
        if (!services.prLinks) return;
        prLinks.remember(accountId, chat.id, await prLinks.resolve(undefined, login, url, env));
        notify(accountId, chat.id);
      }});
    entry.agent = createAgentCode({services, run: runOn, git, refuse, key, notify, watches, startWatch: watchHere, unwatch, github: githubOn, ...using,
      repo: {setPr: () => forget(`${workspace.hostId}\0`), changed: root => reached.get(root)?.changed()},
      repoOf: async (accountId, sessionId) => {
        const found = await locate(accountId, sessionId);
        if (found?.workspace !== workspace) throw refuse('CONFLICT', 'This chat’s Project moved to another host. Try again.');
        reached.set(found.root, found);
        return {session: found.chat, root: found.root};
      },
      commitPreview: root => at(root).preview(), commitSelection: entry.actions.commitSelection,
      doCommit: (root, message, scope, revision) => at(root).commit(message, scope, revision), doPush: (_chat, root) => at(root).push(),
      doPullRequest: entry.actions.doPullRequest});
    agents.add(entry.agent);
    tools.set(workspace, entry);
    return entry;
  };

  /** The branch's base, its GitHub repositories (githubBranch's target) and whether origin is on GitHub, read again every
   * half minute: the card's status is polled, and each git run is a round trip to the host. */
  const factsOf = async (workspace, root, branch) => {
    const id = `${workspace.hostId}\0${root}\0${branch}`, hit = targets.get(id);
    if (hit && Date.now() - hit.at < TARGET_MS) return hit;
    const {git} = toolsOf(workspace), base = await baseOf(root, branch, undefined, git);
    const [target, origin] = await Promise.all([githubBranch(root, branch, base, git), git(root, ['remote', 'get-url', 'origin'])]);
    const facts = {at: Date.now(), base, target, github: !!target || !!githubRepo(origin.stdout.trim())};
    targets.set(id, facts);
    return facts;
  };
  const targetOf = async (workspace, root, branch) => (await factsOf(workspace, root, branch)).target;
  /** The branch's pull request on GitHub as last read, reading it again when due; the chat hears when it changes. */
  const prOf = (accountId, sessionId, workspace, root, branch, target, login) => {
    const id = `${workspace.hostId}\0${root}\0${branch}\0`, fresh = made.get(`${id}${login ?? ''}`);
    const just = fresh && Date.now() < fresh.until ? fresh.value : null;
    if (!target) return just;
    const read = prs.get(`${id}${login ?? ''}`) ?? {value: null, at: -Infinity, failed: false, pending: false};
    prs.set(`${id}${login ?? ''}`, read);
    const age = read.failed ? FAILED_MS : read.value?.state === 'open' || read.value?.state === 'draft' ? (read.value.checks === 'pending' ? PENDING_MS : OPEN_MS) : read.value ? SETTLED_MS : OPEN_MS;
    if (!read.pending && Date.now() - read.at > age) {
      read.pending = true;
      void (async () => {
        if (!await hasGh()) return {};
        const [found] = await findGitHubPullRequests(NOWHERE, target.base, [target], here, await github.environment(NOWHERE, login));
        return found instanceof Error ? {} : {value: found ? toPr(found) : null};
      })().catch(() => ({})).then(answer => {
        const changed = 'value' in answer && JSON.stringify(answer.value) !== JSON.stringify(read.value);
        Object.assign(read, {pending: false, at: Date.now(), failed: !('value' in answer)}, answer);
        if (changed) notify(accountId, sessionId);
      });
    }
    return read.value && (!just || read.value.number === just.number) ? read.value : just ?? read.value;
  };

  const hostOf = async (workspace, root) => {
    const host = await toolsOf(workspace).hosts.of(root);
    if (!host || host.kind === 'github') throw refuse('PRECONDITION_FAILED', 'This repository isn’t on GitLab or Bitbucket.');
    return host;
  };
  const linksOf = chat => chat.toolState?.code?.issues ?? [];
  const saveLinks = (accountId, chat, issues) => {
    const current = services.SessionStore.get(accountId, chat.id) ?? chat;
    services.SessionStore.update(accountId, chat.id, {toolState: {...current.toolState, code: {...current.toolState?.code, issues}}});
    notify(accountId, chat.id);
    return issues;
  };
  return {
    /** What the card's status adds on a host: GitHub, gh, the branch's pull request and its watch, the base and how far ahead. */
    async status(accountId, chat, workspace, root, branch) {
      const {git} = toolsOf(workspace), login = loginOf(accountId, chat);
      const [{base, target, github: isGitHub}, gh] = await Promise.all([factsOf(workspace, root, branch), hasGh()]);
      const ref = base && await baseRef(root, base, git), counted = ref && await git(root, ['rev-list', '--count', `${ref}..HEAD`]);
      return {github: isGitHub, gh, base: base ?? null, aheadOfBase: counted?.code === 0 ? Number(counted.stdout.trim()) || 0 : 0,
        pr: gh ? prOf(accountId, chat.id, workspace, root, branch, target, login) : null, prWatch: watches.has(key(accountId, chat.id)),
        issues: linksOf(chat).map(({number, title, url}) => ({number, title, url})), ...isGitHub && chat.projectId ? {githubAccount: {login}} : {}};
    },
    /** Pushes the branch from the host where a chat on this Mac would: its GitHub head repository's remote, else origin. */
    async pushArgs(workspace, root) {
      const branch = (await toolsOf(workspace).ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), target = await targetOf(workspace, root, branch);
      forget(`${workspace.hostId}\0${root}\0${branch}\0`);
      return ['push', '-u', target?.headName ?? 'origin', target ? `HEAD:refs/heads/${target.headRef}` : 'HEAD'];
    },
    /** The pull request to review before it opens: its text by the chat's model, and where it opens. */
    prepare: (accountId, chat, workspace, root) => toolsOf(workspace).actions.preparePullRequest(accountId, chat, root),
    /** Opens it: on GitHub through gh (`--repo`), on GitLab or Bitbucket through their own login. */
    create: (accountId, chat, workspace, root, input) => toolsOf(workspace).actions.doPullRequest(accountId, chat, root, input),
    async watch(accountId, chat, workspace, root, watch) {
      const id = key(accountId, chat.id);
      if (!watch) return (unwatch(id), {watching: false});
      const branch = (await toolsOf(workspace).ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), target = await targetOf(workspace, root, branch), login = loginOf(accountId, chat);
      const [found] = target && await hasGh() ? await findGitHubPullRequests(NOWHERE, target.base, [target], here, await github.environment(NOWHERE, login)) : [null];
      const pr = found && !(found instanceof Error) ? toPr(found) : null;
      if (!pr || (pr.state !== 'open' && pr.state !== 'draft')) throw refuse('PRECONDITION_FAILED', 'This branch has no open pull request to watch.');
      return {watching: await startWatch(id, {accountId, sessionId: chat.id, root: NOWHERE, number: pr.number, url: pr.url, login, target})};
    },
    async codeHost(accountId, chat, workspace, root) {
      const {hosts, ok} = toolsOf(workspace), host = await hosts.of(root);
      const named = host && {kind: host.kind, host: host.host, path: host.path, url: host.url};
      if (!host || host.kind === 'github') return {host: named, ready: true, pr: null, watching: false};
      const [ready, branch] = await Promise.all([hosts.ready(root, host), ok(root, ['rev-parse', '--abbrev-ref', 'HEAD']).then(name => name.trim())]);
      let failure = null;
      const pr = ready && branch !== 'HEAD' ? await hosts.pullRequest(root, host, branch).catch(error => (failure = error.message, null)) : null;
      return {host: named, ready, pr, failure, watching: !!watches.get(key(accountId, chat.id))?.host};
    },
    async hostIssues(chat, workspace, root, {query, state}) {
      const host = await hostOf(workspace, root);
      const issues = await toolsOf(workspace).hosts.issues(root, host, {query, state}).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); });
      const links = linksOf(chat).filter(issue => issue.repo.toLowerCase() === host.path.toLowerCase());
      return {available: !!issues, issues: (issues ?? []).map(issue => ({...issue, linked: links.some(link => link.number === issue.number)}))};
    },
    async hostLinkIssue(accountId, chat, workspace, root, {number, link}) {
      const host = await hostOf(workspace, root), current = linksOf(chat);
      const same = issue => issue.number === number && issue.repo.toLowerCase() === host.path.toLowerCase();
      const found = link && !current.some(same) ? await toolsOf(workspace).hosts.issue(root, host, number).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); }) : null;
      const issues = !link ? current.filter(issue => !same(issue))
        : found ? [...current, {repo: host.path, number: found.number, title: found.title, url: found.url, source: 'user', linkedAt: new Date().toISOString()}] : current;
      return {issues: saveLinks(accountId, chat, issues)};
    },
    async hostWatch(accountId, chat, workspace, root, watch) {
      const id = key(accountId, chat.id);
      if (!watch) return (unwatch(id), {watching: false});
      const {hosts, ok} = toolsOf(workspace), host = await hostOf(workspace, root), branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      hosts.forget(host, branch);
      const pr = await hosts.pullRequest(root, host, branch).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); });
      if (!pr || (pr.state !== 'open' && pr.state !== 'draft')) throw refuse('PRECONDITION_FAILED', 'This branch has no open pull request to watch.');
      return {watching: await startWatch(id, {accountId, sessionId: chat.id, root: NOWHERE, number: pr.number, url: pr.url,
        host: {kind: host.kind, host: host.host, path: host.path, url: host.url}})};
    },
    githubAccounts: async (accountId, chat) => ({login: loginOf(accountId, chat), accounts: await github.accounts(NOWHERE)}),
    setGithubAccount: (accountId, chat, login) => github.setAccount(accountId, chat, NOWHERE, login),
    /** A host chat's agent (code-agent.mjs on its host), or null for a chat on this Mac. A host that can't be reached is
     * kept for the card (`found.lost`) and answered in its own words. */
    async agentOf(accountId, sessionId) {
      const found = await locate(accountId, sessionId);
      if (!found) return null;
      const guard = work => async (...args) => {
        try {
          return await work(...args);
        } catch (error) {
          if (found.lost(error)) throw refuse('PRECONDITION_FAILED', error.failure.message);
          throw error;
        }
      };
      const {agent} = toolsOf(found.workspace), guarded = table => Object.fromEntries(Object.entries(table).map(([name, value]) => [name, typeof value === 'function' ? guard(value) : value]));
      return {...guarded(agent), issueWrites: guarded(agent.issueWrites)};
    },
    forget: id => { for (const agent of agents) agent.forget(id); },
  };
}
