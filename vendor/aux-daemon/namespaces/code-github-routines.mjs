// GitHub check completions are data observed by the existing pull request watch on this Mac.
import {createHash} from 'node:crypto';
import {githubBase, parseGitHubRemote, parseGitHubTask} from './code-github.mjs';

const repoName = target => `${target.owner}/${target.name}`;
const accountName = login => login?.toLowerCase();

export function checkCompletionEvents(previous, checks, info) {
  const address = parseGitHubTask(info.url);
  if (!previous || address?.kind !== 'pull' || address.number !== info.number || !info.repositoryId || !info.pullRequestId ||
      !/^[\da-f]{40}$/.test(info.head ?? '') || !info.projectId || !info.login) return [];
  const old = new Set(previous.map(check => `${check.id}\0${check.outcome}`));
  return checks.flatMap(check => {
    if (!check.outcome || !Number.isFinite(Date.parse(check.at)) || old.has(`${check.id}\0${check.outcome}`)) return [];
    const id = createHash('sha256').update(JSON.stringify([info.repositoryId, info.pullRequestId, info.head, check.id, check.outcome])).digest('hex');
    return [{...info, id, kind: 'check', name: check.name, outcome: check.outcome, at: check.at}];
  });
}

/** `placeOf` (code-project-place.mjs): where a Project's repository is read, here or on its SSH host. A rule keeps the
 * Project's folder as it is stored (`root`, an SSH Project's host key), so a Project moved elsewhere disarms it. */
export function createGitHubRoutineTriggers({services, github, git, run, refuse, onSaved = () => {}, now = Date.now,
  placeOf = (_accountId, project) => ({root: project.workspacePath, git, here: project.workspacePath})}) {
  /** The Project's GitHub base repository where its repository is: null when it has none, refused when its host can't be reached. */
  const baseOf = async (accountId, project) => {
    const place = placeOf(accountId, project);
    if (!place) throw refuse('PRECONDITION_FAILED', 'This Project’s SSH host isn’t saved in Aux any more.');
    try {
      return {place, repository: await githubBase(place.root, place.git)};
    } catch (error) {
      if (place.host) throw refuse('PRECONDITION_FAILED', `Couldn’t reach ${place.host}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  };
  const registered = accountId => services.githubRoutines.rules(accountId);
  const available = (accountId, routineId) => {
    const routine = services.githubRoutines?.get(accountId, routineId);
    const project = routine?.projectId && services.ProjectStore?.get(accountId, routine.projectId);
    return project && !project.archivedAt ? {routine, project} : null;
  };
  const get = (accountId, routineId) => {
    const found = available(accountId, routineId);
    const rule = found?.routine.metadata?.githubTrigger;
    return {available: !!found, trigger: found && rule?.projectId === found.project.id ? {
      kind: rule.kind, outcome: rule.outcome, repository: rule.repository, login: rule.login, check: rule.check, branch: rule.branch, eventOnly: rule.eventOnly,
    } : null};
  };
  const save = async (accountId, routineId, trigger) => {
    const found = available(accountId, routineId);
    if (!found) throw refuse('PRECONDITION_FAILED', 'Choose a routine in an active Project on this Mac.');
    if (!trigger) return (services.githubRoutines.save(accountId, routineId, null), get(accountId, routineId));
    const {project} = found, root = project.workspacePath;
    const {place, repository} = await baseOf(accountId, project), here = place.here;
    if (!repository) throw refuse('PRECONDITION_FAILED', 'Choose a Project with a GitHub repository.');
    const expected = github.accountOf(accountId, {projectId: project.id});
    const env = await github.pinEnvironment(here, await github.environment(here, expected));
    const [repo, login] = await Promise.all([
      run('gh', ['api', '--hostname', repository.host, `repos/${repoName(repository)}`], {cwd: here, env, timeout: 12_000}),
      github.viewer(here, env),
    ]);
    const response = repo.code === 0 ? JSON.parse(repo.stdout) : null;
    const canonical = parseGitHubRemote(response?.html_url ?? '');
    if (!canonical || !response?.node_id || repoName(canonical).toLowerCase() !== response.full_name?.toLowerCase() ||
        !login || expected && accountName(expected) !== accountName(login)) throw refuse('PRECONDITION_FAILED', 'GitHub could not verify the Project’s repository or account.');
    const current = available(accountId, routineId);
    if (current?.project.id !== project.id || current.project.workspacePath !== root || github.accountOf(accountId, {projectId: project.id}) !== expected)
      throw refuse('CONFLICT', 'The Project changed while Aux verified GitHub. Try again.');
    const kind = trigger.kind ?? 'check';
    const restRepoId = Number.isSafeInteger(response.id) && response.id > 0 ? response.id : null;
    if (kind === 'pullRequestOpened' && !restRepoId) throw refuse('PRECONDITION_FAILED', 'GitHub did not identify this repository’s event feed.');
    const rule = {kind, projectId: project.id, repoId: response.node_id, restRepoId, repository: repoName(canonical),
      configuredRepository: repoName(repository).toLowerCase(), root, login, selectedAccount: expected, armedAt: now(),
      outcome: kind === 'check' ? trigger.outcome ?? 'failure' : null,
      check: kind === 'check' ? trigger.check?.trim() || null : null, branch: trigger.branch?.trim() || null, eventOnly: trigger.eventOnly === true};
    onSaved(rule);
    services.githubRoutines.save(accountId, routineId, rule);
    return get(accountId, routineId);
  };
  const usesProject = (accountId, projectId) => projectId && Object.values(registered(accountId)).some(rule => rule.kind === 'check' && rule.projectId === projectId);
  const opened = accountId => Object.values(registered(accountId)).filter(rule => rule.kind === 'pullRequestOpened');
  const current = async (accountId, rule) => {
    const matchesProject = () => {
      const project = services.ProjectStore?.get(accountId, rule.projectId);
      return project && !project.archivedAt && project.workspacePath === rule.root &&
        github.accountOf(accountId, {projectId: rule.projectId}) === rule.selectedAccount;
    };
    if (!matchesProject()) return false;
    const target = await baseOf(accountId, services.ProjectStore.get(accountId, rule.projectId)).then(found => found.repository);
    return target && repoName(target).toLowerCase() === rule.configuredRepository && matchesProject();
  };
  const deliver = async (accountId, event) => {
    for (const [routineId, rule] of Object.entries(registered(accountId))) {
      if (event.projectId !== rule.projectId || event.repositoryId !== rule.repoId || accountName(event.login) !== accountName(rule.login) ||
          (event.kind ?? 'check') !== rule.kind || rule.kind === 'check' && event.outcome !== rule.outcome ||
          rule.check && event.name !== rule.check || rule.branch && event.branch !== rule.branch ||
          Date.parse(event.at) < rule.armedAt) continue;
      const found = available(accountId, routineId);
      if (found?.project.id !== rule.projectId || found.routine.status !== 'active' || !await current(accountId, rule)) continue;
      if (JSON.stringify(registered(accountId)[routineId]) !== JSON.stringify(rule) ||
          available(accountId, routineId)?.project.workspacePath !== rule.root ||
          github.accountOf(accountId, {projectId: rule.projectId}) !== rule.selectedAccount) continue;
      await services.githubRoutines.run(accountId, routineId, event);
    }
  };
  return {get, save, usesProject, opened, current, deliver};
}
