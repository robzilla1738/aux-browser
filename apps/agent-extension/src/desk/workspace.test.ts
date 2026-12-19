import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chatGroups, emptyGroup, minimize, parseGroup, project} from './workspace.ts';

const tab = (id: number, split = '') => ({id, key: String(id), split, title: 'Same', url: 'https://example.org/', join: !split});
const group = {...emptyGroup(), name: 'Utah', color: 'Teal', visible: ['1', '2', '3']};
test('park the middle pane, keep its identity and restore into the surviving group', () => {
  const saved = minimize(group, '2');
  const read = (key: string) => key === '1' || key === '3' ? saved : undefined;
  const snapshot = {active: 3, space: 'home', tabs: [tab(1, 'a'), tab(2), tab(3, 'a'), tab(4)]};
  const desk = project(snapshot, read)!;
  assert.deepEqual(desk.group, {...group, visible: ['1','3'], parked: ['2']});
  assert.deepEqual(desk.choices.map(t => t.id), [4]);
  assert.deepEqual(project({...snapshot, active: 2, tabs: [tab(1,'a'),tab(2,'a'),tab(3,'a')]}, read)?.group, group);
  assert.deepEqual(project({...snapshot, active: 2}, read)?.group, {...emptyGroup(), visible: ['2']});
});
test('another split, a closed tab or a normal unsplit never becomes hidden context', () => {
  const saved = {...group, visible: ['1'], parked: ['2','3']};
  const one = project({active: 1, space: 'a', tabs: [tab(1),tab(2,'other'),tab(4,'other')]}, () => saved)!;
  assert.deepEqual(one.parked, []);
  assert.deepEqual(minimize(one.group, '1'), one.group);
  assert.deepEqual(project({active: 1, space: 'a', tabs: [tab(1), tab(2)]}, () => group)?.parked, []);
  assert.equal(project({active: 5, space: 'a', tabs: [tab(1)]}, () => saved), undefined);
});
test('reject damaged records without losing the live tabs', () => {
  for (const value of ['{', 'null', '{"name":"","color":"","visible":false,"parked":[]}']) assert.equal(parseGroup(value), undefined);
  assert.deepEqual(parseGroup(JSON.stringify(group)), group);
});
test('an explicit unsplit keeps parked context with only one surviving branch', () => {
  const saved = {...group, visible: ['1','2'], parked: ['3']};
  const snapshot = {active: 1, space: 'a', tabs: [tab(1),tab(2),tab(3)]};
  assert.deepEqual(project(snapshot, () => saved)!.parked.map(t => t.id), [3]);
  assert.deepEqual(project({...snapshot, active: 2}, () => saved)!.parked, []);
  assert.deepEqual(project({...snapshot, active: 2, tabs: [tab(2),tab(3)]}, () => saved)!.parked.map(t => t.id), [3]);
});

test('a minimized chat in front keeps only its own group even if the sidebar order changes', () => {
  const read = (key: string) => key === '2' ? {...group, visible: ['2'], parked: ['1']} : undefined;
  const state = {active: 1, space: 'a', tabs: [tab(1), tab(3,'b'), tab(2), tab(4,'b'), tab(5)]};
  const groups = () => chatGroups(state, read, tab => [1, 4, 5].includes(tab.id)).map(rows => rows.map(row => row.id));
  assert.deepEqual(groups(), [[3,4], [2,1], [5]]);
  state.tabs[0]!.split = 'b';
  assert.deepEqual(groups(), [[1,3,4], [5]]);
});
