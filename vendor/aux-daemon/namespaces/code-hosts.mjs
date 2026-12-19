import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {checksState} from './code-pull-requests.mjs';

const URL_FORM = /^[a-z][a-z\d+.-]*:\/\//i, SCP_FORM = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/;

/** The host a remote's address is on: its kind, web address, and the repository's path there (GitLab's may be nested
 * in groups). `gitlabHosts` names self-hosted GitLab servers that don't say so in their name (glab's own list). */
export function parseRemote(remote, {gitlabHosts = []} = {}) {
  const text = String(remote ?? '').trim();
  let host, port = '', web = true, repository;
  if (URL_FORM.test(text)) {
    const url = URL.parse(text);
    if (!url || !['https:', 'http:', 'ssh:', 'git+ssh:', 'ssh+git:', 'git:'].includes(url.protocol)) return null;
    host = url.hostname.toLowerCase();
    web = url.protocol === 'https:' || url.protocol === 'http:';
    port = web ? url.port : '';
    repository = decodeURIComponent(url.pathname);
  } else {
    const scp = SCP_FORM.exec(text);
    if (!scp) return null;
    [, host, repository] = scp;
    host = host.toLowerCase();
    web = false;
  }
  const parts = repository.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length < 2 || parts.some(part => part === '.' || part === '..')) return null;
  if (!web && /^github(?:\.com)?-[\w-]+$/.test(host)) host = 'github.com';
  const kind = host === 'github.com' || /(?:^|\.)github\./.test(host) ? 'github'
    : host === 'bitbucket.org' ? 'bitbucket'
    : host === 'gitlab.com' || /(?:^|\.)gitlab\./.test(host) || gitlabHosts.includes(host) ? 'gitlab' : null;
  if (!kind || (kind !== 'gitlab' && parts.length !== 2)) return null;
  const site = port ? `${host}:${port}` : host, repositoryPath = parts.join('/');
  return {kind, host: site, path: repositoryPath, owner: parts.slice(0, -1).join('/'), name: parts.at(-1), url: `https://${site}/${repositoryPath}`};
}

/** The self-hosted GitLab servers the person signed glab in to, from glab's own config (read, never written). */
export function glabHosts(env = process.env) {
  const folder = env.GLAB_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), 'glab-cli');
  let text;
  try { text = readFileSync(path.join(folder, 'config.yml'), 'utf8'); } catch { return []; }
  const hosts = [], lines = text.split('\n');
  const start = lines.findIndex(line => /^hosts:\s*$/.test(line));
  if (start < 0) return [];
  let indent = null;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const depth = /^\s*/.exec(line)[0].length;
    if (depth === 0) break;
    indent ??= depth;
    const key = depth === indent && /^\s*([\w.-]+(?::\d+)?):\s*$/.exec(line)?.[1];
    if (key) hosts.push(key.toLowerCase());
  }
  return hosts;
}

// ---- The card's model, from each host's own replies

const GITLAB_STATUS = {success: 'success', failed: 'failure', canceled: 'cancelled', canceling: 'cancelled', skipped: 'skipped', manual: 'action-required',
  running: 'pending', pending: 'pending', created: 'pending', preparing: 'pending', waiting_for_resource: 'pending', waiting_for_callback: 'pending', scheduled: 'pending'};
const BITBUCKET_STATUS = {SUCCESSFUL: 'success', FAILED: 'failure', STOPPED: 'cancelled', INPROGRESS: 'pending'};

/** A GitLab pipeline job as one check; a job allowed to fail is advisory. */
export const gitlabCheck = job => ({name: job.name || job.stage || 'job', url: job.web_url ?? null, status: GITLAB_STATUS[job.status] ?? 'failure',
  ...(typeof job.allow_failure === 'boolean' ? {required: !job.allow_failure} : {})});
/** A Bitbucket commit status as one check. */
export const bitbucketCheck = status => ({name: status.name || status.key || 'check', url: status.url ?? null, status: BITBUCKET_STATUS[status.state] ?? 'failure'});

/** A GitLab merge request (`/merge_requests/:iid`) as the card shows a pull request. `unresolved`: its open threads. */
export function gitlabPullRequest(mr, {unresolved} = {}) {
  const pipeline = mr.head_pipeline ?? mr.pipeline;
  const state = mr.state === 'opened' ? (mr.draft || mr.work_in_progress ? 'draft' : 'open') : mr.state === 'merged' ? 'merged' : 'closed';
  return {number: mr.iid, ...(mr.title ? {title: mr.title} : {}), state, url: mr.web_url, checks: checksState(pipeline ? [gitlabCheck({name: 'pipeline', ...pipeline})] : []),
    ...(mr.detailed_merge_status === 'not_approved' ? {review: 'review-required'} : {}), ...(typeof unresolved === 'number' ? {unresolvedComments: unresolved} : {})};
}
/** A Bitbucket pull request as the card shows one, with its commit statuses as its checks. */
export function bitbucketPullRequest(pr, statuses = []) {
  const state = pr.state === 'OPEN' ? (pr.draft ? 'draft' : 'open') : pr.state === 'MERGED' ? 'merged' : 'closed';
  return {number: pr.id, ...(pr.title ? {title: pr.title} : {}), state, url: pr.links?.html?.href, checks: checksState(statuses.map(bitbucketCheck)),
    ...(typeof pr.task_count === 'number' ? {unresolvedComments: pr.task_count} : {})};
}

/** Threads a person can resolve and hasn't yet: GitLab's unresolved discussions. */
export const unresolvedThreads = discussions => discussions.filter(thread => thread.notes?.some(note => note.resolvable && !note.resolved)).length;
const edited = (created, updated) => updated && updated !== created ? updated : null;
/** Each GitLab discussion note a person wrote, as a watch's remark. */
export const gitlabRemarks = (discussions, url) => discussions.flatMap(thread => thread.notes ?? []).filter(note => !note.system).map(note => ({
  id: String(note.id), author: {login: note.author?.username ?? null}, body: note.body ?? '', createdAt: note.created_at, editedAt: edited(note.created_at, note.updated_at),
  path: note.position?.new_path ?? null, url: `${url}#note_${note.id}`, reviewState: null}));
/** Each Bitbucket pull request comment, as a watch's remark. */
export const bitbucketRemarks = comments => comments.filter(comment => !comment.deleted).map(comment => ({
  id: String(comment.id), author: {login: comment.user?.nickname ?? comment.user?.display_name ?? null}, body: comment.content?.raw ?? '',
  createdAt: comment.created_on, editedAt: edited(comment.created_on, comment.updated_on), path: comment.inline?.path ?? null,
  url: comment.links?.html?.href ?? null, reviewState: null}));

export const gitlabIssue = issue => ({number: issue.iid, title: issue.title, url: issue.web_url, state: issue.state === 'opened' ? 'OPEN' : 'CLOSED'});
export const bitbucketIssue = issue => ({number: issue.id, title: issue.title, url: issue.links?.html?.href,
  state: ['new', 'open', 'on hold'].includes(issue.state) ? 'OPEN' : 'CLOSED'});

/** A pasted pull or merge request address on GitLab or Bitbucket: its host and repository, and its number. */
export function parseHostTask(value, {gitlabHosts = []} = {}) {
  const url = URL.parse(String(value ?? '').trim());
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.host.toLowerCase(), segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (host === 'bitbucket.org') {
    const [workspace, name, kind, number] = segments;
    return kind === 'pull-requests' && /^[1-9]\d{0,9}$/.test(number ?? '') ? {kind: 'bitbucket', host, owner: workspace, name, path: `${workspace}/${name}`, number: Number(number)} : null;
  }
  const at = segments.indexOf('-');
  const gitlab = host === 'gitlab.com' || /(?:^|\.)gitlab\./.test(url.hostname) || gitlabHosts.includes(host);
  if (!gitlab || at < 2 || segments[at + 1] !== 'merge_requests' || !/^[1-9]\d{0,9}$/.test(segments[at + 2] ?? '')) return null;
  const repository = segments.slice(0, at);
  return {kind: 'gitlab', host, owner: repository.slice(0, -1).join('/'), name: repository.at(-1), path: repository.join('/'), number: Number(segments[at + 2])};
}
