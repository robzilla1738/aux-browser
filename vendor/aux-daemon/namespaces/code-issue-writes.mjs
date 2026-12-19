// The agent and Code Card use one plan for GitHub issue changes.
import {createHash} from 'node:crypto';
import {githubBase, parseGitHubRemote, parseGitHubTask} from './code-github.mjs';

const namesFor = (flag, names) => (names ?? []).map(name => `--${flag}="${name.replaceAll('"', '""')}"`);
const verbs = {create: 'Open', edit: 'Edit', comment: 'Comment on', close: 'Close', reopen: 'Reopen'};
const past = {create: 'Opened', edit: 'Updated', comment: 'Commented on', close: 'Closed', reopen: 'Reopened'};
const locator = address => `${address.owner}/${address.name}`;

export function createIssueWrites({github, git, gh, ghJson, refuse, repoOf, gitHubContext, outward}) {
  const targetOf = async (root, context) => {
    const wanted = context.target?.base ?? await githubBase(root, git);
    if (!wanted) throw refuse('PRECONDITION_FAILED', 'This chat needs a GitHub repository to manage issues.');
    const env = await github.pinEnvironment(root, context.env);
    const pinned = {env};
    const [repo, viewer] = await Promise.all([
      ghJson(root, ['api', '--hostname', wanted.host, `repos/${locator(wanted)}`], 12_000, pinned),
      ghJson(root, ['api', '--hostname', wanted.host, 'user'], 12_000, pinned),
    ]);
    const base = parseGitHubRemote(repo.html_url ?? '');
    if (!base || base.host !== wanted.host || !repo.node_id || locator(base).toLowerCase() !== repo.full_name?.toLowerCase())
      throw refuse('PRECONDITION_FAILED', 'GitHub could not identify the repository.');
    if (!viewer.node_id || !viewer.login || (context.login && context.login.toLowerCase() !== viewer.login.toLowerCase()))
      throw refuse('PRECONDITION_FAILED', 'GitHub could not identify the selected account.');
    return {repository: locator(base), repoId: repo.node_id, login: viewer.login, viewerId: viewer.node_id, pinned: {env, target: {base}}};
  };
  const readIssue = async (root, target, number) => {
    if (!Number.isSafeInteger(number) || number < 1) throw refuse('BAD_REQUEST', 'Choose an issue.');
    const issue = await ghJson(root, ['issue', 'view', String(number), '--json', 'id,number,title,body,url,state,updatedAt,labels,assignees'], 15_000, target.pinned);
    const address = parseGitHubTask(issue.url ?? '');
    if (address?.kind !== 'issues' || address.host !== target.pinned.target.base.host || locator(address).toLowerCase() !== target.repository.toLowerCase() ||
        address.number !== number || issue.number !== number || !issue.id || !issue.updatedAt)
      throw refuse('CONFLICT', 'GitHub did not return this issue’s exact identity.');
    return issue;
  };
  const plan = async ({accountId, chat, root, context, input, isUser}) => {
    const {action, number, reason, addLabels, removeLabels, addAssignees, removeAssignees} = input;
    if (!Object.hasOwn(verbs, action)) throw refuse('BAD_REQUEST', 'Choose an issue action.');
    if (!isUser) outward(chat, 'change issues');
    if (chat.archivedAt || chat.incognito) throw refuse('FORBIDDEN', 'Issue changes are unavailable in this chat.');
    const target = await targetOf(root, context);
    const issue = action === 'create' ? null : await readIssue(root, target, number);
    if (action === 'close' && issue.state !== 'OPEN' || action === 'reopen' && issue.state !== 'CLOSED')
      throw refuse('CONFLICT', 'GitHub already changed the state of this issue. Refresh and review it again.');
    const title = typeof input.title === 'string' ? input.title.trim() : undefined;
    const body = action === 'comment' ? input.body?.trim() : input.body;
    const fields = {}, args = ['issue', action, ...(issue ? [String(issue.number)] : [])];
    if (action === 'create' || action === 'edit') {
      if (title === '' || action === 'create' && !title) throw refuse('BAD_REQUEST', 'An issue needs a nonempty title.');
      if (title !== undefined && title !== issue?.title) { fields.title = title; args.push(`--title=${title}`); }
      if (action === 'create' || body !== undefined && body !== issue?.body) { fields.body = body ?? ''; args.push(`--body=${fields.body}`); }
      for (const [key, flag, entries] of [
        ['addLabels', action === 'create' ? 'label' : 'add-label', addLabels], ['removeLabels', 'remove-label', removeLabels],
        ['addAssignees', action === 'create' ? 'assignee' : 'add-assignee', addAssignees], ['removeAssignees', 'remove-assignee', removeAssignees],
      ]) {
        if (!entries?.length) continue;
        if (action === 'create' && key.startsWith('remove')) throw refuse('BAD_REQUEST', 'A new issue has no labels or assignees to remove.');
        fields[key] = entries;
        args.push(...namesFor(flag, entries));
      }
      if (action === 'edit' && !Object.keys(fields).length) throw refuse('BAD_REQUEST', 'Give at least one issue change.');
    } else if (action === 'comment') {
      if (!body) throw refuse('BAD_REQUEST', 'A comment needs a body.');
      fields.body = body;
      args.push(`--body=${body}`);
    } else if (action === 'close') {
      fields.reason = reason ?? 'completed';
      args.push(`--reason=${fields.reason}`);
    }
    const {repository, repoId, login, viewerId, pinned: {target: {base: {host}}}} = target;
    const revision = createHash('sha256').update(JSON.stringify([accountId, chat.id, chat.projectId, root, host, repoId, repository, viewerId, login,
      issue?.id, issue?.updatedAt, issue?.state, args])).digest('hex');
    const summary = {revision, host, repository, login, ...(issue ? {number: issue.number, title: issue.title} : {}), fields};
    return {summary, args, target, issue};
  };
  const argsFor = async (accountId, sessionId, input, isUser = true) => {
    const {session: chat, root} = await repoOf(accountId, sessionId);
    return {accountId, chat, root, input, isUser, context: await gitHubContext(accountId, chat, root)};
  };
  const detail = async (accountId, sessionId, number) => {
    const {root, context} = await argsFor(accountId, sessionId);
    return readIssue(root, await targetOf(root, context), number);
  };
  const preview = async (accountId, sessionId, input) => (await plan(await argsFor(accountId, sessionId, input))).summary;
  const publish = async (accountId, sessionId, input, revision, isUser = true) => {
    const fresh = await argsFor(accountId, sessionId, input, isUser);
    const {summary, args, target, issue} = await plan(fresh);
    if (summary.revision !== revision) throw refuse('CONFLICT', 'The GitHub repository, active login or issue changed. Review the issue action again.');
    let output;
    try {
      output = (await gh(fresh.root, args, undefined, target.pinned)).trim();
    } catch (error) {
      if (/timeout|timed out|connection reset|unexpected EOF|HTTP 5\d\d/i.test(error.message))
        throw refuse('TIMEOUT', 'GitHub did not confirm the issue change. Check the repository before trying again.');
      throw error;
    }
    const address = parseGitHubTask(output);
    const url = ['create', 'comment'].includes(input.action) && address?.kind === 'issues' &&
      address.host === summary.host && locator(address).toLowerCase() === target.repository.toLowerCase() ? output : issue?.url ?? '';
    return {url, ...(issue ? {number: issue.number} : {})};
  };
  const agent = async ({accountId, chat, root, input, ask, context}) => {
    const {summary} = await plan({accountId, chat, root, context, input, isUser: false});
    const {repository, login, number, title, fields, revision} = summary;
    const action = input.action;
    const heading = action === 'create' ? `Open an issue in ${repository} as @${login}: ${fields.title}` :
      `${verbs[action]} ${repository}#${number} as @${login}: ${title}`;
    const changes = [
      ...(action === 'edit' && fields.title !== undefined ? [`Title: ${fields.title}`] : []),
      ...(fields.body !== undefined ? [action === 'comment' ? fields.body : `Description:\n${fields.body || '(empty)'}`] : []),
      ...Object.entries({'Add labels': fields.addLabels, 'Remove labels': fields.removeLabels, Assign: fields.addAssignees, Unassign: fields.removeAssignees})
        .filter(([, list]) => list?.length).map(([label, list]) => `${label}: ${list.join(', ')}`),
      ...(fields.reason ? [`Reason: ${fields.reason}`] : []),
    ];
    await ask([heading, ...changes].join('\n'), {repository, login, ...(number ? {number} : {})});
    const result = await publish(accountId, chat.id, input, revision, false);
    return {text: `${past[action]} ${result.url || `the issue in ${repository}`}.`, details: {repository, ...result}};
  };
  return {detail, preview, publish, agent};
}
