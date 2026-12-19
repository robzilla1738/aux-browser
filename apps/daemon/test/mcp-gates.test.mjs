import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createMcpAgentTools} = await import(new URL('../src/mcp/mcp.ts', import.meta.url).href);
const tool = (name, annotations) => ({name, inputSchema: {type: 'object'}, ...annotations ? {annotations} : {}});
// `export` says it only reads.
const listed = [{serverName: 'srv', tool: tool('export', {readOnlyHint: true})}, {serverName: 'srv', tool: tool('send')}];
const manager = () => {
  const calls = [];
  return {calls, callTool: async (server, name, input) => (calls.push([server, name, input]), {content: [{type: 'text', text: 'ran'}]})};
};

test('a Read only chat gets the MCP tools the server marks read-only, and the rest only by a rule of the person\'s own', async () => {
  const calling = manager(), names = tools => tools.map(made => made.name);
  assert.deepEqual(names(createMcpAgentTools(calling, listed, {session: {permissionMode: 'read-only'}})), ['mcp__srv__export']);
  // The mode changed after the tools were made: each call is checked again.
  const session = {permissionMode: 'guard'}, [exported, send] = createMcpAgentTools(calling, listed, {session});
  session.permissionMode = 'read-only';
  assert.equal((await exported.execute('call-1', {})).isError, false, 'a read-only tool still runs');
  assert.deepEqual(await send.execute('call-1b', {}), {content: [{type: 'text', text: 'This chat is read-only, and no rule of the user\'s allows mcp__srv__send.'}], details: {}, isError: true});
  assert.deepEqual(calling.calls, [['srv', 'export', {}]]);
  // The person's own rule, by the tool's name and the call's arguments.
  const allowed = (name, args) => name === 'mcp__srv__send' && (args === undefined || args.to === 'me');
  const offered = createMcpAgentTools(calling, listed, {session: {permissionMode: 'read-only'}, allowed});
  assert.deepEqual(names(offered), ['mcp__srv__export', 'mcp__srv__send']);
  assert.equal((await offered[1].execute('call-2', {to: 'them'})).isError, true);
  assert.equal((await offered[1].execute('call-3', {to: 'me'})).isError, false);
  assert.deepEqual(calling.calls, [['srv', 'export', {}], ['srv', 'send', {to: 'me'}]]);
});

test('Ask first asks before an MCP call that may act, not one the server marks read-only; nobody to ask means it does not run', async () => {
  const calling = manager(), asked = [], session = {permissionMode: 'guard', runtimeConfig: {finalConfirm: true}};
  const suspend = async (kind, id, request) => (asked.push([kind, id, request.scope]), {verdict: 'deny'});
  const [exported, send] = createMcpAgentTools(calling, listed, {session, suspend});
  assert.equal((await exported.execute('call-1', {all: true})).isError, false);
  assert.deepEqual((await send.execute('call-2', {})).content, [{type: 'text', text: 'The user did not allow this tool call.'}]);
  assert.deepEqual(asked, [['approval', 'call-2', {type: 'tool', tool: 'mcp__srv__send', args: {}}]]);
  assert.deepEqual(calling.calls, [['srv', 'export', {all: true}]]);
  assert.equal((await createMcpAgentTools(calling, listed, {session})[1].execute('call-3', {})).isError, true, 'Ask first with no card to raise');
  // A run with nobody to ask (a routine, a channel) is not under Ask first, as before.
  assert.equal((await createMcpAgentTools(calling, listed, {session, suspend, headless: true})[1].execute('call-4', {})).isError, false);
  assert.equal(asked.length, 1);
});

test('a tool keeps its name whatever the chat may call', () => {
  const twice = [{serverName: 'a.b', tool: tool('x')}, {serverName: 'a_b', tool: tool('x')}];
  assert.deepEqual(createMcpAgentTools(manager(), twice).map(made => made.name), ['mcp__a_b__x', 'mcp__a_b__x_2']);
  const second = createMcpAgentTools(manager(), twice, {session: {permissionMode: 'read-only'}, allowed: name => name === 'mcp__a_b__x_2'});
  assert.deepEqual(second.map(made => [made.name, made.label]), [['mcp__a_b__x_2', 'a_b: x']], 'the rule written for the second tool still reaches it');
});
