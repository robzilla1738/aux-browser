/* See THIRD_PARTY.md for applicable source credits. */
import {randomUUID} from 'node:crypto';
import {parseGitHubRemote, parseGitHubTask, repositorySelector} from './code-github.mjs';
import {checkOf, evaluatePullRequestWatch, isFailedCheck, pullRequestWatchMessage} from './code-pull-requests.mjs';
import {checkCompletionEvents} from './code-github-routines.mjs';

const POLL_MS = 30_000, FULL_READ_MS = 10 * 60_000, MAX_BACKOFF_MS = 30 * 60_000;
const PR_FIELDS = 'number,url,state,headRefOid,statusCheckRollup,mergeable,comments,reviews,baseRefName,author,reviewDecision,mergeStateStatus,isDraft';
const REQUIRED_CHECKS = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
    mergeQueueEntry { id }
    commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:100) {
      pageInfo { hasNextPage }
      nodes {
        ... on CheckRun { id name status conclusion detailsUrl completedAt isRequired(pullRequestNumber:$number) }
        ... on StatusContext { id context state targetUrl updatedAt isRequired(pullRequestNumber:$number) }
      }
    } } } } }
  } }
}`;
const scopeOf = ({accountId, login, accountLogin, target}) => `${accountId}\0${(accountLogin ?? login)?.toLowerCase() ?? ''}\0${target?.base?.host ?? ''}`;
const groupOf = watch => watch.host ? `${watch.accountId}\0${watch.host.url.toLowerCase()}\0${watch.number}`
  : `${scopeOf(watch)}\0${watch.target?.base ? repositorySelector(watch.target.base).toLowerCase() : ''}\0${watch.number}`;

function headerReply(result) {
  const separator = /\r?\n\r?\n/.exec(result.stdout);
  const header = separator ? result.stdout.slice(0, separator.index) : '';
  const body = separator ? result.stdout.slice(separator.index + separator[0].length) : '';
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(header)?.[1]);
  const fields = new Map(header.split(/\r?\n/).slice(1).flatMap(line => {
    const at = line.indexOf(':');
    return at > 0 ? [[line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()]] : [];
  }));
  return {status, fields, body};
}

const lineRemarks = comments => (Array.isArray(comments) ? comments : []).map(comment => ({
  id: `line:${comment.id}`, author: comment.user ? {login: comment.user.login} : null, body: String(comment.body ?? '').slice(0, 1000),
  createdAt: comment.created_at, editedAt: comment.updated_at, path: comment.path, url: comment.html_url, reviewState: null,
}));

function createReads({run, github, now}) {
  const cache = new Map(), active = new Map(), retryAt = new Map();
  const checkRate = ({status, fields}, scope) => {
    if (status !== 429 && (status !== 403 || (!fields.has('retry-after') && fields.get('x-ratelimit-remaining') !== '0'))) return;
    const seconds = Number(fields.get('retry-after')), reset = Number(fields.get('x-ratelimit-reset')) * 1000;
    const until = Math.max(now() + POLL_MS, Number.isFinite(reset) ? reset : 0, seconds > 0 ? now() + seconds * 1000 : 0);
    retryAt.set(scope, until);
    throw Error('GitHub is rate limiting pull request watches.');
  };
  const conditional = async (watch, env, entry, endpoint, select) => {
    const previous = entry.validators.get(endpoint);
    const args = ['api', '--method', 'GET', '--include', '--hostname', watch.target.base.host, endpoint];
    if (previous?.etag) args.push('-H', `If-None-Match: ${previous.etag}`);
    const result = await run('gh', args, {cwd: watch.root, env, timeout: 15_000});
    const reply = headerReply(result);
    checkRate(reply, scopeOf(watch));
    if (reply.status === 304 && previous) return {value: previous.value, changed: false};
    if (reply.status !== 200) return {value: null, changed: true};
    const etag = reply.fields.get('etag'), value = select ? select(JSON.parse(reply.body)) : null;
    const changed = !etag || etag !== previous?.etag;
    entry.validators.set(endpoint, {etag, value});
    return {value, changed};
  };
  const revalidate = async (watch, env, entry) => {
    if (!watch.target?.base) return true;
    const {owner, name} = watch.target.base, repo = `repos/${owner}/${name}`;
    const pr = await conditional(watch, env, entry, `${repo}/pulls/${watch.number}`, value =>
      ({head: value.head, repositoryId: value.base?.repo?.node_id, pullRequestId: value.node_id}));
    const revision = pr.value?.head?.sha;
    entry.identity = revision ? {repositoryId: pr.value.repositoryId, pullRequestId: pr.value.pullRequestId} : null;
    if (!/^[\da-f]{40}$/.test(revision ?? '')) return true;
    if (entry.revision !== revision) {
      entry.revision = revision;
      for (const endpoint of entry.validators.keys()) if (endpoint.includes('/commits/')) entry.validators.delete(endpoint);
    }
    const fork = parseGitHubRemote(pr.value.head.repo?.html_url ?? ''), headRepo = fork ? `repos/${fork.owner}/${fork.name}` : repo;
    const probes = [
      `${headRepo}/commits/${revision}/check-runs?per_page=100`,
      `${headRepo}/commits/${revision}/status`,
      `${repo}/issues/${watch.number}/comments?per_page=100`,
      `${repo}/pulls/${watch.number}/reviews?per_page=100`,
    ];
    if (headRepo.toLowerCase() !== repo.toLowerCase()) probes.push(`${repo}/actions/runs?head_sha=${revision}&event=pull_request&per_page=100`);
    const [lines, ...checked] = await Promise.all([
      conditional(watch, env, entry, `${repo}/pulls/${watch.number}/comments?per_page=100&sort=updated&direction=desc`, lineRemarks),
      ...probes.map(endpoint => conditional(watch, env, entry, endpoint)),
    ]);
    if (lines.value) entry.lineRemarks = lines.value;
    return pr.changed || lines.changed || checked.some(item => item.changed);
  };
  const extra = async ({root, target, number}, env) => {
    if (!target?.base) return null;
    const {host, owner, name} = target.base;
    const answer = await run('gh', ['api', '--hostname', host, 'graphql', '-f', `query=${REQUIRED_CHECKS}`, '-f', `owner=${owner}`,
      '-f', `repo=${name}`, '-F', `number=${number}`], {cwd: root, env, timeout: 15_000});
    if (answer.code !== 0) return null;
    return JSON.parse(answer.stdout).data?.repository?.pullRequest ?? null;
  };
  const read = async (watch, entry) => {
    if ((retryAt.get(scopeOf(watch)) ?? 0) > now()) throw Error('GitHub is rate limiting pull request watches.');
    if (entry.retryAt && entry.retryAt > now()) throw Error('This pull request’s next read has been deferred.');
    const {root, target, number, login, accountLogin} = watch;
    let env = await github.environment(root, login);
    const viewer = login ?? await github.viewer(root, env);
    if (accountLogin && viewer?.toLowerCase() !== accountLogin.toLowerCase())
      env = await github.environment(root, accountLogin);
    const changed = await revalidate(watch, env, entry);
    if (entry.read && now() - entry.fullAt < FULL_READ_MS && !entry.read.detail.queueEntry && !changed) return entry.read;
    const result = await github.command(root, env, target, ['pr', 'view', String(number), '--json', PR_FIELDS], 20_000);
    if (result.code !== 0) throw Error((result.stderr || result.stdout).trim() || 'GitHub couldn’t read the pull request.');
    const pr = JSON.parse(result.stdout);
    const enriched = pr.state === 'OPEN' ? await extra(watch, env) : null;
    const context = enriched?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
    const checks = context?.nodes && !context.pageInfo?.hasNextPage
      ? context.nodes.filter(Boolean).map(item => ({...checkOf(item), ...(typeof item.isRequired === 'boolean' ? {required: item.isRequired} : {})}))
      : (pr.statusCheckRollup ?? []).map(checkOf);
    const observations = context?.nodes && !context.pageInfo?.hasNextPage ? context.nodes.flatMap(item => {
      if (!item?.id) return [];
      const {name, status} = checkOf(item), at = item.completedAt ?? item.updatedAt;
      const outcome = status === 'success' ? 'success' : status === 'failure' ? 'failure' : null;
      return [{id: item.id, name, outcome, at}];
    }) : null;
    const remarks = [
      ...(pr.comments ?? []).map(comment => ({id: comment.id ?? comment.url, author: comment.author, body: comment.body, createdAt: comment.createdAt,
        editedAt: comment.updatedAt ?? null, path: null, url: comment.url ?? null, reviewState: null})),
      ...(entry.lineRemarks ?? []),
      ...(pr.reviews ?? []).filter(review => review.body || review.state !== 'COMMENTED').map(review => ({id: review.id, author: review.author, body: review.body, createdAt: review.submittedAt ?? review.createdAt,
        editedAt: review.updatedAt ?? null, path: null, url: null, reviewState: review.state ? String(review.state).toLowerCase().replaceAll('_', ' ') : null})),
    ].filter(remark => remark.createdAt);
    const gate = checks.filter(check => check.required === true);
    const reviewChecks = checks.every(check => check.required !== undefined) ? gate : checks;
    const reviewRequired = pr.reviewDecision === 'REVIEW_REQUIRED' && pr.mergeStateStatus === 'BLOCKED' && pr.mergeable === 'MERGEABLE' && !pr.isDraft
      && reviewChecks.every(check => !isFailedCheck(check) && check.status !== 'pending');
    entry.fullAt = now();
    if (!accountLogin && viewer) cache.set(groupOf({...watch, accountLogin: viewer}), entry);
    return (entry.read = {state: pr.state, url: pr.url, baseBranch: pr.baseRefName, remarks, observations,
      ...entry.revision === pr.headRefOid ? entry.identity : {},
      detail: {capabilities: {checksAlwaysReport: false}, headSha: pr.headRefOid ?? null, checks, reviewRequired,
        ...(enriched && Object.hasOwn(enriched, 'mergeQueueEntry') ? {queueEntry: enriched.mergeQueueEntry?.id ?? null} : {}),
        mergeability: {MERGEABLE: 'mergeable', CONFLICTING: 'conflicting'}[pr.mergeable] ?? 'unknown', viewer: accountLogin ?? viewer, author: pr.author ?? null}});
  };
  return watch => {
    const key = groupOf(watch), running = active.get(key);
    if (running) return running;
    const entry = cache.get(key) ?? {validators: new Map(), failures: 0};
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > 128) cache.delete(cache.keys().next().value);
    const promise = read(watch, entry).then(result => {
      entry.failures = 0;
      entry.retryAt = 0;
      return result;
    }, error => {
      if (!entry.retryAt || entry.retryAt <= now()) entry.retryAt = now() + Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** Math.min(entry.failures++, 8));
      throw error;
    }).finally(() => active.delete(key));
    active.set(key, promise);
    return promise;
  };
}

/** `hosts` reads a watch on GitLab or Bitbucket (its `host`, code-hosts-client.mjs); GitHub's own reads stay as they are. */
export function createPullRequestWatch({run, services, logger, github, hosts, notify = () => {}, now = Date.now, schedule = setInterval, cancel = clearInterval}) {
  const watches = new Map(Object.entries(services.prWatches?.read() ?? {}));
  const evaluating = new Set(), starting = new Map();
  const readGitHub = createReads({run, github, now});
  const read = watch => watch.host ? hosts.read(watch) : readGitHub(watch);
  let timer, sweep, stopped = false, lastSweepAt = 0;
  const save = (id, watch) => {
    services.prWatches?.write(id, watch);
    if (watch) watches.set(id, watch);
    else watches.delete(id);
  };
  const unwatch = id => {
    starting.delete(id);
    const watch = watches.get(id);
    if (!watch) return;
    save(id, null);
    if (!watches.size && timer) cancel(timer), timer = undefined;
    notify(watch.accountId, watch.sessionId);
  };
  const deliver = async (id, watch) => {
    const event = watch.pending;
    if (event.text) await services.GlobalAgentSessionServer.sendSystemMessage(watch.accountId, watch.sessionId, event.text,
      {kind: 'pull_request_watch', metadata: {number: watch.number, url: event.url, watchEventId: event.id}, mode: 'wakeup'});
    for (const check of event.checks ?? []) await services.githubCheckRoutines?.deliver(watch.accountId, check);
    if (stopped || watches.get(id) !== watch) return;
    if (event.final) unwatch(id);
    else save(id, {...watch, pending: null});
  };
  const checkWatch = async (id, watch, known) => {
    if (stopped || evaluating.has(id) || watches.get(id) !== watch) return;
    const chat = services.SessionStore.get(watch.accountId, watch.sessionId);
    if (!chat || chat.archivedAt || chat.incognito) return unwatch(id);
    evaluating.add(id);
    try {
      if (watch.pending) return await deliver(id, watch);
      const update = known ?? await read(watch);
      if (stopped || watches.get(id) !== watch) return;
      const report = evaluatePullRequestWatch(watch.state, update.detail, update.remarks, now());
      if (update.state === 'MERGED' || update.state === 'CLOSED') report.finalState = update.state;
      const final = Boolean(report.finalState);
      const identity = {number: watch.number, url: update.url, baseBranch: update.baseBranch, headSha: update.detail.headSha, report, ...(watch.host ? {host: watch.host.kind} : {})};
      const observations = update.observations ?? watch.observations;
      const checkEvents = services.githubCheckRoutines?.usesProject(watch.accountId, chat.projectId) && update.observations ?
        checkCompletionEvents(watch.observations ?? [], update.observations, {projectId: chat.projectId, login: update.detail.viewer,
          repositoryId: update.repositoryId, pullRequestId: update.pullRequestId, head: update.detail.headSha,
          branch: update.baseBranch, number: watch.number, url: update.url}) : [];
      const text = final || report.changes.length ? pullRequestWatchMessage(identity) : null;
      const pending = text || checkEvents.length ? {id: randomUUID(), url: update.url, text, checks: checkEvents, final} : null;
      const next = {...watch, state: report.next, observations, pending};
      if (pending || JSON.stringify(watch.state) !== JSON.stringify(next.state) || JSON.stringify(watch.observations) !== JSON.stringify(observations)) save(id, next);
      if (final || report.changes.length) {
        try {
          services.EventBus?.emit?.('code:pr-event', {
            accountId: watch.accountId,
            sessionId: watch.sessionId,
            kind: report.finalState === 'MERGED' ? 'merged' : report.finalState === 'CLOSED' ? 'closed' : 'updated',
            state: update.state,
            number: watch.number,
            url: update.url,
          })?.catch?.(() => {});
        } catch {}
      }
      if (pending) await deliver(id, next);
    } catch (error) {
      logger?.warn?.('[code] pull request watch deferred', {error: error.message});
    } finally {
      evaluating.delete(id);
    }
  };
  const sweepWatches = () => (sweep ??= (async () => {
    const policy = services.backgroundPolicy;
    if (policy) {
      const decision = policy.evaluate('opportunistic-poll', POLL_MS);
      if (!decision.allow) return;
      if (lastSweepAt > 0 && now() - lastSweepAt < decision.delayMs) return;
    }
    lastSweepAt = now();
    const groups = new Map();
    for (const item of watches) {
      const group = groupOf(item[1]);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    }
    const entries = [...groups.values()];
    for (let index = 0; index < entries.length && !stopped; index += 4)
      await Promise.all(entries.slice(index, index + 4).map(group => Promise.all(group.map(([id, watch]) => checkWatch(id, watch)))));
  })().finally(() => { sweep = undefined; }));
  const ensureSweep = () => { if (!timer) timer = schedule(sweepWatches, POLL_MS), timer.unref?.(); };
  const startWatch = async (id, input) => {
    const canonical = input.host ? null : parseGitHubTask(input.url);
    const target = input.host ? null : input.target ?? (canonical?.kind === 'pull' && canonical.number === input.number ? {base: canonical} : null);
    if (!input.host && !target?.base) throw Error('Aux couldn’t identify the GitHub repository to watch.');
    const given = input.host ? input : {...input, target};
    const chat = services.SessionStore.get(given.accountId, given.sessionId);
    if (!chat || chat.archivedAt || chat.incognito) throw Error('This chat cannot watch a pull request.');
    const existing = watches.get(id);
    if (existing && existing.number === given.number && existing.target?.base && given.target?.base &&
      repositorySelector(existing.target.base).toLowerCase() === repositorySelector(given.target.base).toLowerCase()) return true;
    if (existing?.host && given.host && existing.number === given.number && existing.host.url === given.host.url) return true;
    const start = Symbol();
    starting.set(id, start);
    let first;
    try { first = await read(given); }
    finally {
      if (starting.get(id) === start) starting.delete(id);
      else first = null;
    }
    if (stopped || !first) return false;
    const current = services.SessionStore.get(given.accountId, given.sessionId);
    if (!current || current.archivedAt || current.incognito) return false;
    const time = new Date(now()).toISOString();
    if (first.state !== 'OPEN') throw Error('This pull request is no longer open.');
    const checks = first.detail.checks, required = checks.filter(check => check.required === true);
    const gate = required.length ? required : checks, passed = gate.length > 0 && gate.every(check => check.status !== 'pending' && !isFailedCheck(check));
    const watch = {...given, accountLogin: first.detail.viewer ?? given.login, state: {startedAt: time, headSha: first.detail.headSha, failedChecks: [], passed,
      passedChecks: passed ? gate.map(check => check.name) : [], owedChecks: [], remarksThrough: time, remarkIds: [], conflicting: false,
      checksAwaitedSince: null}, observations: first.observations ?? undefined, pending: null};
    save(id, watch);
    ensureSweep();
    void checkWatch(id, watch, first);
    return true;
  };
  if (watches.size) {
    ensureSweep();
    // Recovery is deferred until the namespace and the chat store are available to callbacks.
    queueMicrotask(() => void sweepWatches());
  }
  const stop = () => {
    stopped = true;
    if (timer) cancel(timer), timer = undefined;
  };
  return {watches, unwatch, startWatch, sweepWatches, stop};
}
