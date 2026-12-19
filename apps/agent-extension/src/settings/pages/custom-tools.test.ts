// Custom project tools: telling an older daemon apart, the request, the workspace choices and the trust words.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hasProjectTools, isCustomTools, sourceWord, summaryLine, toolsInput, trustWord, workspaceOptions, type CustomTool, type CustomTools} from './custom-tools.ts';

const tool = (more: Partial<CustomTool> = {}): CustomTool => ({name: 'deploy', filePath: '/w/.aux/tools/deploy.ts', source: 'project', description: '', trusted: false, ...more});
const found = (more: Partial<CustomTools> = {}): CustomTools => ({cwd: '/w', trustStatus: 'untrusted', fingerprint: 'f', tools: [tool()], ...more});

test('only the daemon’s own shape counts', () => {
  assert.equal(isCustomTools(found()), true);
  assert.deepEqual([null, {}, {tools: []}, {tools: {}, trustStatus: 'owner'}, {trustStatus: 'owner'}].map(isCustomTools), [false, false, false, false, false]);
});

test('an empty workspace is left out of the request', () => {
  assert.deepEqual([toolsInput(4, ''), toolsInput(4, '/w')], [{accountId: 4}, {accountId: 4, cwd: '/w'}]);
});

test('the workspaces: projects in use with a folder, each folder once', () => {
  assert.deepEqual(workspaceOptions([
    {id: 'a', name: 'Atlas', workspacePath: '/w/atlas'}, {id: 'b', name: 'Copy', workspacePath: '/w/atlas'}, {id: 'c', name: 'None'},
    {id: 'd', name: 'Old', workspacePath: '/w/old', archivedAt: '2026-01-01'}, {id: 'e', name: '', workspacePath: '/w/e'},
  ]), [{value: '', label: 'No workspace'}, {value: '/w/atlas', label: 'Atlas'}, {value: '/w/e', label: '/w/e'}]);
});

test('the trust row needs a workspace with tools of its own', () => {
  assert.deepEqual([hasProjectTools(found()), hasProjectTools(found({cwd: null})), hasProjectTools(found({tools: [tool({source: 'global'})]}))], [true, false, false]);
  assert.deepEqual((['owner', 'trusted', 'untrusted'] as const).map(trustWord), ['Owner-trusted', 'Trusted', 'Untrusted']);
  assert.deepEqual([sourceWord(tool()), sourceWord(tool({source: 'global'}))], ['Project', 'Global']);
  assert.deepEqual([summaryLine(found({tools: []})), summaryLine(found()), summaryLine(found({tools: [tool(), tool()]}))], ['No custom tools found.', '1 tool', '2 tools']);
});
