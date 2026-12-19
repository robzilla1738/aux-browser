import {createBitbucket} from './code-hosts-bitbucket.mjs';
import {createGitLab} from './code-hosts-gitlab.mjs';
import {glabHosts, parseHostTask, parseRemote} from './code-hosts.mjs';

const STATUS_MS = 30_000, PENDING_MS = 15_000;

/** `run` and `git` from code-git.mjs; `fetch` reaches Bitbucket. Answers for the repository at `root`. */
export function createCodeHosts({run, git, fetch = globalThis.fetch, env = () => process.env}) {
  const clients = {gitlab: createGitLab({run}), bitbucket: createBitbucket({run, fetch})};
  const found = new Map(), statuses = new Map();
  /** The host of the repository's `origin` (else its first remote), or null. */
  const of = async root => {
    const hit = found.get(root);
    if (hit && Date.now() - hit.at < STATUS_MS) return hit.host;
    const remotes = (await git(root, ['remote'])).stdout.split('\n').map(name => name.trim()).filter(Boolean);
    const name = remotes.includes('origin') ? 'origin' : remotes[0];
    const address = name ? (await git(root, ['remote', 'get-url', name])).stdout.trim() : '';
    const host = address ? parseRemote(address, {gitlabHosts: glabHosts(env())}) : null;
    found.set(root, {host, at: Date.now()});
    return host;
  };
  const client = host => {
    const hosted = host && clients[host.kind];
    if (!hosted) throw new Error('This repository isn’t on GitLab or Bitbucket.');
    return hosted;
  };
  /** Whether Aux can speak to the host here: glab installed, or a Bitbucket login in git. */
  const ready = (root, host) => client(host).ready(root, host);
  /** The pull or merge request for `branch`, kept a little while (less while its checks run). */
  const pullRequest = async (root, host, branch) => {
    const id = `${host.url}\0${branch}`, hit = statuses.get(id);
    if (hit && Date.now() - hit.at < (hit.pr?.checks === 'pending' ? PENDING_MS : STATUS_MS)) return hit.pr;
    const pr = await client(host).pullRequest(root, host, branch);
    statuses.set(id, {pr, at: Date.now()});
    return pr;
  };
  const forget = (host, branch) => statuses.delete(`${host.url}\0${branch}`);
  const create = async (root, host, input) => {
    const made = await client(host).create(root, host, input);
    forget(host, input.branch);
    return made;
  };
  /** A pasted link's pull or merge request, as a chat's pull request link (code-pr-links.mjs). */
  const resolveLink = async (root, url) => {
    const task = parseHostTask(url, {gitlabHosts: glabHosts(env())});
    if (!task) return null;
    return client(task).link(root, task);
  };
  return {of, ready, pullRequest, forget, create, resolveLink, read: watch => client(watch.host).read(watch),
    issues: (root, host, options) => client(host).issues(root, host, options), issue: (root, host, number) => client(host).issue(root, host, number)};
}
