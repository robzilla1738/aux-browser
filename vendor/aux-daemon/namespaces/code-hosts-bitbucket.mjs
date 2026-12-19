/** Bitbucket Cloud through its REST API 2.0, as the person: with the bitbucket.org login git already keeps (its
 * credential helper: the macOS keychain, Git Credential Manager), asked without ever prompting and never changed.
 * Pull requests, their commit statuses and comments, issues where the repository has a tracker; in the card's model
 * (code-hosts.mjs). */
import {bitbucketCheck, bitbucketIssue, bitbucketPullRequest, bitbucketRemarks} from './code-hosts.mjs';

const API = 'https://api.bitbucket.org/2.0', LOGIN_MS = 300_000;
const quoted = text => `"${String(text).replace(/["\\]/g, '\\$&')}"`;
const ISSUE_STATES = {open: ['new', 'open', 'on hold'], closed: ['resolved', 'duplicate', 'invalid', 'wontfix', 'closed']};

export function createBitbucket({run, fetch}) {
  let login = null;
  /** git's bitbucket.org login: no prompt, no askpass, no Credential Manager window. */
  const credentials = root => {
    if (!login || Date.now() - login.at > LOGIN_MS) login = {at: Date.now(), value: run('git', ['-c', 'core.askPass=', 'credential', 'fill'], {cwd: root, timeout: 15_000,
      input: 'protocol=https\nhost=bitbucket.org\n\n', env: {GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never'}}).then(result => {
      const fields = Object.fromEntries(result.stdout.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      return result.code === 0 && fields.username && fields.password ? {username: fields.username, password: fields.password} : null;
    })};
    return login.value;
  };
  const api = async (root, endpoint, {method = 'GET', body} = {}) => {
    const auth = await credentials(root);
    if (!auth) throw new Error('Git has no Bitbucket login for Aux to use. Push to bitbucket.org over HTTPS once so git keeps it.');
    const response = await fetch(`${API}${endpoint}`, {method, signal: AbortSignal.timeout(30_000), headers: {
      Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`, Accept: 'application/json',
      ...(body ? {'Content-Type': 'application/json'} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
    const text = await response.text();
    let reply = null;
    try { reply = text ? JSON.parse(text) : null; } catch {}
    if (response.status === 401) login = null;
    if (!response.ok) throw Object.assign(new Error(response.status === 401 ? 'Bitbucket didn’t accept git’s login for bitbucket.org.'
      : reply?.error?.message || `Bitbucket answered ${response.status}.`), {status: response.status});
    return reply;
  };
  const repository = host => `/repositories/${host.path}`;
  const pullRequest = (root, host, number) => Promise.all([
    api(root, `${repository(host)}/pullrequests/${number}`),
    api(root, `${repository(host)}/pullrequests/${number}/statuses?pagelen=50`).then(page => page?.values ?? []),
  ]);
  let viewer = null;
  return {
    ready: async root => !!await credentials(root),
    async pullRequest(root, host, branch) {
      const states = ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'].map(state => `state=${state}`).join('&');
      const page = await api(root, `${repository(host)}/pullrequests?q=${encodeURIComponent(`source.branch.name=${quoted(branch)}`)}&${states}&sort=-updated_on&pagelen=5`);
      const chosen = page?.values?.find(pr => pr.state === 'OPEN') ?? page?.values?.[0];
      if (!chosen) return null;
      const [pr, statuses] = await pullRequest(root, host, chosen.id);
      return bitbucketPullRequest(pr, statuses);
    },
    async create(root, host, {branch, base, title, body, draft}) {
      const pr = await api(root, `${repository(host)}/pullrequests`, {method: 'POST', body: {title, description: body ?? '', draft: !!draft,
        source: {branch: {name: branch}}, destination: {branch: {name: base}}}});
      return {number: pr.id, url: pr.links?.html?.href};
    },
    /** A watched pull request as the watch reads one (code-pull-request-watch.mjs). Bitbucket doesn't say whether it
     * would merge cleanly, so that stays unknown. */
    async read({root, host, number}) {
      const [[pr, statuses], comments] = await Promise.all([pullRequest(root, host, number),
        api(root, `${repository(host)}/pullrequests/${number}/comments?pagelen=100&sort=-updated_on`).then(page => page?.values ?? [])]);
      viewer ??= api(root, '/user').then(user => user?.nickname ?? user?.username ?? null, () => null);
      return {state: pr.state === 'OPEN' ? 'OPEN' : pr.state === 'MERGED' ? 'MERGED' : 'CLOSED', url: pr.links?.html?.href, baseBranch: pr.destination?.branch?.name,
        remarks: bitbucketRemarks(comments),
        detail: {capabilities: {checksAlwaysReport: false}, headSha: pr.source?.commit?.hash ?? null, checks: statuses.map(bitbucketCheck), reviewRequired: false,
          mergeability: 'unknown', viewer: await viewer, author: pr.author ? {login: pr.author.nickname ?? pr.author.display_name} : null}};
    },
    /** The repository's issues, or null when it has no issue tracker. */
    async issues(root, host, {query: search, state = 'open'} = {}) {
      const filters = [...ISSUE_STATES[state] ? [`(${ISSUE_STATES[state].map(name => `state=${quoted(name)}`).join(' OR ')})`] : [],
        ...search ? [`title ~ ${quoted(search)}`] : []];
      try {
        const page = await api(root, `${repository(host)}/issues?${filters.length ? `q=${encodeURIComponent(filters.join(' AND '))}&` : ''}sort=-updated_on&pagelen=50`);
        return (page?.values ?? []).map(bitbucketIssue);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    issue: async (root, host, number) => bitbucketIssue(await api(root, `${repository(host)}/issues/${number}`)),
    async link(root, task) {
      const pr = await api(root, `${repository(task)}/pullrequests/${task.number}`);
      const repositoryId = pr.destination?.repository?.uuid ?? task.path;
      return {provider: 'bitbucket', host: task.host, owner: task.owner, repository: task.name, number: pr.id, repositoryId,
        pullRequestId: `${repositoryId}/${pr.id}`, title: pr.title ?? '', url: pr.links?.html?.href, login: null};
    },
  };
}
