import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ago, answerOf, byDay, chatTabTitle, dayHeading, filtersFor, hasStatus, isActive, isAnswerable, listRequest, matches, needsYouKindOf, previewOf, questionsOf, readChats, redirectOf, routeOf, rowStatus, statusMark, titleMarks, verdictOf, worktreeBadgeOf, type ChatItem} from './chat-row.ts';

const chat = (more: Partial<ChatItem> = {}): ChatItem => ({id: 'c1', title: 'Trip plan', updatedAt: '2026-11-12T10:00:00', status: 'idle', ...more});

test('the status mark is what the chat needs, else unread, else its status', () => {
  assert.deepEqual(
    [statusMark(chat({status: 'suspended', suspension: {kind: 'action-confirmation'}, unread: true})), statusMark(chat({status: 'suspended', suspension: {kind: 'ask-user-question'}})), statusMark(chat({unread: true, status: 'running'})), statusMark(chat({status: 'suspended', suspension: {kind: 'other'}})), statusMark(chat({status: 'errored'})), statusMark(chat({status: 'aborted'})), statusMark(chat({status: 'running'})), statusMark(chat())],
    [{kind: 'badge', text: 'Awaiting review'}, {kind: 'badge', text: 'Awaiting answer'}, {kind: 'unread'}, {kind: 'pill', tone: 'waiting', text: 'Waiting'}, {kind: 'pill', tone: 'failed', text: 'Failed'}, {kind: 'pill', tone: 'failed', text: 'Aborted'}, {kind: 'pill', tone: 'running', text: 'Running'}, undefined],
  );
  assert.deepEqual([rowStatus(chat({status: 'suspended'})), rowStatus(chat({status: 'errored'})), rowStatus(chat({status: 'running'})), rowStatus(chat())], ['waiting', 'error', 'running', undefined]);
});

test('the preview says why a chat failed or what it waits for, else its last text', () => {
  assert.deepEqual(
    [previewOf(chat({status: 'errored', error: {title: 'The model refused.'}})), previewOf(chat({status: 'errored'})), previewOf(chat({status: 'suspended', suspension: {kind: 'ask-user-question'}, previewText: 'Which dates?'})), previewOf(chat({status: 'suspended', suspension: {kind: 'approval'}, previewText: 'Earlier text'})), previewOf(chat({status: 'paused-by-plan'})), previewOf(chat({previewText: 'Here is the plan.'}))],
    ['The model refused.', 'Task failed', 'Which dates?', 'Waiting for your approval', 'paused-by-plan', 'Here is the plan.'],
  );
  assert.deepEqual(titleMarks(chat({routine: {id: 'r1', name: 'Brief'}, pinned: true, trigger: {type: 'standalone-routine', source: 'remote'}})), {isRoutine: true, isPinned: true, isRemote: true, isCode: false});
  assert.deepEqual(titleMarks(chat({pinned: false, trigger: {type: 'user', source: 'tasks-page'}})), {isRoutine: false, isPinned: false, isRemote: false, isCode: false});
});

test('browser chat titles keep the subject readable and omit trailing machine output', () => {
  assert.equal(chatTabTitle('Activity QA seed complete[["project","sample"], ["chat","sample"]]'), 'Activity QA seed complete');
  assert.equal(chatTabTitle('Release notes [draft]'), 'Release notes [draft]');
  assert.equal(chatTabTitle('How to keep a deliberately long chat title easy to read in the browser'), 'How to keep a deliberately long chat title easy…');
  assert.equal(chatTabTitle('🧭'.repeat(60)), `${'🧭'.repeat(47)}…`);
});

test('chats sit under Today, Yesterday, a weekday, then a date; the filters follow the loaded chats', () => {
  const now = new Date(2026, 10, 12, 15).getTime();
  assert.deepEqual([dayHeading('2026-11-12T01:00:00', now), dayHeading('2026-11-11T23:00:00', now), dayHeading('2026-11-06T12:00:00', now), dayHeading('2026-11-05T12:00:00', now), dayHeading('2026-10-14T12:00:00', now), dayHeading('2026-10-13T12:00:00', now)], ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Previous 30 days', 'Older']);
  const chats = [chat({id: 'a'}), chat({id: 'b', updatedAt: '2026-11-12T08:00:00', routine: {id: 'r1', name: 'Brief'}}), chat({id: 'c', updatedAt: '2026-11-11T08:00:00', channel: {name: '#general'}})];
  assert.deepEqual(byDay(chats, now).map(group => [group.heading, group.chats.map(each => each.id)]), [['Today', ['a', 'b']], ['Yesterday', ['c']]]);
  assert.deepEqual([filtersFor(['#general', '#general']).map(filter => filter.label), chats.filter(each => matches(each, 'chats')).map(each => each.id), chats.filter(each => matches(each, 'routines')).map(each => each.id), chats.filter(each => matches(each, 'channel:#general')).map(each => each.id)], [['All', 'Chats', 'Routines', '#general'], ['a'], ['b'], ['c']]);
});

test('the list is one window from the top, asked for again while a chat is active; the app’s addresses', () => {
  assert.deepEqual([listRequest(4, ' lisbon '), listRequest(4, '', {projectId: 'p1'})], [{accountId: 4, order: 'desc', routines: 'include', q: 'lisbon'}, {accountId: 4, order: 'desc', routines: 'include', projectId: 'p1', compare: 'lead'}]);
  // The daemon filters what it can: the status (Failed is failed or aborted) and the Routines chip; Chats and a channel are the page's.
  assert.deepEqual([listRequest(4, '', {filter: 'routines', status: 'errored'}), listRequest(4, '', {filter: 'channel:#general', status: 'running'}), listRequest(4, '', {filter: 'chats'})], [{accountId: 4, order: 'desc', routines: 'include', statuses: ['errored', 'aborted'], standaloneRoutines: 'only'}, {accountId: 4, order: 'desc', routines: 'include', statuses: ['running']}, {accountId: 4, order: 'desc', routines: 'include', compare: 'lead'}]);
  assert.deepEqual([hasStatus(chat({status: 'aborted'}), 'errored'), hasStatus(chat({status: 'idle'}), 'running'), hasStatus(chat({status: 'idle'}), '')], [true, false, true]);
  assert.deepEqual([isActive([chat(), chat({status: 'suspended'})]), isActive([chat({status: 'errored'})])], [true, false]);
  assert.deepEqual([routeOf('#/u/4/tasks/'), routeOf('#/u/4/projects?mode=create'), routeOf('#/u/4/projects/harbour%20notes'), routeOf('#/u/4/tasks/c1'), routeOf('#/u/4/tasks/new?projectId=p_1'), routeOf('#/u/4/tasks/new?pick=project'), routeOf('#/u/4/tasks/new?from=new-tab'), routeOf('#/elsewhere')], [{accountId: '4', page: 'chats'}, {accountId: '4', page: 'projects', isCreating: true}, {accountId: '4', page: 'project', projectId: 'harbour notes'}, {accountId: '4', page: 'chat', chatId: 'c1'}, {accountId: '4', page: 'new', projectId: 'p_1', picksProject: false}, {accountId: '4', page: 'new', projectId: null, picksProject: true}, {accountId: '4', page: 'new', projectId: null, picksProject: false}, undefined]);
  // The agent panel opens a coding chat's full page at one of its code actions; anything else in `action` is ignored.
  assert.deepEqual([routeOf('#/u/4/tasks/c1?action=commit'), routeOf('#/u/4/tasks/c1?action=delete')], [{accountId: '4', page: 'chat', chatId: 'c1', action: 'commit'}, {accountId: '4', page: 'chat', chatId: 'c1'}]);
});

test('a row says how long ago in words', () => {
  const now = Date.parse('2026-11-13T12:00:00Z');
  assert.deepEqual(['2026-11-12T19:00:00Z', '2026-11-12T14:00:00Z', '2026-11-11T09:00:00Z', '2026-11-13T11:59:30Z', '2026-11-13T11:15:00Z'].map(at => ago(at, now)), ['17 hours ago', 'a day ago', '2 days ago', 'a few seconds ago', 'an hour ago']);
});

test('a filter is over the whole list: rows are read on until enough match or the list ends, and Show more is offered only when there is more', async () => {
  // 450 chats, newest first; every 50th came from a channel, so the first thirty loaded hold none of them.
  const all = Array.from({length: 450}, (_, index) => chat({id: `c${index}`, ...(index % 50 === 49 ? {channel: {name: '#general'}} : {})}));
  const asks: {limit: number; cursor?: number}[] = [];
  const ask = async (rows: {limit: number; cursor?: number}) => (asks.push(rows), all.slice(rows.cursor ?? 0, (rows.cursor ?? 0) + rows.limit));
  // Nothing for the page to pick out: one window from the top, thirty and one more.
  const plain = await readChats(ask, 30);
  assert.deepEqual([plain.chats.length, plain.hasMore, asks], [30, true, [{limit: 31}]]);
  // A channel's chats: the whole list is read, 200 at a time, and all nine are found, where the first 30 rows had none.
  asks.length = 0;
  const channel = await readChats(ask, 30, each => matches(each, 'channel:#general'));
  assert.deepEqual([channel.chats.map(each => each.id), channel.hasMore, channel.channels, asks], [['c49', 'c99', 'c149', 'c199', 'c249', 'c299', 'c349', 'c399', 'c449'], false, ['#general'], [{limit: 200}, {limit: 200, cursor: 200}, {limit: 200, cursor: 400}]]);
  // Enough matches end the reading early, with more to show.
  asks.length = 0;
  const some = await readChats(ask, 3, each => matches(each, 'channel:#general'));
  assert.deepEqual([some.chats.map(each => each.id), some.hasMore, asks.length], [['c49', 'c99', 'c149'], true, 1]);
  // More than one answer's worth wanted without a filter: read on from where the first answer ended.
  asks.length = 0;
  const many = await readChats(ask, 240);
  assert.deepEqual([many.chats.length, many.hasMore, asks], [240, true, [{limit: 200}, {limit: 41, cursor: 200}]]);
  const last = await readChats(ask, 450);
  assert.deepEqual([last.chats.length, last.hasMore], [450, false]);
});

test('a compare group has its own address', () => {
  assert.deepEqual(routeOf('#/u/4/compare/cmp_1'), {accountId: '4', page: 'compare', groupId: 'cmp_1'});
  assert.equal(routeOf('#/u/4/compare/'), undefined);
  assert.deepEqual([routeOf('#/u/4/projects?view=cockpit'), routeOf('#/u/4/projects/atlas%2F2?view=cockpit'), routeOf('#/u/4/projects/atlas')],
    [{accountId: '4', page: 'cockpit'}, {accountId: '4', page: 'cockpit', projectId: 'atlas/2'}, {accountId: '4', page: 'project', projectId: 'atlas'}]);
  assert.deepEqual([routeOf('#/u/4/swarm'), routeOf('#/u/4/swarm/'), routeOf('#/u/4/swarm/sw%2F1')], [{accountId: '4', page: 'swarm'}, {accountId: '4', page: 'swarm'}, {accountId: '4', page: 'swarm', swarmId: 'sw/1'}]);
});

test('a Library message hit preserves its run, role and search text when reopening its chat', () => {
  assert.deepEqual(routeOf('#/u/3/tasks/chat%2Fone?turnId=row%3A12&role=assistant&q=red+%26+blue'), {
    accountId: '3', page: 'chat', chatId: 'chat/one', target: {turnId: 'row:12', role: 'assistant', query: 'red & blue'},
  });
});

test('an Aux link the browser opened goes to its page: a chat, a Project, or the Library with what to continue; the plan panel opens with a chat', () => {
  const link = (to: string) => redirectOf(`#/link?${new URLSearchParams({to})}`, '4');
  assert.deepEqual([link('aux://chat/n_abc'), link('aux://project/p_1'), link('aux://continue?tool=codex&session=s-1&folder=%2Ftmp%2Fx'), link('aux://continue'), link('aux://elsewhere'), link('https://example.com')],
    ['/u/4/tasks/n_abc', '/u/4/projects/p_1', '/u/4/tasks/?continue=&tool=codex&session=s-1&folder=%2Ftmp%2Fx', '/u/4/tasks/?continue=', '/u/4/tasks/', '/u/4/tasks/']);
  assert.deepEqual([routeOf('#/u/4/tasks/?continue=&tool=codex&session=s-1&folder=%2Ftmp%2Fx'), routeOf('#/u/4/tasks/?continue='), routeOf('#/u/4/tasks/')],
    [{accountId: '4', page: 'chats', continueIn: {tool: 'codex', session: 's-1', folder: '/tmp/x'}}, {accountId: '4', page: 'chats', continueIn: {}}, {accountId: '4', page: 'chats'}]);
  assert.deepEqual(routeOf('#/u/4/tasks/c1?action=plan-panel'), {accountId: '4', page: 'chat', chatId: 'c1', action: 'plan-panel'});
});

test('a coding chat’s badge is its branch, else the folder of a worktree; the Project’s own folder has none', () => {
  const project = '/Users/someone/Code/atlas';
  assert.deepEqual([
    worktreeBadgeOf(chat({branch: 'aux/fix-map', cwd: project}), project),
    worktreeBadgeOf(chat({cwd: '/Users/someone/.aux/worktrees/fix-map/'}), project),
    worktreeBadgeOf(chat({cwd: '/Users/someone/Code/atlas-tiles', worktree: true}), project),
    worktreeBadgeOf(chat({cwd: project + '/', worktree: true}), project),
    worktreeBadgeOf(chat({cwd: project}), project),
    worktreeBadgeOf(chat()),
  ], ['aux/fix-map', 'fix-map', 'atlas-tiles', null, null, null]);
});

test('a Needs you row answers an approval, a confirmation or a question, with the reply each takes', () => {
  assert.deepEqual([
    needsYouKindOf(chat({suspension: {kind: 'action-confirmation'}})),
    needsYouKindOf(chat({needsYouReason: 'approval'})),
    needsYouKindOf(chat({needsYouReason: 'answer'})),
    needsYouKindOf(chat({suspension: {kind: 'secret-request'}})),
    needsYouKindOf(chat({needsYouReason: 'error'})),
  ], ['action-confirmation', 'approval', 'ask-user-question', undefined, undefined]);
  assert.deepEqual([verdictOf('approval', true), verdictOf('approval', false), verdictOf('action-confirmation', true), verdictOf('action-confirmation', false)],
    [{verdict: 'allow', always: false}, {verdict: 'deny', always: false}, {verdict: 'confirm'}, {verdict: 'deny'}]);
  assert.deepEqual([isAnswerable({kind: 'approval', toolCallId: 't1', id: 's1'}), isAnswerable({kind: 'approval', toolCallId: 't1', suspensionId: 's1'}), isAnswerable({kind: 'approval', id: 's1'}), isAnswerable(null)], [true, true, false, false]);
  const [question] = questionsOf({questions: [{header: 'Venue', question: 'Which venue?', options: [{label: 'Harbour'}, {label: 'Garden'}]}, {nonsense: true}]});
  assert.deepEqual([questionsOf(undefined), questionsOf({questions: 'no'})], [[], []]);
  assert.deepEqual([answerOf(question!, 'Garden', 1), answerOf(question!, 'Either'), answerOf({question: 'Why?'}, 'Because')], [
    {answers: [{header: 'Venue', answer: 'Garden', selectedIndices: [1]}]},
    {answers: [{header: 'Venue', answer: 'Either', selectedIndices: []}]},
    {answers: [{header: 'Why?', answer: 'Because'}]},
  ]);
});

test('each Desk draft has its own route and ordinary chats do not inherit it', () => {
  const deskId = '6782aac5-552f-4018-8fed-7d08b64abcb5';
  const draft = {page: 'new', accountId: '4', projectId: null, picksProject: false};
  assert.deepEqual(routeOf('#/u/4/tasks/new?desk=' + deskId), {...draft, deskId});
  assert.deepEqual(routeOf('#/u/4/tasks/new?desk=not-a-draft'), draft);
  assert.deepEqual(routeOf('#/u/4/tasks/new'), draft);
  assert.deepEqual(routeOf('#/u/4/tasks/another?desk=' + deskId), {accountId: '4', page: 'chat', chatId: 'another'});
});
