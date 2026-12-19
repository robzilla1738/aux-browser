import {PERSON} from './model.ts';
import type {SwarmDetail, SwarmMember, SwarmMessage, SwarmSummary} from './types.ts';

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const FOLDER = '/Users/someone/Code/lisbon-trains';
export const SWARM_ID = 's1';
/** The chat that leads the made-up swarm. */
export const COORDINATOR_ID = 'c9';

type Post = [agent: string, minutes: number, text: string, extra?: Partial<SwarmMessage>];
const POSTS: Post[] = [
  ['coordinator', 51, 'Plan: @parser-1 owns CSV parsing and time handling, @parser-2 owns the stop index and route search, @tests writes the fixtures and end-to-end tests. Each on its own branch. I merge. Questions to me.'],
  ['coordinator', 51, 'Brief for parser-1: parse `timetable.csv` into trips with stop times. Times past midnight (25:10) are next-day. Expose `parseTimetable(text)`.', {kind: 'brief', mentions: ['parser-1']}],
  ['coordinator', 51, 'Brief for parser-2: build a stop index (accent- and case-insensitive) and `nextTrain(from, to, at)`. Wait for parser-1\'s types.', {kind: 'brief', mentions: ['parser-2']}],
  ['coordinator', 51, 'Brief for tests: fixtures from the real CSV (first 200 rows), and tests for 9:02 vs 21:02, past-midnight trips and unknown stops.', {kind: 'brief', mentions: ['tests']}],
  ['coordinator', 50, 'created #parsing for parser-1 and parser-2', {kind: 'control', control: {op: 'create', channel: 'parsing', members: ['parser-1', 'parser-2']}}],
  ['parser-1', 46, 'On it. The CSV has a BOM and uses `;` as a separator. Handling both.', {channel: 'parsing'}],
  ['parser-1', 38, '@parser-2 types are in `src/types.ts` on `swarm/parser-1`: `Trip {id, stops: StopTime[]}`, `StopTime {stop, minutes}`. Minutes are from service-day start, so 25:10 is 1510.', {channel: 'parsing', mentions: ['parser-2']}],
  ['parser-2', 36, '@parser-1 thanks. Pulled them. Index keys are NFD-stripped and lowercased, so "Santarém" and "santarem" both match.', {channel: 'parsing', mentions: ['parser-1']}],
  ['tests', 33, 'Fixtures ready: 200 rows, 14 stops, 31 trips. Found one row with an empty arrival; @parser-1 should that be skipped or treated as the departure time?', {mentions: ['parser-1']}],
  ['parser-1', 31, '@tests treated as the departure time; that is how CP publishes through-stops. Added a test for it.', {mentions: ['tests']}],
  ['tests', 24, '[needs-you] @coordinator `npm test` wants to install vitest 4.1. Approve in my chat?', {mentions: ['coordinator']}],
  ['tests', 23, "@coordinator [needs-you] tests waits on the user for an approval. They answer it in tests's chat.", {kind: 'system', mentions: ['coordinator']}],
  ['parser-2', 17, '`nextTrain("Lisboa Oriente", "Coimbra", "09:00")` returns the 9:02 now. Searching across midnight next.', {channel: 'parsing'}],
  ['tests', 12, '41 tests, 39 pass. Two fail on the 23:58 trip that arrives at 00:41: it comes back as the previous day. @parser-2 see #13.', {mentions: ['parser-2']}],
  ['parser-2', 8, '@tests fixed in `a3f19c2`: arrival minutes keep counting past 1440. All 41 pass on my branch.', {mentions: ['tests']}],
  ['monitor', 6, 'All quiet for 6 minutes with work left: @coordinator the merge is waiting on you.', {mentions: ['coordinator']}],
  ['coordinator', 4, 'Merging `swarm/parser-1`, `swarm/parser-2`, `swarm/tests` into `main`. @tests run the whole suite on the merge.', {mentions: ['tests']}],
  ['tests', 2, 'Suite on the merge: 41 of 41 pass in 1.3 s. `trains next "Lisboa Oriente" Coimbra --at 09:00` prints the 9:02.', {mentions: []}],
];

export const SWARM_MESSAGES: SwarmMessage[] = POSTS.map(([agent, minutes, text, extra], index) => ({
  seq: index + 1,
  agent,
  text,
  time: minutesAgo(minutes),
  channel: 'main',
  kind: 'message',
  mentions: [...text.matchAll(/@([a-z0-9-]+)/g)].map(match => match[1]!).filter(name => name !== 'you'),
  channelMentions: [],
  all: false,
  ...extra,
}));

const member = (name: string, role: SwarmMember['role'], fields: Partial<SwarmMember>): SwarmMember => ({
  name, role, sessionId: `swarm-${name}`, state: 'waiting', wakeMode: 'mentions', model: {provider: 'claude-code', modelId: 'opus'},
  channels: ['main'], workspace: {mode: 'inherit', path: FOLDER}, addedBy: 'coordinator', lastReadSeq: SWARM_MESSAGES.length,
  lastPostSeq: null, waitSince: minutesAgo(2), createdAt: minutesAgo(50), killedAt: null, now: null, ...fields,
});

const lastBy = (name: string) => SWARM_MESSAGES.findLast(message => message.agent === name)?.seq ?? null;

export const SWARM_MEMBERS: SwarmMember[] = [
  member('coordinator', 'coordinator', {sessionId: COORDINATOR_ID, state: 'working', addedBy: 'you', waitSince: null, lastPostSeq: lastBy('coordinator'), now: 'Merging the three branches'}),
  member('parser-1', 'worker', {channels: ['main', 'parsing'], workspace: {mode: 'branch', path: `${FOLDER}/.git/aux-worktrees/Hk2pQ8vLx3mN0aRt`, branch: 'aux/parser-1-fix-parser'}, lastPostSeq: lastBy('parser-1'), model: {provider: 'openai-codex', modelId: 'codex'}, now: 'Done, waiting for review'}),
  member('parser-2', 'worker', {channels: ['main', 'parsing'], workspace: {mode: 'branch', path: `${FOLDER}/.git/aux-worktrees/Zc7wJ1yFq5bT9eKd`, branch: 'aux/parser-2-fix-parser'}, lastPostSeq: lastBy('parser-2'), now: 'Midnight crossing fixed'}),
  member('tests', 'worker', {state: 'working', waitSince: null, workspace: {mode: 'branch', path: `${FOLDER}/.aux-worktrees/swarm-tests`}, lastPostSeq: lastBy('tests'), now: 'Running the suite on main'}),
  member('narrator', 'narrator', {wakeMode: 'anything', lastPostSeq: null, model: {provider: 'muse', modelId: 'spark'}}),
  member('monitor', 'monitor', {lastPostSeq: lastBy('monitor'), lastReadSeq: 18, model: {provider: 'muse', modelId: 'spark'}}),
];

const VIEW = {
  as_of_seq: 17,
  updated_at: minutesAgo(2),
  headline: 'All three branches merged; the suite passes 41 of 41 on main',
  goal: {title: 'A `trains` CLI that answers "next train from A to B"', line: 'Reads the CP timetable CSV, with tests'},
  running_summary: 'Parsing and route search landed on their own branches and were merged by the coordinator. The past-midnight bug the tests found is fixed.',
  phase: {label: 'Verify', index: 3, total: 4},
  progress: {done: 5, total: 6},
  now: Object.fromEntries(SWARM_MEMBERS.filter(each => each.now).map(each => [each.name, each.now])),
  attention: [
    {id: 'a1', kind: 'review', severity: 'medium', title: 'Review the merge before calling it done', why: 'Three branches touched src/types.ts', refs: [{seq: 17}]},
    {id: 'a2', kind: 'fyi', title: 'vitest 4.1 was added as a dev dependency', refs: [{seq: 12}]},
  ],
  workstreams: [
    {id: 'w1', title: 'CSV parsing', owners: ['parser-1'], state: 'done', progress: {done: 3, total: 3}, refs: [{seq: 10}]},
    {id: 'w2', title: 'Route search', owners: ['parser-2'], state: 'done', note: 'Crosses midnight', progress: {done: 2, total: 2}, refs: [{seq: 15}]},
    {id: 'w3', title: 'Tests and fixtures', owners: ['tests'], state: 'active', note: 'Suite on the merge', progress: {done: 41, total: 41}, refs: [{seq: 18}]},
  ],
  milestones: [
    {id: 'm1', title: 'Types agreed', refs: [{seq: 8}]},
    {id: 'm2', title: 'All tests pass on branches', refs: [{seq: 15}]},
    {id: 'm3', title: 'Merged to main', refs: [{seq: 17}]},
  ],
  risks: [{id: 'r1', severity: 'low', title: 'Only 200 rows in the fixtures', why: 'The full CSV has 18,000', refs: [{seq: 9}]}],
};

const COUNTS = {working: 2, waiting: 4, stopped: 0, killed: 0, total: 6};
export const SWARM_SUMMARY: SwarmSummary = {
  swarmId: SWARM_ID, coordinatorId: COORDINATOR_ID, title: 'Trains CLI', cwd: FOLDER, createdAt: minutesAgo(52), updatedAt: minutesAgo(2),
  head: SWARM_MESSAGES.length, done: false, stopped: false, archivedAt: null, status: 'working', counts: COUNTS, lastMessage: SWARM_MESSAGES.at(-1)!,
};
const DONE_SUMMARY: SwarmSummary = {
  swarmId: 's0', coordinatorId: 'c5', title: 'Research venue options', cwd: '/Users/someone/Aux/Chats/venues', createdAt: minutesAgo(60 * 26), updatedAt: minutesAgo(60 * 24),
  head: 34, done: true, stopped: false, archivedAt: null, status: 'done', counts: {working: 0, waiting: 1, stopped: 0, killed: 2, total: 3},
  lastMessage: {seq: 34, agent: 'coordinator', text: '[done] Three venues compared; the Harbour Hall fits 120 and is free on the 14th.', time: minutesAgo(60 * 24), channel: 'main', kind: 'message', mentions: [], channelMentions: [], all: false},
};
const ARCHIVED_SUMMARY: SwarmSummary = {
  swarmId: 's-1', coordinatorId: 'c3', title: 'Migrate the docs site', cwd: '/Users/someone/Code/docs', createdAt: minutesAgo(60 * 24 * 6), updatedAt: minutesAgo(60 * 24 * 5),
  head: 61, done: false, stopped: true, archivedAt: minutesAgo(60 * 24 * 5), status: 'stopped', counts: {working: 0, waiting: 0, stopped: 3, killed: 1, total: 4},
  lastMessage: {seq: 61, agent: 'aux', text: 'Every member was stopped from Aux', time: minutesAgo(60 * 24 * 5), channel: 'main', kind: 'system', mentions: [], channelMentions: [], all: false},
};

export const SWARM_DETAIL: SwarmDetail = {
  swarm: SWARM_SUMMARY,
  members: SWARM_MEMBERS,
  channels: [{name: 'parsing', topic: 'CSV and route search', creator: 'coordinator', subscribers: ['parser-1', 'parser-2'], archived: false, createdAt: minutesAgo(50)}],
  view: VIEW,
  graph: {edges: [
    {from: 'coordinator', to: 'parser-1', count: 2}, {from: 'coordinator', to: 'parser-2', count: 2}, {from: 'coordinator', to: 'tests', count: 3},
    {from: 'parser-1', to: 'parser-2', count: 1}, {from: 'parser-2', to: 'parser-1', count: 1}, {from: 'tests', to: 'parser-1', count: 1},
    {from: 'parser-1', to: 'tests', count: 1}, {from: 'tests', to: 'parser-2', count: 1}, {from: 'parser-2', to: 'tests', count: 1},
    {from: 'tests', to: 'coordinator', count: 1}, {from: 'monitor', to: 'coordinator', count: 1},
  ]},
};

/** The daemon's `swarm.*` answers over the made-up swarm, or undefined for any other procedure. With `none`, the account
 * has no swarm yet. */
export function swarmAnswer(path: string, input: Record<string, unknown>, swarms: 'none' | 'some' = 'none'): {answer: unknown} | undefined {
  if (!path.startsWith('swarm.')) return undefined;
  const has = swarms === 'some';
  switch (path) {
    case 'swarm.list':
      return {answer: {swarms: !has ? [] : input.archived ? [ARCHIVED_SUMMARY] : [SWARM_SUMMARY, DONE_SUMMARY]}};
    case 'swarm.get':
      if (!has || input.swarmId !== SWARM_ID) throw new Error('No such swarm.');
      return {answer: SWARM_DETAIL};
    case 'swarm.forSession': {
      const found = has && SWARM_MEMBERS.find(each => each.sessionId === input.sessionId);
      return {answer: found ? {swarmId: SWARM_ID, member: found.name, coordinatorId: COORDINATOR_ID} : {swarmId: null, member: null, coordinatorId: null}};
    }
    case 'swarm.board': {
      const since = typeof input.since === 'number' ? input.since : undefined, before = typeof input.before === 'number' ? input.before : undefined;
      const limit = typeof input.limit === 'number' ? input.limit : 200;
      let rows = SWARM_MESSAGES.filter(message => (since === undefined || message.seq > since) && (before === undefined || message.seq < before));
      const hasEarlier = since === undefined && rows.length > limit;
      rows = since !== undefined ? rows.slice(0, limit) : rows.slice(-limit);
      return {answer: {head: SWARM_MESSAGES.length, messages: rows, hasEarlier}};
    }
    case 'swarm.start':
      return {answer: {swarmId: SWARM_ID, sessionId: String(input.sessionId ?? COORDINATOR_ID), created: true}};
    case 'swarm.wake':
      return {answer: {woke: true}};
    case 'swarm.kill':
      return {answer: {killed: [String(input.name)]}};
    case 'swarm.stop':
      return {answer: {stopped: SWARM_MEMBERS.filter(each => each.state === 'working').map(each => each.name)}};
    case 'swarm.rename':
      return {answer: {title: String(input.title)}};
    case 'swarm.setModel':
      return {answer: {}};
    case 'swarm.archive':
      return {answer: {archived: true}};
    case 'swarm.unarchive':
      return {answer: {archived: false}};
    case 'swarm.post': {
      const message: SwarmMessage = {seq: SWARM_MESSAGES.length + 1, agent: PERSON, text: String(input.text), time: new Date().toISOString(), channel: typeof input.channel === 'string' ? input.channel : 'main', kind: 'user', mentions: [], channelMentions: [], all: false};
      return {answer: {message, head: message.seq}};
    }
    case 'swarm.addMember':
      return {answer: {added: [String(input.name)], live_cap: 8, head: SWARM_MESSAGES.length}};
  }
  return undefined;
}
