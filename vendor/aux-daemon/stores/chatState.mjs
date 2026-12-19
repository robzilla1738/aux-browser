/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';

export const CHAT_STATES = Object.freeze(['approval', 'answer', 'limited', 'failed', 'working', 'waiting', 'done', 'idle']);
/** The states the Library groups under Needs you, and the Dock badge counts. */
export const NEEDS_YOU = Object.freeze(['approval', 'answer', 'limited', 'failed']);

/** The chat's state from a sidebar row's source: `status`, `suspension`, `latestRun`, `readAt`, `updatedAt`,
 * `waitingForEvents` when it has an armed automation, and `seenAt` for an ephemeral CLI chat that was seen. Self-contained: the release appends its source to
 * the daemon entry. */
export function chatState(chat) {
  const time = value => {
    const ms = value === undefined || value === null ? NaN : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : NaN;
  };
  const request = chat.status === 'suspended' && chat.suspension && !chat.suspension.response && !chat.suspension.error ? chat.suspension.kind : undefined;
  if (request === 'approval' || request === 'action-confirmation' || request === 'secret-request') return 'approval';
  if (request === 'ask-user-question') return 'answer';
  const run = chat.latestRun;
  if (chat.status !== 'running' && chat.status !== 'suspended' && run?.finalAssistantMessage?.at?.(-1)?.failure?.class === 'usage_limit') return 'limited';
  // A user's stop is `aborted-by-user`, or no reason at all; these are failures.
  const end = time(run?.finishedAt ?? run?.abortedAt ?? chat.updatedAt), seen = [chat.readAt, chat.seenAt].some(at => time(at) >= end);
  if (chat.status === 'errored' || chat.status === 'aborted' && ['daemon-restart', 'shutdown', 'error'].includes(run?.abortReason?.kind)) return seen ? 'idle' : 'failed';
  if (chat.status === 'running' || chat.status === 'suspended') return 'working';
  if (chat.waitingForEvents) return 'waiting';
  if (chat.status === 'idle' && run?.finishedAt && !run.abortReason && !seen) return 'done';
  return 'idle';
}

/** What a sidebar row adds for the chat: its state, and when a limited chat's allowance resets. Self-contained,
 * as chatState is (chatState is passed in when the source is appended). */
export function chatFields(chat, state = chatState(chat)) {
  const resetAt = state === 'limited' ? chat.latestRun?.finalAssistantMessage?.at?.(-1)?.failure?.resetAt : undefined;
  return typeof resetAt === 'string' ? {state, resetAt} : {state};
}

/** Reads of a SQLite connection kept while its content can't have changed: a commit on another connection moves
 * `PRAGMA data_version`, and any change on this one moves `total_changes()`. `storedRead(database, name, read)` answers
 * `read()`'s last result under `name` while neither has moved, so a feed's rebuild for what has no event (a branch, a
 * pull request) doesn't query rows that are as they were. What is answered is shared: callers don't change it. */
const stored = new WeakMap();
export function storedRead(database, name, read) {
  let memo = stored.get(database);
  if (!memo) stored.set(database, memo = {dataVersion: database.prepare('PRAGMA data_version'), changes: database.prepare('SELECT total_changes() AS changes'), token: '', values: new Map()});
  const token = `${memo.dataVersion.get().data_version}:${memo.changes.get().changes}`;
  if (token !== memo.token) [memo.token, memo.values] = [token, new Map()];
  if (!memo.values.has(name)) memo.values.set(name, read());
  return memo.values.get(name);
}

/** A polled feed: built again when something it shows changed (`invalidate`) or once `ttlMs` has passed,
 * for what has no event (Projects; a branch checked out where no Code card or pull request read sees it). A rebuild
 * re-reads only what changed: the lists come from storedRead while the database is as it was. Its revision moves only when the content
 * does, and starts from the clock, so a revision from an earlier daemon is never taken for this one's.
 * Polls that arrive during a build share it; `read(...args)` passes its arguments to the build. The content is told apart
 * by the digest of its JSON, so the feed holds its value once, not its text as well. */
export function createFeed(build, {ttlMs = 5000, now = Date.now} = {}) {
  let revision = 0, digest, value, builtAt = -Infinity, dirty = true, building;
  const rebuild = async args => {
    dirty = false;
    const next = await build(...args), nextDigest = createHash('sha256').update(JSON.stringify(next)).digest('base64');
    builtAt = now();
    if (nextDigest !== digest) [digest, value, revision] = [nextDigest, next, Math.max(revision + 1, now())];
    return {value, revision};
  };
  return {
    invalidate() { dirty = true; },
    read(...args) {
      if (building) return building;
      if (!dirty && now() - builtAt < ttlMs) return Promise.resolve({value, revision});
      building = rebuild(args).finally(() => { building = undefined; });
      return building;
    },
  };
}

/** A feed's reply to a poll naming the revision it holds: that revision is answered as unchanged; any
 * other, older or ahead of this daemon's (a client that outlived a restart), gets the whole feed. */
export async function feedReply(feed, since, ...args) {
  const {value, revision} = await feed.read(...args);
  return since !== undefined && since !== null && since !== '' && Number(since) === revision ? {unchanged: true, revision} : {...value, revision};
}

/** SQL shared by both Library projections. Before the dedicated trigger,
 * Slipstream used Mini’s trigger. Only its own recorded commands or a child
 * lane distinguish those sessions. Titles and prompt text are not evidence. */
export function libraryChat(alias) {
  return `case json_extract(${alias}.trigger, '$.source')
    when 'slipstream' then 0
    when 'slipstream-lane' then 0
    when 'mini-popup' then not exists (
      select 1 from sessions lane where lane.parent_id = ${alias}.id
        and json_extract(lane.trigger, '$.source') = 'slipstream-lane'
    ) and not exists (
      select 1 from session_turns turn, json_each(turn.activity_messages) msg, json_each(msg.value, '$.content') part
      where turn.session_id = ${alias}.id and json_extract(msg.value, '$.role') = 'assistant'
        and json_extract(part.value, '$.type') = 'toolCall'
        and (json_extract(part.value, '$.name') = 'slipstream_browser'
          or (json_extract(part.value, '$.name') = 'repl' and json_extract(part.value, '$.arguments.title') = 'Slipstream by Aux'))
    )
    else 1 end`;
}
