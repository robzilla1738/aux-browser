// Simulated CLI processes answer the driver's actual requests, including JSON-RPC ids and approvals.
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {claudeFrames, lines} from './scenarios.mjs';

const parent = {threadId: 'main', turnId: 'first'};
const turn = ({turnId}, status) => ({id: turnId, items: [], status});
const output = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const send = (method, scope, fields = {}) => output({method, params: {...scope, ...fields}});
const item = (scope, phase, item) => send('item/' + phase, scope, {item});
const start = scope => send('turn/started', scope, {turn: turn(scope, 'inProgress')});
const finish = scope => send('turn/completed', scope, {turn: turn(scope, 'completed')});
function say(scope, text) {
  const id = 'reply-' + scope.turnId;
  send('item/agentMessage/delta', scope, {itemId: id, delta: text});
  item(scope, 'completed', {type: 'agentMessage', id, text});
}
function usage(scope) {
  const last = {inputTokens: 15, outputTokens: 3, totalTokens: 18};
  send('thread/tokenUsage/updated', scope, {tokenUsage: {last, total: last, modelContextWindow: 1000}});
}
function command() {
  const list = {type: 'commandExecution', id: 'list', command: 'cat rows.txt', cwd: process.cwd()};
  item(parent, 'started', list);
  for (const delta of lines) send('item/commandExecution/outputDelta', parent, {itemId: list.id, delta});
  item(parent, 'completed', {...list, exitCode: 0, aggregatedOutput: lines.join('')});
  say(parent, 'Found four rows.');
  usage(parent);
  finish(parent);
}
function delegate(name) {
  const nested = name.includes('nested');
  const approval = name.endsWith('approval');
  const role = approval ? (nested ? 'editor' : 'writer') : (nested ? 'lead' : 'reader');
  const path = [parent];
  for (const agent of nested ? [role, 'assistant'] : [role]) {
    const caller = path.at(-1);
    const child = {threadId: agent, turnId: 'work-' + agent};
    const task = {id: 'task-' + agent, type: 'subAgentActivity', agentThreadId: agent, agentPath: '/' + agent};
    item(caller, 'started', {...task, kind: 'started'});
    send('thread/started', child, {thread: {id: agent}});
    start(child);
    path.push({...child, task});
  }
  if (approval) output({id: 'write', method: 'item/commandExecution/requestApproval',
    params: {...path.at(-1), itemId: 'save', command: 'printf ready > index.txt', cwd: process.cwd()}});
  const done = () => {
    const text = approval ? 'Saved.' : 'Checked.';
    while (path.length > 1) {
      const {task, ...child} = path.pop();
      say(child, text);
      usage(child);
      finish(child);
      item(path.at(-1), 'completed', {...task, kind: 'completed'});
    }
    say(parent, text);
    finish(parent);
  };
  if (approval) return done;
  done();
}

function goalRounds(objective) {
  send('thread/goal/updated', parent, {goal: {objective, status: 'active'}});
  say(parent, 'Round one.');
  finish(parent);
  const second = {...parent, turnId: 'second'};
  start(second);
  say(second, 'Round two.');
  send('thread/goal/updated', second, {goal: {objective, status: 'complete'}});
  finish(second);
}

export async function scenario(name) {
  let resume, objective;
  const expected = name === 'codex-goal' ? ['thread/goal/get', 'thread/goal/set', 'turn/start', 'thread/goal/set'] : [];
  for await (const line of createInterface({input: process.stdin})) {
    if (name.startsWith('claude-')) {
      const data = claudeFrames(name).map(frame => JSON.stringify(frame)).join('\n');
      await new Promise(resolve => process.stdout.write(data + '\n', resolve));
      return;
    }
    const {id, method, params, result} = JSON.parse(line);
    if (id === 'write') {
      assert.equal(result.decision, 'accept');
      resume();
      continue;
    }
    const reply = result => output({id, result});
    if (expected.length && ['thread/goal/get', 'thread/goal/set', 'turn/start'].includes(method))
      assert.equal(method, expected.shift());
    switch (method) {
      case 'thread/start':
        reply({thread: {id: parent.threadId}});
        send('thread/started', parent, {thread: {id: parent.threadId}});
        break;
      case 'thread/goal/get':
        reply({goal: null});
        break;
      case 'thread/goal/set':
        assert.equal(params.status, objective ? 'active' : 'paused');
        objective ??= params.objective;
        assert.ok(objective);
        reply({goal: {objective, status: params.status}});
        if (params.status === 'active') goalRounds(objective);
        break;
      case 'turn/start':
        reply({turn: turn(parent, 'inProgress')});
        start(parent);
        if (name === 'codex-command-output') command();
        else if (name === 'codex-suggestion') {
          say(parent, 'A Map preserves insertion order.');
          finish(parent);
        } else if (name.startsWith('codex-agent')) resume = delegate(name);
        else assert.equal(name, 'codex-goal');
        break;
      case 'thread/sample':
        reply({text: 'Show me how to iterate over the keys.'});
        break;
      default:
        if (id !== undefined) reply({});
    }
  }
}
