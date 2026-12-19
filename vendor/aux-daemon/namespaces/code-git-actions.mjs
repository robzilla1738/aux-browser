/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {githubBranch, repositorySelector} from './code-github.mjs';
import {defaultBase} from './code-git.mjs';
import {commitPrompt, issueReferences, jsonReply, limitSection, pullRequestPrompt, sanitizeCommitSubject, sanitizePrTitle, withReferences} from './code-pull-requests.mjs';

const literal = file => `:(top,literal)${file}`;
const shellArgument = arg => "'" + arg.replaceAll("'", "'\\''") + "'";
const partialOperations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const verificationCommand = /^(?:(?:pnpm|npm|yarn|bun) (?:run )?(?:test[\w:-]*|check[\w:-]*|lint[\w:-]*|typecheck|build)(?:\s|$)|(?:npx |pnpm (?:exec )?)?(?:vitest|jest|pytest|playwright test|tsc|oxlint|eslint)(?:\s|$)|(?:node --test|swift test|cargo (?:test|check|clippy)|go test|make (?:test|check)|git diff --check|python(?:3)? -m (?:pytest|unittest))(?:\s|$)|xcodebuild\b.*(?:^|\s)test(?:\s|$))/;
const commandForReview = value => {
  if (typeof value !== 'string') return '';
  const wrapped = /^\/bin\/(?:zsh|bash|sh) -lc (['"])([^'"]+)\1$/.exec(value);
  const command = (wrapped?.[2] ?? value).trim();
  // A verification result applies only to an unambiguous command. Skip compound lines and private arguments.
  if (command.length > 480 || /[\r\n;&|<>$\x60]/.test(command) || /(?:\b(?:token|secret|password|api[-_]?key)[=:\s]|https?:\/\/|(?:^|\s)\/)/i.test(command)) return '';
  return verificationCommand.test(command) ? command : '';
};

export function recordedVerification(messages, root) {
  const commands = new Map(), outcomes = new Map();
  for (const message of messages) {
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call?.type !== 'toolCall' || call.name !== 'bash') continue;
        const command = commandForReview(call.arguments?.command);
        if (command) commands.set(call.id, command);
      }
    }
    if (message?.role !== 'toolResult' || message.toolName !== 'bash') continue;
    const command = commands.get(message.toolCallId), {exitCode, cwd, timedOut} = message.details ?? {};
    if (!command || typeof cwd !== 'string' || path.isAbsolute(path.relative(root, cwd)) || /^(?:\.\.)(?:\/|$)/.test(path.relative(root, cwd))) continue;
    const outcome = timedOut === true ? 'timed out' : Number.isSafeInteger(exitCode) ?
      (exitCode === 0 && !message.isError ? 'passed (exit 0)' : `failed (exit ${exitCode})`) : null;
    if (outcome) {
      outcomes.delete(command);
      outcomes.set(command, outcome);
    }
  }
  return [...outcomes.entries()].slice(-16).map(([command, status]) => `- \`${command}\` — ${status}`).join('\n') || '- No completed verification commands recorded in this chat.';
}

const testingHeading = body => {
  const match = /^(#{1,6})\s+(?:tests?|testing|verification|test plan|how (?:was|has) this been tested\??)\s*$/im.exec(body);
  if (!match) return null;
  const afterHeading = match.index + match[0].length;
  const next = new RegExp(`^#{1,${match[1].length}}\\s+\\S`, 'm').exec(body.slice(afterHeading));
  return {end: afterHeading, until: next ? afterHeading + next.index : body.length};
};
const testingSection = (body, verification, template) => {
  const expected = testingHeading(template), checklist = expected
    ? template.slice(expected.end, expected.until).split('\n').filter(line => /^\s*[-*]\s+\[ \]/.test(line)).join('\n')
    : '';
  const tests = [verification, checklist].filter(Boolean).join('\n\n');
  const actual = testingHeading(body);
  if (!actual) return [body, '## Testing', tests].filter(Boolean).join('\n\n');
  return [body.slice(0, actual.end).trimEnd(), tests, body.slice(actual.until).trimStart()].filter(Boolean).join('\n\n');
};

// The commit lands on the revision the person reviewed: checked while Git still holds its ref transaction, so a branch
// that moved in the meantime (another commit, a checkout) refuses the commit instead of stacking it on what they didn't see.
// What the repository's own hooks stage (a formatter's rewrite, generated code, a lockfile) is the person's own tooling and
// goes into the commit as it would from a terminal. Plain sh, so it needs no runtime: in the app `process.execPath` is the
// native daemon, which refuses arguments, and every commit failed with "ref updates aborted by hook" (QA 792).
export const checkCommitBase = (from, branch) => `#!/bin/sh
from=${shellArgument(from)} branch=${shellArgument(branch)}
while read -r old new ref || [ -n "$ref" ]; do
  case $ref in HEAD|"$branch") ;; *) continue ;; esac
  case $new in ''|*[!0-9a-f]*) continue ;; esac
  case $new in *[!0]*) ;; *) continue ;; esac
  case $old in ''|*[!0]*) at=$old ;; *) at=$from ;; esac
  if [ "$at" != "$from" ]; then
    echo 'The branch changed. Review the files and try again.' >&2
    exit 1
  fi
done
`;

export function parseUnifiedDiffHunks(diffText) {
  const lines = String(diffText ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const headerLines = [];
  const hunks = [];
  let current = null;
  for (const line of lines) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (m) {
      current = {
        header: line,
        suffix: m[5] ?? '',
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      hunks.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      headerLines.push(line);
    }
  }
  return {headerLines, hunks};
}

/** Builds a valid unified patch for either one hunk (`hunkIndex`) or a line-number subrange (`lineRange: {start, end}`).
 * For `reverse: false` (staging), line numbers correspond to the new-file (`+`) side (or old line for deletions).
 * For `reverse: true` (unstaging with `git apply --cached --reverse`), line numbers correspond to the staged (`+`) side. */
export function buildHunkPatch(diffText, {hunkIndex, lineRange, reverse = false} = {}) {
  const {headerLines, hunks} = parseUnifiedDiffHunks(diffText);
  if (!headerLines.length || !hunks.length) return null;

  if (lineRange && Number.isInteger(lineRange.start) && Number.isInteger(lineRange.end)) {
    const start = Math.min(lineRange.start, lineRange.end);
    const end = Math.max(lineRange.start, lineRange.end);
    const selectedHunks = hunkIndex !== undefined ? (hunks[hunkIndex] ? [hunks[hunkIndex]] : []) : hunks;
    const outHunks = [];
    for (const hunk of selectedHunks) {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      let oldCount = 0;
      let newCount = 0;
      let hasChange = false;
      const body = [];
      for (const raw of hunk.lines) {
        if (raw.startsWith('\\')) {
          body.push(raw);
          continue;
        }
        const tag = raw[0];
        if (tag === ' ') {
          body.push(raw);
          oldLine++;
          newLine++;
          oldCount++;
          newCount++;
        } else if (tag === '+') {
          const inRange = newLine >= start && newLine <= end;
          if (inRange) {
            body.push(raw);
            newCount++;
            hasChange = true;
          } else if (reverse) {
            // Unstaging with --reverse: an excluded '+' stays in the index, so treat it as unchanged context.
            body.push(` ${raw.slice(1)}`);
            oldCount++;
            newCount++;
          }
          // When staging, an excluded '+' is omitted from the patch.
          newLine++;
        } else if (tag === '-') {
          const lineNum = reverse ? oldLine : newLine;
          const inRange = (oldLine >= start && oldLine <= end) || (lineNum >= start && lineNum <= end);
          if (inRange) {
            body.push(raw);
            oldCount++;
            hasChange = true;
          } else if (!reverse) {
            // Staging: an excluded '-' remains unchanged in the index, so turn it into context.
            body.push(` ${raw.slice(1)}`);
            oldCount++;
            newCount++;
          }
          // When unstaging with --reverse, an excluded '-' was already absent from index so omit it.
          oldLine++;
        }
      }
      if (hasChange) {
        outHunks.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${hunk.suffix}\n${body.join('\n')}`);
      }
    }
    if (!outHunks.length) return null;
    return `${headerLines.join('\n')}\n${outHunks.join('\n')}\n`;
  }

  if (hunkIndex === undefined || hunkIndex < 0 || hunkIndex >= hunks.length) return null;
  const hunk = hunks[hunkIndex];
  return `${headerLines.join('\n')}\n${hunk.header}\n${hunk.lines.join('\n')}\n`;
}

/** `references(accountId, chat, root, base, body)`: the lines that name the chat's linked issues (code-agent.mjs); `hosts`, GitLab and
 * Bitbucket (code-hosts-client.mjs), where a repository on one of them opens its pull or merge request. */
export function createGitActions({services, logger, refuse, git, ok, run, snapshotTree, baseRef, baseOf, hasGh, setPr, compareUrl, EMPTY_TREE, references, github, rememberPullRequest, hosts}) {
  const canWrite = () => typeof services.quickCompletion === 'function';
  const complete = async (accountId, sessionId, prompt) => {
    if (!canWrite()) throw refuse('PRECONDITION_FAILED', 'This chat’s model can’t write it here.');
    // The model is the upstream here: an answer that is late or not the JSON asked for is its failure, not Aux's.
    let timer;
    const reply = await Promise.race([services.quickCompletion({accountId, sessionId, prompt}),
      new Promise((_, reject) => { timer = setTimeout(() => reject(refuse('GATEWAY_TIMEOUT', 'Writing it took too long.')), 90_000); })])
      .finally(() => clearTimeout(timer));
    const value = jsonReply(typeof reply === 'string' ? reply : reply.text);
    if (!value) throw refuse('BAD_GATEWAY', 'The model’s answer couldn’t be read.');
    return {value, writer: typeof reply === 'object' ? reply.model : undefined};
  };
  const stagedFilesOf = async root => {
    const res = await git(root, ['status', '--porcelain=v1', '-z', '-uall']);
    const files = [];
    const stagedFiles = [];
    const tokens = res.stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 3) continue;
      const x = token[0], y = token[1];
      let filePath = token.slice(3);
      if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < tokens.length) {
        i++; // skip original rename path in -z porcelain v1 output
      }
      const staged = x !== ' ' && x !== '?';
      const unstaged = y !== ' ';
      const status = x === '?' && y === '?' ? '?' : (x !== ' ' ? x : y);
      files.push({path: filePath, status, staged, unstaged});
      if (staged) stagedFiles.push(filePath);
    }
    return {files, stagedFiles};
  };

  const assertInsideRepo = (root, relPath) => {
    if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
      throw refuse('BAD_REQUEST', 'Invalid file path.');
    }
    const resolved = path.resolve(root, relPath);
    const rel = path.relative(root, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw refuse('BAD_REQUEST', 'That file isn’t in this repository.');
    }
    return rel.split(path.sep).join('/');
  };

  const stageHunk = async (root, {path: givenPath, action, patch, hunkIndex, lineRange}) => {
    const filePath = assertInsideRepo(root, givenPath);
    const reverse = action === 'unstage';
    if (typeof patch === 'string' && patch.length > 0) {
      const applied = await run('git', ['apply', '--cached', ...(reverse ? ['--reverse'] : []), '--unidiff-zero', '-'], {
        cwd: root,
        env: {GIT_TERMINAL_PROMPT: '0'},
        input: patch.endsWith('\n') ? patch : `${patch}\n`,
        timeout: 30_000,
      });
      if (applied.code !== 0) throw refuse('BAD_REQUEST', (applied.stderr || applied.stdout).trim() || `Couldn’t ${action} that patch.`);
    } else if (hunkIndex !== undefined || lineRange !== undefined) {
      const diffArgs = reverse
        ? ['diff', '--cached', '--no-color', '-U3', '--', literal(filePath)]
        : ['diff', '--no-color', '-U3', '--', literal(filePath)];
      const diffRes = await git(root, diffArgs);
      const patchText = buildHunkPatch(diffRes.stdout, {hunkIndex, lineRange, reverse});
      if (!patchText) {
        throw refuse('BAD_REQUEST', `No matching diff hunk found to ${action} in ${filePath}.`);
      }
      const applied = await run('git', ['apply', '--cached', ...(reverse ? ['--reverse'] : []), '--unidiff-zero', '-'], {
        cwd: root,
        env: {GIT_TERMINAL_PROMPT: '0'},
        input: patchText,
        timeout: 30_000,
      });
      if (applied.code !== 0) throw refuse('BAD_REQUEST', (applied.stderr || applied.stdout).trim() || `Couldn’t ${action} hunk in ${filePath}.`);
    } else if (reverse) {
      const hasHead = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
      const res = hasHead
        ? await run('git', ['reset', 'HEAD', '--', literal(filePath)], {cwd: root, env: {GIT_TERMINAL_PROMPT: '0'}, timeout: 30_000})
        : await run('git', ['rm', '--cached', '-f', '--', literal(filePath)], {cwd: root, env: {GIT_TERMINAL_PROMPT: '0'}, timeout: 30_000});
      if (res.code !== 0) throw refuse('BAD_REQUEST', (res.stderr || res.stdout).trim() || `Couldn’t unstage ${filePath}.`);
    } else {
      const res = await run('git', ['add', '-A', '--', literal(filePath)], {cwd: root, env: {GIT_TERMINAL_PROMPT: '0'}, timeout: 30_000});
      if (res.code !== 0) throw refuse('BAD_REQUEST', (res.stderr || res.stdout).trim() || `Couldn’t stage ${filePath}.`);
    }
    const {stagedFiles} = await stagedFilesOf(root);
    return {ok: true, path: filePath, action, staged: stagedFiles.includes(filePath), stagedFiles};
  };

  const detectOperation = async root => {
    const checks = [
      ['MERGE_HEAD', 'merge'],
      ['rebase-merge', 'rebase'],
      ['rebase-apply', 'rebase'],
      ['CHERRY_PICK_HEAD', 'cherry-pick'],
      ['REVERT_HEAD', 'revert'],
    ];
    for (const [name, op] of checks) {
      const resolved = await git(root, ['rev-parse', '--path-format=absolute', '--git-path', name]);
      if (resolved.code !== 0) continue;
      const exists = await stat(resolved.stdout.trim()).then(() => true, () => false);
      if (exists) return op;
    }
    return null;
  };

  const inspectConflictFile = async (root, filePath, status = 'UU') => {
    let conflictMarkers = 0;
    let preview = '';
    try {
      const raw = await readFile(path.resolve(root, filePath), 'utf8');
      const lines = raw.split('\n');
      let firstMarkerIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('<<<<<<<')) {
          conflictMarkers++;
          if (firstMarkerIdx === -1) firstMarkerIdx = i;
        }
      }
      if (firstMarkerIdx >= 0) {
        const start = Math.max(0, firstMarkerIdx - 2);
        let end = Math.min(lines.length, firstMarkerIdx + 30);
        for (let i = firstMarkerIdx + 1; i < Math.min(lines.length, firstMarkerIdx + 80); i++) {
          if (lines[i].startsWith('>>>>>>>')) {
            end = Math.min(lines.length, i + 3);
            break;
          }
        }
        preview = lines.slice(start, end).join('\n').slice(0, 2000);
      }
    } catch {
      // Binary or deleted conflict path: leave preview empty.
    }
    return {path: filePath, status, conflictMarkers, preview};
  };

  const conflictsOf = async (root, {worktreeMergePlan} = {}) => {
    const [branchRes, unmergedRes, operation, statusRes] = await Promise.all([
      git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(root, ['ls-files', '--unmerged', '-z']),
      detectOperation(root),
      git(root, ['status', '--porcelain=v1', '-z']),
    ]);
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
    const base = branch && branch !== 'HEAD' ? await baseOf(root, branch).catch(() => null) : null;
    const statusByPath = new Map();
    for (const token of statusRes.stdout.split('\0')) {
      if (token.length >= 3) statusByPath.set(token.slice(3), token.slice(0, 2));
    }
    const unmergedPaths = new Set();
    for (const entry of unmergedRes.stdout.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab >= 0) unmergedPaths.add(entry.slice(tab + 1));
    }

    if (unmergedPaths.size > 0) {
      const files = await Promise.all([...unmergedPaths].sort().map(p => inspectConflictFile(root, p, statusByPath.get(p) ?? 'UU')));
      const opLabel = operation ?? 'merge';
      const list = files.map(f => `- ${f.path} (${f.status}${f.conflictMarkers ? `, ${f.conflictMarkers} conflict block${f.conflictMarkers === 1 ? '' : 's'}` : ''})`).join('\n');
      const prompt = `Resolve the ${opLabel} conflicts on branch ${branch ?? 'HEAD'}${base ? ` (base: ${base})` : ''}. Inspect each conflicted file below, reconcile both sides cleanly without losing intended behavior, remove all conflict markers, stage the resolved files, and verify tests/build pass:\n${list}`;
      return {hasConflicts: true, operation: opLabel, branch, base, files, prompt};
    }

    if (worktreeMergePlan?.conflicts?.length) {
      const files = worktreeMergePlan.conflicts.map(item => {
        const p = typeof item === 'string' ? item : String(item?.path ?? '');
        return {path: p, status: 'conflict', conflictMarkers: 0, preview: ''};
      }).filter(item => item.path);
      if (files.length) {
        const wtBranch = worktreeMergePlan.branch ?? branch;
        const wtBase = worktreeMergePlan.base ?? base;
        const list = files.map(f => `- ${f.path}`).join('\n');
        const prompt = `Merge or rebase branch ${wtBranch ?? 'HEAD'} against ${wtBase ?? 'its base'} and resolve the predicted merge conflicts in:\n${list}\nVerify tests and build after resolving.`;
        return {hasConflicts: true, operation: 'worktree-merge', branch: wtBranch, base: wtBase, files, prompt};
      }
    }

    return {hasConflicts: false, operation, branch, base, files: [], prompt: ''};
  };

  const contextDiff = async (root, {scope = 'all', paths, maxChars = 60_000} = {}) => {
    const cap = Math.max(1_000, Math.min(250_000, Math.trunc(maxChars)));
    const safePaths = Array.isArray(paths) && paths.length ? paths.map(p => literal(assertInsideRepo(root, p))) : [];
    const pathArgs = safePaths.length ? ['--', ...safePaths] : [];
    let rangeArgs;
    if (scope === 'unstaged') {
      rangeArgs = [...pathArgs];
    } else if (scope === 'staged') {
      rangeArgs = ['--cached', ...pathArgs];
    } else if (scope === 'branch') {
      const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      const base = branch && branch !== 'HEAD' ? await baseOf(root, branch).catch(() => null) : null;
      const ref = base ? await baseRef(root, base).catch(() => null) : null;
      const mergeBase = ref ? (await git(root, ['merge-base', ref, 'HEAD'])).stdout.trim() : '';
      const tree = await snapshotTree(root);
      rangeArgs = [mergeBase || EMPTY_TREE, tree, ...pathArgs];
    } else {
      const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
      const from = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
      const tree = await snapshotTree(root);
      rangeArgs = [from, tree, ...pathArgs];
    }
    const [numstatRes, nameStatusRes, statRes, diffRes] = await Promise.all([
      git(root, ['diff', '--numstat', '-z', ...rangeArgs]),
      git(root, ['diff', '--name-status', '-z', ...rangeArgs]),
      git(root, ['diff', '--stat', '--no-color', ...rangeArgs]),
      git(root, ['diff', '--no-color', ...rangeArgs]),
    ]);
    const statusMap = new Map();
    const nsTokens = nameStatusRes.stdout.split('\0');
    for (let i = 0; nsTokens[i];) {
      const st = nsTokens[i++][0];
      if (st === 'R' || st === 'C') i++;
      const p = nsTokens[i++];
      if (p) statusMap.set(p, st);
    }
    const files = [];
    for (const entry of numstatRes.stdout.split('\0')) {
      if (!entry) continue;
      const [add, del, filePath] = entry.split('\t');
      if (!filePath) continue;
      files.push({
        path: filePath,
        status: statusMap.get(filePath) ?? 'M',
        additions: add === '-' ? 0 : Number.parseInt(add, 10) || 0,
        deletions: del === '-' ? 0 : Number.parseInt(del, 10) || 0,
      });
    }
    const rawDiff = diffRes.stdout ?? '';
    const truncated = rawDiff.length > cap;
    const diff = truncated ? `${rawDiff.slice(0, cap)}\n\n[diff truncated at ${cap} chars]` : rawDiff;
    return {scope, files, stat: (statRes.stdout ?? '').trim(), diff, truncated};
  };

  const contextCommits = async (root, {limit = 20, query, sha} = {}) => {
    const count = Math.max(1, Math.min(100, Math.trunc(limit)));
    const branchRes = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
    const logArgs = ['log', `-n${count}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%ar'];
    if (query?.trim()) logArgs.push('--regexp-ignore-case', `--grep=${query.trim()}`);
    const logRes = await git(root, logArgs);
    const commits = logRes.code === 0
      ? logRes.stdout.split('\n').filter(Boolean).map(line => {
        const [fullSha, shortSha, subject, author, date, relativeDate] = line.split('\x1f');
        return {sha: fullSha, shortSha, subject, author, date, relativeDate};
      })
      : [];
    let detail;
    if (sha?.trim()) {
      const cleanSha = sha.trim();
      if (cleanSha.startsWith('-') || !/^[0-9a-fA-F]{4,64}$/.test(cleanSha)) {
        throw refuse('BAD_REQUEST', 'Invalid commit SHA.');
      }
      const [msgRes, statRes, diffRes] = await Promise.all([
        git(root, ['show', '-s', '--format=%B', cleanSha]),
        git(root, ['show', '--stat', '--format=', '--no-color', cleanSha]),
        git(root, ['show', '--format=', '--no-color', cleanSha]),
      ]);
      if (msgRes.code !== 0) throw refuse('NOT_FOUND', `Commit ${cleanSha} not found.`);
      const maxDiff = 60_000;
      const raw = diffRes.stdout ?? '';
      const truncated = raw.length > maxDiff;
      detail = {
        sha: cleanSha,
        message: msgRes.stdout.trim(),
        stat: statRes.stdout.trim(),
        diff: truncated ? `${raw.slice(0, maxDiff)}\n\n[commit diff truncated at ${maxDiff} chars]` : raw,
        truncated,
      };
    }
    return {branch, commits, ...(detail ? {detail} : {})};
  };

  const commitPreview = async root => {
    const [head, symbolic, tree, stagedInfo] = await Promise.all([
      git(root, ['rev-parse', '--verify', '-q', 'HEAD']),
      git(root, ['symbolic-ref', '-q', 'HEAD']),
      snapshotTree(root),
      stagedFilesOf(root),
    ]);
    const from = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
    const changes = (await ok(root, ['diff', '--name-status', '-z', '-M', from, tree])).split('\0');
    const files = [];
    for (let i = 0; changes[i];) {
      const status = changes[i++][0], previous = status === 'R' ? changes[i++] : undefined;
      files.push({path: changes[i++], status, ...(previous === undefined ? {} : {previous})});
    }
    const branch = symbolic.code === 0 ? symbolic.stdout.trim() : 'HEAD';
    const revision = createHash('sha256').update(JSON.stringify([root, branch, from, tree])).digest('hex');
    return {revision, files, stagedFiles: stagedInfo.stagedFiles, branch, from, tree};
  };
  const commitSelection = (preview, scope) => {
    if (!scope || (!Array.isArray(scope.paths) && scope.all !== true && scope.staged !== true))
      throw refuse('BAD_REQUEST', 'Choose files to commit, choose Staged changes, or choose Commit all.');
    if (scope.staged === true) {
      const staged = preview.stagedFiles ?? [];
      if (!staged.length) throw refuse('BAD_REQUEST', 'Nothing staged to commit.');
      return [...staged];
    }
    const files = scope.all === true ? preview.files : scope.paths.map(file => preview.files.find(change => change.path === file));
    if (files.includes(undefined)) throw refuse('BAD_REQUEST', 'Some selected files are no longer available to commit.');
    if (!files.length) throw refuse('BAD_REQUEST', 'Nothing to commit.');
    return [...new Set(files.flatMap(file => file.previous === undefined ? [file.path] : [file.previous, file.path]))];
  };
  const writeCommitMessage = async (accountId, chat, root, scope, preview = null) => {
    const {from, tree, branch, ...review} = preview ?? await commitPreview(root);
    const paths = scope ? commitSelection(review, scope) : [];
    const range = scope?.staged === true
      ? ['--cached']
      : [from, tree, ...(scope?.all === true || !scope ? [] : ['--', ...paths.map(literal)])];
    const [summary, patch, recent] = await Promise.all([ok(root, ['diff', '--stat', ...range]), ok(root, ['diff', '--no-color', ...range]),
      from === EMPTY_TREE ? '' : ok(root, ['log', '--no-color', '--format=- %s', '-12', from])]);
    if (!summary.trim()) throw refuse('BAD_REQUEST', 'Nothing to commit.');
    const {value, writer} = await complete(accountId, chat.id, commitPrompt({branch: branch.replace(/^refs\/heads\//, ''), summary, patch, recent}));
    const subject = sanitizeCommitSubject(value.subject), body = typeof value.body === 'string' ? value.body.trim() : '';
    return {message: body ? `${subject}\n\n${body}` : subject, ...writer ? {writer} : {}};
  };
  const writePullRequest = async (accountId, chat, root, branch, base) => {
    const ref = await baseRef(root, base), mergeBase = ref && (await git(root, ['merge-base', ref, 'HEAD'])).stdout.trim();
    if (!mergeBase) throw refuse('PRECONDITION_FAILED', 'This branch has no base to compare with.');
    const [commits, summary, patch, candidates] = await Promise.all([ok(root, ['log', '--no-color', '--format=- %s', `${mergeBase}..HEAD`]), ok(root, ['diff', '--stat', mergeBase, 'HEAD']),
      ok(root, ['diff', '--no-color', mergeBase, 'HEAD']), ok(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', '.github', 'docs', 'PULL_REQUEST_TEMPLATE.md', 'pull_request_template.md'])]);
    const templateFiles = candidates.split('\0').filter(file => /^(?:(?:\.github|docs)\/)?pull_request_template\.md$/i.test(file));
    const templateFile = ['.github', 'docs', ''].flatMap(folder => templateFiles.filter(file => (path.dirname(file) === '.' ? '' : path.dirname(file)) === folder))[0];
    const template = templateFile ? limitSection(await ok(root, ['show', `HEAD:${templateFile}`]), 10_000) : '';
    const messages = await services.SessionStore.listAllMessages?.(accountId, chat.id).catch(() => []) ?? [];
    const thread = messages.filter(message => message?.role === 'user').slice(-10).map(message => typeof message.content === 'string' ? message.content
      : (message.content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n')).filter(Boolean).join('\n\n');
    const verification = recordedVerification(messages, root);
    let value, writer;
    if (canWrite()) {
      try {
        ({value, writer} = await complete(accountId, chat.id, pullRequestPrompt({base, head: branch, commits, summary, patch, thread, template, verification})));
      } catch (error) {
        logger?.warn?.('[code] the pull request text couldn’t be written', {error: error.message});
      }
    }
    if (!value) {
      const title = (await ok(root, ['log', '-1', '--format=%s'])).trim();
      value = {title, body: template || '## Summary'};
    }
    return {title: sanitizePrTitle(value.title), body: testingSection(typeof value.body === 'string' ? value.body.trim() : '', verification, template), ...writer ? {writer} : {}};
  };
  const preparePullRequest = async (accountId, chat, root) => {
    const [branch, head] = await Promise.all([ok(root, ['rev-parse', '--abbrev-ref', 'HEAD']), ok(root, ['rev-parse', 'HEAD'])]);
    const base = await baseOf(root, branch.trim());
    if (!base) throw refuse('PRECONDITION_FAILED', 'This branch has no base to compare with.');
    const written = await writePullRequest(accountId, chat, root, branch.trim(), base);
    const hashes = (await ok(root, ['rev-parse', 'HEAD'])).trim();
    if (hashes !== head.trim()) throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
    const target = await githubBranch(root, branch.trim(), base, git), login = github.accountOf(accountId, chat);
    const viewer = login ?? (target && await github.viewer(root, await github.environment(root, login)));
    const hosted = !target && await hosts?.of(root);
    if (hosted && hosted.kind !== 'github') return {...written, head: hashes, branch: branch.trim(), base, host: {kind: hosted.kind, host: hosted.host, path: hosted.path}};
    return {...written, head: hashes, branch: branch.trim(), base, ...(target ? {
      repository: repositorySelector(target.base), headRepository: repositorySelector(target.head), login: viewer,
    } : {})};
  };
  const doCommit = async (root, message, scope, expected) => {
    const index = (await ok(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
    const lockedIndex = `${index}.lock`;
    const lock = await open(lockedIndex, 'wx').catch(error => {
      if (error.code !== 'EEXIST') throw error;
      throw refuse('CONFLICT', 'Git is already updating this checkout. Try again when it finishes.');
    });
    await lock.close();
    let scratch;
    try {
      const preview = await commitPreview(root);
      if (preview.revision !== expected) throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
      const paths = commitSelection(preview, scope);
      const operationPaths = (await ok(root, ['rev-parse', '--path-format=absolute', ...partialOperations.flatMap(name => ['--git-path', name])])).trimEnd().split('\n');
      if ((await Promise.all(operationPaths.map(file => stat(file).then(() => true, error => {
          if (error.code === 'ENOENT') return false;
          throw error;
      })))).some(Boolean)) throw refuse('PRECONDITION_FAILED', 'Finish the Git operation before committing from Aux.');
      if (await ok(root, ['ls-files', '--unmerged', '-z'])) throw refuse('PRECONDITION_FAILED', 'Resolve and stage Git conflicts before committing.');
      scratch = await mkdtemp(path.join(path.dirname(index), 'aux-commit-'));
      const nextIndex = path.join(scratch, 'index'), pathList = path.join(scratch, 'paths'), hooks = path.join(scratch, 'hooks');
      const env = {GIT_INDEX_FILE: nextIndex, GIT_TERMINAL_PROMPT: '0'};
      try {
        const written = await stat(index);
        await copyFile(index, nextIndex, constants.COPYFILE_EXCL);
        // Preserve Git’s racy-file checks when reading the copied stat cache.
        await utimes(nextIndex, written.atime, written.mtime);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const execute = async args => {
        const result = await run('git', args, {cwd: root, env, timeout: 120_000});
        if (result.code !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || 'Git couldn’t commit these files.');
      };
      // Git needs intent-to-add for untracked paths before --only will consider them. Keep that and all
      // hook staging in the alternate index until Git succeeds. The ordinary index lock excludes other writers.
      const stagedOnly = scope?.staged === true;
      let selection = [];
      if (!stagedOnly) {
        await writeFile(pathList, `${paths.map(literal).join('\0')}\0`);
        selection = [`--pathspec-from-file=${pathList}`, '--pathspec-file-nul'];
        const untracked = (await ok(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0');
        const intents = untracked.filter(file => paths.includes(file));
        if (intents.length) await execute(['add', '-N', '--', ...intents.map(literal)]);
      }
      // Run the user's normal hooks from an equivalent directory and delegate the original ref hook too.
      const hooksPath = await run('git', ['rev-parse', '--git-path', 'hooks'], {cwd: root, env});
      if (hooksPath.code !== 0) throw refuse('BAD_REQUEST', hooksPath.stderr.trim() || 'Git couldn’t find the repository hooks.');
      const localHooks = path.resolve(root, hooksPath.stdout.trimEnd());
      await mkdir(hooks);
      const existing = await readdir(localHooks).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
      });
      for (const name of existing) {
        if (name !== 'reference-transaction') await symlink(path.join(localHooks, name), path.join(hooks, name));
      }
      const check = path.join(scratch, 'check');
      await writeFile(check, checkCommitBase(preview.from, preview.branch), {mode: 0o700});
      const originalRefHook = path.join(localHooks, 'reference-transaction');
      await writeFile(path.join(hooks, 'reference-transaction'), `#!/bin/sh
input="$(mktemp ${shellArgument(path.join(scratch, 'ref-XXXXXX'))})" || exit 1
trap 'rm -f "$input"' EXIT
cat >"$input" || exit 1
if [ "$1" = prepared ]; then
  ${shellArgument(check)} <"$input" || exit $?
fi
if [ -x ${shellArgument(originalRefHook)} ]; then
  ${shellArgument(originalRefHook)} "$@" <"$input"
fi
`, {mode: 0o700});
      if (stagedOnly) {
        // Commit the staged hunks/files directly from `nextIndex`, leaving unstaged working-tree hunks untouched.
        await execute(['-c', `core.hooksPath=${hooks}`, 'commit', '-m', message]);
      } else {
        await execute(['-c', `core.hooksPath=${hooks}`, 'commit', '--only', ...selection, '-m', message]);
      }
      const committed = (await ok(root, ['rev-parse', 'HEAD'])).trim();
      if (!stagedOnly) {
        // --only gives hooks a temporary index. Mirror the tree delta it actually
        // committed, including generated files, without restaging the working tree.
        const delta = await ok(root, ['diff-tree', '--name-only', '--no-renames', '-r', '-z', preview.from, committed]);
        if (delta) {
          const updated = await run('git', ['--literal-pathspecs', 'reset', '-q', committed, '--pathspec-from-file=-', '--pathspec-file-nul'], {cwd: root, env, input: delta, timeout: 120_000});
          if (updated.code !== 0) throw refuse('BAD_REQUEST', updated.stderr || 'The commit landed but Git could not update its index.');
        }
      }
      await rename(nextIndex, index);
      return committed;
    } finally {
      await unlink(lockedIndex);
      if (scratch) await rm(scratch, {recursive: true, force: true});
    }
  };
  const doPush = async (chat, root) => {
    const branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const target = await githubBranch(root, branch, await baseOf(root, branch), git);
    // Git push uses the remote's configured transport and credentials. GH_TOKEN belongs only to GitHub API commands.
    const result = await run('git', ['push', '-u', target?.headName ?? 'origin', target ? `HEAD:refs/heads/${target.headRef}` : 'HEAD'], {cwd: root, env: {GIT_TERMINAL_PROMPT: '0'}, timeout: 120_000});
    if (result.code !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || 'Push failed.');
    setPr(chat.cwd, (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim());
    return true;
  };
  const doPull = async root => {
    const result = await run('git', ['pull', '--ff-only'], {cwd: root, env: {GIT_TERMINAL_PROMPT: '0'}, timeout: 120_000});
    if (result.code !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || 'Pull failed.');
    return true;
  };
  /** A pull request on Bitbucket, or a merge request on GitLab, opened as the person through the host's own login. */
  const hostPullRequest = async (accountId, chat, root, host, {title, body, head, reviewedBranch, reviewedBase, draft}) => {
    const branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), base = await baseOf(root, branch);
    if (!base) throw refuse('PRECONDITION_FAILED', 'This branch has no base to compare with.');
    if (head !== undefined && (head !== (await ok(root, ['rev-parse', 'HEAD'])).trim() || reviewedBranch !== branch || reviewedBase !== base))
      throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
    const written = title ? {title, body: body ?? ''} : await writePullRequest(accountId, chat, root, branch, base);
    const linked = (services.SessionStore.get(accountId, chat.id)?.toolState?.code?.issues ?? []).filter(issue => issue.repo.toLowerCase() === host.path.toLowerCase());
    const refs = issueReferences(written.body, linked, {repo: host.path, closes: base === await defaultBase(root, git)});
    try {
      const made = await hosts.create(root, host, {branch, base, title: written.title, body: withReferences(written.body, refs), draft: !!draft});
      return {url: made.url, created: true};
    } catch (error) {
      throw refuse('BAD_REQUEST', error.message);
    }
  };
  const doPullRequest = async (accountId, chat, root, input = {}) => {
    const hosted = await hosts?.of(root);
    if (hosted && hosted.kind !== 'github') return hostPullRequest(accountId, chat, root, hosted, input);
    const {title, body, head, reviewedBranch, reviewedBase, reviewedRepository, reviewedHeadRepository, reviewedLogin} = input;
    const branch = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), base = await baseOf(root, branch);
    const target = await githubBranch(root, branch, base, git), login = github.accountOf(accountId, chat);
    const repository = target ? repositorySelector(target.base) : undefined;
    if (head !== undefined && (head !== (await ok(root, ['rev-parse', 'HEAD'])).trim() || reviewedBranch !== branch || reviewedBase !== base))
      throw refuse('CONFLICT', 'The checkout changed. Review the files and try again.');
    const env = await github.environment(root, login);
    const viewer = login ?? (head && target ? await github.viewer(root, env) : null);
    if (head && (reviewedRepository !== repository || (reviewedLogin ?? null) !== viewer || reviewedHeadRepository !== (target ? repositorySelector(target.head) : undefined)))
      throw refuse('CONFLICT', 'The GitHub repository or account changed. Review the pull request again.');
    // Written by the chat's model when it can; gh's own --fill when it can't. Either way it names the chat's linked issues.
    const written = title ? {title, body: body ?? ''} : base && canWrite() ? await writePullRequest(accountId, chat, root, branch, base).catch(error =>
      (logger?.warn?.('[code] the pull request text couldn’t be written', {error: error.message}), null)) : null;
    const refs = base ? await references(accountId, chat, root, base, written?.body ?? '') : [];
    const text = written ? ['--title', written.title, '--body', withReferences(written.body, refs)] : ['--fill', ...refs.length ? ['--body', refs.join('\n')] : []];
    const sameRepository = !target || repositorySelector(target.head) === repository;
    const commands = ['pr', 'create', ...(base ? ['--base', base] : []), ...(target ? ['--head', sameRepository ? target.headRef : `${target.head.owner}:${target.headRef}`] : []), ...text];
    const gh = await hasGh() ? await github.command(root, env, target, commands, 120_000) : {stdout: '', stderr: ''};
    const url = /https:\/\/\S+\/pull\/(\d+)/.exec(gh.stdout + gh.stderr);
    // The one just made shows at once; a read of gh that was already on its way can't hide it again (E-18).
    if (url) {
      const number = Number(url[1]);
      if (target) {
        const current = services.SessionStore.get(accountId, chat.id);
        const linked = {host: target.base.host, owner: target.base.owner, repository: target.base.name, number};
        services.SessionStore.update(accountId, chat.id, {toolState: {...current.toolState, code: {...current.toolState?.code, pullRequest: linked}}});
      }
      setPr(chat.cwd, branch, {number, state: 'open', url: url[0], checks: null}, login);
      await rememberPullRequest?.(accountId, chat, root, url[0], viewer, env).catch(error =>
        logger?.warn?.('[code] could not save the pull request’s chat link', {error: error.message}));
      return {url: url[0], created: true};
    }
    setPr(chat.cwd, branch);
    const remote = await git(root, ['remote', 'get-url', 'origin']), compare = compareUrl(remote.stdout.trim(), branch, base);
    if (compare) return {url: compare, created: false};
    throw refuse('BAD_REQUEST', (gh.stderr || gh.stdout).trim() || 'Aux couldn’t open a pull request for this branch.');
  };
  return {canWrite, stagedFilesOf, stageHunk, conflictsOf, contextDiff, contextCommits, commitPreview, commitSelection, writeCommitMessage, preparePullRequest, doCommit, doPush, doPull, doPullRequest};
}
