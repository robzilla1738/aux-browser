/** Explicit pull request relationships belong to Aux chats, independent of the chat's checkout or branch. */
import {existsSync} from 'node:fs';
import {parseGitHubTask, repositorySelector} from './code-github.mjs';

export const samePullRequest = (a, b) => a.provider === b.provider && a.host === b.host &&
  a.repositoryId === b.repositoryId && a.pullRequestId === b.pullRequestId;

export function gitHubPullRequestLink(pr, login) {
  const canonical = parseGitHubTask(pr?.html_url);
  if (canonical?.kind !== 'pull' || canonical.number !== pr?.number ||
      pr?.base?.repo?.full_name?.toLowerCase() !== `${canonical.owner}/${canonical.name}`.toLowerCase() ||
      !pr.node_id || !pr.base?.repo?.node_id) return null;
  return {provider: 'github', host: canonical.host, owner: canonical.owner, repository: canonical.name, number: canonical.number,
    repositoryId: pr.base.repo.node_id, pullRequestId: pr.node_id, title: pr.title || '',
    url: `https://${repositorySelector(canonical)}/pull/${canonical.number}`, login: login ?? null};
}

const displayAddress = (a, b) => a.host === b.host && a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repository.toLowerCase() === b.name.toLowerCase() && a.number === b.number;
const forChat = (record = []) => record.toSorted((a, b) => b.linkedAt - a.linkedAt);
const linkKey = link => JSON.stringify([link.provider, link.host, link.repositoryId, link.pullRequestId]);
const sortChats = list => list.sort((a, b) => Number(a.archived) - Number(b.archived) || a.title.localeCompare(b.title));

/** `hosts` (code-hosts-client.mjs) resolves a GitLab merge request's or Bitbucket pull request's link; GitHub's stay as they are. */
export function createPullRequestLinks({store, sessions, github, hosts, run, refuse, notify, now = Date.now}) {
  const read = (accountId, sessionId) => forChat(store?.read(accountId, sessionId));
  const describe = chat => chat && !chat.incognito && !chat.ephemeral ?
    {id: chat.id, title: chat.title ?? '', projectId: chat.projectId ?? null, archived: !!chat.archivedAt} : null;
  const snapshot = accountId => {
    const byPullRequest = new Map();
    for (const {sessionId, links} of store?.account(accountId) ?? []) {
      const chat = describe(sessions.get(accountId, sessionId));
      if (!chat) continue;
      for (const link of links) {
        const id = linkKey(link), chats = byPullRequest.get(id) ?? [];
        chats.push(chat);
        byPullRequest.set(id, chats);
      }
    }
    for (const chats of byPullRequest.values()) sortChats(chats);
    return target => byPullRequest.get(linkKey(target)) ?? [];
  };
  const resolve = async (root, login, url, givenEnv) => {
    const address = parseGitHubTask(url);
    const cwd = root && existsSync(root) ? root : undefined;
    if (address?.kind !== 'pull') {
      const hosted = await hosts?.resolveLink(cwd, url).catch(error => { throw refuse('PRECONDITION_FAILED', error.message); });
      if (hosted) return hosted;
      throw refuse('BAD_REQUEST', 'Paste a GitHub pull request link.');
    }
    const env = givenEnv ?? await github.environment(cwd, login);
    const result = await run('gh', ['api', '--hostname', address.host, `repos/${address.owner}/${address.name}/pulls/${address.number}`],
      {cwd, env, timeout: 12_000});
    if (result.code !== 0) throw refuse('PRECONDITION_FAILED', 'GitHub couldn’t verify this pull request with the selected account.');
    const link = gitHubPullRequestLink(JSON.parse(result.stdout), login ?? await github.viewer?.(cwd, env));
    if (!link || address.number !== link.number) throw refuse('BAD_REQUEST', 'GitHub did not return a stable pull request identity.');
    return link;
  };
  const remember = (accountId, sessionId, link) => {
    const chat = sessions.get(accountId, sessionId);
    if (!store || !chat || chat.incognito || chat.ephemeral || !link) return null;
    return store.update(accountId, sessionId, row => {
      const existing = row?.find(pr => samePullRequest(pr, link));
      return [{...link, linkedAt: existing?.linkedAt ?? now()}, ...(row ?? []).filter(pr => !samePullRequest(pr, link))];
    });
  };
  const list = (accountId, sessionId) => {
    const chat = sessions.get(accountId, sessionId);
    if (!chat || chat.incognito || chat.ephemeral || !store) return {links: []};
    const current = store.read(accountId, sessionId);
    if (current !== undefined) return {links: forChat(current)};
    // Older Aux versions recorded only an address. Show it so the user can confirm the current GitHub identity.
    const old = chat.toolState?.code?.pullRequest;
    const legacy = old?.host === 'github.com' ? parseGitHubTask(`https://${old.host}/${old.owner}/${old.repository}/pull/${old.number}`) : null;
    return {links: [], ...(legacy?.kind === 'pull' ? {olderUrl: `https://${repositorySelector(legacy)}/pull/${legacy.number}`} : {})};
  };
  const add = async (accountId, sessionId, url) => {
    const chat = sessions.get(accountId, sessionId);
    if (!chat || chat.incognito || chat.ephemeral) throw refuse('FORBIDDEN', 'Links are unavailable in this chat.');
    const link = await resolve(chat.cwd, github.accountOf(accountId, chat), url);
    remember(accountId, sessionId, link);
    notify(accountId, sessionId);
    return {links: read(accountId, sessionId)};
  };
  const remove = (accountId, sessionId, {repositoryId, pullRequestId}) => {
    const chat = sessions.get(accountId, sessionId);
    if (!chat || chat.incognito || chat.ephemeral) throw refuse('FORBIDDEN', 'Links are unavailable in this chat.');
    store?.update(accountId, sessionId, row => (row ?? []).filter(link => link.repositoryId !== repositoryId || link.pullRequestId !== pullRequestId));
    notify(accountId, sessionId);
    return {links: read(accountId, sessionId)};
  };
  const related = async (accountId, url, projectId) => {
    const address = parseGitHubTask(url);
    if (address?.kind !== 'pull' || !store) return [];
    const rows = store.account(accountId);
    if (!rows.length) return [];
    const saved = rows.flatMap(entry => entry.links).filter(link => displayAddress(link, address)).flatMap(link => link.login ? [link.login] : []);
    const selected = projectId ? github.accountOf(accountId, {projectId}) : null;
    // A current URL is never matched by number or branch alone. GitHub verifies the original identity even after a rename.
    let target;
    for (const login of new Set([...selected ? [selected] : [], ...saved, null])) {
      target = await resolve(undefined, login, url).catch(() => null);
      if (target) break;
    }
    if (!target) return [];
    return store.account(accountId).flatMap(({sessionId, links}) => {
      if (!links.some(link => samePullRequest(link, target))) return [];
      const chat = describe(sessions.get(accountId, sessionId));
      if (!chat) return [];
      // Refresh the canonical path in linked views if GitHub moved the same repository.
      const original = links.find(link => samePullRequest(link, target));
      if (original.url !== target.url) store.update(accountId, sessionId, row => (row ?? []).map(link =>
        samePullRequest(link, target) ? {...link, owner: target.owner, repository: target.repository, url: target.url, title: target.title} : link));
      return [chat];
    }).sort((a, b) => Number(a.archived) - Number(b.archived) || a.title.localeCompare(b.title));
  };
  return {read, resolve, remember, list, add, remove, related, snapshot};
}
