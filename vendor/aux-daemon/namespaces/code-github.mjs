/* See THIRD_PARTY.md for applicable source credits. */
import {onRunFinished, settingOf, settingsIn} from './code-git.mjs';
const OWNER = /^[a-z\d](?:[a-z\d-]{0,100})$/i;
const REPOSITORY = /^[a-z\d_.-]{1,100}$/i;
const GITHUB = 'github.com';
const TOKEN_ENV = {GH_HOST: GITHUB, GH_TOKEN: '', GITHUB_TOKEN: '', GH_REPO: '', GH_PROMPT_DISABLED: '1'};

export function parseGitHubRemote(remote) {
  const ssh = /^[\w-]+@([\w.-]+):([^/]+)\/([^/]+)\/?$/.exec(remote);
  const url = ssh ? null : URL.parse(remote);
  const sshUrl = !!ssh || url?.protocol === 'ssh:';
  const rawHost = (ssh?.[1] ?? url?.hostname ?? '').toLowerCase();
  const host = sshUrl && /^github(?:\.com)?-[\w-]+$/.test(rawHost) ? GITHUB : rawHost;
  if (host !== GITHUB || !ssh && !['ssh:', 'https:'].includes(url?.protocol)) return null;
  const [owner, repo, ...remainder] = ssh ? ssh.slice(2) : url.pathname.replace(/^\//, '').replace(/\/$/, '').split('/');
  const name = repo?.replace(/\.git$/i, '');
  if (remainder.length || !OWNER.test(owner ?? '') || !REPOSITORY.test(name ?? '') || ['.', '..'].includes(name)) return null;
  return {host, owner, name};
}

const repositoryKey = repository => `${repository.owner}/${repository.name}`.toLowerCase();
export const repositorySelector = repository => `${repository.host}/${repository.owner}/${repository.name}`;

/** The Web URL identifies the base repository, not the contributor's fork. */
export function parseGitHubTask(value) {
  const url = URL.parse(value);
  if (url?.origin !== 'https://github.com' || url.username || url.password) return null;
  const match = /^\/([^/]+)\/([^/]+)\/(pull|issues)\/([1-9]\d{0,9})(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  const [, owner, name, kind, number] = match;
  if (!OWNER.test(owner) || !REPOSITORY.test(name)) return null;
  return {host: GITHUB, owner, name, kind, number: Number(number)};
}

export async function githubFetchRemote(root, repository, git) {
  const listed = await git(root, ['remote']);
  for (const name of listed.stdout.trim().split('\n')) {
    if (!/^[a-z\d][\w.-]*$/i.test(name)) continue;
    const configured = await git(root, ['config', '--get', `remote.${name}.url`]);
    const parsed = parseGitHubRemote(configured.stdout.trim());
    if (parsed && repositoryKey(parsed) === repositoryKey(repository)) return name;
  }
  return null;
}

export async function fetchGitHubTaskHead(root, task, git, run, env, refuse) {
  const response = await run('gh', ['api', '--hostname', task.host, `repos/${task.owner}/${task.name}/pulls/${task.number}`], {cwd: root, env, timeout: 20_000});
  if (response.code !== 0) throw refuse('PRECONDITION_FAILED', 'GitHub couldn’t read this pull request. Check the Project’s GitHub account.');
  const pr = JSON.parse(response.stdout), head = pr.head, base = pr.base;
  const headRepository = parseGitHubRemote(head?.repo?.html_url ?? '');
  if (pr.number !== task.number || base?.repo?.full_name?.toLowerCase() !== repositoryKey(task) ||
      !headRepository || !head?.ref || !/^[\da-f]{40}$/.test(head.sha ?? '') || !base?.ref)
    throw refuse('PRECONDITION_FAILED', 'GitHub couldn’t identify this pull request’s head repository and revision.');
  const baseRemote = await githubFetchRemote(root, task, git);
  const remote = baseRemote ?? await githubFetchRemote(root, headRepository, git);
  if (!remote) throw refuse('PRECONDITION_FAILED', 'Choose a Project with a remote for this pull request’s GitHub repository or fork.');
  // GitHub exposes a PR's exact head on its base repository, including a fork head. Keep the
  // scratch ref separate from FETCH_HEAD, remote-tracking branches and concurrent work.
  const ref = `refs/aux/github-task/${crypto.randomUUID()}`;
  try {
    const upstream = baseRemote ? `refs/pull/${task.number}/head` : `refs/heads/${head.ref}`;
    if ((await git(root, ['check-ref-format', upstream])).code !== 0) throw refuse('BAD_REQUEST', 'This pull request’s head is not a valid Git ref.');
    const source = `${upstream}:${ref}`;
    const fetched = await git(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-prune', '--no-recurse-submodules', '--refmap=', '--quiet', remote, source],
      {timeout: 60_000, env: {GIT_TERMINAL_PROMPT: '0'}});
    if (fetched.code !== 0) throw refuse('PRECONDITION_FAILED', 'Git couldn’t fetch this pull request’s head.');
    const actual = await git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (actual.stdout.trim() !== head.sha)
      throw refuse('CONFLICT', 'The pull request changed while Aux fetched it. Send again to use its new revision.');
    return {revision: head.sha, base: base.ref, pullRequest: pr};
  } finally {
    await git(root, ['update-ref', '-d', ref]);
  }
}

function gitHubRemotes(remotes) {
  const byName = new Map();
  for (const line of remotes.split('\n')) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line.trim());
    if (!match) continue;
    const [, name, url, direction] = match, entry = byName.get(name) ?? {};
    entry[direction] ??= parseGitHubRemote(url);
    byName.set(name, entry);
  }
  return byName;
}

function resolveGitHubBase(byName, configured, fallback) {
  const marked = configured.split('\n').map(line => /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line.trim()))
    .filter(match => match && byName.get(match[1])?.fetch);
  if (marked.length > 1) return null;
  const mark = marked[0], named = mark?.[2] === 'base' ? byName.get(mark[1]).fetch : mark ? parseGitHubRemote(`https://${GITHUB}/${mark[2]}`) : null;
  if (mark && !named) return null;
  return named ?? byName.get('upstream')?.fetch ?? byName.get('github')?.fetch ?? byName.get('origin')?.fetch ?? fallback ?? null;
}

const RESOLVED_REMOTES = String.raw`^remote\..*\.gh-resolved$`;

export async function githubBase(root, git) {
  const [remotes, configured] = await Promise.all([git(root, ['remote', '-v']), git(root, ['config', '--get-regexp', RESOLVED_REMOTES])]);
  if (remotes.code !== 0) return null;
  const byName = gitHubRemotes(remotes.stdout);
  const fetchRemotes = [...new Map([...byName.values()].flatMap(remote => remote.fetch ? [[repositoryKey(remote.fetch), remote.fetch]] : [])).values()];
  return resolveGitHubBase(byName, configured.stdout, fetchRemotes.length === 1 ? fetchRemotes[0] : null);
}

export function resolveGitHubBranch({remotes, configured, branch, pushRemote, base}) {
  const byName = gitHubRemotes(remotes);
  const headName = pushRemote ?? (byName.has('origin') ? 'origin' : byName.size === 1 ? byName.keys().next().value : null);
  const head = byName.get(headName)?.push ?? byName.get(headName)?.fetch;
  if (!head) return null;
  const baseRepository = resolveGitHubBase(byName, configured, head);
  if (!baseRepository) return null;
  return {head, base: baseRepository, headName, headRef: branch, baseRef: base};
}

/** What an action reads of a repository once and shares (three git runs at once): the checked-out branch, every
 * setting (`settingsIn`) and the remotes as `git remote -v` gives them, with their URL rewrites applied. */
export async function repositoryFacts(root, git) {
  const [head, listed, remotes] = await Promise.all([git(root, ['rev-parse', '--abbrev-ref', 'HEAD']), git(root, ['config', '-z', '--list']), git(root, ['remote', '-v'])]);
  return {branch: head.stdout.trim(), settings: settingsIn(listed.stdout), remotes: remotes.stdout};
}

/** A branch's GitHub head and base from `repositoryFacts`: where it pushes (its pushRemote, else remote.pushDefault,
 * else its upstream's remote) and the gh-resolved marks. */
export function githubBranchFrom({settings, remotes}, branch, base) {
  if (!branch || branch === 'HEAD') return null;
  const pushRemote = [`branch.${branch}.pushRemote`, 'remote.pushDefault', `branch.${branch}.remote`].map(name => settingOf(settings, name).trim())
    .find(value => value && value !== '.');
  const resolved = new RegExp(RESOLVED_REMOTES), configured = settings.filter(([key]) => resolved.test(key)).map(([key, value]) => `${key} ${value ?? ''}`).join('\n');
  return resolveGitHubBranch({remotes, configured, branch, pushRemote, base});
}

export async function githubBranch(root, branch, base, git) {
  if (!branch || branch === 'HEAD') return null;
  const [remotes, listed] = await Promise.all([git(root, ['remote', '-v']), git(root, ['config', '-z', '--list'])]);
  return githubBranchFrom({remotes: remotes.stdout, settings: settingsIn(listed.stdout)}, branch, base);
}

export function sameGitHubBranch(pr, target) {
  return pr?.head?.ref === target.headRef && pr?.head?.repo?.full_name?.toLowerCase() === repositoryKey(target.head)
    && pr?.base?.repo?.full_name?.toLowerCase() === repositoryKey(target.base);
}

export async function findGitHubPullRequest(root, target, run, env) {
  const repository = repositoryKey(target.base);
  const result = await run('gh', ['api', '--method', 'GET', '--hostname', target.base.host, '--paginate', '--slurp', `repos/${repository}/pulls`,
    '-f', `head=${target.head.owner}:${target.headRef}`, '-f', 'state=all', '-f', 'per_page=100'], {cwd: root, env, timeout: 20_000});
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'GitHub couldn’t look up this branch’s pull request.');
  const matches = JSON.parse(result.stdout).flat().filter(pr => sameGitHubBranch(pr, target));
  const preferred = matches.filter(pr => !target.baseRef || pr.base?.ref === target.baseRef);
  const candidates = preferred.length ? preferred : matches;
  return candidates.find(pr => pr.state === 'open') ?? candidates[0] ?? null;
}

/** Branches per query: each asks for a page of 20 pull requests with 100 checks, well inside GitHub's node limit. */
const BRANCHES_PER_QUERY = 20, PAGES = 10;
const PULL_REQUESTS = `fragment pr on PullRequest {
  number title state isDraft url baseRefName headRefName reviewDecision headRepository { nameWithOwner }
  reviewThreads(first: 50) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename
    ... on CheckRun { name status conclusion detailsUrl }
    ... on StatusContext { context state targetUrl } } } } } } }
}`;

/** Every branch's pull request in one base repository, by one GraphQL query per 20 branch names: for each of `targets` (all
 * on `repository`, githubBranch's), the one findGitHubPullRequest would pick, as `gh pr view --json
 * number,state,isDraft,url,statusCheckRollup` gives it, or null. A branch name other forks share is read on, a page of 20
 * at a time up to 10, while one of its targets has no open pull request and GitHub has more. A name GitHub didn't answer
 * for is an Error in its targets' places, the rest as answered; a query with no answer at all throws. */
export async function findGitHubPullRequests(root, repository, targets, run, env) {
  const reads = new Map(targets.map(target => [target.headRef, {nodes: [], cursor: null, more: true, error: null}]));
  const match = target => {
    const matches = reads.get(target.headRef).nodes.filter(pr => pr.headRefName === target.headRef && pr.headRepository?.nameWithOwner?.toLowerCase() === repositoryKey(target.head));
    const preferred = matches.filter(pr => !target.baseRef || pr.baseRefName === target.baseRef), candidates = preferred.length ? preferred : matches;
    return candidates.find(candidate => candidate.state === 'OPEN') ?? candidates[0];
  };
  const unsettled = ([headRef, read]) => !read.error && read.more && targets.some(target => target.headRef === headRef && match(target)?.state !== 'OPEN');
  for (let page = 0; page < PAGES; page++) {
    const due = [...reads].filter(unsettled);
    if (!due.length) break;
    for (let start = 0; start < due.length; start += BRANCHES_PER_QUERY) {
      const chunk = due.slice(start, start + BRANCHES_PER_QUERY);
      const query = `query($owner: String!, $name: String!${chunk.map(([, read], at) => `, $h${at}: String!${read.cursor ? `, $a${at}: String!` : ''}`).join('')}) {
  repository(owner: $owner, name: $name) {${chunk.map(([, read], at) => `
    h${at}: pullRequests(headRefName: $h${at}, first: 20, orderBy: {field: CREATED_AT, direction: DESC}${read.cursor ? `, after: $a${at}` : ''}) { nodes { ...pr } pageInfo { hasNextPage endCursor } }`).join('')}
  }
}
${PULL_REQUESTS}`;
      const result = await run('gh', ['api', 'graphql', '--hostname', repository.host, '-f', `query=${query}`, '-f', `owner=${repository.owner}`, '-f', `name=${repository.name}`,
        ...chunk.flatMap(([headRef, read], at) => ['-f', `h${at}=${headRef}`, ...read.cursor ? ['-f', `a${at}=${read.cursor}`] : []])], {cwd: root, env, timeout: 20_000});
      // gh fails a reply that carries errors but still prints it: what came back is used.
      let answer;
      try { answer = JSON.parse(result.stdout).data?.repository; } catch {}
      if (!answer) throw new Error(result.stderr.trim() || 'GitHub couldn’t look up this repository’s pull requests.');
      chunk.forEach(([headRef, read], at) => {
        const connection = answer[`h${at}`];
        if (!connection) return void (read.error = new Error(result.stderr.trim() || `GitHub couldn’t look up the pull requests of ${headRef}.`));
        read.nodes.push(...connection.nodes ?? []);
        [read.more, read.cursor] = [connection.pageInfo?.hasNextPage === true, connection.pageInfo?.endCursor ?? null];
        if (!read.cursor) read.more = false;
      });
    }
  }
  return targets.map(target => {
    const {error} = reads.get(target.headRef), pr = !error && match(target);
    return error ?? (pr ? {
      number: pr.number,
      ...(typeof pr.title === 'string' ? {title: pr.title} : {}),
      state: pr.state,
      isDraft: pr.isDraft,
      url: pr.url,
      ...(typeof pr.reviewDecision === 'string' ? {reviewDecision: pr.reviewDecision} : {}),
      ...(Array.isArray(pr.reviewThreads?.nodes)
        ? {unresolvedComments: pr.reviewThreads.nodes.filter(node => node && node.isResolved === false).length}
        : {}),
      statusCheckRollup: pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [],
    } : null);
  });
}

/** Whether gh's words for a failure say GitHub refused the token. */
export const tokenRefused = error => /\bHTTP 401\b|Bad credentials/i.test(String(error?.message ?? error ?? ''));

/** How long a GitHub account's verified token is used before it is read and verified again. */
const ENVIRONMENT_MS = 10 * 60_000;

export function createGitHub({services, run, refuse}) {
  const accountOf = (accountId, chat) => chat.projectId ? services.settings(accountId).get('githubAccounts')?.[chat.projectId] ?? null : null;
  const accounts = async root => {
    const result = await run('gh', ['auth', 'status', '--hostname', GITHUB, '--json', 'hosts'], {cwd: root, env: TOKEN_ENV, timeout: 10_000});
    if (result.code !== 0) throw refuse('PRECONDITION_FAILED', 'Sign in with GitHub CLI to choose an account.');
    const hosts = JSON.parse(result.stdout).hosts;
    return (hosts?.[GITHUB] ?? []).filter(entry => entry.state !== 'error' && OWNER.test(entry.login ?? '')).map(entry => ({login: entry.login, active: entry.active === true}));
  };
  /** The environment gh runs in for a Project's account: its token, verified as that account. Kept per login for ten
   * minutes, so polls don't ask gh for the token and GitHub for the account each time; a failure isn't kept, `fresh`
   * (choosing the account) verifies it again, and so does the next call after any gh command with that token that GitHub
   * refused (HTTP 401): every gh command of the code namespace runs through code-git's `run`, which says so. */
  const environments = new Map();
  onRunFinished((command, env, result) => {
    if (command !== 'gh' || !env?.GH_TOKEN || result.code === 0 || !tokenRefused(result.stderr)) return;
    for (const [login, entry] of environments) if (entry.token === env.GH_TOKEN) environments.delete(login);
  });
  const environment = async (root, login, {fresh = false} = {}) => {
    if (!login) return {GH_HOST: GITHUB, GH_REPO: '', GH_PROMPT_DISABLED: '1'};
    let entry = environments.get(login);
    if (fresh || !entry || Date.now() - entry.at >= ENVIRONMENT_MS) {
      const made = {at: Date.now(), token: null, promise: verified(root, login)};
      environments.set(login, entry = made);
      made.promise.then(env => { made.token = env.GH_TOKEN; }, () => { if (environments.get(login) === made) environments.delete(login); });
    }
    return {...await entry.promise};
  };
  const verified = async (root, login) => {
    const result = await run('gh', ['auth', 'token', '--hostname', GITHUB, '--user', login], {cwd: root, env: TOKEN_ENV, timeout: 10_000});
    const token = result.stdout.trim();
    if (result.code !== 0 || !token || /\s/.test(token)) throw refuse('PRECONDITION_FAILED', `GitHub CLI is signed out of ${login} on ${GITHUB}.`);
    const env = {...TOKEN_ENV, GH_TOKEN: token};
    const viewer = await run('gh', ['api', '--hostname', GITHUB, 'user', '--jq', '.login'], {cwd: root, env, timeout: 10_000});
    if (viewer.code !== 0 || viewer.stdout.trim().toLowerCase() !== login.toLowerCase())
      throw refuse('PRECONDITION_FAILED', `GitHub couldn’t verify the account ${login}.`);
    return env;
  };
  const viewer = async (root, env) => {
    const result = await run('gh', ['api', '--hostname', GITHUB, 'user', '--jq', '.login'], {cwd: root, env, timeout: 10_000});
    const login = result.stdout.trim();
    return result.code === 0 && OWNER.test(login) ? login : null;
  };
  const pinEnvironment = async (root, env) => {
    if (env.GH_TOKEN) return env;
    const result = await run('gh', ['auth', 'token', '--hostname', GITHUB], {cwd: root, env, timeout: 10_000});
    const token = result.stdout.trim();
    if (result.code !== 0 || !token || /\s/.test(token)) throw refuse('PRECONDITION_FAILED', 'Sign in to GitHub CLI to continue.');
    return {...TOKEN_ENV, GH_TOKEN: token};
  };
  const setAccount = async (accountId, chat, root, login) => {
    if (!chat.projectId) throw refuse('PRECONDITION_FAILED', 'Add this chat to a project before choosing its GitHub account.');
    if (login) await environment(root, login, {fresh: true});
    await services.settings(accountId).setAsync('githubAccounts', from => {
      const next = {...from};
      if (login) next[chat.projectId] = login;
      else delete next[chat.projectId];
      return next;
    });
    return {login};
  };
  const command = (root, env, target, args, timeout) => run('gh',
    target && ['pr', 'issue', 'run'].includes(args[0]) ? [...args, '--repo', repositorySelector(target.base)] : args,
    {cwd: root, env, timeout});
  return {accountOf, accounts, environment, setAccount, command, viewer, pinEnvironment};
}
