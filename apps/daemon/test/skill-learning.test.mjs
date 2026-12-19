// Tests for procedural skill learning, skill_manage, usage sidecar lifecycle, SHA-256 rollback ledger,
// advisory linter, and warm-cache background skill review (ABA-safe abort + 15s ReviewIdleQueue).
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {
  readSkillUsage,
  recordSkillUsage,
  setSkillPinned,
  transitionSkillLifecycle,
  usageSidecarPath,
} = await import(new URL('../src/skills/usage.ts', import.meta.url).href);
const {
  LEDGER_FILE,
  BACKUP_BLOBS_DIR,
  readLedgerEntries,
  rollbackSkillMutation,
} = await import(new URL('../src/skills/ledger.ts', import.meta.url).href);
const {collectSkillsForSettings} = await import('../src/skills/settings.ts');
const {lintSkill} = await import(new URL('../src/skills/linter.ts', import.meta.url).href);
const {
  createSkillManageTool,
  SkillLockManager,
  SkillReadTracker,
} = await import(new URL('../src/tools/skill-manage.ts', import.meta.url).href);
const {
  buildSkillReviewPrompt,
  createBackgroundSkillReview,
  hasUserCorrectionSignal,
  shouldTriggerSkillReview,
} = await import(new URL('../src/skills/background-review.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-skill-learning-'));
after(() => rmSync(root, {recursive: true, force: true}));

function makeSkillsDir(label) {
  const dir = path.join(root, label);
  mkdirSync(dir, {recursive: true});
  return dir;
}

test('usage sidecar transitions active -> stale -> archived, respects pinned, and reactivates on use', () => {
  const skillDir = path.join(makeSkillsDir('usage'), 'user', 'deploy-flow');
  mkdirSync(skillDir, {recursive: true});
  const t0 = 1_700_000_000_000;
  const day = 24 * 60 * 60 * 1000;

  const first = recordSkillUsage(skillDir, 'deploy-flow', {kind: 'invoke', outcome: 'success', now: t0});
  assert.equal(first.state, 'active');
  assert.equal(first.invocations, 1);
  assert.equal(first.successCount, 1);
  assert.equal(existsSync(usageSidecarPath(skillDir)), true);

  const stale = transitionSkillLifecycle(skillDir, 'deploy-flow', {now: t0 + 35 * day});
  assert.equal(stale.state, 'stale');

  const archived = transitionSkillLifecycle(skillDir, 'deploy-flow', {now: t0 + 95 * day});
  assert.equal(archived.state, 'archived');
  assert.equal(archived.archivedAt, t0 + 95 * day);

  // Pinning immediately restores active and resists aging.
  const pinned = setSkillPinned(skillDir, 'deploy-flow', true, {now: t0 + 96 * day});
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.state, 'active');
  const stillActive = transitionSkillLifecycle(skillDir, 'deploy-flow', {now: t0 + 500 * day});
  assert.equal(stillActive.state, 'active');

  // Unpinned + reloaded resets active.
  setSkillPinned(skillDir, 'deploy-flow', false, {now: t0 + 100 * day});
  transitionSkillLifecycle(skillDir, 'deploy-flow', {now: t0 + 250 * day});
  assert.equal(readSkillUsage(skillDir, 'deploy-flow').state, 'archived');
  const reloaded = recordSkillUsage(skillDir, 'deploy-flow', {kind: 'load', now: t0 + 251 * day});
  assert.equal(reloaded.state, 'active');
  assert.equal(reloaded.loadCount, 1);
});

test('skill origin survives edits and sync, and only exact legacy ledger matches count', async () => {
  const skillsDir = makeSkillsDir('origin');
  const tool = createSkillManageTool({skillsDir, actor: 'background_review'});
  const create = {action: 'create', name: 'Weekly', description: 'Weekly reviews', body: 'Read reports.'};
  await tool.execute('a', create);
  await tool.execute('b', {action: 'patch', name: 'Weekly', body: 'Read weekly reports.'});
  const file = path.join(skillsDir, 'user', 'weekly', 'SKILL.md');
  const [skill] = collectSkillsForSettings(skillsDir);
  assert.equal(skill.creator, 'user');
  assert.equal(skill.metadata.auxCreatedBy, 'background_review');
  const other = makeSkillsDir('synced');
  mkdirSync(path.join(other, 'user', 'weekly'), {recursive: true});
  writeFileSync(path.join(other, 'user', 'weekly', 'SKILL.md'), readFileSync(file));
  assert.equal(collectSkillsForSettings(other)[0].metadata.auxCreatedBy, 'background_review');

  const legacy = readFileSync(file, 'utf8').replace(/^auxCreatedBy: .+\n/m, '');
  const {sha256Hex, appendLedgerEntry} = await import('../src/skills/ledger.ts');
  writeFileSync(file, legacy);
  appendLedgerEntry(skillsDir, {actor: 'agent', skillName: 'Weekly', action: 'create', skillDir: 'user/weekly',
    before: {'SKILL.md': null}, after: {'SKILL.md': sha256Hex(legacy)}});
  await tool.execute('c', {action: 'patch', name: 'Weekly', body: 'Read and summarize reports.'});
  assert.equal(collectSkillsForSettings(skillsDir)[0].metadata.auxCreatedBy, 'agent');
  writeFileSync(file, legacy + 'Replaced at the same path.');
  assert.equal(collectSkillsForSettings(skillsDir)[0].metadata.auxCreatedBy, undefined);
});

test('skill_manage create/patch/write_file/remove_file writes SHA-256 ledger and supports 1-click rollback', async () => {
  const skillsDir = makeSkillsDir('manage');
  const tool = createSkillManageTool({skillsDir, actor: 'agent', sessionId: 'sess-1'});

  const created = await tool.execute('c1', {
    action: 'create',
    name: 'Git Rebase Helper',
    description: 'Clean rebase workflows for feature branches',
    body: '## Steps\n1. Fetch origin.\n2. Rebase interactively.',
    keywords: ['rebase'],
    summary: 'Initial skill',
  });
  assert.match(created.content[0].text, /Created user skill "Git Rebase Helper"/);
  const createId = created.details.ledgerEntryId;
  const skillFile = path.join(skillsDir, 'user', 'git-rebase-helper', 'SKILL.md');
  assert.equal(existsSync(skillFile), true);
  assert.equal(existsSync(path.join(skillsDir, LEDGER_FILE)), true);
  assert.equal(existsSync(path.join(skillsDir, BACKUP_BLOBS_DIR)), true);

  // Patch the skill.
  const patched = await tool.execute('c2', {
    action: 'patch',
    name: 'Git Rebase Helper',
    old_text: '2. Rebase interactively.',
    new_text: '2. Rebase interactively with `--autostash`.\n3. Check references/flags.md.',
    summary: 'Add autostash tip',
  });
  assert.match(patched.content[0].text, /Patched skill/);
  assert.match(readFileSync(skillFile, 'utf8'), /--autostash/);

  // Write and remove a supporting file.
  await tool.execute('c3', {
    action: 'write_file',
    name: 'Git Rebase Helper',
    file_path: 'references/flags.md',
    content: '# Flags\n- `--autostash`\n',
  });
  const refFile = path.join(skillsDir, 'user', 'git-rebase-helper', 'references', 'flags.md');
  assert.equal(existsSync(refFile), true);

  await tool.execute('c4', {
    action: 'remove_file',
    name: 'Git Rebase Helper',
    file_path: 'references/flags.md',
  });
  assert.equal(existsSync(refFile), false);

  // Roll back the remove_file -> restores references/flags.md from content-addressed blob.
  const undoRemove = await tool.execute('c5', {action: 'rollback', name: 'Git Rebase Helper'});
  assert.match(undoRemove.content[0].text, /Restored 1 file/);
  assert.equal(existsSync(refFile), true);
  assert.equal(readFileSync(refFile, 'utf8'), '# Flags\n- `--autostash`\n');

  // Roll back the initial creation entry -> restores clean state.
  const undoCreate = rollbackSkillMutation(skillsDir, {entryId: createId});
  assert.deepEqual(undoCreate.removedFiles, ['SKILL.md']);
  assert.equal(existsSync(skillFile), false);

  const entries = readLedgerEntries(skillsDir, {skillName: 'Git Rebase Helper'});
  assert.equal(entries.length, 6);
});

test('skill_manage enforces read-before-write in background reviews, user locked protection, and per-skill FIFO lock', async () => {
  const skillsDir = makeSkillsDir('guards');
  const tracker = new SkillReadTracker();
  const locks = new SkillLockManager();

  // Seed an unlocked skill and a locked skill.
  const unlockedDir = path.join(skillsDir, 'user', 'umbrella');
  const lockedDir = path.join(skillsDir, 'user', 'locked-skill');
  mkdirSync(unlockedDir, {recursive: true});
  mkdirSync(lockedDir, {recursive: true});
  writeFileSync(path.join(unlockedDir, 'SKILL.md'), '---\nname: umbrella\ndescription: Umbrella skill\n---\nLine A\n');
  writeFileSync(path.join(lockedDir, 'SKILL.md'), '---\nname: locked-skill\ndescription: User locked\nlocked: true\n---\nKeep exact.\n');

  const reviewTool = createSkillManageTool({
    skillsDir,
    locks,
    actor: 'background_review',
    requireReadBeforeWrite: true,
    readTracker: tracker,
  });

  // Patching before reading fails in background_review mode.
  await assert.rejects(
    reviewTool.execute('r1', {action: 'patch', name: 'umbrella', old_text: 'Line A', new_text: 'Line B'}),
    /Read-before-write required/,
  );

  // Reading unlocks patching for that skill.
  const readRes = await reviewTool.execute('r2', {action: 'read', name: 'umbrella'});
  assert.match(readRes.content[0].text, /Line A/);
  await reviewTool.execute('r3', {action: 'patch', name: 'umbrella', old_text: 'Line A', new_text: 'Line B'});
  assert.match(readFileSync(path.join(unlockedDir, 'SKILL.md'), 'utf8'), /Line B/);

  // Locked skill refuses mutation even after reading.
  await reviewTool.execute('r4', {action: 'read', name: 'locked-skill'});
  await assert.rejects(
    reviewTool.execute('r5', {action: 'patch', name: 'locked-skill', old_text: 'Keep exact.', new_text: 'Changed'}),
    /locked by the user/,
  );

  // Path traversal is refused.
  await assert.rejects(
    reviewTool.execute('r6', {action: 'write_file', name: 'umbrella', file_path: '../escape.md', content: 'nope'}),
    /cannot traverse/,
  );

  // Per-skill lock serializes concurrent mutations cleanly.
  const order = [];
  await Promise.all([
    locks.withLock('same-skill', async () => {
      order.push('start-1');
      await new Promise(resolve => setTimeout(resolve, 25));
      order.push('end-1');
    }),
    locks.withLock('same-skill', async () => {
      order.push('start-2');
      order.push('end-2');
    }),
  ]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('advisory linter detects oversized-body, incident-log-shape, and references-sprawl without blocking writes', async () => {
  const skillsDir = makeSkillsDir('lint');
  const tool = createSkillManageTool({skillsDir});
  const bigBody = [
    '## 2026-10-01 Incident #1',
    '- 2026-10-01 fixed foo',
    '- 2026-10-02 fixed bar',
    '- 2026-10-03 fixed baz',
    ...Array.from({length: 420}, (_, index) => `Detail line ${index}`),
  ].join('\n');

  // Even with lint issues, create succeeds (advisory only — zero nerfs!).
  const res = await tool.execute('l1', {
    action: 'create',
    name: 'Noisy Skill',
    description: 'Tests advisory lint rules',
    body: bigBody,
  });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /oversized-body/);
  assert.match(res.content[0].text, /incident-log-shape/);

  await tool.execute('l2', {
    action: 'write_file',
    name: 'Noisy Skill',
    file_path: 'references/orphan.md',
    content: 'Not linked anywhere.',
  });
  const lint = lintSkill(path.join(skillsDir, 'user', 'noisy-skill'));
  assert.equal(lint.advisory, true);
  assert.ok(lint.issues.some(issue => issue.rule === 'oversized-body'));
  assert.ok(lint.issues.some(issue => issue.rule === 'incident-log-shape'));
  assert.ok(lint.issues.some(issue => issue.rule === 'references-sprawl'));
});

test('background review triggers, Hermes anti-bloat/anti-self-nerf prompt, ABA-safe foreground abort, and 15s ReviewIdleQueue', async () => {
  const skillsDir = makeSkillsDir('bg-review');
  mkdirSync(path.join(skillsDir, 'user', 'xcode-builds'), {recursive: true});
  writeFileSync(
    path.join(skillsDir, 'user', 'xcode-builds', 'SKILL.md'),
    '---\nname: xcode-builds\ndescription: Xcode build recipes\n---\nUse xcbeautify.\n',
  );

  // Trigger signals.
  assert.equal(hasUserCorrectionSignal(['No, actually use pnpm instead of npm']), true);
  assert.equal(hasUserCorrectionSignal(['Thanks!']), false);
  assert.deepEqual(shouldTriggerSkillReview({toolIterations: 6}), {trigger: true, reason: 'tool_iterations'});
  assert.deepEqual(shouldTriggerSkillReview({toolIterations: 1, userCorrected: true}), {trigger: true, reason: 'user_correction'});
  assert.deepEqual(shouldTriggerSkillReview({toolIterations: 10, incognito: true}), {trigger: false, reason: 'none'});

  // Prompt contract check.
  const prompt = buildSkillReviewPrompt({skillsDir, triggerReason: 'tool_iterations', toolIterations: 7});
  assert.match(prompt, /xcode-builds/);
  assert.match(prompt, /patching an existing class-level umbrella skill/i);
  assert.match(prompt, /NEVER record negative tool capability claims/i);
  assert.match(prompt, /NO_SKILL_UPDATE/);

  // ABA-safe foreground abort settles promptly even when a forked callback ignores abort.
  const manager = createBackgroundSkillReview({localIdleMs: 30, abortSettleMs: 80});
  let receivedSignal;
  const started = Promise.withResolvers();
  const launched = manager.onTurnEnd({
    accountId: 0,
    sessionId: 'chat-cloud',
    skillsDir,
    toolIterations: 6,
    isLocalModel: false,
    async runForkedReview(req) {
      receivedSignal = req.signal;
      started.resolve();
      // Deliberately hang beyond abortSettleMs to prove bounded <= 2s settle.
      await new Promise(resolve => setTimeout(resolve, 1000));
    },
  });
  assert.equal(launched.scheduled, true);
  assert.equal(launched.queued, false);
  await started.promise;

  const abortStart = performance.now();
  const aborted = await manager.onForegroundUserMessage('chat-cloud');
  const elapsed = performance.now() - abortStart;
  assert.equal(aborted.aborted, true);
  assert.equal(receivedSignal.aborted, true);
  assert.ok(elapsed < 500, `Expected bounded abort settle, got ${elapsed}ms`);

  // Local model ReviewIdleQueue defers execution until idle window elapses and cancels on foreground message.
  const localRuns = [];
  manager.onTurnEnd({
    accountId: 0,
    sessionId: 'chat-local',
    skillsDir,
    toolIterations: 5,
    isLocalModel: true,
    async runForkedReview(req) {
      localRuns.push({generation: req.generation, aborted: req.signal.aborted});
    },
  });
  assert.equal(manager.status().queuedLocalCount, 1);
  // Foreground message arrives before idleMs -> cancels queued local review (ABA-safe).
  await manager.onForegroundUserMessage('chat-local');
  assert.equal(manager.status().queuedLocalCount, 0);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(localRuns.length, 0);

  // Second local turn left quiet executes after idleMs.
  const second = manager.onTurnEnd({
    accountId: 0,
    sessionId: 'chat-local',
    skillsDir,
    toolIterations: 8,
    isLocalModel: true,
    async runForkedReview(req) {
      localRuns.push({generation: req.generation, aborted: req.signal.aborted});
    },
  });
  assert.equal(second.queued, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(localRuns.length, 1);
  assert.equal(localRuns[0].generation, second.generation);

  await manager.dispose();
});

test('skill_manage enforces per-file read-before-write, resolves slug rollback, protects locked skills on automated rollback, and handles concurrent reads', async () => {
  const skillsDir = makeSkillsDir('manage-edge');
  const tracker = new SkillReadTracker();
  const agentTool = createSkillManageTool({
    skillsDir,
    actor: 'background_review',
    requireReadBeforeWrite: true,
    readTracker: tracker,
  });

  // Create skill with mixed-case spaced frontmatter name (`Deploy Pipeline` -> folder `deploy-pipeline`) + supporting file.
  await agentTool.execute('c1', {
    action: 'create',
    name: 'Deploy Pipeline',
    description: 'Production deploy checklist',
    body: '## Steps\n1. Build.',
  });
  await agentTool.execute('c2', {
    action: 'write_file',
    name: 'Deploy Pipeline',
    file_path: 'references/other.md',
    content: 'original ref\n',
  });

  // Fresh tracker: reading ONLY SKILL.md must NOT allow overwriting or removing existing references/other.md!
  const freshTracker = new SkillReadTracker();
  const strictTool = createSkillManageTool({
    skillsDir,
    actor: 'background_review',
    requireReadBeforeWrite: true,
    readTracker: freshTracker,
  });
  await strictTool.execute('r1', {action: 'read', name: 'deploy-pipeline'});
  await assert.rejects(
    () => strictTool.execute('w1', {action: 'write_file', name: 'deploy-pipeline', file_path: 'references/other.md', content: 'clobbered\n'}),
    /Read-before-write required/,
  );
  await assert.rejects(
    () => strictTool.execute('rm1', {action: 'remove_file', name: 'deploy-pipeline', file_path: 'references/other.md'}),
    /Read-before-write required/,
  );

  // After explicitly reading references/other.md, write_file succeeds.
  await strictTool.execute('r2', {action: 'read', name: 'deploy-pipeline', file_path: 'references/other.md'});
  await strictTool.execute('w2', {action: 'write_file', name: 'deploy-pipeline', file_path: 'references/other.md', content: 'updated ref\n'});
  const refFile = path.join(skillsDir, 'user', 'deploy-pipeline', 'references', 'other.md');
  assert.equal(readFileSync(refFile, 'utf8'), 'updated ref\n');

  // Rollback by folder slug (`deploy-pipeline`) matches frontmatter name (`Deploy Pipeline`).
  await strictTool.execute('rb1', {action: 'rollback', name: 'deploy-pipeline'});
  assert.equal(readFileSync(refFile, 'utf8'), 'original ref\n');

  // Locked skill blocks rollback for non-user actors, while user actor can still undo.
  const skillFile = path.join(skillsDir, 'user', 'deploy-pipeline', 'SKILL.md');
  writeFileSync(skillFile, readFileSync(skillFile, 'utf8').replace('---\n', '---\nlocked: true\n'), 'utf8');
  await assert.rejects(
    () => strictTool.execute('rb2', {action: 'rollback', name: 'deploy-pipeline'}),
    /locked by the user/,
  );
  const userTool = createSkillManageTool({skillsDir, actor: 'user'});
  const userUndo = await userTool.execute('rb3', {action: 'rollback', name: 'deploy-pipeline'});
  assert.match(userUndo.content[0].text, /Rolled back/);

  // Concurrent reads do not collide on .usage.json temp files.
  const reads = await Promise.all(
    Array.from({length: 12}, (_, idx) => userTool.execute(`cr-${idx}`, {action: 'read', name: 'deploy-pipeline'})),
  );
  assert.equal(reads.length, 12);
  for (const res of reads) assert.equal(res.isError, undefined);
});
