/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {githubBase, parseGitHubRemote, parseGitHubTask, repositorySelector} from './code-github.mjs';

export const GITHUB_INBOX_VIEWS = ['reviews', 'failing', 'issues'];
export const GITHUB_INBOX_PROJECT_LIMIT = 20;
const pageSize = 25;
const criteria = {
  reviews: 'is:pr draft:false review-requested:@me',
  failing: 'is:pr author:@me status:failure',
  issues: 'is:issue assignee:@me',
};
const search = `
  query AuxGitHubInbox($owner: String!, $name: String!, $filter: String!, $first: Int!, $after: String) {
    viewer { id login }
    repository(owner: $owner, name: $name) { id nameWithOwner }
    search(query: $filter, type: ISSUE, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on PullRequest {
          id number title url state isDraft author { login } repository { id }
        }
        ... on Issue {
          id number title url state author { login } repository { id }
        }
      }
    }
  }`;

const addressOf = repository => `${repository.owner}/${repository.name}`;
const usableProject = project => project && !project.archivedAt;
const accountPref = (settings, accountId) => settings(accountId).get('githubInbox') ?? {};

/** `placeOf` (code-project-place.mjs): where a Project's repository is read, here or on its SSH host. */
export function createGitHubInbox({services, git, github, run, prLinks, refuse, placeOf = (_accountId, project) => ({root: project.workspacePath, git, here: project.workspacePath})}) {
  const getProject = (accountId, id) => services.ProjectStore?.get(accountId, id);
  const settings = services.settings;
  const config = accountId => {
    const saved = accountPref(settings, accountId);
    const projects = (services.ProjectStore?.list(accountId) ?? []).filter(usableProject).map(({id, name, color}) =>
      ({id, name, color, login: github.accountOf(accountId, {projectId: id})})).sort((a, b) => a.name.localeCompare(b.name));
    const active = new Set(projects.map(project => project.id));
    return {projects, chosen: (saved.projectIds ?? []).filter(id => active.has(id)), view: saved.view ?? 'reviews', projectLimit: GITHUB_INBOX_PROJECT_LIMIT};
  };
  const save = async (accountId, {view, projectIds}) => {
    if (projectIds?.some(id => !usableProject(getProject(accountId, id))))
      throw refuse('BAD_REQUEST', 'Choose active Projects from this Aux account.');
    await settings(accountId).setAsync('githubInbox', saved => ({
      ...saved, ...view && {view}, ...projectIds && {projectIds: [...new Set(projectIds)]},
    }));
    return config(accountId);
  };
  const readProject = async (accountId, projectId, view, related, more) => {
    const project = getProject(accountId, projectId);
    if (!usableProject(project)) return {projectId, error: 'unavailable'};
    // An SSH Project's remotes are read on its host; gh asks GitHub from here.
    const place = placeOf(accountId, project), preferred = github.accountOf(accountId, {projectId});
    if (!place) return {projectId, error: 'host'};
    const root = place.here;
    let repository = null;
    try {
      repository = place.root ? await githubBase(place.root, place.git) : null;
    } catch {
      if (place.host) return {projectId, error: 'host'};
    }
    if (!repository) return {projectId, error: 'repository'};
    const address = addressOf(repository);
    const env = await github.environment(root, preferred).catch(() => null);
    if (!env) return {projectId, repository: address, login: preferred, error: 'account'};
    // Resolve the exact base remote first so renamed repositories can be searched by their current name.
    const repoResponse = await run('gh', ['api', '--hostname', repository.host, `repos/${address}`], {cwd: root, env, timeout: 12_000});
    if (repoResponse.code !== 0) {
      const needsAccount = repoResponse.code === 127 || /gh auth login|requires authentication/i.test(repoResponse.stderr);
      return {projectId, repository: address, login: preferred, error: needsAccount ? 'account' : 'access'};
    }
    const repo = JSON.parse(repoResponse.stdout);
    const canonical = parseGitHubRemote(repo.html_url ?? '');
    if (!canonical || repo.full_name?.toLowerCase() !== addressOf(canonical).toLowerCase() || !repo.node_id)
      return {projectId, repository: address, login: preferred, error: 'access'};
    const nextAddress = addressOf(canonical);
    const filter = `repo:${nextAddress} is:open ${criteria[view]} sort:updated-desc`;
    const argumentsForSearch = ['api', 'graphql', '--hostname', canonical.host, '-f', `query=${search}`, '-f', `owner=${canonical.owner}`,
      '-f', `name=${canonical.name}`, '-f', `filter=${filter}`, '-F', `first=${pageSize}`];
    if (more) argumentsForSearch.push('-f', `after=${more.cursor}`);
    const result = await run('gh', argumentsForSearch, {cwd: root, env, timeout: 18_000});
    if (result.code !== 0) return {projectId, repository: nextAddress, login: preferred, error: 'search'};
    const {data, errors} = JSON.parse(result.stdout), viewer = data?.viewer;
    if (!viewer?.id || !viewer.login || preferred && preferred.toLowerCase() !== viewer.login.toLowerCase())
      return {projectId, repository: nextAddress, login: preferred, error: 'account'};
    const summary = {projectId, repository: nextAddress, login: viewer.login};
    if (data.repository?.id !== repo.node_id || data.repository.nameWithOwner?.toLowerCase() !== nextAddress.toLowerCase() ||
        errors?.length || !Array.isArray(data.search?.nodes)) return {...summary, error: 'search'};
    const scope = createHash('sha256').update(JSON.stringify([projectId, repo.node_id, nextAddress.toLowerCase(), viewer.id, view])).digest('hex');
    if (more && more.scope !== scope) return {...summary, error: 'changed'};
    const rows = [];
    for (const item of data.search.nodes) {
      const target = parseGitHubTask(item?.url ?? ''), kind = view === 'issues' ? 'issues' : 'pull';
      if (!target || target.kind !== kind || target.number !== item.number || item.repository?.id !== repo.node_id ||
          addressOf(target).toLowerCase() !== nextAddress.toLowerCase() || !item.id || item.state !== 'OPEN' ||
          item.__typename !== (kind === 'pull' ? 'PullRequest' : 'Issue')) continue;
      const link = {provider: 'github', host: target.host, repositoryId: repo.node_id, pullRequestId: item.id};
      rows.push({id: item.id, number: item.number, title: item.title, url: `https://${repositorySelector(target)}/${kind}/${item.number}`,
        author: item.author?.login ?? null, draft: !!item.isDraft, chats: kind === 'pull' ? related(link) : []});
    }
    const {pageInfo} = data.search;
    return {...summary, rows, scope, cursor: pageInfo?.hasNextPage ? pageInfo.endCursor ?? null : null};
  };
  const items = async (accountId, view, more) => {
    const chosen = config(accountId).chosen;
    if (more && !chosen.includes(more.projectId)) throw refuse('BAD_REQUEST', 'This Project is outside your GitHub inbox.');
    const ids = more ? [more.projectId] : chosen;
    if (!ids.length) return [];
    const related = prLinks.snapshot(accountId);
    const read = projectId => readProject(accountId, projectId, view, related, more).catch(() => ({projectId, error: 'search'}));
    const results = [];
    for (let index = 0; index < ids.length; index += 4) results.push(...await Promise.all(ids.slice(index, index + 4).map(read)));
    return results;
  };
  return {config, save, items};
}
