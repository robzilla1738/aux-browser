// Device-local Project repositories, a review selection per chat, and separately scoped worktree chats.
import {createHash} from 'node:crypto';
import {realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {nanoid} from '../own-layer/packages/aux.mjs';
import {git, ok} from './code-git.mjs';

export const MAX_REVIEW_REPOSITORIES = 256;
const MAX_FILES = 400, MAX_PATCH = 400_000;
const projectFolders = project => [project.workspacePath, ...(project.additionalFolders ?? [])];
const asFile = (name, state, previous, untracked = false) => ({
  path: name, status: state.includes('U') ? 'conflict' : state.includes('D') ? 'deleted' : previous ? 'renamed' :
    state.includes('A') || untracked ? 'added' : 'modified', ...(previous ? {from: previous} : {}), ...(untracked ? {untracked} : {}),
});

export function reviewStatus(output) {
  const entries = output.split('\0'), files = [];
  let branch, head;
  for (let index = 0; index < entries.length; index++) {
    const row = entries[index];
    if (row.startsWith('# branch.head ')) branch = row.slice(14);
    else if (row.startsWith('# branch.oid ')) head = row.slice(13);
    else if (row.startsWith('? ')) files.push(asFile(row.slice(2), 'A', undefined, true));
    else {
      const raw = /^(1|2|u) (\S+) (?:\S+ ){6}([\s\S]+)$/.exec(row);
      if (!raw) continue;
      const [, kind, status, name] = raw;
      if (kind === '2') {
        const split = /^(?:R|C)\d+ ([\s\S]+)$/.exec(name);
        const previous = entries[++index];
        if (split) files.push(asFile(split[1], status, previous));
      } else if (kind === 'u') {
        const split = /^\S+ \S+ ([\s\S]+)$/.exec(name);
        if (split) files.push(asFile(split[1], 'U'));
      } else files.push(asFile(name, status));
    }
  }
  return {branch: branch === '(detached)' ? null : branch ?? null, head: head === '(initial)' ? null : head ?? null, files};
}

async function checkout(directory) {
  if (!directory || !path.isAbsolute(directory)) return null;
  try {
    // This is the actual common directory, outside the scratch view Git uses to answer --show-toplevel.
    const [reportedRoot, commonDir] = (await Promise.all([
      ok(directory, ['rev-parse', '--show-toplevel']), ok(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ])).map(value => value.replace(/\n$/, ''));
    const root = realpathSync(reportedRoot), common = realpathSync(path.resolve(root, commonDir));
    const {dev, ino} = statSync(common, {bigint: true}), identity = `${dev}:${ino}`;
    const id = createHash('sha256').update(JSON.stringify([root, identity])).digest('hex');
    return {id, root, common, identity, name: path.basename(root)};
  } catch {
    return null;
  }
}

async function workspaceChanges(repo) {
  return reviewStatus(await ok(repo.root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=dirty']));
}

export function createProjectRepositoryReview({store, projects, sessions, worktrees, turns, agentBusy, sessionOf, refuse}) {
  const opening = new Map();
  const linkKey = (projectId, repo) => createHash('sha256').update(JSON.stringify([projectId, repo.identity])).digest('hex');
  const scope = (accountId, sessionId) => {
    const chat = sessionOf(accountId, sessionId), project = chat.projectId ? projects?.get(accountId, chat.projectId) : null;
    if (!store || !project || chat.incognito || chat.ephemeral || project.archivedAt)
      throw refuse('PRECONDITION_FAILED', 'Repository review needs an active Project on this Mac.');
    return {chat, project};
  };
  const state = (accountId, sessionId, given) => {
    const current = scope(accountId, sessionId);
    if (given && (given.project.id !== current.project.id || given.chat.cwd !== current.chat.cwd ||
      JSON.stringify(projectFolders(given.project)) !== JSON.stringify(projectFolders(current.project))))
      throw refuse('CONFLICT', 'This chat changed Projects or checkouts. Open repository review again.');
    const saved = store.read(accountId);
    const choice = saved.chats?.[sessionId];
    return {...current, entries: saved.projects?.[current.project.id] ?? [], links: saved.worktreeChats ?? {},
      choices: choice?.projectId === current.project.id ? choice.ids : ['primary']};
  };
  const choices = async (accountId, sessionId) => {
    const current = state(accountId, sessionId);
    const active = current.chat.cwd ?? current.project.workspacePath;
    const folders = [...new Set([active, ...projectFolders(current.project)])];
    const checkouts = new Map();
    for (let index = 0; index < folders.length; index += 4) {
      const batch = folders.slice(index, index + 4);
      const resolved = await Promise.all(batch.map(checkout));
      batch.forEach((folder, idx) => checkouts.set(folder, resolved[idx]));
    }
    const primary = checkouts.get(active);
    const configured = projectFolders(current.project).map(folder => checkouts.get(folder)).filter(Boolean);
    const primaryName = primary && [...configured, ...current.entries].find(entry => entry.identity === primary.identity)?.name;
    const seen = new Set(primary ? [primary.identity] : []);
    const unique = entry => {
      if (seen.has(entry.identity)) return false;
      seen.add(entry.identity);
      return true;
    };
    const candidates = [...primary ? [{...primary, id: 'primary', checkoutId: primary.id, name: primaryName ?? primary.name}] : [],
      ...configured.filter(unique), ...current.entries.filter(unique).map(entry => ({...entry, canRemove: true}))];
    state(accountId, sessionId, current);
    return {...current, candidates};
  };
  const verifyProject = (current, expected) => {
    if (expected && current.project.id !== expected) throw refuse('CONFLICT', 'The chat changed Projects. Open repository review again.');
  };
  const projectState = async (accountId, sessionId, expectedProject) => {
    const current = await choices(accountId, sessionId);
    verifyProject(current, expectedProject);
    const {candidates, choices: chosen, links, project, entries} = current;
    return {repositories: candidates.map(repo => {
      const {id, name, root, canRemove} = repo, link = links[linkKey(project.id, repo)];
      const linked = link?.ready && sessions.get(accountId, link.chatId);
      return {id, name, root, checkoutId: repo.checkoutId ?? id, canRemove: !!canRemove, primary: id === 'primary', selected: chosen.includes(id),
        worktreeChatId: linked && !linked.archivedAt && linked.cwd === link.target && linked.projectId === project.id ? linked.id : null};
    }), limit: MAX_REVIEW_REPOSITORIES, additionalCount: entries.length};
  };
  const add = async (accountId, sessionId, root) => {
    const current = await choices(accountId, sessionId), found = await checkout(root);
    if (!found) throw refuse('BAD_REQUEST', 'Choose a folder in a Git repository.');
    state(accountId, sessionId, current);
    if (!current.candidates.some(entry => entry.identity === found.identity)) store.update(accountId, saved => {
      const existing = saved.projects?.[current.project.id] ?? [];
      if (existing.some(entry => entry.identity === found.identity)) return saved;
      if (existing.length >= MAX_REVIEW_REPOSITORIES) throw refuse('BAD_REQUEST', 'This Project has reached its additional repository limit.');
      return {...saved, projects: {...saved.projects, [current.project.id]: [...existing, found]}};
    });
    return projectState(accountId, sessionId);
  };
  const remove = async (accountId, sessionId, id) => {
    const {project, entries} = state(accountId, sessionId);
    if (!entries.some(entry => entry.id === id)) throw refuse('BAD_REQUEST', 'Change the Project workspace to replace its primary checkout.');
    store.update(accountId, saved => {
      const entries = saved.projects?.[project.id] ?? [];
      const chats = Object.fromEntries(Object.entries(saved.chats ?? {}).map(([key, chat]) =>
        [key, chat.projectId === project.id ? {...chat, ids: chat.ids.filter(repo => repo !== id)} : chat]));
      return {...saved, projects: {...saved.projects, [project.id]: entries.filter(entry => entry.id !== id)}, chats};
    });
    return projectState(accountId, sessionId);
  };
  const select = async (accountId, sessionId, ids, expectedProject) => {
    const current = await choices(accountId, sessionId), selected = [...new Set(ids)];
    verifyProject(current, expectedProject);
    if (selected.some(id => !current.candidates.some(candidate => candidate.id === id)))
      throw refuse('BAD_REQUEST', 'Choose repositories from this Project.');
    store.update(accountId, saved => ({...saved, chats: {...saved.chats, [sessionId]: {projectId: current.project.id, ids: selected}}}));
    return projectState(accountId, sessionId);
  };
  const verify = async candidate => {
    const actual = await checkout(candidate.root);
    if (!actual || actual.identity !== candidate.identity || actual.root !== candidate.root) throw refuse('CONFLICT', 'This checkout changed or moved. Re-add the repository to review it.');
    return actual;
  };
  const selectedRepository = (current, id, expected = {}) => {
    verifyProject(current, expected.projectId);
    const candidate = current.choices.includes(id) && current.candidates.find(repo => repo.id === id);
    if (!candidate) throw refuse('FORBIDDEN', 'Choose a repository for this chat before reviewing or opening it.');
    if (expected.checkoutId && (candidate.checkoutId ?? candidate.id) !== expected.checkoutId)
      throw refuse('CONFLICT', 'The checkout changed. Open repository review again.');
    return candidate;
  };
  const openWorktree = async (accountId, sessionId, id, expected = {}) => {
    const current = await choices(accountId, sessionId), selected = selectedRepository(current, id, expected);
    const key = linkKey(current.project.id, selected), lock = `${accountId}:${key}`;
    const before = opening.get(lock) ?? Promise.resolve();
    const open = before.catch(() => {}).then(async () => {
      // Resolve again after waiting. A moved chat or a replaced/unselected repository cannot create a checkout.
      const validate = async () => {
        const latest = await choices(accountId, sessionId);
        const candidate = selectedRepository(latest, id, expected);
        if (latest.chat.archivedAt || latest.project.id !== current.project.id || latest.chat.cwd !== current.chat.cwd ||
          candidate.identity !== selected.identity || candidate.root !== selected.root)
          throw refuse('CONFLICT', 'This Project chat or repository changed. Open repository review again.');
        return {latest, actual: await verify(candidate)};
      };
      const {latest, actual} = await validate(), previous = latest.links[key];
      const save = link => store.update(accountId, saved => ({...saved, worktreeChats: {...saved.worktreeChats, [key]: link}}));
      const existing = previous && sessions.get(accountId, previous.chatId);
      if (existing && !existing.archivedAt) {
        if (expected.head && previous.start !== expected.head)
          throw refuse('CONFLICT', 'A worktree chat already exists from another revision. Reopen it from repository review.');
        if (existing.projectId !== latest.project.id || existing.cwd !== previous.target || !await worktrees.sameProjectWorktree(previous))
          throw refuse('CONFLICT', 'The linked worktree chat moved. You can find it in Project chats.');
        if (!previous.ready) save({...previous, ready: true});
        return {chatId: existing.id};
      }
      if (expected.checkoutId && !expected.head)
        throw refuse('CONFLICT', 'The linked worktree chat is no longer active. Review the repository again to open a new one.');
      if (agentBusy(accountId, latest.chat)) throw refuse('PRECONDITION_FAILED', 'Stop this chat’s agent before creating a Project worktree.');
      let intent = previous && !previous.ready && !existing ? previous : null;
      if (intent && expected.head && intent.start !== expected.head)
        throw refuse('CONFLICT', 'A worktree was already started from another revision. Check the repository’s worktree list.');
      if (!intent) {
        const start = await git(selected.root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
        if (start.code !== 0) throw refuse('PRECONDITION_FAILED', 'Make an initial commit before opening a worktree.');
        if (expected.head && start.stdout.trim() !== expected.head)
          throw refuse('CONFLICT', 'The starting revision changed. Review the repository again.');
        const base = (await git(selected.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim() || null;
        if ((await git(selected.root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).stdout !== start.stdout)
          throw refuse('CONFLICT', 'The starting revision changed. Open the worktree again.');
        const chatId = nanoid(), {common, identity} = actual;
        intent = {chatId, common, identity, start: start.stdout.trim(), base, branch: `aux/project-${chatId}`, target: path.join(common, 'aux-worktrees', chatId)};
        await validate();
        save(intent);
      }
      if (intent.common !== actual.common) throw refuse('CONFLICT', 'The Project worktree’s repository moved.');
      await worktrees.prepareProjectWorktree(selected.root, intent);
      if (!await turns.checkpointOf(intent.target, intent.chatId)
        && !await turns.takeCheckpoint(intent.target, intent.chatId, 'project worktree').made)
        throw refuse('PRECONDITION_FAILED', 'Aux could not take the worktree’s starting checkpoint. Try opening it again.');
      const {latest: {chat}} = await validate();
      if (agentBusy(accountId, chat)) throw refuse('PRECONDITION_FAILED', 'Stop this chat’s agent before creating a Project worktree.');
      sessions.insert(accountId, {
        id: intent.chatId, projectId: latest.project.id, cwd: intent.target, title: selected.name,
        model: chat.model, harnessId: chat.harnessId, permissionMode: chat.permissionMode,
      });
      save({...intent, ready: true});
      return {chatId: intent.chatId};
    });
    opening.set(lock, open);
    return open.finally(() => { if (opening.get(lock) === open) opening.delete(lock); });
  };
  const groups = async (accountId, sessionId, id, expected) => {
    const current = await choices(accountId, sessionId);
    const selected = id ? [selectedRepository(current, id, expected)] : current.candidates.filter(repo => current.choices.includes(repo.id));
    const results = [];
    for (let index = 0; index < selected.length; index += 4) {
      results.push(...await Promise.all(selected.slice(index, index + 4).map(async repo => {
        try {
          await verify(repo);
          const {branch, head, files} = await workspaceChanges(repo);
          return {id: repo.id, name: repo.name, branch, head, files: files.slice(0, MAX_FILES), total: files.length};
        } catch {
          return {id: repo.id, name: repo.name, error: true};
        }
      })));
    }
    const latest = state(accountId, sessionId, current);
    return {groups: results.filter(repo => latest.choices.includes(repo.id))};
  };
  const diff = async (accountId, sessionId, id, filePath, expected = {}) => {
    const current = await choices(accountId, sessionId);
    const repo = selectedRepository(current, id, expected);
    await verify(repo);
    const {files, head} = await workspaceChanges(repo);
    if (expected.head && head !== expected.head) throw refuse('CONFLICT', 'The starting revision changed. Review the repository again.');
    const file = files.find(row => row.path === filePath);
    const parts = filePath.split('/');
    if (!file || !filePath || path.isAbsolute(filePath) || parts.some(part => part === '..' || part === '.'))
      throw refuse('NOT_FOUND', 'This file is no longer changed in the selected repository.');
    const paths = [...file.from ? [file.from] : [], file.path].map(entry => `:(literal)${entry}`);
    let patch;
    if (file.untracked) {
      const absolute = path.join(repo.root, file.path), folder = path.relative(repo.root, realpathSync(path.dirname(absolute)));
      if (folder === '..' || folder.startsWith(`..${path.sep}`) || path.isAbsolute(folder))
        throw refuse('FORBIDDEN', 'This file’s folder is outside the selected checkout.');
      const result = await git(repo.root, ['diff', '--no-index', '--no-color', '--', '/dev/null', absolute]);
      if (result.code > 1 || result.code < 0) throw refuse('BAD_REQUEST', 'Git could not read this file.');
      patch = result.stdout;
    } else {
      const flags = ['diff', '--no-color', '--find-renames'];
      patch = head ? await ok(repo.root, [...flags, head, '--', ...paths]) :
        (await ok(repo.root, [...flags, '--cached', '--', ...paths])) + (await ok(repo.root, [...flags, '--', ...paths]));
    }
    await verify(repo);
    if (expected.head && (await git(repo.root, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() !== expected.head)
      throw refuse('CONFLICT', 'The starting revision changed. Review the repository again.');
    if (!state(accountId, sessionId, current).choices.includes(id))
      throw refuse('FORBIDDEN', 'This repository is no longer selected for this chat.');
    return {patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH};
  };
  return {projectState, add, remove, select, groups, diff, openWorktree};
}
