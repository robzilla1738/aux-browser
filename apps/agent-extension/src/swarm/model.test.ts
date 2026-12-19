// The swarm board's rules without a screen: src/swarm/model.ts.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {autoSummary, baseName, blocksOf, countsOf, feedOf, filtered, firstUnread, graphLayout, memberCharacter, inlineOf, liveStep, memberColor, memberMatcher, MEMBER_COLORS, merged, previewOf, rankedAttention, stateSummary, threadState, toneOf, unreadCount, viewOf} from './model.ts';
import type {SwarmMember, SwarmMessage} from './types.ts';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 9, 22, minute)).toISOString();
const post = (seq: number, agent: string, text: string, more: Partial<SwarmMessage> = {}): SwarmMessage =>
  ({seq, agent, text, time: at(seq), channel: 'main', kind: 'message', mentions: [], channelMentions: [], all: false, ...more});
const member = (name: string, more: Partial<SwarmMember> = {}): SwarmMember => ({
  name, role: 'worker', sessionId: `s-${name}`, state: 'waiting', wakeMode: 'mentions', model: null, channels: [], workspace: {mode: 'inherit', path: '/repo'},
  addedBy: 'coordinator', lastReadSeq: 0, lastPostSeq: null, waitSince: null, createdAt: at(0), killedAt: null, now: null, ...more,
});

test('a member keeps one of Aux’s project colours; a numbered group shares its base name’s, and the person is mono', () => {
  for (const name of ['coordinator', 'parser', 'ui-review', 'narrator']) assert.ok(MEMBER_COLORS.includes(memberColor(name) as (typeof MEMBER_COLORS)[number]));
  assert.equal(memberColor('parser-1'), memberColor('parser-2'));
  assert.equal(memberColor('Parser'), memberColor('parser'));
  assert.equal(memberColor('you'), 'mono');
  assert.equal(baseName('parser-12'), 'parser');
  assert.equal(baseName('ui-review'), 'ui-review');
});

test('a numbered team shares its colour, with distinct characters', () => {
  assert.equal(memberCharacter('Parser-1'), memberCharacter('parser-1'));
  assert.notEqual(memberCharacter('parser-1'), memberCharacter('parser-2'));
});

test('a post’s tone comes from its contract tag', () => {
  assert.equal(toneOf('@coordinator [done] fixed the parser'), 'done');
  assert.equal(toneOf('[STALL] waiting on review'), 'warning');
  assert.equal(toneOf('[quota] out of tokens'), 'warning');
  assert.equal(toneOf('[error] tests fail'), 'error');
  assert.equal(toneOf('done, more or less'), undefined);
});

test('inline runs find code, links, mentions, @all, channels and #seq references; an unknown name stays text', () => {
  const isMember = memberMatcher([member('parser-1'), member('parser-2'), member('coordinator', {role: 'coordinator'})]);
  assert.deepEqual(inlineOf('@coordinator [done] see #12 and @#ui, cc @all', isMember), [
    {kind: 'mention', name: 'coordinator'}, {kind: 'text', text: ' '}, {kind: 'tag', tag: 'done'}, {kind: 'text', text: ' see '}, {kind: 'ref', seq: 12}, {kind: 'text', text: ' and '},
    {kind: 'channel', name: 'ui'}, {kind: 'text', text: ', cc '}, {kind: 'all'},
  ]);
  assert.deepEqual(inlineOf('@parser, ping @Parser-2. mail me@example.com or @nobody', isMember), [
    {kind: 'mention', name: 'parser'}, {kind: 'text', text: ', ping '}, {kind: 'mention', name: 'parser-2'}, {kind: 'text', text: '. mail me@example.com or @nobody'},
  ]);
  assert.deepEqual(inlineOf('run `pnpm test #3` then **ship** https://example.com/a#12.', isMember), [
    {kind: 'text', text: 'run '}, {kind: 'code', text: 'pnpm test #3'}, {kind: 'text', text: ' then '}, {kind: 'bold', text: 'ship'}, {kind: 'text', text: ' '},
    {kind: 'link', url: 'https://example.com/a#12'}, {kind: 'text', text: '.'},
  ]);
  assert.deepEqual(inlineOf('issue#12 and &#38; are not refs'), [{kind: 'text', text: 'issue#12 and &#38; are not refs'}]);
});

test('a post’s blocks: paragraphs, fenced code, lists, headings, quotes and tables', () => {
  assert.deepEqual(blocksOf('## Plan\nfirst line\nsecond line\n\n- one\n- two\n1. a\n2) b\n> quoted\n> more\n```ts\nconst x = 1;\n```\n| a | b |\n|---|---|\n| 1 | 2 |'), [
    {kind: 'heading', text: 'Plan'},
    {kind: 'paragraph', text: 'first line\nsecond line'},
    {kind: 'list', ordered: false, items: ['one', 'two']},
    {kind: 'list', ordered: true, items: ['a', 'b']},
    {kind: 'quote', text: 'quoted\nmore'},
    {kind: 'code', text: 'const x = 1;', language: 'ts'},
    {kind: 'table', header: ['a', 'b'], rows: [['1', '2']]},
  ]);
  assert.deepEqual(blocksOf('```\nunclosed\nfence'), [{kind: 'code', text: 'unclosed\nfence', language: ''}]);
});

test('the feed groups one member’s posts, never a brief, divides at control messages and marks the first unseen post', () => {
  const messages = [
    post(1, 'coordinator', '@parser parse the logs', {kind: 'brief', mentions: ['parser']}),
    post(2, 'parser', 'on it'),
    post(3, 'parser', 'found the hook'),
    post(4, 'coordinator', 'created #ui', {kind: 'control', control: {op: 'create', channel: 'ui'}}),
    post(5, 'parser', 'still here'),
    post(6, 'you', 'how is it going?', {kind: 'user'}),
    post(7, 'parser', 'almost', {channel: 'ui'}),
  ];
  const items = feedOf(messages, 4);
  assert.deepEqual(items.map(item => item.type === 'post' ? `${item.message.seq}${item.isContinued ? '+' : ''}` : item.type), ['1', '2', '3+', 'control', 'unread', '5', '6', '7']);
  assert.equal(firstUnread(messages, 5), 7, 'the person’s own post is never new to them');
  assert.equal(unreadCount(messages, 3), 2);
  assert.deepEqual(feedOf(messages, undefined).filter(item => item.type === 'unread'), [], 'a board never looked at has no line');
});

test('filters keep a channel, members by author or mention, and text', () => {
  const messages = [post(1, 'coordinator', '@parser go', {mentions: ['parser']}), post(2, 'parser', 'ok'), post(3, 'ui', 'styled', {channel: 'ui'})];
  assert.deepEqual(filtered(messages, {channel: 'ui'}).map(m => m.seq), [3]);
  assert.deepEqual(filtered(messages, {members: new Set(['parser'])}).map(m => m.seq), [1, 2]);
  assert.deepEqual(filtered(messages, {query: 'STYLED'}).map(m => m.seq), [3]);
  assert.deepEqual(filtered(messages, {query: '#2'}).map(m => m.seq), [2]);
});

test('pages merge by seq, and a live post appends only when it is the next one', () => {
  assert.deepEqual(merged([post(3, 'a', 'c'), post(4, 'a', 'd')], [post(1, 'a', 'a'), post(3, 'a', 'c2')]).map(m => `${m.seq}${m.text}`), ['1a', '3c2', '4d']);
  assert.equal(liveStep(4, post(5, 'a', '')), 'append');
  assert.equal(liveStep(4, post(4, 'a', '')), 'ignore');
  assert.equal(liveStep(4, post(7, 'a', '')), 'refetch');
  assert.equal(liveStep(4, undefined), 'refetch');
});

test('the graph puts the coordinator at the centre, curves each direction apart and weights by mentions', () => {
  const members = [member('coordinator', {role: 'coordinator'}), member('a'), member('b'), member('quiet'), member('gone', {state: 'killed'})];
  const edges = [{from: 'coordinator', to: 'a', count: 4}, {from: 'a', to: 'coordinator', count: 1}, {from: 'a', to: 'b', count: 2}, {from: 'gone', to: 'a', count: 9}, {from: 'a', to: 'a', count: 3}];
  const layout = graphLayout(members, edges, {width: 600, height: 400});
  const node = (name: string) => layout.nodes.find(each => each.name === name)!;
  assert.deepEqual([node('coordinator').x, node('coordinator').y], [300, 200]);
  assert.deepEqual(layout.nodes.map(each => each.name), ['coordinator', 'a', 'b', 'quiet']);
  assert.equal(node('a').y < 200, true, 'the first on the ring sits at its top');
  assert.deepEqual(layout.lines.map(line => line.key), ['coordinator>a', 'a>coordinator', 'a>b']);
  assert.equal(layout.most, 4);
  const there = layout.lines[0]!, back = layout.lines[1]!;
  assert.notEqual(there.label.x, back.label.x, 'the two directions curve to different sides');
  assert.ok(there.width > back.width);
  assert.deepEqual(graphLayout(members, edges, {width: 600, height: 400, hidesQuiet: true}).nodes.map(each => each.name), ['coordinator', 'a', 'b']);
  assert.ok(graphLayout(members, edges, {width: 600, height: 400, showsKilled: true}).lines.some(line => line.key === 'gone>a'));
});

test('the narrator’s view is read defensively: short copy first, threads by id or in place, attention ranked', () => {
  assert.equal(viewOf(null), undefined);
  assert.equal(viewOf({version: 1, as_of_seq: 3}), undefined, 'a view that says nothing is no view');
  const view = viewOf({
    version: 1, as_of_seq: 31, headline: 'Drafting a design doc', phase: {label: 'Review', index: 3, total: 4}, progress: {done: 7, total: 5},
    goal: {title: 'Ship the doc', line: 'Review then publish'}, now: {parser: 'Reading logs', bad: 4},
    attention: [
      {id: 'fyi-1', kind: 'fyi', title: 'FYI', refs: [{seq: 2}]},
      {id: 'dec', kind: 'decision', severity: 'high', title: 'Decide: HTML or JSON?', short: {title: 'HTML or JSON?', line: 'They disagree'}, refs: [{seq: 12}, {member: 'critic'}, {bogus: true}]},
      {kind: 'failure', severity: 'low', why: 'no title, so left out'},
    ],
    workstreams: [{id: 'ws-a', title: 'Backend', owners: ['backend', 3], state: 'DONE', note: 'Hook found', refs: [{seq: 6}]}],
    threads: [{id: 't-1', title: 'Backend', workstreams: ['ws-a', {title: 'Inline one', state: 'blocked'}], attention: ['dec']}, {goal: 'untitled'}],
    milestones: [{id: 'm-6', text: 'Backend report posted', refs: [{seq: 6}]}],
    risks: 'not a list',
  })!;
  assert.equal(view.asOfSeq, 31);
  assert.deepEqual(view.progress, {done: 5, total: 5});
  assert.deepEqual(view.now, {parser: 'Reading logs'});
  assert.deepEqual(view.attention.map(item => [item.id, item.title, item.line]), [['dec', 'HTML or JSON?', 'They disagree'], ['fyi-1', 'FYI', undefined]]);
  assert.deepEqual(view.attention[0]!.refs, [{seq: 12}, {member: 'critic'}]);
  assert.deepEqual(view.workstreams[0], {id: 'ws-a', title: 'Backend', owners: ['backend'], state: 'done', note: 'Hook found', refs: [{seq: 6}]});
  assert.equal(view.threads.length, 1);
  assert.deepEqual(view.threads[0]!.workstreams.map(stream => stream.title), ['Backend', 'Inline one']);
  assert.deepEqual(view.threads[0]!.attention.map(item => item.id), ['dec']);
  assert.equal(threadState(view.threads[0]!), 'blocked');
  assert.deepEqual(view.milestones.map(item => item.title), ['Backend report posted']);
  assert.deepEqual(view.risks, []);
  assert.deepEqual(rankedAttention([{id: 'a', title: 'a', kind: 'review', refs: []}, {id: 'b', title: 'b', kind: 'stuck', severity: 'high', refs: []}, {id: 'c', title: 'c', kind: 'review', severity: 'high', refs: []}]).map(item => item.id), ['c', 'a', 'b']);
});

test('summaries: members by state, a preview line, and who is doing what without a narrator', () => {
  assert.equal(stateSummary({working: 3, waiting: 2, stopped: 0, killed: 1}), '3 working · 2 waiting');
  assert.equal(stateSummary({working: 0, waiting: 0, stopped: 0, killed: 2}), '2 stopped');
  const members = [member('coordinator', {role: 'coordinator', state: 'waiting'}), member('parser', {state: 'working'}), member('ui', {state: 'stopped'}), member('gone', {state: 'killed'})];
  assert.deepEqual(countsOf(members), {working: 1, waiting: 1, stopped: 1, killed: 1, total: 4});
  assert.equal(previewOf('**Done**: see `x`\n```\ncode\n```\nnext'), 'Done: see x next');
  assert.equal(previewOf('a'.repeat(200), 10), 'aaaaaaaaa…');
  const messages = [post(1, 'parser', '[done] parsed'), post(2, 'ui', '[stall] need review'), post(3, 'parser', 'more work'), post(4, 'coordinator', '[done] all good')];
  const summary = autoSummary(members, messages);
  assert.deepEqual(summary.activity.map(each => [each.member.name, each.latest?.seq]), [['parser', 3], ['coordinator', 4], ['ui', 2]]);
  assert.deepEqual(summary.done.map(m => m.seq), [4, 1]);
  assert.deepEqual(summary.warnings.map(m => m.seq), [2]);
});

test('a contract marker is its own run in a post and is left out of a preview', () => {
  assert.deepEqual(inlineOf('[needs-you] @coordinator approve [DONE]', () => true), [
    {kind: 'tag', tag: 'needs-you'},
    {kind: 'text', text: ' '},
    {kind: 'mention', name: 'coordinator'},
    {kind: 'text', text: ' approve '},
    {kind: 'tag', tag: 'done'},
  ]);
  assert.equal(previewOf('[done] Three venues compared.'), 'Three venues compared.');
  assert.deepEqual(inlineOf('[unknown] stays'), [{kind: 'text', text: '[unknown] stays'}]);
});

test("the swarm's own lines are told quietly: never a post, never unread", () => {
  const messages = [post(1, 'parser', 'on it'), post(2, 'aux', 'the user stopped the swarm', {kind: 'system'}), post(3, 'coordinator', 'merged')];
  assert.deepEqual(feedOf(messages, undefined).map(item => item.type), ['post', 'control', 'post']);
  assert.equal(unreadCount(messages, 1), 1);
  assert.equal(firstUnread(messages, 1), 3);
});
