/** GitLab (gitlab.com and self-hosted) through the person's own `glab` login: `glab api` against the REST API v4, so
 * GitLab sees the account they signed glab in to, on the server the repository is on. Merge requests, their pipeline
 * jobs and discussions, issues; in the card's model (code-hosts.mjs). */
import {gitlabCheck, gitlabIssue, gitlabPullRequest, gitlabRemarks, unresolvedThreads} from './code-hosts.mjs';

const READY_MS = 60_000;
const project = host => `projects/${encodeURIComponent(host.path)}`;
const query = fields => new URLSearchParams(Object.entries(fields).filter(([, value]) => value !== undefined && value !== '')).toString();

/** What glab said, as a sentence a person can act on. */
function failure(result) {
  const said = (result.stderr || result.stdout).trim();
  if (result.code === 127) return 'Install glab (brew install glab) to use GitLab from Aux.';
  if (/auth login|401|unauthori[sz]ed|not logged in|no token/i.test(said)) return 'Sign glab in to this GitLab (glab auth login), then try again.';
  const message = /"message":\s*(?:"([^"]+)"|\[\s*"([^"]+)")/.exec(said);
  return message?.[1] ?? message?.[2] ?? (said.split('\n').at(-1) || 'GitLab didn’t answer.');
}

export function createGitLab({run}) {
  let installed = null;
  const api = async (root, host, endpoint, {method, fields} = {}) => {
    const args = ['api', '--hostname', host.host, ...(method ? ['--method', method] : []),
      ...Object.entries(fields ?? {}).flatMap(([name, value]) => ['--raw-field', `${name}=${value}`]), endpoint];
    const result = await run('glab', args, {cwd: root, timeout: 30_000});
    if (result.code !== 0) throw Object.assign(new Error(failure(result)), {missing: /404|not found/i.test(result.stderr), forbidden: /403|forbidden/i.test(result.stderr)});
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  };
  const viewers = new Map();
  const viewer = async (root, host) => {
    if (!viewers.has(host.host)) viewers.set(host.host, api(root, host, 'user').then(user => user?.username ?? null, () => null));
    return viewers.get(host.host);
  };
  const mergeRequest = (root, host, number) => Promise.all([
    api(root, host, `${project(host)}/merge_requests/${number}`),
    api(root, host, `${project(host)}/merge_requests/${number}/discussions?per_page=100`),
  ]);
  return {
    ready: async () => {
      if (!installed || Date.now() - installed.at > READY_MS) installed = {at: Date.now(), value: run('glab', ['--version'], {timeout: 10_000}).then(result => result.code === 0)};
      return installed.value;
    },
    async pullRequest(root, host, branch) {
      const listed = await api(root, host, `${project(host)}/merge_requests?${query({source_branch: branch, order_by: 'updated_at', per_page: 5})}`) ?? [];
      const chosen = listed.find(mr => mr.state === 'opened') ?? listed[0];
      if (!chosen) return null;
      const [mr, discussions] = await mergeRequest(root, host, chosen.iid);
      return gitlabPullRequest(mr, {unresolved: unresolvedThreads(discussions ?? [])});
    },
    async create(root, host, {branch, base, title, body, draft}) {
      const mr = await api(root, host, `${project(host)}/merge_requests`, {method: 'POST',
        fields: {source_branch: branch, target_branch: base, title: draft && !/^draft:/i.test(title) ? `Draft: ${title}` : title, description: body ?? ''}});
      return {number: mr.iid, url: mr.web_url};
    },
    /** A watched merge request as the watch reads a pull request (code-pull-request-watch.mjs). */
    async read({root, host, number}) {
      const [mr, discussions] = await mergeRequest(root, host, number);
      const pipeline = mr.head_pipeline;
      const [jobs, login] = await Promise.all([pipeline ? api(root, host, `${project(host)}/pipelines/${pipeline.id}/jobs?per_page=100`) : [], viewer(root, host)]);
      return {state: mr.state === 'opened' ? 'OPEN' : mr.state === 'merged' ? 'MERGED' : 'CLOSED', url: mr.web_url, baseBranch: mr.target_branch,
        remarks: gitlabRemarks(discussions ?? [], mr.web_url),
        detail: {capabilities: {checksAlwaysReport: false}, headSha: mr.sha ?? null, checks: (jobs ?? []).map(gitlabCheck),
          reviewRequired: mr.detailed_merge_status === 'not_approved',
          mergeability: mr.has_conflicts ? 'conflicting' : mr.detailed_merge_status === 'mergeable' ? 'mergeable' : 'unknown',
          viewer: login, author: mr.author ? {login: mr.author.username} : null}};
    },
    /** The project's issues, or null where its issues are turned off. */
    async issues(root, host, {query: search, state = 'open'} = {}) {
      try {
        const listed = await api(root, host, `${project(host)}/issues?${query({state: {open: 'opened', closed: 'closed'}[state], search, order_by: 'updated_at', per_page: 50})}`);
        return (listed ?? []).map(gitlabIssue);
      } catch (error) {
        if (error.missing || error.forbidden) return null;
        throw error;
      }
    },
    issue: async (root, host, number) => gitlabIssue(await api(root, host, `${project(host)}/issues/${number}`)),
    async link(root, task) {
      const mr = await api(root, task, `${project(task)}/merge_requests/${task.number}`);
      return {provider: 'gitlab', host: task.host, owner: task.owner, repository: task.name, number: mr.iid, repositoryId: String(mr.project_id),
        pullRequestId: String(mr.id), title: mr.title ?? '', url: mr.web_url, login: null};
    },
  };
}
