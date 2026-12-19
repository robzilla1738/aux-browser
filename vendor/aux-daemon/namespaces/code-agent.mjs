/* See THIRD_PARTY.md for applicable source credits. */
import {createReviews} from './code-review.mjs';
import {createIssueWrites} from './code-issue-writes.mjs';
import {actionsJob, checkOf, checksState, failingPart, isFailedCheck, issueReferences, LOG_CHARS, LOG_LINES, stripAiCoAuthoredByTrailers, withReferences} from './code-pull-requests.mjs';
import {findGitHubPullRequest, githubBase, githubBranch, githubBranchFrom, repositoryFacts, repositorySelector} from './code-github.mjs';
import {defaultBase, githubRepo} from './code-git.mjs';

const ISSUES = 100;
/** Pull requests the composer's `#` list reads at a time: the newest, or GitHub's best matches for the words typed. */
const PULL_REQUESTS = 30;
const PR_ROW = 'number,title,url,state,isDraft,headRefName,baseRefName,author';
const quoted = value => `"${String(value ?? '').trim().replace(/\s+/g, ' ')}"`;
/** The part of a list `offset` and `limit` ask for (all of it by default), and a line saying which part it is when not all. */
function pageOf(list, {offset, limit} = {}) {
  const from = Math.min(list.length, Math.max(0, offset ?? 0)), to = limit === undefined ? list.length : Math.min(list.length, from + Math.max(0, limit));
  return {items: list.slice(from, to), part: from > 0 || to < list.length ? ` (${from + 1} to ${to} of ${list.length}; offset and limit read others)` : ''};
}
const who = person => person?.login ?? 'someone';
const words = value => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const listed = names => names.map(name => `- ${name}`).join('\n');
const PR_FIELDS = 'number,title,url,state,isDraft,author,body,headRefName,baseRefName,headRefOid,mergeable,reviewDecision,statusCheckRollup,comments,reviews';
const THREADS = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line comments(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{author{login} body}}}}}}}';
const THREAD_COMMENTS = 'query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{author{login} body}}}}}';
const CHECK_WORDS = {success: 'passed', failure: 'failed', pending: 'running', cancelled: 'cancelled', 'action-required': 'needs action', skipped: 'skipped', neutral: 'neutral'};
const MERGEABLE = {MERGEABLE: 'yes', CONFLICTING: 'no, it conflicts with its base'};

/** A pull request as the agent reads it: its state, head, checks, review, description, the latest comments and reviews,
 * and the review threads still open. */
export function pullRequestText(pr, threads, range = {}) {
  const checks = (pr.statusCheckRollup ?? []).map(checkOf), state = pr.isDraft && pr.state === 'OPEN' ? 'draft' : words(pr.state);
  const counts = Object.entries(Object.groupBy(checks, check => CHECK_WORDS[check.status])).map(([word, group]) => `${group.length} ${word}`).join(', ');
  const remarks = [...(pr.comments ?? []).map(comment => ({at: comment.createdAt, line: `- ${who(comment.author)}: ${quoted(comment.body)}`})),
    ...(pr.reviews ?? []).filter(review => review.body?.trim() || review.state !== 'COMMENTED')
      .map(review => ({at: review.submittedAt, line: `- ${who(review.author)} (${words(review.state)})${review.body?.trim() ? `: ${quoted(review.body)}` : ''}`}))]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const open = threads.filter(thread => !thread.isResolved), resolved = threads.length - open.length;
  return [`Pull request #${pr.number} (${state}): ${pr.title}`, `${pr.url}, by ${who(pr.author)}`,
    `Branch ${pr.headRefName} into ${pr.baseRefName}. Head ${pr.headRefOid}.`,
    `Mergeable: ${MERGEABLE[pr.mergeable] ?? 'not known yet'}. Review: ${pr.reviewDecision ? words(pr.reviewDecision) : 'none required'}.`,
    checks.length ? `Checks: ${counts}.\n${checks.map(check => `- ${check.name}: ${CHECK_WORDS[check.status]}${check.url ? ` ${check.url}` : ''}`).join('\n')}` : 'Checks: none reported.',
    ...pr.body?.trim() ? ['', 'Description:', pr.body.trim()] : [],
    ...remarks.length ? (({items, part}) => ['', `Comments and reviews${part}:`, ...items.map(remark => remark.line)])(pageOf(remarks, range)) : [],
    ...open.length || resolved ? ['', `Open review threads: ${open.length}${resolved ? ` (${resolved} resolved left out)` : ''}.`,
      ...open.map(thread => {
        const [first, ...replies] = thread.comments?.nodes ?? [], more = (thread.comments?.totalCount ?? 0) - 1 - replies.length;
        return [`- ${thread.path ?? 'the pull request'}${thread.line ? `:${thread.line}` : ''}${thread.isOutdated ? ' (outdated)' : ''}, ${who(first?.author)}: ${quoted(first?.body)}`,
          ...replies.map(reply => `  - ${who(reply.author)}: ${quoted(reply.body)}`), ...more > 0 ? [`  - and ${more} more`] : []].join('\n');
      })] : []].join('\n');
}

/** An issue as the agent reads it: its state, labels, body and comments (the part `range` asks for). */
export function issueText(issue, range = {}) {
  const comments = issue.comments ?? [], labels = (issue.labels ?? []).map(label => label.name).join(', '), {items, part} = pageOf(comments, range);
  return [`Issue #${issue.number} (${words(issue.state)}): ${issue.title}`, `${issue.url}, by ${who(issue.author)}${labels ? `. Labels: ${labels}` : ''}.`,
    '', String(issue.body ?? '').trim() || '(no description)',
    ...comments.length ? ['', `Comments${part}:`, ...items.map(comment => `- ${who(comment.author)}: ${quoted(comment.body)}`)] : []].join('\n');
}

/** `repoOf(accountId, sessionId)` is the chat and its repository; `startWatch`, `unwatch` and `watches` are the watch's
 * (code-pull-requests.mjs); `doCommit`, `doPush` and `doPullRequest` the Code card's own git actions. */
export function createAgentCode({services, run, git, refuse, key, notify, repo, repoOf, watches, startWatch, unwatch, baseOf,
  commitPreview, commitSelection, doCommit, doPush, doPullRequest, github}) {
  const gh = async (root, args, timeout = 30_000, context) => {
    const result = await github.command(root, context?.env, context?.target, args, timeout);
    if (result.code !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || `gh ${args.slice(0, 2).join(' ')} failed.`);
    return result.stdout;
  };
  const ghJson = async (root, args, timeout, context) => JSON.parse(await gh(root, args, timeout, context));
  /** A pull request's review threads, all of them, each with all its comments, through GraphQL's cursors. */
  const reviewThreads = async (root, owner, name, number, context) => {
    const graph = (query, fields) => ghJson(root, ['api', 'graphql', '-f', `query=${query}`,
      ...Object.entries(fields).flatMap(([key, value]) => [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`])], undefined, context);
    const threads = [];
    for (let after; ;) {
      const page = (await graph(THREADS, {owner, name, number, ...after ? {after} : {}})).data?.repository?.pullRequest?.reviewThreads;
      threads.push(...page?.nodes ?? []);
      if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break;
      after = page.pageInfo.endCursor;
    }
    for (const thread of threads)
      for (let more = thread.comments?.pageInfo; more?.hasNextPage && more.endCursor;) {
        const page = (await graph(THREAD_COMMENTS, {id: thread.id, after: more.endCursor})).data?.node?.comments;
        thread.comments.nodes.push(...page?.nodes ?? []);
        more = page?.pageInfo;
      }
    return threads;
  };
  const branchOf = async root => (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  // The branch, the settings and the remotes are read once, and the base and the GitHub target both come from them.
  const gitHubContext = async (accountId, chat, root) => {
    const login = github.accountOf(accountId, chat);
    const [env, target] = await Promise.all([github.environment(root, login), repositoryFacts(root, git)
      .then(async facts => githubBranchFrom(facts, facts.branch, await baseOf(root, facts.branch, facts.settings)))]);
    return {env, target, login};
  };
  const readPr = async (root, number, context, fields = PR_FIELDS) => {
    if (!number && context.target) {
      const pr = await findGitHubPullRequest(root, context.target, run, context.env);
      if (!pr) throw refuse('NOT_FOUND', 'This branch does not have a pull request on GitHub.');
      number = pr.number;
    }
    return ghJson(root, ['pr', 'view', ...number ? [String(number)] : [], '--json', fields], undefined, context);
  };
  const reviews = createReviews({run, github, refuse, store: services.prReviews, key, notify, readPr, generateGuide: services.generateReviewGuide, async contextFor(accountId, chat, root, isUser) {
    const {session, root: current} = await repoOf(accountId, chat.id);
    if (current !== root || session.projectId !== chat.projectId || session.incognito || session.archivedAt)
      throw refuse('CONFLICT', 'This chat’s Project or permissions changed before approval.');
    if (!isUser) outward(session, 'publish or discard a GitHub review');
    return gitHubContext(accountId, session, root);
  }});
  const targetRead = (accountId, chat, number, context) => `${key(accountId, chat.id)}\0${context.target ? repositorySelector(context.target.base) : ''}\0${context.login ?? ''}\0${number}`;
  const ownRepo = async root => {
    const branch = await branchOf(root), target = await githubBranch(root, branch, await baseOf(root, branch), git);
    return target ? `${target.base.owner}/${target.base.name}` : githubRepo((await git(root, ['remote', 'get-url', 'origin'])).stdout.trim());
  };
  // The head each chat last read of each pull request: a merge takes that head and no other.
  const lastRead = new Map();

  // ---- Linked issues
  const linksOf = (accountId, sessionId) => services.SessionStore.get(accountId, sessionId)?.toolState?.code?.issues ?? [];
  const saveLinks = (accountId, sessionId, change) => {
    const chat = services.SessionStore.get(accountId, sessionId), issues = change(chat.toolState?.code?.issues ?? []);
    services.SessionStore.update(accountId, sessionId, {toolState: {...chat.toolState, code: {...chat.toolState?.code, issues}}});
    notify(accountId, sessionId);
    return issues;
  };
  const same = (issue, repoName, number) => issue.number === number && issue.repo.toLowerCase() === String(repoName).toLowerCase();
  /** Links issue `number` of the chat's repository (`link`), or unlinks it; answers the chat's links. */
  const setLink = async (accountId, sessionId, number, link, source) => {
    const {root} = await repoOf(accountId, sessionId), repoName = await ownRepo(root);
    if (!link) return saveLinks(accountId, sessionId, issues => issues.filter(issue => !same(issue, repoName, number)));
    const chat = services.SessionStore.get(accountId, sessionId);
    const issue = await ghJson(root, ['issue', 'view', String(number), '--json', 'number,title,url'], undefined, await gitHubContext(accountId, chat, root));
    return saveLinks(accountId, sessionId, issues => issues.some(entry => same(entry, repoName, number)) ? issues
      : [...issues, {repo: repoName, number: issue.number, title: issue.title, url: issue.url, source, linkedAt: new Date().toISOString()}]);
  };
  /** The lines a pull request into `base` from this chat carries for its linked issues (code-pull-requests.mjs). */
  const references = async (accountId, chat, root, base, body) => {
    const issues = linksOf(accountId, chat.id);
    return issues.length ? issueReferences(body, issues, {repo: await ownRepo(root), closes: base === await defaultBase(root, git)}) : [];
  };

  // ---- Pull requests
  const outward = (chat, what) => {
    if (chat.permissionMode === 'read-only') throw refuse('FORBIDDEN', `This chat is Read only, so Aux doesn’t ${what} from it.`);
    if (chat.toolState?.plan === true) throw refuse('FORBIDDEN', `This chat is in Plan mode, so Aux doesn’t ${what} from it until the plan is built.`);
  };
  const checksOf = (pr, name) => {
    const checks = (pr.statusCheckRollup ?? []).map(checkOf);
    if (!name) return checks.filter(isFailedCheck);
    const named = checks.filter(check => check.name.toLowerCase() === name.trim().toLowerCase());
    if (!named.length) throw refuse('BAD_REQUEST', `No check of #${pr.number} is named ${name}. Its checks: ${checks.map(check => check.name).join(', ') || 'none'}.`);
    return named;
  };
  const logOf = async (root, check, context) => {
    const job = actionsJob(check.url);
    if (!job) return `== ${check.name}: not a GitHub Actions job, so its log isn’t here. Its page: ${check.url ?? 'none'}`;
    if (check.status === 'pending') return `== ${check.name}: still running.`;
    const result = await github.command(root, context.env, context.target, ['run', 'view', job.run, ...job.job ? ['--job', job.job] : [], '--log-failed'], 60_000);
    if (result.code !== 0) return `== ${check.name}: ${(result.stderr || result.stdout).trim() || 'gh couldn’t read its log.'}`;
    const part = failingPart(result.stdout);
    if (!part.log.trim()) return `== ${check.name}: no failed step logged anything. Its page: ${check.url}`;
    return [`== ${check.name} (${CHECK_WORDS[check.status]}) ${check.url}`, ...part.errors.length ? ['Earlier errors:', ...part.errors, ''] : [], ...part.truncated ? ['…'] : [], part.log].join('\n');
  };
  const reviewAction = name => args => {
    if (args.chat.incognito) throw refuse('FORBIDDEN', 'Review drafts are unavailable in incognito chats.');
    if (name === 'submitReview' || name === 'discardReview') outward(args.chat, 'publish or discard a GitHub review');
    return reviews[name](args);
  };
  async function reviewOperation(args) {
    outward(args.chat, 'change GitHub review activity');
    const details = await reviews.operation(args);
    return {text: 'Updated the pull request’s review on GitHub.', details};
  }
  const PULL_REQUEST = {
    async stack(args) {
      const stack = await reviews.stack(args);
      const text = stack.kind === 'stack' ? stack.layers.map(layer => `${layer.position}. #${layer.number} ${layer.title} (${layer.state}, ${layer.merge ?? 'unknown merge state'})`).join('\n') :
        stack.kind === 'single' ? 'GitHub does not list this pull request as part of a stack.' : 'This connection does not expose GitHub stack data.';
      return {text, details: stack};
    },
    async guide(args) {
      const result = await reviews.guide(args);
      const titles = result.guide?.stops.filter(stop => stop.title).map(stop => stop.title).join('; ');
      return {text: titles || (result.stale ? 'The guide is stale after a revision change.' : 'No review guide has been made.'), details: result};
    },
    reviewDiff: reviews.reviewDiff,
    async reviewActivity(args) {
      const activity = await reviews.activity(args);
      const lines = activity.threads.map(thread => `- ${thread.id}: ${thread.path} ${thread.diffSide} ${thread.line ?? ''}${thread.isResolved ? ' (resolved)' : ''}`);
      return {text: `Review state at ${activity.revision.head}.\n${lines.join('\n')}`, details: activity};
    },
    markViewed: reviewOperation,
    markUnviewed: reviewOperation,
    replyThread: reviewOperation,
    resolveThread: reviewOperation,
    reopenThread: reviewOperation,
    draftReview: reviewAction('draftReview'),
    readReview: reviewAction('readReview'),
    submitReview: reviewAction('submitReview'),
    discardReview: reviewAction('discardReview'),
    async read({accountId, chat, root, input, context}) {
      const pr = await readPr(root, input.number, context), name = githubRepo(pr.url.replace(/\/pull\/\d+$/, ''));
      const [owner, repoName] = name?.split('/') ?? [];
      const threads = owner ? await reviewThreads(root, owner, repoName, pr.number, context) : [];
      lastRead.set(targetRead(accountId, chat, pr.number, context), pr.headRefOid);
      return {text: pullRequestText(pr, threads, input), details: {number: pr.number, url: pr.url, state: pr.state, headSha: pr.headRefOid}};
    },
    async logs({root, input, context}) {
      const pr = await readPr(root, input.number, context, 'number,statusCheckRollup'), checks = checksOf(pr, input.check);
      if (!checks.length) return {text: `No check of #${pr.number} has failed.`, details: {number: pr.number}};
      const logs = await Promise.all(checks.map(check => logOf(root, check, context)));
      return {text: logs.join('\n\n'),
        details: {number: pr.number, checks: checks.map(check => check.name)}};
    },
    async watch({accountId, chat, root, input, context}) {
      if (chat.parentId) throw refuse('PRECONDITION_FAILED', 'A sub-agent can’t watch a pull request: the chat that started it owns it.');
      const pr = await readPr(root, input.number, context, 'number,state,url');
      if (pr.state !== 'OPEN') throw refuse('PRECONDITION_FAILED', `Pull request #${pr.number} is ${words(pr.state)}, so there is nothing to watch.`);
      const watching = await startWatch(key(accountId, chat.id), {accountId, sessionId: chat.id, root, number: pr.number, url: pr.url, target: context.target, login: context.login});
      if (!watching) return {text: `The watch on pull request #${pr.number} was cancelled before it started.`, details: {number: pr.number, watching: false}};
      notify(accountId, chat.id);
      return {text: `Aux is watching pull request #${pr.number} (${pr.url}). Its failed checks, new comments and conflicts wake you, and so do its checks passing. End your turn now; do not call watch again when it wakes you.`,
        details: {number: pr.number, watching: true}};
    },
    async unwatch({accountId, chat}) {
      const was = watches.get(key(accountId, chat.id));
      unwatch(key(accountId, chat.id));
      notify(accountId, chat.id);
      return {text: was ? `Aux stopped watching pull request #${was.number}.` : 'Aux wasn’t watching a pull request for this chat.', details: {watching: false}};
    },
    async rerun({chat, root, input, ask, context}) {
      outward(chat, 're-run checks');
      const pr = await readPr(root, input.number, context, 'number,title,statusCheckRollup'), checks = checksOf(pr, input.check);
      if (!checks.length) throw refuse('PRECONDITION_FAILED', `No check of #${pr.number} has failed.`);
      const jobs = checks.map(check => ({check, job: actionsJob(check.url)})).filter(entry => entry.job);
      if (!jobs.length) throw refuse('PRECONDITION_FAILED', 'Aux re-runs only GitHub Actions jobs, and none of these is one.');
      await ask(`Re-run ${input.check ? 'this check' : 'the failed checks'} of pull request #${pr.number}: ${pr.title}\n${listed(jobs.map(entry => entry.check.name))}`, {number: pr.number});
      // A named check re-runs as its job; failed ones as each run's failed jobs, once per run.
      const commands = input.check ? jobs.map(({job}) => ['run', 'rerun', job.run, ...job.job ? ['--job', job.job] : ['--failed']])
        : [...new Set(jobs.map(({job}) => job.run))].map(id => ['run', 'rerun', id, '--failed']);
      const results = await Promise.all(commands.map(args => github.command(root, context.env, context.target, args, 60_000)));
      const failed = results.filter(result => result.code !== 0).map(result => (result.stderr || result.stdout).trim());
      return {text: failed.length ? `Some didn’t start again: ${failed.join(' ')}` : `Started again: ${jobs.map(entry => entry.check.name).join(', ')}.`,
        details: {number: pr.number, rerun: jobs.map(entry => entry.check.name)}};
    },
    async merge({accountId, chat, root, input, ask, context}) {
      outward(chat, 'merge');
      const pr = await readPr(root, input.number, context, `${PR_FIELDS},commits`), readKey = targetRead(accountId, chat, pr.number, context), read = lastRead.get(readKey);
      if (pr.state !== 'OPEN') throw refuse('PRECONDITION_FAILED', `Pull request #${pr.number} is ${words(pr.state)}.`);
      if (!read) throw refuse('PRECONDITION_FAILED', `Read pull request #${pr.number} first: Aux merges only the head you last read.`);
      if (read !== pr.headRefOid) throw refuse('PRECONDITION_FAILED', `The head of #${pr.number} is now ${pr.headRefOid.slice(0, 7)}, not ${read.slice(0, 7)}, the one you last read. Read it again and review the new commits first.`);
      const allowed = await ghJson(root, ['repo', 'view', pr.url.replace(/\/pull\/\d+$/, ''), '--json', 'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed'], undefined, context);
      const methods = [['squash', allowed.squashMergeAllowed], ['merge', allowed.mergeCommitAllowed], ['rebase', allowed.rebaseMergeAllowed]].filter(([, on]) => on).map(([name]) => name);
      const method = input.method ?? methods[0];
      if (!methods.includes(method)) throw refuse('BAD_REQUEST', `This repository doesn’t allow ${method} merges. It allows: ${methods.join(', ') || 'none'}.`);
      const checks = (pr.statusCheckRollup ?? []).map(checkOf), failing = checks.filter(isFailedCheck).map(check => check.name), running = checks.filter(check => check.status === 'pending').length;
      await ask([`Merge pull request #${pr.number} into ${pr.baseRefName} (${method}): ${pr.title}`, `Head: ${pr.headRefOid.slice(0, 7)}`,
        `Checks: ${!checks.length ? 'none reported' : failing.length ? `${failing.length} failed (${failing.join(', ')})` : running ? `${running} still running` : 'all passed'}`,
        `Review: ${pr.reviewDecision ? words(pr.reviewDecision) : 'none required'}`].join('\n'), {number: pr.number});
      const mergeArgs = ['pr', 'merge', String(pr.number), `--${method}`, '--match-head-commit', read];
      if (method !== 'rebase' && services.settings(accountId).get('stripAiCoAuthoredBy') !== false) {
        const commitMessages = (pr.commits ?? []).map(c => [c.messageHeadline, c.messageBody].filter(Boolean).join('\n')).filter(Boolean);
        const rawBody = [pr.body ?? '', ...commitMessages].filter(Boolean).join('\n\n');
        const cleaned = stripAiCoAuthoredByTrailers(rawBody);
        if (cleaned.stripped.length > 0) {
          mergeArgs.push('--subject', `${pr.title} (#${pr.number})`, '--body', cleaned.message);
        }
      }
      await gh(root, mergeArgs, 120_000, context);
      repo.setPr(chat.cwd, await branchOf(root));
      lastRead.delete(readKey);
      return {text: `Merged pull request #${pr.number} into ${pr.baseRefName} (${method}) at ${read.slice(0, 7)}.`, details: {number: pr.number, merged: true, headSha: read}};
    },
    async comment({chat, root, input, ask, context}) {
      outward(chat, 'comment');
      if (!input.body?.trim()) throw refuse('BAD_REQUEST', 'A comment needs `body`.');
      const pr = await readPr(root, input.number, context, 'number,title');
      await ask(`Comment on pull request #${pr.number}: ${pr.title}\n\n${input.body.trim()}`, {number: pr.number});
      const url = (await gh(root, ['pr', 'comment', String(pr.number), '--body', input.body.trim()], undefined, context)).trim();
      return {text: `Commented on #${pr.number}${url ? `: ${url}` : '.'}`, details: {number: pr.number, url}};
    },
    // The agent's own fix on its way to the pull request: without a shell of its own it commits and pushes here.
    async push({chat, root, input, ask}) {
      outward(chat, 'push');
      const [review, branch] = await Promise.all([commitPreview(root), branchOf(root)]);
      if (branch === 'HEAD') throw refuse('PRECONDITION_FAILED', 'Check out a branch to commit and push.');
      if (input.paths !== undefined && input.all === true) throw refuse('BAD_REQUEST', 'Choose files to commit, or choose Commit all.');
      const scope = input.all === true ? {all: true} : {paths: input.paths};
      const commits = input.message !== undefined || input.paths !== undefined || input.all === true;
      if (commits && !input.message?.trim()) throw refuse('BAD_REQUEST', 'There are changes to commit: give their commit `message`.');
      const paths = commits ? commitSelection(review, scope) : [];
      const shown = paths.slice(0, 12).map(file => `- ${JSON.stringify(file)}`);
      if (paths.length > shown.length) shown.push(`- ${paths.length - shown.length} more files`);
      await ask(commits ? `Commit ${paths.length} changed ${paths.length === 1 ? 'file' : 'files'} and push ${branch}:\n${input.message.trim()}\n\n${shown.join('\n')}` : `Push ${branch}.`,
        {branch, ...(commits ? {paths} : {})});
      try {
        const commit = commits ? await doCommit(root, input.message.trim(), scope, review.revision) : null;
        await doPush(chat, root);
        return {text: `${commit ? `Committed ${commit.slice(0, 7)} and pushed` : 'Pushed'} ${branch}.`, details: {branch, commit}};
      } finally {
        repo.changed(root);
      }
    },
    async create({accountId, chat, root, input, ask}) {
      outward(chat, 'open pull requests');
      if (!input.title?.trim()) throw refuse('BAD_REQUEST', 'A pull request needs `title`.');
      const branch = await branchOf(root), base = await baseOf(root, branch);
      if (!base) throw refuse('PRECONDITION_FAILED', 'Open a pull request from a branch of its own, not from the default branch.');
      const body = withReferences(input.body ?? '', await references(accountId, chat, root, base, input.body ?? ''));
      await ask(`Push ${branch} and open a pull request into ${base}: ${input.title.trim()}${body ? `\n\n${body}` : ''}`, {});
      await doPush(chat, root);
      const made = await doPullRequest(accountId, chat, root, {title: input.title.trim(), body});
      return {text: made.created ? `Opened ${made.url}` : `gh didn’t open it. Its page to open one: ${made.url}`, details: made};
    },
  };

  // ---- Issues
  const issueWrites = createIssueWrites({github, git, gh, ghJson, refuse, repoOf, gitHubContext, outward});
  const ISSUE = {
    async list({accountId, chat, root, input, context}) {
      const offset = Math.max(0, input.offset ?? 0), limit = input.limit ?? ISSUES;
      const [found, repoName] = await Promise.all([ghJson(root, ['issue', 'list', '--state', input.state ?? 'open', '--limit', String(offset + limit), ...input.query ? ['--search', input.query] : [],
        '--json', 'number,title,state,labels,author,updatedAt'], undefined, context), ownRepo(root)]);
      const links = linksOf(accountId, chat.id), issues = found.slice(offset);
      if (!issues.length) return {text: offset ? `No issues match past the first ${offset}.` : 'No issues match.', details: {issues: []}};
      // A full page may have more after it.
      const more = found.length === offset + limit ? `\n(${offset + 1} to ${offset + issues.length}; more may follow with offset ${offset + issues.length})` : '';
      return {text: issues.map(issue => `#${issue.number} ${issue.title} (${words(issue.state)}${(issue.labels ?? []).length ? `; ${issue.labels.map(label => label.name).join(', ')}` : ''}; by ${who(issue.author)}, updated ${issue.updatedAt?.slice(0, 10)})${links.some(link => same(link, repoName, issue.number)) ? ', linked to this chat' : ''}`).join('\n') + more,
        details: {issues: issues.map(issue => issue.number)}};
    },
    async read({root, input, context}) {
      const issue = await ghJson(root, ['issue', 'view', String(need(input)), '--json', 'number,title,state,author,body,labels,url,comments'], undefined, context);
      return {text: issueText(issue, input), details: {number: issue.number, url: issue.url}};
    },
    comment: issueWrites.agent,
    create: issueWrites.agent,
    edit: issueWrites.agent,
    close: issueWrites.agent,
    reopen: issueWrites.agent,
    async link({accountId, chat, input}) {
      const issues = await setLink(accountId, chat.id, need(input), true, 'agent');
      return {text: `Linked. This chat’s issues: ${issues.map(issue => `#${issue.number}`).join(', ')}. A pull request from this chat names them.`, details: {issues}};
    },
    async unlink({accountId, chat, input}) {
      const issues = await setLink(accountId, chat.id, need(input), false);
      return {text: issues.length ? `Unlinked. This chat’s issues: ${issues.map(issue => `#${issue.number}`).join(', ')}.` : 'Unlinked. No issues are linked to this chat.', details: {issues}};
    },
  };
  const need = input => input.number ?? (() => { throw refuse('BAD_REQUEST', 'This action needs `number`.'); })();
  const actOn = table => async (accountId, sessionId, input, ask) => {
    const action = table[input?.action];
    if (!action) throw refuse('BAD_REQUEST', `Unknown action: ${input?.action}.`);
    const {session: chat, root} = await repoOf(accountId, sessionId);
    const context = ['unwatch', 'unlink'].includes(input.action) ? null : await gitHubContext(accountId, chat, root);
    const approve = context?.login && table === PULL_REQUEST
      ? (reason, args) => ask(`${reason}\n\nGitHub account: @${context.login} · ${context.target ? repositorySelector(context.target.base) : 'github.com'}`, args)
      : ask;
    return action({accountId, chat, root, input, ask: approve, context});
  };

  return {
    pullRequest: actOn(PULL_REQUEST), issue: actOn(ISSUE), linksOf, setLink, references, issueWrites,
    async reviewInApp(accountId, sessionId, input) {
      const {session: chat, root} = await repoOf(accountId, sessionId);
      if (chat.incognito || chat.archivedAt) throw refuse('FORBIDDEN', 'Review drafts are unavailable in this chat.');
      const context = await gitHubContext(accountId, chat, root), args = {accountId, chat, root, context, input, isUser: true, ask: async () => {}};
      if (input.activity) return reviews.activity(args);
      if (input.stack) return reviews.stack(args);
      if (input.guide) return reviews.guide(args);
      if (!input.action) return reviews.snapshot(args);
      // The button the user pressed names the repository, author identity, exact draft and reviewed head.
      const draftAction = {save: 'draftReview', publish: 'submitReview', discard: 'discardReview'}[input.action];
      return draftAction ? (await reviews[draftAction](args)).details : reviews.operation(args);
    },
    /** The Code Card's issue picker, each row marked with its link to this chat. */
    async issues(accountId, sessionId, query, state = 'open') {
      const {session: chat, root} = await repoOf(accountId, sessionId), context = await gitHubContext(accountId, chat, root);
      const base = context.target?.base ?? await githubBase(root, git);
      if (!base) throw refuse('PRECONDITION_FAILED', 'This chat needs a GitHub repository to read issues.');
      const issues = await ghJson(root, ['issue', 'list', '--state', state, '--limit', String(ISSUES), ...query?.trim() ? ['--search', query.trim()] : [],
        '--json', 'number,title,url,state'], undefined, {...context, target: {base}});
      const links = linksOf(accountId, sessionId), repoName = `${base.owner}/${base.name}`;
      return {issues: issues.map(issue => ({number: issue.number, title: issue.title, url: issue.url, state: issue.state,
        linked: links.some(link => same(link, repoName, issue.number))}))};
    },
    async pullRequests(accountId, chat, root, query = '', linked = []) {
      let context;
      try {
        context = await gitHubContext(accountId, chat, root);
      } catch (error) {
        if (github.accountOf(accountId, chat)) return {pullRequests: [], reason: 'signed-out'};
        throw error;
      }
      const base = context.target?.base ?? await githubBase(root, git);
      if (!base) return {pullRequests: [], reason: 'not-github'};
      const read = async args => {
        const result = await github.command(root, context.env, {base}, args, 20_000);
        if (result.code === 127) throw Object.assign(Error(result.stderr), {reason: 'gh-missing'});
        if (result.code === 4 || /\bgh auth login\b/.test(result.stderr)) throw Object.assign(Error(result.stderr), {reason: 'signed-out'});
        if (result.code !== 0) throw refuse('BAD_REQUEST', result.stderr.trim() || 'GitHub couldn’t list this repository’s pull requests.');
        return JSON.parse(result.stdout);
      };
      const text = query.trim(), digits = /^\d+$/.test(text) ? text : '', repository = `${base.owner}/${base.name}`.toLowerCase();
      const own = new Set(linked.filter(link => !link.owner || `${link.owner}/${link.repository}`.toLowerCase() === repository).map(link => link.number));
      try {
        const listed = await read(['pr', 'list', '--state', 'all', '--limit', String(PULL_REQUESTS), ...text && !digits ? ['--search', text] : [], '--json', PR_ROW]);
        const missing = [...new Set([...digits ? [Number(digits)] : [], ...text ? [] : own])].filter(number => !listed.some(pr => pr.number === number));
        const extra = await Promise.all(missing.map(number => read(['pr', 'view', String(number), '--json', PR_ROW]).catch(() => null)));
        const rows = [...extra.filter(Boolean), ...listed].filter(pr => !digits || String(pr.number).startsWith(digits)).map(pr => ({
          number: pr.number, title: pr.title, url: pr.url, state: pr.isDraft && pr.state === 'OPEN' ? 'draft' : words(pr.state),
          head: pr.headRefName, base: pr.baseRefName, repository: `${base.owner}/${base.name}`, ...pr.author?.login ? {author: pr.author.login} : {}, linked: own.has(pr.number)}));
        return {pullRequests: rows.sort((a, b) => Number(b.linked) - Number(a.linked))};
      } catch (error) {
        if (error.reason) return {pullRequests: [], reason: error.reason};
        throw error;
      }
    },
    /** Structured PR CI check-runs list for UI badges & CI drawer (`code.prChecks`). */
    async prChecks(accountId, sessionId, {number} = {}) {
      const {session: chat, root} = await repoOf(accountId, sessionId);
      const context = await gitHubContext(accountId, chat, root);
      let pr;
      try {
        pr = await readPr(root, number, context, 'number,title,url,headRefOid,statusCheckRollup');
      } catch (error) {
        if (!number && (error?.code === 'NOT_FOUND' || /no pull requests found/i.test(String(error?.message)))) {
          return {number: null, title: null, url: null, headSha: null, state: null, checks: []};
        }
        throw error;
      }
      const checks = (pr.statusCheckRollup ?? []).map(item => {
        const base = checkOf(item);
        const job = actionsJob(base.url);
        const required = typeof item?.isRequired === 'boolean' ? item.isRequired : typeof item?.required === 'boolean' ? item.required : undefined;
        return {
          name: base.name,
          status: base.status,
          url: base.url,
          ...(required !== undefined ? {required} : {}),
          ...(job ? {runId: job.run, ...(job.job ? {jobId: job.job} : {})} : {}),
          isActions: !!job,
          hasLog: !!job && base.status !== 'pending',
        };
      });
      return {
        number: pr.number,
        title: pr.title ?? null,
        url: pr.url ?? null,
        headSha: pr.headRefOid ?? null,
        state: checksState(checks),
        checks,
      };
    },
    /** Structured failing (or requested) CI job log for UI drawer & "Fix CI" (`code.prCheckLog`). */
    async prCheckLog(accountId, sessionId, {number, check, runId, jobId, maxLines, maxChars} = {}) {
      const {session: chat, root} = await repoOf(accountId, sessionId);
      const context = await gitHubContext(accountId, chat, root);
      const linesCap = Number.isInteger(maxLines) ? Math.max(10, Math.min(2000, maxLines)) : LOG_LINES;
      const charsCap = Number.isInteger(maxChars) ? Math.max(500, Math.min(120_000, maxChars)) : LOG_CHARS;
      let targetRunId = runId;
      let targetJobId = jobId ?? null;
      let prNumber = number ?? null;
      let checkName = check ?? '';
      let checkStatus = 'failure';
      let checkUrl = null;
      if (!targetRunId) {
        const pr = await readPr(root, number, context, 'number,statusCheckRollup');
        prNumber = pr.number;
        const matched = checksOf(pr, check);
        const picked = matched.find(item => actionsJob(item.url)) ?? matched[0];
        if (!picked) throw refuse('NOT_FOUND', `No matching CI check found for PR #${pr.number}.`);
        checkName = picked.name;
        checkStatus = picked.status;
        checkUrl = picked.url;
        const job = actionsJob(picked.url);
        if (!job) {
          return {
            number: prNumber,
            check: checkName,
            status: checkStatus,
            url: checkUrl,
            log: `Check "${checkName}" is not a GitHub Actions job; open its details page to view logs.${checkUrl ? ` (${checkUrl})` : ''}`,
            errors: [],
            truncated: false,
          };
        }
        if (picked.status === 'pending') {
          return {
            number: prNumber,
            check: checkName,
            status: checkStatus,
            url: checkUrl,
            log: `Check "${checkName}" is still running.`,
            errors: [],
            truncated: false,
          };
        }
        targetRunId = job.run;
        targetJobId = job.job;
      }
      const args = ['run', 'view', String(targetRunId), ...(targetJobId ? ['--job', String(targetJobId)] : []), '--log-failed'];
      let result = await github.command(root, context.env, context.target, args, 60_000);
      if (result.code === 0 && !result.stdout.trim() && checkStatus !== 'failure') {
        result = await github.command(root, context.env, context.target, ['run', 'view', String(targetRunId), ...(targetJobId ? ['--job', String(targetJobId)] : []), '--log'], 60_000);
      }
      if (result.code !== 0) {
        throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || 'GitHub CLI couldn’t read the check log.');
      }
      const part = failingPart(result.stdout, {lines: linesCap, chars: charsCap});
      return {
        number: prNumber,
        check: checkName || (targetJobId ? `job ${targetJobId}` : `run ${targetRunId}`),
        status: checkStatus,
        url: checkUrl,
        log: part.log,
        errors: part.errors,
        truncated: part.truncated,
      };
    },
    /** A chat that goes takes the heads it read with it. */
    forget: id => { for (const read of lastRead.keys()) if (read.startsWith(`${id}\0`)) lastRead.delete(read); },
  };
}
