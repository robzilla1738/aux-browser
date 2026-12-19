// GitHub's authenticated repository Events API. The saved cursor and outbox belong to this Mac.
import {createHash} from 'node:crypto';
import {parseGitHubRemote, parseGitHubTask} from './code-github.mjs';

const PAGE_SIZE = 100, PAGES = 3, MIN_MS = 120_000, MAX_RETRY_MS = 30 * 60_000;
const clean = () => ({etag: null, nextAt: 0, failures: 0, seen: [], pending: []});
const keyFor = (accountId, rule) => JSON.stringify([accountId, rule.repoId, rule.login.toLowerCase()]);
const newEvent = raw => raw?.type === 'PullRequestEvent' && raw.payload?.action === 'opened';
const epoch = raw => Date.parse(raw?.created_at ?? '');
const nextIn = link => /(?:^|[;,]\s*)rel="next"/i.test(link ?? '');

function apiResponse(result) {
  const separator = /\r?\n\r?\n/.exec(result.stdout);
  const header = separator ? result.stdout.slice(0, separator.index) : '';
  const fields = new Map(header.split(/\r?\n/).slice(1).flatMap(line => {
    const index = line.indexOf(':');
    return index > 0 ? [[line.slice(0, index).toLowerCase(), line.slice(index + 1).trim()]] : [];
  }));
  return {status: Number(/^HTTP\/\S+\s+(\d{3})/.exec(header)?.[1]), fields,
    body: separator ? result.stdout.slice(separator.index + separator[0].length) : ''};
}

function openedEvent(raw, rule) {
  if (!newEvent(raw) || raw.repo?.id !== rule.restRepoId || epoch(raw) < rule.armedAt || !raw.id || !Number.isFinite(epoch(raw))) return null;
  const pr = raw.payload.pull_request, number = raw.payload.number ?? pr?.number, address = parseGitHubTask(pr?.html_url ?? '');
  if (!pr?.node_id || address?.kind !== 'pull' || address.number !== number || pr.base?.repo?.id !== rule.restRepoId ||
      !pr.base.ref || !/^[\da-f]{40}$/.test(pr.head?.sha ?? '')) return null;
  const id = createHash('sha256').update(JSON.stringify([rule.repoId, pr.node_id, 'opened'])).digest('hex');
  return {sourceId: String(raw.id), id, kind: 'pullRequestOpened', projectId: rule.projectId, login: rule.login, repositoryId: rule.repoId, number,
    url: pr.html_url, head: pr.head.sha, branch: pr.base.ref, at: raw.created_at};
}

export function createGitHubOpenedEvents({rules, accountIds, store, run, github, logger, now = Date.now, schedule = setInterval, cancel = clearInterval}) {
  let timer, sweeping, stopped = false;
  const remember = (key, prior, change) => {
    const state = {...prior, ...change};
    store.write(key, state);
    return state;
  };
  const drain = async (accountId, key, initial) => {
    let state = initial;
    for (const [index, event] of initial.pending.entries()) {
      if (stopped) break;
      await rules.deliver(accountId, event);
      state = remember(key, state, {pending: initial.pending.slice(index + 1)});
    }
    return state;
  };
  const poll = async ({accountId, key, targets}) => {
    let state = store.read()[key] ?? clean();
    try {
      state = await drain(accountId, key, state);
      if (stopped || state.nextAt > now()) return;
      const verified = [];
      for (const target of targets) if (await rules.current(accountId, target)) verified.push(target);
      if (!verified.length) return;
      const rule = verified[0], base = parseGitHubRemote(`https://github.com/${rule.repository}`);
      if (!base) return;
      const env = await github.pinEnvironment(rule.root, await github.environment(rule.root, rule.selectedAccount));
      if ((await github.viewer(rule.root, env))?.toLowerCase() !== rule.login.toLowerCase()) return;
      const oldest = Math.min(...verified.map(item => item.armedAt));
      const seen = new Set(state.seen), found = new Set(), pending = new Map();
      let etag = state.etag, wait = MIN_MS;
      for (let page = 1; page <= PAGES; page++) {
        if (stopped) return;
        const args = ['api', '--method', 'GET', '--include', '--hostname', base.host,
          `repos/${rule.repository}/events?per_page=${PAGE_SIZE}&page=${page}`];
        if (page === 1 && etag) args.push('-H', `If-None-Match: ${etag}`);
        const response = apiResponse(await run('gh', args, {cwd: rule.root, env, timeout: 15_000}));
        if (stopped) return;
        const {status, fields} = response;
        const interval = Number(fields.get('x-poll-interval')) * 1000;
        if (Number.isFinite(interval)) wait = Math.max(wait, interval);
        if (status === 304 && page === 1) return void remember(key, state, {nextAt: now() + wait, failures: 0});
        if (status === 403 || status === 429) {
          const delay = Number(fields.get('retry-after')) * 1000, reset = Number(fields.get('x-ratelimit-reset')) * 1000;
          return void remember(key, state, {nextAt: Math.max(now() + wait, reset || 0, now() + (delay || 0))});
        }
        if (status !== 200) throw new Error('GitHub did not return the configured repository’s event feed.');
        if (page === 1) etag = fields.get('etag') ?? null;
        const rows = JSON.parse(response.body);
        if (!Array.isArray(rows)) throw new Error('GitHub returned an invalid repository event feed.');
        for (const item of rows) {
          if (!newEvent(item) || epoch(item) < oldest || item.repo?.id !== rule.restRepoId) continue;
          found.add(String(item.id));
          if (seen.has(String(item.id))) continue;
          for (const target of verified) {
            const event = openedEvent(item, target);
            if (event) pending.set(JSON.stringify([event.projectId, event.id]), event);
          }
        }
        if (!nextIn(fields.get('link')) || rows.some(item => epoch(item) < oldest)) break;
      }
      state = remember(key, state, {etag, nextAt: now() + wait, failures: 0, seen: [...new Set([...found, ...seen])].slice(0, PAGE_SIZE * PAGES),
        pending: [...pending.values()].sort((a, b) => a.at.localeCompare(b.at))});
      await drain(accountId, key, state);
    } catch (error) {
      if (stopped) return;
      const latest = store.read()[key] ?? state, failures = (latest.failures ?? 0) + 1;
      remember(key, latest, {failures, nextAt: now() + Math.min(MAX_RETRY_MS, MIN_MS * 2 ** Math.min(4, failures - 1))});
      logger?.warn?.('[code] GitHub repository event polling deferred', {error: error.message});
    }
  };
  const sweep = () => (sweeping ??= (async () => {
    const scopes = new Map();
    for (const accountId of accountIds()) for (const rule of rules.opened(accountId)) {
      const key = keyFor(accountId, rule);
      const group = scopes.get(key) ?? {accountId, key, targets: []};
      if (!group.targets.some(target => target.projectId === rule.projectId && target.armedAt === rule.armedAt)) group.targets.push(rule);
      scopes.set(key, group);
    }
    const groups = [...scopes.values()];
    for (let index = 0; index < groups.length && !stopped; index += 4) await Promise.all(groups.slice(index, index + 4).map(poll));
  })().finally(() => { sweeping = undefined; }));
  const start = () => {
    if (timer) return;
    store.ensure();
    timer = schedule(() => void sweep().catch(() => {}), 30_000);
    timer.unref?.();
    queueMicrotask(() => void sweep().catch(() => {}));
  };
  if (store.exists()) start();
  return {start, sweep, stop() { stopped = true; if (timer) cancel(timer); }};
}
