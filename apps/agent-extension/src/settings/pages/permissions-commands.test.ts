// Settings › Permissions › Commands in Projects: the exact commands kept for each Project.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {projectCommands, withoutApproved, type Permission} from './permissions.ts';

const exact = (command: string, project: string, outside = false) => ({type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: command}, project: {$: 'eq', value: project}, ...outside ? {outsideSandbox: {$: 'eq', value: true}} : {}}});

test('exact commands are listed by Project, each removable alone; other approved rules are not among them', () => {
  const permission: Permission = {rules: {approved: [
    {type: 'tool', tool: 'bash'},
    exact('git push origin main', 'p-atlas'),
    {type: 'tool', tool: 'browser_act', args: {risk: {$: 'eq', value: 'consequential'}, site: {$: 'eq', value: 'https://shop.example'}}},
    exact('npm test', 'p-zed'),
    exact('swift build', 'p-atlas', true),
    exact('rm -rf build', 'p-gone'),
  ]}};
  const listed = projectCommands(permission, new Map([['p-atlas', 'Atlas'], ['p-zed', 'Zed']]));
  assert.deepEqual(listed, [
    {projectId: 'p-gone', name: 'A removed Project', commands: [{at: 5, command: 'rm -rf build', outside: false}]},
    {projectId: 'p-atlas', name: 'Atlas', commands: [{at: 1, command: 'git push origin main', outside: false}, {at: 4, command: 'swift build', outside: true}]},
    {projectId: 'p-zed', name: 'Zed', commands: [{at: 3, command: 'npm test', outside: false}]},
  ]);
  const left = projectCommands(withoutApproved(permission, 1), new Map()).flatMap(project => project.commands.map(each => each.command));
  assert.deepEqual(left.sort(), ['npm test', 'rm -rf build', 'swift build'], 'Remove takes that one command away');
});
