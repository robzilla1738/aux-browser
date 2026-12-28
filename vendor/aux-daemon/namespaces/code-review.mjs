/** GitHub reviews hold one reviewed head, repository and account. Aux keeps the draft locally and only
 * creates a GitHub pending review after approval. Its stable marker recovers uncertain publication.
 */
import {normalizeReviewGuide, reviewGuideRequest} from './code-review-guide.mjs';
import {readPullRequestStack} from './code-pr-stack.mjs';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseGitHubTask, repositorySelector} from './code-github.mjs';

/** The most a GitHub comment holds (its API's own limit): a line comment or a reply up to it is taken. */
export const COMMENT_CHARS = 65_536;
const add = 'mutation($input:AddPullRequestReviewInput!){addPullRequestReview(input:$input){pullRequestReview{id state url}}}';
const submit = 'mutation($input:SubmitPullRequestReviewInput!){submitPullRequestReview(input:$input){pullRequestReview{id state url}}}';
const discard = 'mutation($input:DeletePullRequestReviewInput!){deletePullRequestReview(input:$input){pullRequestReview{id state}}}';
const THREAD_FIELDS = `id path line startLine diffSide isOutdated isResolved
  viewerCanReply viewerCanResolve viewerCanUnresolve
  original: comments(first:1) { nodes { fullDatabaseId } }
  recent: comments(last:4) { totalCount nodes { id body author { login } url isMinimized } }`;
const OPERATIONS = {
  markViewed: ['markFileAsViewed', 'MarkFileAsViewedInput', 'pullRequest { id }'],
  markUnviewed: ['unmarkFileAsViewed', 'UnmarkFileAsViewedInput', 'pullRequest { id }'],
  resolveThread: ['resolveReviewThread', 'ResolveReviewThreadInput', 'thread { id isResolved }'],
  reopenThread: ['unresolveReviewThread', 'UnresolveReviewThreadInput', 'thread { id isResolved }'],
};
const VERDICTS = {comment: {event: 'COMMENT', state: 'COMMENTED'}, approve: {event: 'APPROVE', state: 'APPROVED'},
  requestChanges: {event: 'REQUEST_CHANGES', state: 'CHANGES_REQUESTED'}};
const marker = id => `<!-- aux-review:${id} -->`;
const SHA = /^[a-f\d]{40}$/i;
const rangeOf = note => `${note.path} · ${note.side} · ${note.startLine && note.startLine !== note.line ? `${note.startLine}–` : ''}${note.line}`;

export function reviewHunks(patch) {
  const hunks = [];
  let before = 0, after = 0, hunk;
  for (const row of String(patch ?? '').split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (header) {
      before = Number(header[1]);
      after = Number(header[2]);
      hunk = {header: row, lines: []};
      hunks.push(hunk);
    } else if (hunk && row[0] && ' +-'.includes(row[0])) {
      hunk.lines.push({text: row, ...(row[0] !== '+' ? {left: before++} : {}), ...(row[0] !== '-' ? {right: after++} : {})});
    }
  }
  return hunks;
}

function validRange(hunks, note) {
  const first = note.startLine ?? note.line, last = note.line;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last - first > 200) return false;
  const side = note.side === 'LEFT' ? 'left' : note.side === 'RIGHT' ? 'right' : null;
  return side !== null && hunks.some(hunk => hunk.lines.filter(line => line[side] >= first && line[side] <= last).length === last - first + 1);
}

export function createReviews({run, github, refuse, store, key, notify, readPr, contextFor, generateGuide}) {
  const busy = new Set(), cache = new Map();
  const cli = async (root, env, host, args, input) => {
    let temporary;
    try {
      if (input) {
        temporary = await mkdtemp(path.join(tmpdir(), 'aux-review-'));
        const file = path.join(temporary, 'request.json');
        await writeFile(file, JSON.stringify(input), {mode: 0o600});
        args = [...args, '--input', file];
      }
      const reply = await run('gh', ['api', '--hostname', host, ...args], {cwd: root, env, timeout: 25_000});
      if (reply.code !== 0) throw refuse('BAD_REQUEST', reply.stderr.trim() || 'GitHub couldn’t complete this review request.');
      const json = JSON.parse(reply.stdout);
      if (json.errors?.length) throw refuse('BAD_REQUEST', json.errors[0]?.message ?? 'GitHub couldn’t complete this review request.');
      return json;
    } finally {
      if (temporary) await rm(temporary, {recursive: true, force: true});
    }
  };
  const lookup = async (root, context, number) => {
    const found = await readPr(root, number, context, 'number,url');
    const repository = parseGitHubTask(found.url);
    if (repository?.kind !== 'pull' || repository.number !== found.number) throw refuse('BAD_REQUEST', 'GitHub didn’t identify this pull request.');
    return {...repository, selector: repositorySelector(repository)};
  };
  const get = (root, context, repository, suffix = '', paged = false) => cli(root, context.env, repository.host,
    [`repos/${repository.owner}/${repository.name}/pulls/${repository.number}${suffix}`,
      ...(paged ? ['--paginate', '--slurp'] : [])]).then(value => paged ? value.flat() : value);
  const target = async (root, context, repository) => {
    const [pr, login] = await Promise.all([get(root, context, repository), Promise.resolve(context.login ?? github.viewer(root, context.env))]);
    if (pr.number !== repository.number || pr.base?.repo?.full_name?.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase() ||
      !SHA.test(pr.head?.sha ?? '') || !SHA.test(pr.base?.sha ?? '') || !pr.node_id || !login)
      throw refuse('PRECONDITION_FAILED', 'GitHub couldn’t verify this pull request and account.');
    return {repository, number: pr.number, id: pr.node_id, url: pr.html_url, login, head: pr.head.sha, base: pr.base.sha,
      open: pr.state === 'open', author: pr.user?.login, title: pr.title,
      totals: {files: pr.changed_files, lines: (pr.additions ?? 0) + (pr.deletions ?? 0)}};
  };
  const same = (a, b) => a.repository.selector.toLowerCase() === b.repository.selector.toLowerCase() && a.id === b.id &&
    a.head === b.head && a.base === b.base && a.login.toLowerCase() === b.login.toLowerCase();
  const checkCurrent = (expected, current) => {
    if (!current.open || !same(expected, current))
      throw refuse('CONFLICT', 'The pull request’s revision or GitHub account changed. Review the current diff first.');
  };
  const filesOf = async (root, context, revision) => {
    const scope = [revision.login.toLowerCase(), revision.id, revision.head, revision.base].join('\0');
    let request = cache.get(scope);
    if (!request) {
      request = get(root, context, revision.repository, '/files?per_page=100', true).then(async files => {
        checkCurrent(revision, await target(root, context, revision.repository));
        return files.map(file => ({path: file.filename, previous: file.previous_filename, status: file.status, changedLines: file.changes, hunks: reviewHunks(file.patch)}));
      }).catch(error => { cache.delete(scope); throw error; });
      cache.set(scope, request);
      if (cache.size > 12) cache.delete(cache.keys().next().value);
    }
    return request;
  };
  const reviewKey = (accountId, chat, revision) => `${key(accountId, chat.id)}\0${revision.repository.selector.toLowerCase()}#${revision.number}`;
  const noteInput = (notes, files) => {
    if (!Array.isArray(notes)) throw refuse('BAD_REQUEST', 'A review’s line comments are a list.');
    return notes.map(note => {
      const file = files.find(file => file.path === note?.path), body = note?.body?.trim();
      if (!file || !body || body.length > COMMENT_CHARS || !validRange(file.hunks, note))
        throw refuse('BAD_REQUEST', `A review comment needs text and a visible range on one diff side: ${rangeOf(note ?? {})}.`);
      return {path: file.path, side: note.side, line: note.line, body, ...(note.startLine && note.startLine !== note.line ? {startLine: note.startLine, startSide: note.side} : {})};
    });
  };
  const put = (id, draft, accountId, chat) => (store?.write(id, draft), notify(accountId, chat.id), draft);
  const getDraft = async (accountId, chat, root, context, number) => {
    const repository = await lookup(root, context, number), revision = await target(root, context, repository);
    const id = reviewKey(accountId, chat, revision);
    return {id, draft: store?.read(id), revision};
  };
  const pendingComments = (root, context, revision, review) => get(root, context, revision.repository, `/reviews/${review.id}/comments?per_page=100`, true);
  const sameNotes = (drafted, saved) => {
    const noteFields = ({path, side, line, startLine, startSide, body}) => JSON.stringify([path, side, line, startLine ?? line, startSide ?? side, body]);
    const existing = saved.map(note => noteFields({path: note.path, side: note.side, line: note.line, startLine: note.start_line, startSide: note.start_side, body: note.body})).sort();
    const expected = drafted.map(noteFields).sort();
    return existing.length === expected.length && existing.every((note, index) => note === expected[index]);
  };
  const authored = async (root, context, revision) => (await get(root, context, revision.repository, '/reviews?per_page=100', true))
    .filter(review => review.user?.login?.toLowerCase() === revision.login.toLowerCase());
  const graph = (root, context, revision, query, input) => cli(root, context.env, revision.repository.host, ['graphql'], {query, variables: {input}});

  const query = (root, context, revision, document, variables) => cli(root, context.env, revision.repository.host, ['graphql'], {query: document, variables});
  const pages = async (root, context, revision, field, fields) => {
    const collect = `query($id:ID!, $after:String){node(id:$id){... on PullRequest{id ${field}{ pageInfo {hasNextPage endCursor} nodes { ${fields} } }}}}`;
    const nodes = [], seen = new Set();
    let after = null;
    for (;;) {
      const reply = await query(root, context, revision, collect, {id: revision.id, after});
      const node = reply.data?.node, page = node?.[field.split('(')[0]];
      if (node?.id !== revision.id || !page?.pageInfo) throw refuse('BAD_REQUEST', 'GitHub couldn’t read this review state.');
      nodes.push(...page.nodes.filter(Boolean));
      if (!page.pageInfo.hasNextPage) return nodes;
      const next = page.pageInfo.endCursor;
      if (!next || seen.has(next)) throw refuse('BAD_REQUEST', 'GitHub stopped paging through this review.');
      seen.add(next);
      after = next;
    }
  };
  const threadOf = async (root, context, revision, id) => {
    if (!id) throw refuse('BAD_REQUEST', 'Choose a review thread first.');
    const reply = await query(root, context, revision,
      `query($id:ID!){node(id:$id){... on PullRequestReviewThread{pullRequest{id} ${THREAD_FIELDS}}}}`, {id});
    const thread = reply.data?.node;
    if (thread?.id !== id || thread.pullRequest?.id !== revision.id)
      throw refuse('NOT_FOUND', 'This thread is not on the selected pull request.');
    return thread;
  };
  const readableThread = thread => ({...thread, recent: {...thread.recent, nodes: thread.recent.nodes.filter(note => !note.isMinimized)
    .map(note => ({...note, body: note.body?.slice(0, 2600) ?? ''}))}});
  const activity = async ({root, context, input}) => {
    const revision = await target(root, context, await lookup(root, context, input.number));
    const [viewed, threads] = await Promise.all([
      pages(root, context, revision, 'files(first:100,after:$after)', 'path viewerViewedState'),
      pages(root, context, revision, 'reviewThreads(first:50,after:$after)', THREAD_FIELDS),
    ]);
    if (!same(revision, await target(root, context, revision.repository))) throw refuse('CONFLICT', 'The pull request changed while GitHub read its review state.');
    return {revision, viewed, threads: threads.map(readableThread)};
  };
  const operation = async ({accountId, chat, root, context, input, ask, isUser = false}) => {
    const revision = await target(root, context, await lookup(root, context, input.number));
    if (revision.head !== input.head || revision.base !== input.base || !revision.open)
      throw refuse('CONFLICT', 'Read the review at its current revision first.');
    const action = input.action;
    const viewing = action === 'markViewed' || action === 'markUnviewed';
    const confirmation = `${revision.repository.selector}#${revision.number} as @${revision.login} (head ${revision.head.slice(0, 7)})`;
    const body = input.body?.trim();
    let selectedThread;
    if (viewing) {
      const files = await filesOf(root, context, revision);
      if (!files.some(file => file.path === input.path)) throw refuse('NOT_FOUND', 'That file is not on the selected pull request.');
      await ask(`Mark ${JSON.stringify(input.path)} as ${action === 'markViewed' ? 'viewed' : 'unviewed'} on ${confirmation}.`, {number: revision.number, path: input.path});
    } else {
      selectedThread = await threadOf(root, context, revision, input.threadId);
      if (action === 'replyThread' && (!body || body.length > COMMENT_CHARS)) throw refuse('BAD_REQUEST', 'Type a reply of up to 65,536 characters, GitHub’s most for a comment.');
      const verb = action === 'replyThread' ? 'Reply to' : action === 'resolveThread' ? 'Resolve' : 'Reopen';
      const anchor = `${selectedThread.path}${selectedThread.line ? ` · ${selectedThread.diffSide} ${selectedThread.line}` : ''}`;
      await ask(`${verb} the review thread on ${anchor} in ${confirmation}.${body ? `\n\n${body}` : ''}`, {number: revision.number, threadId: input.threadId});
    }
    const confirmed = await contextFor(accountId, chat, root, isUser);
    const latest = await target(root, confirmed, revision.repository);
    checkCurrent(revision, latest);
    if (viewing) {
      const [name, type, fields] = OPERATIONS[action];
      const command = `mutation($input:${type}!){${name}(input:$input){${fields}}}`;
      const result = await graph(root, confirmed, latest, command, {pullRequestId: latest.id, path: input.path});
      if (result.data?.[name]?.pullRequest?.id !== latest.id) throw refuse('CONFLICT', 'GitHub didn’t confirm the file’s viewed status.');
      return {path: input.path, viewed: action === 'markViewed'};
    }
    const thread = await threadOf(root, confirmed, latest, input.threadId);
    if (thread.path !== selectedThread.path) throw refuse('CONFLICT', 'This review thread changed.');
    if (action === 'replyThread') {
      const rawId = thread.original?.nodes?.[0]?.fullDatabaseId;
      const original = typeof rawId === 'string' || Number.isSafeInteger(rawId) ? String(rawId) : '';
      if (!thread.viewerCanReply || !/^[1-9]\d{0,18}$/.test(original)) throw refuse('FORBIDDEN', 'GitHub won’t let this account reply to the thread.');
      const response = await cli(root, confirmed.env, latest.repository.host,
        ['--method', 'POST', `repos/${latest.repository.owner}/${latest.repository.name}/pulls/${latest.number}/comments/${original}/replies`], {body}).catch(error => {
        throw refuse('CONFLICT', `${error.message} Check the review thread before sending the reply again.`);
      });
      if (!response.id) throw refuse('CONFLICT', 'GitHub didn’t confirm the reply. Check the review thread before sending it again.');
      return {threadId: thread.id, url: response.html_url};
    }
    const resolve = action === 'resolveThread';
    if (thread.isResolved === resolve) return {threadId: thread.id, resolved: resolve};
    if (resolve ? !thread.viewerCanResolve : !thread.viewerCanUnresolve)
      throw refuse('FORBIDDEN', 'GitHub won’t let this account change the thread’s resolution.');
    const [name, type, fields] = OPERATIONS[action];
    const result = await graph(root, confirmed, latest, `mutation($input:${type}!){${name}(input:$input){${fields}}}`, {threadId: thread.id});
    if (result.data?.[name]?.thread?.id !== thread.id || result.data[name].thread.isResolved !== resolve) throw refuse('CONFLICT', 'GitHub didn’t confirm the thread’s resolution.');
    return {threadId: thread.id, resolved: resolve};
  };

  const generating = new Map();
  async function guide({accountId, chat, root, context, input, isUser}) {
    const revision = await target(root, context, await lookup(root, context, input.number));
    const id = `${reviewKey(accountId, chat, revision)}\0guide`, saved = store?.read(id);
    const stale = !!saved && !same(saved.revision, revision);
    if (!input.generate) return {guide: stale ? null : saved ?? null, stale};
    if (!store || !generateGuide) throw refuse('PRECONDITION_FAILED', 'Review guides are unavailable on this Mac.');
    if (input.head !== revision.head || input.base !== revision.base || !revision.open)
      throw refuse('CONFLICT', 'Open the current pull request revision before making a guide.');
    const existing = generating.get(id);
    if (existing) {
      if (same(existing.revision, revision)) return existing.work;
      throw refuse('CONFLICT', 'A guide for the previous revision is still finishing.');
    }
    const model = chat.model;
    if (!model?.provider || !model.modelId) throw refuse('PRECONDITION_FAILED', 'Select a model in this chat first.');
    const work = (async () => {
      const files = await filesOf(root, context, revision);
      if (!files.length) throw refuse('BAD_REQUEST', 'This pull request has no changed files.');
      // The diff as much as the guide's model has room for (`data`'s bytes, given by the model's window).
      let coverage;
      const text = await generateGuide({accountId, chatId: chat.id, model, data: maxBytes => {
        const request = reviewGuideRequest(files, revision.title, maxBytes, revision.totals);
        if (!request) throw refuse('PRECONDITION_FAILED', 'The diff cannot fit in this model’s context. Choose a model with a larger context window.');
        coverage = request.coverage;
        return request.json;
      }});
      const stops = normalizeReviewGuide(text, files);
      const confirmed = await contextFor(accountId, chat, root, isUser);
      checkCurrent(revision, await target(root, confirmed, revision.repository));
      const guide = {version: 1, revision, model: {provider: model.provider, modelId: model.modelId}, stops, ...coverage ? {coverage} : {}};
      store.write(id, guide);
      return {guide, stale: false};
    })().finally(() => generating.delete(id));
    generating.set(id, {revision, work});
    return work;
  }

  return {
    activity, operation, guide,
    async snapshot({accountId, chat, root, context, input}) {
      const {draft, revision} = await getDraft(accountId, chat, root, context, input.number);
      const files = revision.open ? await filesOf(root, context, revision) : [];
      return {revision, draft: draft ?? null, files: files.map(({path, status}) => ({path, status})),
        ...(input.path ? {file: files.find(file => file.path === input.path) ?? null} : {})};
    },
    async stack({root, context, input}) {
      const revision = await target(root, context, await lookup(root, context, input.number));
      if (revision.head !== input.head || revision.base !== input.base) throw refuse('CONFLICT', 'The pull request changed. Open its current revision.');
      return readPullRequestStack({run, refuse, root, env: context.env, repository: revision.repository, expectedHead: revision.head, expectedBase: revision.base});
    },
    async reviewDiff({root, context, input}) {
      const revision = await target(root, context, await lookup(root, context, input.number));
      if (!revision.open) throw refuse('PRECONDITION_FAILED', 'This pull request is closed.');
      const files = await filesOf(root, context, revision);
      const selected = input.path ? files.find(file => file.path === input.path) : undefined;
      if (input.path && !selected) throw refuse('NOT_FOUND', 'That file is not part of this pull request.');
      const contextText = selected ? selected.hunks.map(hunk => [hunk.header, ...hunk.lines.map(line => `${line.left ?? ''}\t${line.right ?? ''}\t${line.text}`)].join('\n')).join('\n') :
        files.map(file => `- ${JSON.stringify(file.path)} (${file.status})`).join('\n');
      return {text: `Reviewing ${revision.repository.selector}#${revision.number} at ${revision.head}.\n${selected ? 'LEFT\tRIGHT\tDIFF' : 'Changed files'}\n${contextText.slice(0, 36_000)}`,
        details: {number: revision.number, head: revision.head, base: revision.base, repository: revision.repository.selector, login: revision.login,
          ...(selected ? {path: selected.path} : {files: files.map(({path}) => path)})}};
    },
    async draftReview({accountId, chat, root, context, input}) {
      const {id, draft, revision} = await getDraft(accountId, chat, root, context, input.number);
      if (!store) throw refuse('INTERNAL_SERVER_ERROR', 'Review storage is unavailable.');
      if (input.head !== revision.head || input.base !== revision.base || !revision.open)
        throw refuse('CONFLICT', 'Read the current pull request diff before drafting a review.');
      if (draft?.submitting || busy.has(id)) throw refuse('CONFLICT', 'A pending GitHub review is in progress. Finish or discard it first.');
      if (draft && draft.id !== input.draftId)
        throw refuse('CONFLICT', 'Read the saved review draft before replacing it.');
      const notes = noteInput(input.notes ?? [], input.notes?.length ? await filesOf(root, context, revision) : []);
      const body = input.body?.trim() ?? '', verdict = input.verdict;
      if (!Object.hasOwn(VERDICTS, verdict) || body.length > COMMENT_CHARS ||
        (!body && (verdict === 'requestChanges' || (verdict === 'comment' && !notes.length))))
        throw refuse('BAD_REQUEST', 'Choose a review verdict and give the required review text.');
      if (verdict !== 'comment' && revision.author?.toLowerCase() === revision.login.toLowerCase())
        throw refuse('PRECONDITION_FAILED', 'GitHub does not allow approving or requesting changes on your own pull request.');
      if (busy.has(id) || store.read(id)?.id !== draft?.id) throw refuse('CONFLICT', 'The review draft changed while it was being edited.');
      const next = put(id, {id: randomUUID(), revision, body, verdict, notes}, accountId, chat);
      return {text: `Saved a private review draft for #${revision.number} at ${revision.head.slice(0, 7)}. Use submitReview to ask the user to publish it.`, details: next};
    },
    async readReview({accountId, chat, root, context, input}) {
      const {draft, revision} = await getDraft(accountId, chat, root, context, input.number);
      return {text: draft ? `Saved ${draft.verdict} review ${draft.id} for #${draft.revision.number} at ${draft.revision.head.slice(0, 7)}. ${draft.notes.length} line comments.` : 'There is no saved review draft.',
        details: {draft: draft ?? null, currentHead: revision.head, currentBase: revision.base}};
    },
    async submitReview({accountId, chat, root, context, input, ask, isUser = false}) {
      const {id, draft, revision} = await getDraft(accountId, chat, root, context, input.number);
      if (!draft || draft.id !== input.draftId) throw refuse('NOT_FOUND', 'Choose the saved review draft to publish.');
      if (!draft.submitting || draft.revision.login.toLowerCase() !== revision.login.toLowerCase()) checkCurrent(draft.revision, revision);
      const expected = VERDICTS[draft.verdict];
      const check = [`Publish a GitHub review for ${revision.repository.selector}#${revision.number} as @${revision.login}.`,
        `Verdict: ${expected.event} · head ${draft.revision.head.slice(0, 7)}`, draft.body, ...draft.notes.map(note => `${rangeOf(note)}\n${note.body}`)];
      await ask(check.join('\n\n'), {number: revision.number, draftId: draft.id, head: draft.revision.head, repository: revision.repository.selector, login: revision.login});
      if (busy.has(id) || store.read(id)?.id !== draft.id) throw refuse('CONFLICT', 'The review draft changed before approval.');
      busy.add(id);
      try {
        const confirmed = await contextFor(accountId, chat, root, isUser);
        const current = await target(root, confirmed, revision.repository);
        if (current.login.toLowerCase() !== draft.revision.login.toLowerCase()) checkCurrent(draft.revision, current);
        const reviews = await authored(root, confirmed, current);
        const known = reviews.find(review => review.node_id === draft.remote);
        if (known?.state === expected.state && known.commit_id === draft.revision.head) {
          put(id, null, accountId, chat);
          return {text: `Review published on #${revision.number}.`, details: {number: revision.number, url: known.html_url, head: draft.revision.head}};
        }
        checkCurrent(draft.revision, current);
        const pending = known ?? reviews.find(review => review.state === 'PENDING' && review.body?.includes(marker(draft.id)));
        if (pending && (pending.state !== 'PENDING' || pending.commit_id !== current.head ||
          pending.body?.trim() !== `${draft.body}\n\n${marker(draft.id)}`.trim() ||
          !sameNotes(draft.notes, await pendingComments(root, confirmed, current, pending))))
          throw refuse('CONFLICT', 'The pending review changed on GitHub. Open it there to continue.');
        if (!pending && (draft.remote || reviews.some(review => review.state === 'PENDING')))
          throw refuse('CONFLICT', 'The pending review on GitHub is different. Finish it there before you continue.');
        put(id, {...draft, submitting: true}, accountId, chat);
        const created = pending ? null : (await graph(root, confirmed, current, add, {
          pullRequestId: current.id, commitOID: current.head, clientMutationId: draft.id,
          body: `${draft.body}\n\n${marker(draft.id)}`, threads: draft.notes,
        })).data?.addPullRequestReview?.pullRequestReview;
        const remote = pending?.node_id ?? (created?.state === 'PENDING' ? created.id : null);
        if (!remote) throw refuse('CONFLICT', 'GitHub did not confirm the pending review. Retry will check the same draft.');
        put(id, {...draft, submitting: true, remote}, accountId, chat);
        checkCurrent(draft.revision, await target(root, confirmed, revision.repository));
        const published = (await graph(root, confirmed, current, submit, {
          pullRequestReviewId: remote, body: draft.body, event: expected.event, clientMutationId: draft.id,
        })).data?.submitPullRequestReview?.pullRequestReview;
        if (published?.id !== remote || published.state !== expected.state)
          throw refuse('CONFLICT', 'GitHub did not confirm the submitted review. Retry will check the same review.');
        put(id, null, accountId, chat);
        return {text: `Review published on #${revision.number}.`, details: {number: revision.number, url: published.url, head: current.head}};
      } finally {
        busy.delete(id);
      }
    },
    async discardReview({accountId, chat, root, context, input, ask, isUser = false}) {
      const {id, draft, revision} = await getDraft(accountId, chat, root, context, input.number);
      if (!draft || draft.id !== input.draftId) throw refuse('NOT_FOUND', 'Choose the saved review draft to discard.');
      if (busy.has(id)) throw refuse('CONFLICT', 'This review is being submitted.');
      busy.add(id);
      try {
        if (draft.submitting && revision.login.toLowerCase() !== draft.revision.login.toLowerCase())
          throw refuse('CONFLICT', 'Switch to the draft’s GitHub account before discarding its pending review.');
        const reviews = draft.submitting ? await authored(root, context, revision) : [];
        const pending = reviews.find(review => review.state === 'PENDING' && (review.node_id === draft.remote || review.body?.includes(marker(draft.id))));
        if (pending) {
          await ask(`Discard Aux’s pending GitHub review on ${revision.repository.selector}#${revision.number} as @${revision.login}?`, {number: revision.number, draftId: draft.id});
          const confirmed = await contextFor(accountId, chat, root, isUser);
          const current = await target(root, confirmed, revision.repository);
          if (current.login.toLowerCase() !== revision.login.toLowerCase()) throw refuse('CONFLICT', 'The GitHub account changed before discarding.');
          const reread = (await authored(root, confirmed, current)).find(review => review.node_id === pending.node_id);
          if (reread?.state !== 'PENDING' || reread.commit_id !== draft.revision.head || !reread.body?.includes(marker(draft.id)))
            throw refuse('CONFLICT', 'The pending review changed on GitHub.');
          const removed = (await graph(root, confirmed, current, discard, {pullRequestReviewId: pending.node_id})).data?.deletePullRequestReview?.pullRequestReview;
          if (removed?.id !== pending.node_id) throw refuse('CONFLICT', 'GitHub did not confirm that the pending review was discarded.');
        }
        put(id, null, accountId, chat);
        return {text: 'Discarded the saved review.', details: {number: revision.number}};
      } finally {
        busy.delete(id);
      }
    },
  };
}
