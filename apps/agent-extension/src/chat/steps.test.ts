import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Step, ToolStep} from './rows.ts';
import {describe, describeAll, stepLines, summarize, workDone} from './steps.ts';

const tool = (id: string, name: string, more: Partial<ToolStep> = {}): ToolStep => ({kind: 'tool', id, name, arguments: {}, state: 'done', result: undefined, interactions: [], ...more});
const edited = (id: string, additions: number, deletions: number) => tool(id, 'edit_file', {arguments: {path: `/src/${id}.ts`}, result: {role: 'toolResult', toolCallId: id, toolName: 'edit_file', content: [], isError: false, timestamp: 0, details: {diff: ['--- a/x', '+++ b/x', '@@ -1 +1 @@', ...Array<string>(additions).fill('+new'), ...Array<string>(deletions).fill('-old'), ' same'].join('\n')}}});
const lines = (steps: Step[]) => stepLines(steps).map(line => (line.kind === 'summary' ? describe(line.summary) : line.kind === 'subagents' ? `subagents ${line.steps.map(step => step.id).join(' ')}` : line.step.kind === 'tool' ? line.step.name : 'thinking'));

test('each kind of quiet step has its words, in counts', () => {
  const one = (name: string, more = {}) => describe(summarize([tool('a', name, more)]));
  assert.deepEqual(
    [one('websearch'), one('read_file'), one('webfetch'), one('memory_search'), one('repl'), one('bash'), one('mcp__linear__search'), one('read_file', {arguments: {path: '/skills/pdf/SKILL.md'}})],
    ['Searched the web', 'Read a file', 'Read a web page', 'Searched memory', 'Ran actions', 'Ran a command', 'Used an MCP tool', 'Used pdf skill'],
  );
  assert.equal(describe(summarize([tool('a', 'read_file', {arguments: {path: '/a'}}), tool('b', 'read_file', {arguments: {path: '/b'}}), tool('c', 'read_file', {arguments: {path: '/c'}}), tool('d', 'read_file', {arguments: {path: '/a'}})])), 'Read 3 files', 'the same file read twice is one file');
  assert.equal(describe(summarize([tool('w', 'write_file', {arguments: {path: '/n.md', content: 'one\ntwo\n'}})])), 'Edited a file +2 -0');
  assert.equal(describe(summarize([tool('a', 'webfetch'), tool('b', 'webfetch')])), 'Read 2 web pages');
  assert.equal(describe(summarize([edited('a', 12, 3)])), 'Edited a file +12 -3');
  assert.equal(describe(summarize([edited('a', 12, 3), edited('b', 1, 0)])), 'Edited 2 files +13 -3');
});

test('at most three kinds are named, most important first, then how many more', () => {
  const steps = [tool('a', 'bash'), tool('b', 'memory_search'), tool('c', 'read_file'), tool('d', 'websearch'), tool('e', 'webfetch'), tool('f', 'read_file')];
  assert.equal(describe(summarize([...steps, edited('g', 1, 1)])), 'Edited a file +1 -1, searched memory, searched the web, +3 more', 'an edit first; equal kinds in the order they appeared; the rest counted as kinds');
  assert.equal(describeAll(summarize(steps)), 'Searched memory, searched the web, read a web page, ran a command, read 2 files');
  assert.equal(describe(summarize([])), 'Tool activity');
});

test('two or more quiet steps in a row become one line; thinking, a failure, a running step and a stand-alone tool break the run', () => {
  const steps: Step[] = [
    tool('a', 'websearch'),
    tool('b', 'webfetch'),
    {kind: 'thinking', id: 't', text: 'Hmm'},
    tool('c', 'read_file'),
    tool('d', 'bash', {state: 'error'}),
    tool('e', 'read_file'),
    tool('f', 'read_file'),
    tool('g', 'notification'),
    tool('h', 'bash', {state: 'running'}),
  ];
  assert.deepEqual(lines(steps), ['Searched the web, read a web page', 'thinking', 'read_file', 'bash', 'Read 2 files', 'notification', 'bash']);
  const [summary] = stepLines(steps);
  assert.deepEqual(summary?.kind === 'summary' && [summary.key, summary.steps.map(step => step.id)], ['summary/a', ['a', 'b']]);
});

test('a summary line holds at most 200 steps', () => {
  const many = Array.from({length: 450}, (_, index) => tool(`r${index}`, 'read_file'));
  assert.deepEqual(lines(many), ['Read 200 files', 'Read 200 files', 'Read 50 files']);
});

test("Computer Use's mac_ steps fold as tool activity; one with pictures (mac_look) stands alone (chat-shell.md 3.4c, 4)", () => {
  const looked = tool('l', 'mac_look', {result: {role: 'toolResult', toolCallId: 'l', toolName: 'mac_look', content: [{type: 'image', data: 'AA==', mimeType: 'image/png'}], isError: false, timestamp: 0}});
  assert.deepEqual(lines([tool('a', 'mac_observe'), tool('b', 'mac_act'), looked]), ['Used tools', 'mac_look']);
});

test('consecutive sub-agent spawns are one group; a resume stays a step of its own', () => {
  const spawn = (id: string) => tool(id, 'subagent', {arguments: {action: 'spawn', description: id}});
  assert.deepEqual(lines([spawn('a'), spawn('b'), tool('c', 'subagent', {arguments: {action: 'resume'}}), spawn('d')]), ['subagents a b', 'subagent', 'subagents d']);
});

test('a coding CLI\'s subagent says what its calls did, as a turn\'s work line does', () => {
  const calls = [{name: 'read_file', arguments: {file_path: 'a.ts'}}, {name: 'read_file', arguments: {file_path: 'b.ts'}}, {name: 'read_file', arguments: {file_path: 'a.ts'}},
    {name: 'rg', arguments: {}}, {name: 'bash', arguments: {}}, {name: 'bash', arguments: {}}, {name: 'edit_file', arguments: {path: 'a.ts'}}, {name: 'subagent', arguments: {action: 'spawn'}}];
  assert.equal(workDone(calls, 'cli_t1'), 'Edited a file, read 2 files, searched files, ran commands');
  assert.equal(workDone([{name: 'read_file', arguments: {path: '/skills/pdf/SKILL.md'}}], 'cli_t2'), 'Used pdf skill');
  assert.equal(workDone([{name: 'write_todos', arguments: {}}], 'cli_t3'), '', 'a call that says nothing of the work leaves nothing to say');
});
