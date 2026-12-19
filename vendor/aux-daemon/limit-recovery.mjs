/* See THIRD_PARTY.md for applicable source credits. */
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const CONTINUE_TEXT = 'Continue where you left off.';
/** setTimeout's longest delay; a later reset is waited for in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The usage limit a chat's latest run ended on, or null: `chat` has `status`, `archivedAt`, `suspension` and
 * `latestRun` ({turnId, finishedAt, finalAssistantMessage}). */
export function usageLimitOf(chat) {
  const failure = chat?.latestRun?.finalAssistantMessage?.at?.(-1)?.failure;
  if (failure?.class !== 'usage_limit' || chat.status === 'running' || chat.status === 'suspended') return null;
  return {resetAt: typeof failure.resetAt === 'string' ? failure.resetAt : null};
}

/** What the chat's limit asks for now: `{type: 'arm', key, resetAt}`, `{type: 'resume', key}`, or null.
 * `recovery` is the continuation armed for the chat, if any; `arm` says the user asked for one. */
export function limitRecoveryCommand(chat, {recovery, nowMs, arm = false}) {
  const limit = usageLimitOf(chat), run = chat?.latestRun;
  if (!limit?.resetAt || !run?.turnId || chat.archivedAt || chat.suspension && !chat.suspension.response && !chat.suspension.error) return null;
  const resetMs = Date.parse(limit.resetAt), endedMs = new Date(run.finishedAt ?? chat.updatedAt ?? 0).getTime();
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (!Number.isFinite(resetMs) || resetMs <= endedMs) return null;
  const key = `${chat.id}:${run.turnId}:${resetMs}`;
  if (recovery?.key !== key) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS || !arm) return null;
    return {type: 'arm', key, resetAt: limit.resetAt};
  }
  return resetMs > nowMs ? null : {type: 'resume', key};
}

/** The armed continuations and their timers. `s`: SessionStore, GlobalAgentSessionServer, EventBus,
 * getAccountRoot, AccountRegistry, logger. */
export function createLimitRecovery(s, {now = Date.now} = {}) {
  const armed = new Map(), timers = new Map(), loaded = new Set();
  const keyOf = (accountId, sessionId) => `${accountId}:${sessionId}`;
  const file = accountId => path.join(s.getAccountRoot(accountId), 'usage-limit-recovery.json');
  const chatOf = (accountId, sessionId) => {
    const session = s.SessionStore.get(accountId, sessionId);
    return session && {...session, latestRun: s.SessionStore.getLatestTurn(accountId, sessionId)};
  };
  const save = accountId => {
    const recoveries = Object.fromEntries([...armed.values()].filter(entry => entry.accountId === accountId).map(entry => [entry.sessionId, {key: entry.key, resetAt: entry.resetAt}]));
    const target = file(accountId), temporary = `${target}.${process.pid}.tmp`;
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(temporary, JSON.stringify({version: 1, recoveries}), {mode: 0o600});
    renameSync(temporary, target);
  };
  const forget = (accountId, sessionId) => {
    const id = keyOf(accountId, sessionId);
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (!armed.delete(id)) return false;
    save(accountId);
    return true;
  };
  const schedule = entry => {
    const id = keyOf(entry.accountId, entry.sessionId);
    clearTimeout(timers.get(id));
    const timer = setTimeout(() => void due(entry.accountId, entry.sessionId), Math.min(MAX_TIMER_MS, Math.max(0, Date.parse(entry.resetAt) - now())));
    timer.unref?.();
    timers.set(id, timer);
  };
  /** A continuation's time came: it runs once, if the chat still ends on that limit. */
  const due = async (accountId, sessionId) => {
    const entry = armed.get(keyOf(accountId, sessionId));
    if (!entry) return;
    const command = limitRecoveryCommand(chatOf(accountId, sessionId), {recovery: entry, nowMs: now()});
    if (command?.type !== 'resume') {
      // Not yet (a long wait in steps), or the chat moved on: a new run, archived, a request open.
      if (Date.parse(entry.resetAt) > now() && chatOf(accountId, sessionId)) return schedule(entry);
      return void forget(accountId, sessionId);
    }
    forget(accountId, sessionId);
    const message = {role: 'user', content: [{type: 'text', text: CONTINUE_TEXT}], timestamp: now()};
    await s.GlobalAgentSessionServer.startRun(accountId, sessionId, agent => agent.prompt(s.GlobalAgentSessionServer.resumeLimitedGoal?.(accountId, sessionId) ?? message), {trigger: 'user'})
      .catch(error => s.logger.warn('[UsageLimit] The continuation at the reset did not start', {sessionId, error: error instanceof Error ? error.message : String(error)}));
  };
  const load = accountId => {
    if (loaded.has(accountId)) return;
    loaded.add(accountId);
    let saved;
    try { saved = JSON.parse(readFileSync(file(accountId), 'utf8')); } catch { return; }
    if (saved?.version !== 1 || !saved.recoveries || typeof saved.recoveries !== 'object') return;
    for (const [sessionId, recovery] of Object.entries(saved.recoveries)) {
      if (typeof recovery?.key !== 'string' || typeof recovery.resetAt !== 'string') continue;
      const entry = {accountId, sessionId, key: recovery.key, resetAt: recovery.resetAt};
      armed.set(keyOf(accountId, sessionId), entry);
      schedule(entry);
    }
  };
  // Any new user message cancels a continuation. The continuation's own message comes after it was forgotten.
  s.EventBus.on('message:added', ({data}) => {
    if (data?.messageRole === 'user' && armed.has(keyOf(data.accountId, data.sessionId))) forget(data.accountId, data.sessionId);
  });
  for (const account of s.AccountRegistry.getAll?.().accounts ?? []) {
    try { load(account.id); } catch (error) { s.logger.warn('[UsageLimit] Armed continuations unavailable', {accountId: account.id, error: String(error)}); }
  }
  return {
    limit(accountId, sessionId) {
      load(accountId);
      const limit = usageLimitOf(chatOf(accountId, sessionId));
      return limit ? {resetAt: limit.resetAt, armed: armed.has(keyOf(accountId, sessionId))} : null;
    },
    resumeAtReset(accountId, sessionId) {
      load(accountId);
      const recovery = armed.get(keyOf(accountId, sessionId));
      const command = limitRecoveryCommand(chatOf(accountId, sessionId), {recovery, nowMs: now(), arm: true});
      if (!command) {
        if (recovery && usageLimitOf(chatOf(accountId, sessionId))) return {resetAt: recovery.resetAt, armed: true};
        throw Error('This chat can’t resume at its reset: it isn’t waiting on a usage limit with a reset time ahead.');
      }
      if (command.type === 'resume') {
        void due(accountId, sessionId);
        return {resetAt: recovery.resetAt, armed: true};
      }
      const entry = {accountId, sessionId, key: command.key, resetAt: command.resetAt};
      armed.set(keyOf(accountId, sessionId), entry);
      save(accountId);
      schedule(entry);
      return {resetAt: entry.resetAt, armed: true};
    },
    cancelResume(accountId, sessionId) {
      load(accountId);
      return {cancelled: forget(accountId, sessionId)};
    },
  };
}
