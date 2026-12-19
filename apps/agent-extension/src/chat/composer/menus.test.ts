import assert from 'node:assert/strict';
import {test} from 'node:test';
import {commandIn, COMMANDS, grouped, matching, menuAt, movedSelection, slashList, tabCache} from './menus.ts';

const at = (text: string) => menuAt(text.replace('|', ''), text.indexOf('|'));

test('@ opens anywhere; $ and / only at the start or after a space or a new line', () => {
  assert.deepEqual(at('@do|'), {trigger: '@', query: 'do', start: 0});
  assert.deepEqual(at('see@do|'), {trigger: '@', query: 'do', start: 3});
  assert.deepEqual([at('$pd|'), at('use $pd|'), at('line\n/co|')], [{trigger: '$', query: 'pd', start: 0}, {trigger: '$', query: 'pd', start: 4}, {trigger: '/', query: 'co', start: 5}]);
  assert.deepEqual([at('cost$5|'), at('and/or|'), at('https://a.b/c|')], [undefined, undefined, undefined]);
});

test('the list is for the word the caret is in: a space ends it, and the query is what is before the caret', () => {
  assert.deepEqual([at('@docs |'), at('/compact now|'), at('hello|'), at('|')], [undefined, undefined, undefined, undefined]);
  assert.deepEqual(at('@do|cs'), {trigger: '@', query: 'do', start: 0});
  assert.deepEqual(at('a@b/c|'), {trigger: '@', query: 'b/c', start: 1});
});

test('items match by name, or a tab by its host, without regard to case, and keep their groups in order', () => {
  const items = [
    {id: '1', name: 'Pull requests', group: 'Open tabs', detail: 'github.com'},
    {id: '2', name: 'Inbox', group: 'Open tabs', detail: 'mail.example'},
    {id: '3', name: 'GitHub docs', group: 'This chat', detail: 'docs.github.com'},
  ];
  assert.deepEqual(matching(items, 'GITHUB').map(item => item.id), ['1', '3']);
  assert.deepEqual(matching(items, '').length, 3);
  assert.deepEqual(grouped(matching(items, 'git')).map(group => [group.group, group.items.map(item => item.id)]), [['Open tabs', ['1']], ['This chat', ['3']]]);
  assert.deepEqual(matching(COMMANDS, 'c').map(command => command.id), ['clear', 'compact', 'feedback', 'access', 'commit', 'branches', 'continue', 'mcp']);
});

test('the selection wraps', () => {
  assert.deepEqual([movedSelection(0, 3, -1), movedSelection(2, 3, 1), movedSelection(1, 3, 1), movedSelection(0, 0, 1)], [2, 0, 2, 0]);
});

test('a typed command is found with the text after it', () => {
  assert.deepEqual([commandIn('/clear'), commandIn(' /compact keep the plan '), commandIn('/feedback\nIt broke'), commandIn('/unknown'), commandIn('say /clear')], [
    {command: 'clear', rest: ''},
    {command: 'compact', rest: 'keep the plan'},
    {command: 'feedback', rest: 'It broke'},
    undefined,
    undefined,
  ]);
  assert.deepEqual(COMMANDS.filter(command => command.takesText).map(command => command.id), ['btw', 'compact', 'feedback', 'goal', 'moa', 'swarm', 'plan', 'export', 'continue', 'init']);
  assert.deepEqual(commandIn('/export json'), {command: 'export', rest: 'json'});
});

test('open tabs are asked for once in five seconds per account and window, and a missing bridge reads as no tabs', async () => {
  let clock = 0;
  const asked: string[] = [];
  const tabs = tabCache(async (accountId, windowId) => (asked.push(`${accountId}/${windowId}`), [`tab of ${windowId}`]), () => clock);
  await tabs(1, 7);
  clock = 4_999;
  assert.deepEqual([await tabs(1, 7), await tabs(1, 8), await tabs(2, 7)], [['tab of 7'], ['tab of 8'], ['tab of 7']]);
  clock = 5_000;
  await tabs(1, 7);
  assert.deepEqual(asked, ['1/7', '1/8', '2/7', '1/7']);
  assert.deepEqual(await tabCache<string>(() => Promise.reject(new Error('bridge not connected')), () => 0)(1, 1), []);
});

test('a skill a command of the same name runs is listed once, as the command; where no command is offered it is the skill', () => {
  const swarm = {id: 'skill:swarm', name: 'swarm', group: 'Skills'}, pdf = {id: 'skill:pdf', name: 'pdf', group: 'Skills'};
  const command = COMMANDS.find(each => each.id === 'swarm')!;
  assert.deepEqual(slashList([command], [swarm, pdf]).map(item => item.id), ['swarm', 'skill:pdf']);
  assert.deepEqual(slashList([], [swarm, pdf]).map(item => item.id), ['skill:swarm', 'skill:pdf']);
});

test('# opens for pull requests only after a break, so C#, a#b and an address stay text', () => {
  assert.deepEqual([at('#|'), at('see #12|'), at('fix\n#pars|')], [{trigger: '#', query: '', start: 0}, {trigger: '#', query: '12', start: 4}, {trigger: '#', query: 'pars', start: 4}]);
  assert.deepEqual([at('C#|'), at('a#b|'), at('https://a.b/c#part|')], [undefined, undefined, undefined]);
});
