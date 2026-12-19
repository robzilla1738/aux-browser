import type {ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, rename, rmdir, rm} from 'node:fs/promises';
import path from 'node:path';
import type {ChatSpace} from '../chat-space.ts';
import {TRPCError} from '@trpc/server';
import {launch, settled, terminate} from '../provider-cli/process.mjs';

type Source = {remote: string; name: string; kind: 'repository' | 'branch' | 'file' | 'pull'; parts: string[]};
type Target = {kind: 'branch' | 'tag' | 'commit' | 'pull'; name: string; commit: string; fetchRef?: string; file?: string};
export type ClonePlan = {id: string; remote: string; name: string; projectId: string; destination: string; target: Target};
type OwnedPlan = ClonePlan & {accountId: number; expires: number; chatSpace: ChatSpace | undefined};
type CloneResult = {phase: 'complete'; projectId: string} | {phase: 'cancelled'};
type Command = (args: string[], options: {cwd?: string; signal: AbortSignal}) => Promise<string>;
type Projects = {get(accountId: number, id: string): {workspacePath: string} | undefined; getAvailableId(accountId: number, id: string): string; create(accountId: number, project: {id: string; name: string; workspacePath: string}, options?: {chatSpace: ChatSpace | undefined}): unknown};

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const KEEP_MS = 10 * 60 * 1000;
const bad = (message: string) => new TRPCError({code: 'BAD_REQUEST', message});
const unavailable = (message: string) => new TRPCError({code: 'PRECONDITION_FAILED', message});
const conflict = (message: string) => new TRPCError({code: 'CONFLICT', message});
const cancelled = (signal: AbortSignal) => signal.throwIfAborted();

export function githubCloneSource(value: string): Source {
  const url = URL.parse(value.trim());
  const route = url && /^\/([a-z\d-]{1,100})\/([a-z\d_.-]{1,100})(?:\/(.*))?$/i.exec(url.pathname);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || !route) {
    throw bad('Paste a GitHub repository, branch, file, or pull request link.');
  }
  const name = route[2]!.replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') throw bad('That is not a GitHub repository link.');
  const remote = `https://github.com/${route[1]}/${name}.git`;
  let parts: string[];
  try { parts = (route[3] || '').split('/').filter(Boolean).flatMap(part => decodeURIComponent(part).split('/')); }
  catch { throw bad('That GitHub link could not be read.'); }
  if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f\x7f]/.test(part))) throw bad('That GitHub link could not be read.');
  const [kind, ...rest] = parts;
  if (!kind) return {remote, name, kind: 'repository', parts: []};
  if (kind === 'tree' && rest.length) return {remote, name, kind: 'branch', parts: rest};
  if (kind === 'blob' && rest.length > 1) return {remote, name, kind: 'file', parts: rest};
  if (kind === 'pull' && /^[1-9]\d{0,9}$/.test(rest[0] ?? '')) return {remote, name, kind: 'pull', parts: [rest[0]!]};
  throw bad('Paste a GitHub repository, branch, file, or pull request link.');
}

export function checkoutFrom(source: Source, listing: string): Target {
  const refs = new Map<string, string>();
  let head: string | undefined;
  for (const row of listing.split('\n')) {
    const [value, ref] = row.split('\t');
    if (value?.startsWith('ref: ') && ref === 'HEAD') head = value.slice(5);
    if (ref && value && OID.test(value)) refs.set(ref, value);
  }
  if (source.kind === 'pull') {
    const number = source.parts[0]!, fetchRef = `refs/pull/${number}/head`, commit = refs.get(fetchRef);
    if (!commit) throw unavailable('GitHub did not return the pull request head.');
    return {kind: 'pull', name: number, commit, fetchRef};
  }
  if (source.kind === 'repository') {
    const commit = refs.get(head ?? '') ?? refs.get('HEAD');
    if (!commit) throw unavailable('The repository has no checkout to clone.');
    return head?.startsWith('refs/heads/') ? {kind: 'branch', name: head.slice(11), commit} : {kind: 'commit', name: commit, commit};
  }
  // Try the whole link first, then remove path components. GitHub allows slashes in branch and tag names.
  const last = source.kind === 'file' ? source.parts.length - 1 : source.parts.length;
  for (let count = last; count > 0; count--) {
    const name = source.parts.slice(0, count).join('/');
    const file = source.parts.slice(count).join('/');
    const branch = refs.get(`refs/heads/${name}`), tag = refs.get(`refs/tags/${name}^{}`) ?? refs.get(`refs/tags/${name}`);
    if (branch) return {kind: 'branch', name, commit: branch, ...(file ? {file} : {})};
    if (tag) return {kind: 'tag', name, commit: tag, ...(file ? {file} : {})};
    if (OID.test(name)) return {kind: 'commit', name, commit: name, ...(file ? {file} : {})};
  }
  throw unavailable('The branch or tag from this link was not found in the repository.');
}

const launchGit = launch as unknown as (file: string, args: string[], options: {cwd: string | undefined; env: NodeJS.ProcessEnv}) => ChildProcess;

export const runCloneGit: Command = async (args, {cwd, signal}) => {
  cancelled(signal);
  const child = launchGit('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never', ...args],
    {cwd, env: {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'}});
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout!.on('data', chunk => { if ((size += chunk.length) <= 8 * 1024 * 1024) chunks.push(chunk); });
  child.stderr!.resume();
  const abort = () => { void terminate(child); };
  signal.addEventListener('abort', abort, {once: true});
  if (signal.aborted) abort();
  const timer = setTimeout(abort, 8 * 60 * 1000);
  timer.unref();
  try {
    const result = await settled(child);
    cancelled(signal);
    if (result.exitCode !== 0 || size > 8 * 1024 * 1024) throw unavailable('Git could not finish this step. Check access to the repository and try again.');
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await terminate(child);
  }
};

export function createProjectCloner({accountTaskRoot, projects, write, command = runCloneGit}: {
  accountTaskRoot(accountId: number): string;
  projects: Projects;
  write<Result>(work: () => Promise<Result>): Promise<Result>;
  command?: Command;
}) {
  const plans = new Map<string, OwnedPlan>();
  const jobs = new Map<string, {controller: AbortController; result: Promise<CloneResult>}>();
  const completed = new Set<string>();
  const visible = ({accountId: _, expires: __, chatSpace: ___, ...plan}: OwnedPlan): ClonePlan => plan;
  function prune() {
    for (const [id, plan] of plans) if (plan.expires <= Date.now() && !jobs.has(id)) {plans.delete(id); completed.delete(id);}
  }
  async function inspect(accountId: number, value: string, chatSpace?: ChatSpace) {
    prune();
    const source = githubCloneSource(value);
    const refs = await command(['ls-remote', '--symref', '--', source.remote, 'HEAD', 'refs/heads/*', 'refs/tags/*',
      ...(source.kind === 'pull' ? [`refs/pull/${source.parts[0]}/head`] : [])], {signal: AbortSignal.timeout(20_000)});
    const target = checkoutFrom(source, refs);
    const stem = source.name.toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-+|-+$/g, '') || 'repository';
    const root = path.join(accountTaskRoot(accountId), 'projects');
    let projectId = projects.getAvailableId(accountId, stem), suffix = 2;
    while (existsSync(path.join(root, projectId))) projectId = projects.getAvailableId(accountId, `${stem}-${suffix++}`);
    const plan = {id: randomUUID(), accountId, chatSpace, expires: Date.now() + KEEP_MS, remote: source.remote, name: source.name, projectId, destination: path.join(root, projectId), target};
    plans.set(plan.id, plan);
    return visible(plan);
  }
  function owned(accountId: number, id: string, chatSpace?: ChatSpace) {
    prune();
    const plan = plans.get(id);
    if (!plan || plan.accountId !== accountId || plan.chatSpace?.key !== chatSpace?.key) throw new TRPCError({code: 'NOT_FOUND', message: 'Review the repository link again to refresh this clone plan.'});
    return plan;
  }
  async function perform(plan: OwnedPlan, signal: AbortSignal): Promise<CloneResult> {
    const root = path.dirname(plan.destination);
    await mkdir(root, {recursive: true});
    const staging = await mkdtemp(path.join(root, '.aux-project-clone-'));
    const workspace = path.join(staging, 'repository');
    try {
      await command(['clone', '--no-checkout', '--', plan.remote, workspace], {signal});
      if (plan.target.fetchRef) await command(['fetch', '--no-tags', 'origin', plan.target.fetchRef], {cwd: workspace, signal});
      // A validated commit is confirmed again before checkout. If a remote rewrote it, the plan is still exact.
      const object = (await command(['rev-parse', '--verify', `${plan.target.commit}^{commit}`], {cwd: workspace, signal})).trim();
      if (object.toLowerCase() !== plan.target.commit.toLowerCase()) throw unavailable('The checkout changed. Review the repository link again.');
      if (plan.target.file) await command(['cat-file', '-e', `${object}:${plan.target.file}`], {cwd: workspace, signal});
      const checkout = plan.target.kind === 'branch' ? ['checkout', '-B', plan.target.name, object] :
        plan.target.kind === 'pull' ? ['checkout', '-b', `pr-${plan.target.name}`, object] : ['checkout', '--detach', object];
      await command(checkout, {cwd: workspace, signal});
      if (plan.target.kind === 'branch') await command(['branch', '--set-upstream-to', `origin/${plan.target.name}`, '--', plan.target.name], {cwd: workspace, signal});
      cancelled(signal);
      cancelled(signal);
      if (projects.get(plan.accountId, plan.projectId)) throw conflict('This Project name is already in use. Review the link again.');
      // Reserve a new destination without replacing an existing file or directory.
      try { await mkdir(plan.destination, {mode: 0o700}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict('The Project destination is already in use. Review the link again.'); throw error; }
      const moved: string[] = [];
      try {
        for (const entry of await readdir(workspace)) {
          await rename(path.join(workspace, entry), path.join(plan.destination, entry));
          moved.push(entry);
        }
        cancelled(signal);
        projects.create(plan.accountId, {id: plan.projectId, name: plan.name, workspacePath: plan.destination}, {chatSpace: plan.chatSpace});
        return {phase: 'complete', projectId: plan.projectId};
      } catch (error) {
        if (projects.get(plan.accountId, plan.projectId)?.workspacePath === plan.destination) return {phase: 'complete', projectId: plan.projectId};
        await Promise.allSettled(moved.map(entry => rename(path.join(plan.destination, entry), path.join(workspace, entry))));
        await rmdir(plan.destination).catch(() => {});
        throw error;
      }
    } catch (error) {
      if (signal.aborted) return {phase: 'cancelled'};
      throw error;
    } finally {
      await rm(staging, {recursive: true, force: true});
    }
  }
  function start(accountId: number, id: string, chatSpace?: ChatSpace): Promise<CloneResult> {
    const plan = owned(accountId, id, chatSpace), active = jobs.get(id);
    if (active) return active.result;
    if (completed.has(id)) return Promise.resolve({phase: 'complete', projectId: plan.projectId});
    const controller = new AbortController();
    const result = write(() => perform(plan, controller.signal)).then(outcome => {
      if (outcome.phase === 'complete') completed.add(id);
      return outcome;
    }).finally(() => {jobs.delete(id);});
    jobs.set(id, {controller, result});
    return result;
  }
  function cancel(accountId: number, id: string, chatSpace?: ChatSpace) {
    owned(accountId, id, chatSpace);
    const job = jobs.get(id);
    job?.controller.abort();
    return {cancelled: !!job};
  }
  return {inspect, start, cancel};
}
