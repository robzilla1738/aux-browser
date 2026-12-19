import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mcpLine, mcpSwitch, type McpAgent} from './developers.ts';

const agent = (more: Partial<McpAgent> = {}): McpAgent => ({id: 'codex', label: 'Codex', installed: true, registered: false, where: '~/.codex/config.toml', ...more});

test('the switch is on when every installed tool has Aux, shows the way it turns while it works, and has nothing to act on without tools', () => {
  const some = {agents: [agent({registered: true}), agent({id: 'cursor', label: 'Cursor'}), agent({id: 'gemini', installed: false})]};
  assert.deepEqual([mcpSwitch(undefined, undefined), mcpSwitch({agents: [agent({installed: false})]}, undefined)], [{isOn: false, isDisabled: true}, {isOn: false, isDisabled: true}]);
  assert.deepEqual([mcpSwitch(some, undefined), mcpSwitch({agents: [agent({registered: true}), agent({id: 'gemini', installed: false})]}, undefined)], [{isOn: false, isDisabled: false}, {isOn: true, isDisabled: false}]);
  assert.deepEqual([mcpSwitch(some, true), mcpSwitch(some, false)], [{isOn: true, isDisabled: true}, {isOn: false, isDisabled: true}]);
});

test('a tool’s line: its file, not added, what is happening to it, or why it couldn’t be changed', () => {
  assert.deepEqual([mcpLine(agent({registered: true}), undefined), mcpLine(agent(), undefined)], [{text: 'Codex · ~/.codex/config.toml', isError: false}, {text: 'Codex · Not added', isError: false}]);
  assert.deepEqual([mcpLine(agent(), true), mcpLine(agent({registered: true}), false), mcpLine(agent({registered: true}), true)].map(line => line.text), ['Codex · Adding…', 'Codex · Removing…', 'Codex · ~/.codex/config.toml']);
  assert.deepEqual(mcpLine(agent({error: 'Error: config.toml is locked'}), undefined), {text: 'Codex · Error: config.toml is locked', isError: true});
});
