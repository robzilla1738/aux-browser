import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, rm} from 'node:fs/promises';
import path from 'node:path';
import {parseGitHubTask, repositorySelector} from './code-github.mjs';
import {settingsIn} from './code-git.mjs';
import {stripAiCoAuthoredByTrailers} from './code-pull-requests.mjs';

// GitHub owns the stack ordering. Avoid guessing a dependency from a branch name shared by several forks.
const QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String) {
  repository(owner:$owner,name:$name) {
    nameWithOwner
    pullRequest(number:$number) {
      number headRefOid baseRefOid
      stack {
        id number size baseRefName
        entries(first:40,after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            position
            pullRequest {
              number title url state headRefOid headRefName baseRefName isDraft mergeStateStatus reviewDecision
              mergeQueueEntry { position state }
              commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
            }
          }
        }
      }
    }
  }
}`;
const SHA = /^[a-f\d]{40}$/i;
const stat = (value, choices) => choices.includes(value) ? value : undefined;
const retry = 'GitHub changed this stack while it was being read. Refresh the review and try again.';

function layerOf(entry, repository) {
  const pr = entry?.pullRequest, address = parseGitHubTask(pr?.url);
  if (!address || address.kind !== 'pull' || repositorySelector(address).toLowerCase() !== repositorySelector(repository).toLowerCase() ||
      address.number !== pr.number || !SHA.test(pr.headRefOid) || !Number.isSafeInteger(entry.position) || entry.position < 1) return undefined;
  const commit = pr.commits?.nodes?.at(-1)?.commit;
  const checks = commit?.oid === pr.headRefOid ? stat(commit.statusCheckRollup?.state, ['ERROR', 'FAILURE', 'PENDING', 'SUCCESS', 'EXPECTED']) : undefined;
  return {position: entry.position, number: pr.number, title: pr.title, url: pr.url, head: pr.headRefOid, branch: pr.headRefName, base: pr.baseRefName,
    state: stat(pr.state, ['OPEN', 'CLOSED', 'MERGED']), draft: pr.isDraft === true, merge: stat(pr.mergeStateStatus, ['BLOCKED', 'BEHIND', 'CLEAN', 'DIRTY', 'HAS_HOOKS', 'UNSTABLE', 'UNKNOWN']),
    review: stat(pr.reviewDecision, ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']), ...checks ? {checks} : {},
    ...Number.isSafeInteger(pr.mergeQueueEntry?.position) && pr.mergeQueueEntry.position > 0 ? {queue: {position: pr.mergeQueueEntry.position, state: pr.mergeQueueEntry.state}} : {}};
}

export async function readPullRequestStack({run, refuse, root, env, repository, expectedHead, expectedBase}) {
  const layers = [], seenCursors = new Set();
  let metadata, after;
  do {
    const result = await run('gh', ['api', '--hostname', repository.host, 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${repository.owner}`,
      '-f', `name=${repository.name}`, '-F', `number=${repository.number}`, ...after ? ['-f', `after=${after}`] : []], {cwd: root, env, timeout: 25000});
    let reply;
    try { reply = JSON.parse(result.stdout); } catch {}
    if (reply?.errors?.some(error => (error.type === 'undefinedField' || error.extensions?.code === 'undefinedField') && error.path?.includes('stack')))
      return {kind: 'unsupported'};
    if (result.code !== 0 || !reply || reply.errors?.length) throw refuse('BAD_REQUEST', 'GitHub could not read the pull request stack.');
    const repo = reply.data?.repository, selected = repo?.pullRequest;
    if (repo?.nameWithOwner?.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase() || selected?.number !== repository.number)
      throw refuse('CONFLICT', 'GitHub returned a different repository or pull request.');
    if (selected.headRefOid !== expectedHead || selected.baseRefOid !== expectedBase) throw refuse('CONFLICT', retry);
    const {stack} = selected;
    if (!stack && !metadata) return {kind: 'single'};
    if (!stack || !stack.id || !Number.isSafeInteger(stack.number) || stack.number < 1 || !Number.isSafeInteger(stack.size) ||
        stack.size < 1 || stack.size > 1000 || !Array.isArray(stack.entries?.nodes))
      throw refuse('CONFLICT', retry);
    const next = {id: stack.id, number: stack.number, size: stack.size, base: stack.baseRefName};
    if (metadata && JSON.stringify(metadata) !== JSON.stringify(next)) throw refuse('CONFLICT', retry);
    metadata = next;
    const decoded = stack.entries.nodes.map(entry => layerOf(entry, repository));
    if (decoded.some(layer => !layer)) throw refuse('CONFLICT', retry);
    layers.push(...decoded);
    after = stack.entries.pageInfo?.hasNextPage ? stack.entries.pageInfo.endCursor : undefined;
    if (stack.entries.pageInfo?.hasNextPage && (typeof after !== 'string' || !after || seenCursors.has(after) || layers.length >= stack.size))
      throw refuse('CONFLICT', retry);
    if (after) seenCursors.add(after);
  } while (after);
  layers.sort((a, b) => a.position - b.position);
  const selected = layers.find(layer => layer.number === repository.number);
  if (!selected || expectedHead !== selected.head || layers.length !== metadata.size ||
      new Set(layers.map(layer => layer.number)).size !== layers.length || layers.some((layer, index) => layer.position !== index + 1))
    throw refuse('CONFLICT', retry);
  const prerequisite = layers.find(layer => layer.position < selected.position && layer.state !== 'MERGED');
  return {kind: 'stack', number: metadata.number, base: metadata.base, selected: selected.position, layers, ...(prerequisite ? {prerequisite: prerequisite.number} : {})};
}

const DEFAULT_TRUNKS = new Set(['main', 'master', 'trunk', 'develop']);

function parseWorktreeBranches(porcelain) {
  const byBranch = new Map();
  for (const block of String(porcelain ?? '').split('\n\n')) {
    const lines = block.split('\n');
    const wt = lines.find(l => l.startsWith('worktree '))?.slice(9)?.trim();
    const branch = lines.find(l => l.startsWith('branch '))?.slice(7)?.replace(/^refs\/heads\//, '')?.trim();
    if (wt && branch && existsSync(wt)) byBranch.set(branch, wt);
  }
  return byBranch;
}

/** Detects local stacked branches (`rootBase <- child1 <- child2 ...`) using recorded `branch.<name>.auxBase`
 * relationships and worktree metadata. Returns `stacked: true` only when the current branch belongs to a stack
 * of 2 or more stacked branches. */
export async function detectBranchStack({root, branch, git, prOf, cwd, login}) {
  if (!branch || branch === 'HEAD') {
    return {stacked: false, rootBase: null, currentBranch: null, layers: []};
  }
  const [configOut, refsOut, wtOut] = await Promise.all([
    git(root, ['config', '--list', '-z']),
    git(root, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads']),
    git(root, ['worktree', 'list', '--porcelain']),
  ]);
  if (configOut.code !== 0 || refsOut.code !== 0) {
    return {stacked: false, rootBase: null, currentBranch: branch, layers: []};
  }

  const headOids = new Map();
  for (const line of refsOut.stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) headOids.set(line.slice(0, tab), line.slice(tab + 1));
  }
  if (!headOids.has(branch)) {
    return {stacked: false, rootBase: null, currentBranch: branch, layers: []};
  }

  const baseOfBranch = new Map();
  const childrenOf = new Map();
  for (const [key, value] of settingsIn(configOut.stdout)) {
    const match = /^branch\.(.+)\.auxbase$/i.exec(key);
    if (!match) continue;
    const child = match[1];
    const parent = String(value ?? '').trim();
    if (!parent || parent === child || !headOids.has(child)) continue;
    baseOfBranch.set(child, parent);
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(child);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.localeCompare(b));

  // Walk upward to the root trunk base (guarding against cycles).
  let top = branch;
  const visitedUp = new Set([branch]);
  while (baseOfBranch.has(top)) {
    const parent = baseOfBranch.get(top);
    if (!parent || visitedUp.has(parent) || !headOids.has(parent)) break;
    // Stop when parent itself is a trunk with no auxBase of its own.
    if (!baseOfBranch.has(parent)) {
      break;
    }
    visitedUp.add(parent);
    top = parent;
  }

  const rootBase = baseOfBranch.get(top) ?? null;
  // If `branch` itself is a trunk (e.g. `main`), do not treat every branch off `main` as a stack!
  if (!rootBase) {
    return {stacked: false, rootBase: null, currentBranch: branch, layers: []};
  }

  // Walk downward from `top` (BFS topological order: parent before children) to collect all layers in this stack.
  const orderedNames = [];
  const seenDown = new Set([top]);
  const queue = [top];
  while (queue.length) {
    const current = queue.shift();
    orderedNames.push(current);
    for (const child of childrenOf.get(current) ?? []) {
      if (DEFAULT_TRUNKS.has(child) || seenDown.has(child)) continue;
      seenDown.add(child);
      queue.push(child);
    }
  }

  if (orderedNames.length < 2) {
    return {stacked: false, rootBase, currentBranch: branch, layers: []};
  }

  const wtByBranch = wtOut.code === 0 ? parseWorktreeBranches(wtOut.stdout) : new Map();
  const layers = await Promise.all(orderedNames.map(async name => {
    const base = baseOfBranch.get(name) ?? rootBase;
    const baseExists = headOids.has(base);
    let ahead = 0;
    let behind = 0;
    if (baseExists) {
      const counts = await git(root, ['rev-list', '--left-right', '--count', `${base}...${name}`]);
      if (counts.code === 0) {
        const [b = '0', a = '0'] = counts.stdout.trim().split(/\s+/);
        behind = Number(b) || 0;
        ahead = Number(a) || 0;
      }
    }
    const worktreePath = wtByBranch.get(name) ?? null;
    const pr = prOf ? prOf(worktreePath ?? cwd ?? root, name, login) ?? null : null;
    return {
      branch: name,
      base,
      headSha: headOids.get(name) ?? null,
      ahead,
      behind,
      isCurrent: name === branch,
      worktreePath,
      pr: pr ? {
        number: pr.number,
        url: pr.url,
        state: pr.state,
        checks: pr.checks ?? null,
        review: pr.review ?? null,
        unresolvedComments: pr.unresolvedComments ?? 0,
      } : null,
    };
  }));

  return {
    stacked: layers.length >= 2,
    rootBase,
    currentBranch: branch,
    layers,
  };
}

async function runInBranchWorktree({root, commonDir, branch, wtByBranch, git, fn}) {
  const existing = wtByBranch.get(branch);
  if (existing && existsSync(existing)) {
    return fn(existing);
  }
  const tempPath = path.join(commonDir, 'aux-worktrees', `.stack-op-${randomBytes(4).toString('hex')}`);
  await mkdir(path.dirname(tempPath), {recursive: true});
  const added = await git(root, ['worktree', 'add', tempPath, branch]);
  if (added.code !== 0) {
    throw new Error((added.stderr || added.stdout).trim() || `Could not check out ${branch} in a temporary worktree.`);
  }
  try {
    return await fn(tempPath);
  } finally {
    await git(root, ['worktree', 'remove', '--force', tempPath]).catch(() => {});
    await rm(tempPath, {recursive: true, force: true}).catch(() => {});
  }
}

/** Restacks all layers in topological bottom-up order using `git rebase --onto <newBase> <oldBase>`.
 * Refuses if any worktree in the stack has uncommitted changes; on conflict, reports exact conflicting files
 * and cleanly aborts the rebase so no worktree is left in a broken state. */
export async function rebaseStack({root, layers, rootBase, git, refuse}) {
  if (!layers?.length) throw refuse('BAD_REQUEST', 'No stacked branches to rebase.');
  const [commonRes, wtOut] = await Promise.all([
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(root, ['worktree', 'list', '--porcelain']),
  ]);
  if (commonRes.code !== 0) throw refuse('PRECONDITION_FAILED', 'Could not locate Git common directory.');
  const commonDir = commonRes.stdout.trim();
  const wtByBranch = wtOut.code === 0 ? parseWorktreeBranches(wtOut.stdout) : new Map();

  // Safety check: refuse if any checked-out layer worktree is dirty.
  for (const layer of layers) {
    const wt = wtByBranch.get(layer.branch);
    if (!wt) continue;
    const status = await git(wt, ['status', '--porcelain']);
    if (status.code === 0 && status.stdout.trim()) {
      throw refuse('PRECONDITION_FAILED', `Commit or stash uncommitted changes on “${layer.branch}” before restacking.`);
    }
  }

  // Snapshot original HEADs of rootBase and every layer BEFORE rebasing so `--onto` never replays rebased parent commits.
  const oldHeads = new Map();
  for (const name of [rootBase, ...layers.map(l => l.branch)].filter(Boolean)) {
    const rev = await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]);
    if (rev.code === 0 && rev.stdout.trim()) oldHeads.set(name, rev.stdout.trim());
  }

  const rebased = [];
  const skipped = [];

  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    const ontoRef = layer.base;
    const ontoShaRes = await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${ontoRef}`]);
    if (ontoShaRes.code !== 0) {
      skipped.push({branch: layer.branch, reason: `base “${ontoRef}” not found`});
      continue;
    }
    const ontoSha = ontoShaRes.stdout.trim();
    const branchSha = oldHeads.get(layer.branch);
    const alreadyBased = await git(root, ['merge-base', '--is-ancestor', ontoSha, layer.branch]);
    if (alreadyBased.code === 0) {
      skipped.push({branch: layer.branch, reason: 'up-to-date'});
      continue;
    }

    const oldParentSha = oldHeads.get(ontoRef);
    const outcome = await runInBranchWorktree({
      root,
      commonDir,
      branch: layer.branch,
      wtByBranch,
      git,
      fn: async wt => {
        const args = oldParentSha && oldParentSha !== ontoSha
          ? ['rebase', '--onto', ontoSha, oldParentSha]
          : ['rebase', ontoSha];
        const res = await git(wt, args);
        if (res.code === 0) {
          const newHead = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
          return {ok: true, newHead};
        }
        const conflictOut = await git(wt, ['diff', '--name-only', '--diff-filter=U']);
        const files = conflictOut.code === 0 ? conflictOut.stdout.split('\n').map(f => f.trim()).filter(Boolean) : [];
        await git(wt, ['rebase', '--abort']).catch(() => {});
        const message = (res.stderr || res.stdout).trim().split('\n').filter(Boolean).slice(-3).join(' ')
          || `Rebase conflict on ${layer.branch} onto ${ontoRef}.`;
        return {ok: false, files, message};
      },
    });

    if (!outcome.ok) {
      const remaining = layers.slice(i + 1).map(item => ({branch: item.branch, reason: 'blocked-by-conflict'}));
      return {
        ok: false,
        rebased,
        conflict: {branch: layer.branch, onto: ontoRef, files: outcome.files, message: outcome.message},
        skipped: [...skipped, ...remaining],
      };
    }

    rebased.push({branch: layer.branch, onto: ontoRef, oldHead: branchSha ?? null, newHead: outcome.newHead});
  }

  return {ok: true, rebased, skipped};
}

/** Merges stacked layers bottom-up into `rootBase` (supporting GitHub PRs via `gh` and local Git merges),
 * stripping AI `Co-Authored-By:` trailers by default while preserving human co-authors, and retargeting child
 * branches/PRs onto `rootBase` as each layer lands. */
export async function mergeStack({
  root,
  layers,
  rootBase,
  method = 'squash',
  upToBranch,
  stripAiTrailers = true,
  git,
  github,
  env,
  target,
  refuse,
}) {
  if (!layers?.length || !rootBase) throw refuse('BAD_REQUEST', 'No stacked branches to merge.');

  let selected = layers.filter(layer => layer.pr?.state !== 'merged');
  if (upToBranch) {
    const idx = selected.findIndex(layer => layer.branch === upToBranch);
    if (idx >= 0) selected = selected.slice(0, idx + 1);
  }
  if (!selected.length) return {ok: true, merged: [], remaining: []};

  const [commonRes, wtOut] = await Promise.all([
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(root, ['worktree', 'list', '--porcelain']),
  ]);
  if (commonRes.code !== 0) throw refuse('PRECONDITION_FAILED', 'Could not locate Git common directory.');
  const commonDir = commonRes.stdout.trim();
  const wtByBranch = wtOut.code === 0 ? parseWorktreeBranches(wtOut.stdout) : new Map();

  // Safety check: refuse if rootBase worktree is dirty (for local merges).
  const baseWt = wtByBranch.get(rootBase);
  if (baseWt) {
    const st = await git(baseWt, ['status', '--porcelain']);
    if (st.code === 0 && st.stdout.trim()) {
      throw refuse('PRECONDITION_FAILED', `Commit or stash uncommitted changes on “${rootBase}” before merging the stack.`);
    }
  }

  const merged = [];
  const childrenOf = new Map();
  for (const layer of layers) {
    if (!childrenOf.has(layer.base)) childrenOf.set(layer.base, []);
    childrenOf.get(layer.base).push(layer);
  }

  const cleanMessageForBranch = async (baseRefName, branchName) => {
    const logRes = await git(root, ['log', '--reverse', '--format=%B%x1e', `${baseRefName}..${branchName}`]);
    const commits = logRes.code === 0 ? logRes.stdout.split('\x1e').map(s => s.trim()).filter(Boolean) : [];
    const firstSubject = commits[0]?.split(/\r?\n/)[0]?.trim() || `Merge ${branchName}`;
    const rawBody = commits.length <= 1
      ? commits[0] ?? firstSubject
      : `${firstSubject}\n\n${commits.map(c => c.trim()).join('\n\n')}`;
    if (!stripAiTrailers) return {subject: firstSubject, full: rawBody, body: rawBody, strippedCount: 0};
    const cleaned = stripAiCoAuthoredByTrailers(rawBody);
    const cleanedLines = cleaned.message.split(/\r?\n/);
    const subject = cleanedLines[0]?.trim() || firstSubject;
    const body = cleanedLines.slice(1).join('\n').trim();
    return {subject, full: cleaned.message || firstSubject, body, strippedCount: cleaned.stripped.length};
  };

  for (let i = 0; i < selected.length; i += 1) {
    const layer = selected[i];
    const remaining = selected.slice(i + 1).map(l => l.branch);
    const msg = await cleanMessageForBranch(rootBase, layer.branch);

    if (layer.pr?.number && layer.pr.state === 'open' && github && env && target) {
      const mergeArgs = ['pr', 'merge', String(layer.pr.number), `--${method}`];
      if (method !== 'rebase' && stripAiTrailers && msg.strippedCount > 0) {
        mergeArgs.push('--subject', msg.subject, '--body', msg.body);
      }
      const res = await github.command(root, env, target, mergeArgs, 120_000);
      if (res.code !== 0) {
        return {
          ok: false,
          merged,
          failed: {branch: layer.branch, prNumber: layer.pr.number, message: (res.stderr || res.stdout).trim() || `Could not merge PR #${layer.pr.number}.`},
          remaining: [layer.branch, ...remaining],
        };
      }
      // Retarget immediate children to rootBase on GitHub and in git config.
      for (const child of childrenOf.get(layer.branch) ?? []) {
        await git(root, ['config', `branch.${child.branch}.auxBase`, rootBase]).catch(() => {});
        if (child.pr?.number && child.pr.state === 'open') {
          await github.command(root, env, target, ['pr', 'edit', String(child.pr.number), '--base', rootBase], 30_000).catch(() => {});
        }
      }
      merged.push({branch: layer.branch, base: rootBase, method, prNumber: layer.pr.number, strippedAiTrailers: msg.strippedCount});
      continue;
    }

    // Local Git merge into rootBase.
    const oldLayerHead = (await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${layer.branch}`])).stdout.trim();
    const localResult = await runInBranchWorktree({
      root,
      commonDir,
      branch: rootBase,
      wtByBranch,
      git,
      fn: async wt => {
        if (method === 'squash') {
          const sq = await git(wt, ['merge', '--squash', layer.branch]);
          if (sq.code !== 0) {
            await git(wt, ['reset', '--merge']).catch(() => {});
            return {ok: false, message: (sq.stderr || sq.stdout).trim() || `Squash merge of ${layer.branch} conflicted.`};
          }
          const cm = await git(wt, ['commit', '-m', msg.full]);
          if (cm.code !== 0) {
            await git(wt, ['reset', '--merge']).catch(() => {});
            return {ok: false, message: (cm.stderr || cm.stdout).trim() || `Could not commit merged ${layer.branch}.`};
          }
          return {ok: true};
        }
        if (method === 'rebase') {
          const ff = await git(wt, ['merge', '--ff-only', layer.branch]);
          if (ff.code === 0) return {ok: true};
          return {ok: false, message: (ff.stderr || ff.stdout).trim() || `Fast-forward merge of ${layer.branch} failed. Rebase the stack first.`};
        }
        // Standard merge commit
        const mg = await git(wt, ['merge', '--no-ff', '--no-commit', layer.branch]);
        if (mg.code !== 0) {
          await git(wt, ['merge', '--abort']).catch(() => {});
          return {ok: false, message: (mg.stderr || mg.stdout).trim() || `Merge of ${layer.branch} conflicted.`};
        }
        const cm = await git(wt, ['commit', '-m', msg.full]);
        if (cm.code !== 0) {
          await git(wt, ['merge', '--abort']).catch(() => {});
          return {ok: false, message: (cm.stderr || cm.stdout).trim() || `Could not commit merge of ${layer.branch}.`};
        }
        return {ok: true};
      },
    });

    if (!localResult.ok) {
      return {
        ok: false,
        merged,
        failed: {branch: layer.branch, message: localResult.message},
        remaining: [layer.branch, ...remaining],
      };
    }

    merged.push({branch: layer.branch, base: rootBase, method, strippedAiTrailers: msg.strippedCount});

    // Retarget immediate children to rootBase and rebase them cleanly onto updated rootBase so subsequent layers merge cleanly.
    const newBaseHead = (await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${rootBase}`])).stdout.trim();
    for (const child of childrenOf.get(layer.branch) ?? []) {
      await git(root, ['config', `branch.${child.branch}.auxBase`, rootBase]).catch(() => {});
      child.base = rootBase;
      if (oldLayerHead && newBaseHead) {
        const restackChild = await runInBranchWorktree({
          root,
          commonDir,
          branch: child.branch,
          wtByBranch,
          git,
          fn: async wt => {
            const st = await git(wt, ['status', '--porcelain']);
            if (st.code === 0 && st.stdout.trim()) return {ok: false, message: `Child branch “${child.branch}” has uncommitted changes.`};
            const rb = await git(wt, ['rebase', '--onto', newBaseHead, oldLayerHead]);
            if (rb.code === 0) return {ok: true};
            await git(wt, ['rebase', '--abort']).catch(() => {});
            return {ok: false, message: (rb.stderr || rb.stdout).trim() || `Rebasing child “${child.branch}” onto ${rootBase} conflicted.`};
          },
        });
        if (!restackChild.ok) {
          return {
            ok: false,
            merged,
            failed: {branch: child.branch, message: restackChild.message},
            remaining,
          };
        }
      }
    }
  }

  return {ok: true, merged, remaining: []};
}
