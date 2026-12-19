// What `@` gathers as context and `/` offers from MCP servers (context-mentions.ts): each row asks the daemon only as it
// is chosen, attaches one text file, and says why when there is nothing to attach.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Attachment} from '../messages.ts';
import {contextMentions, contextQueryOf, mcpPromptList} from './context-mentions.ts';

const textOf = (gathered: Attachment | {error: string}) => {
  if (!('type' in gathered)) assert.fail(gathered.error);
  return Buffer.from(String(gathered.data), 'base64').toString('utf8');
};

function daemon(replies: Record<string, unknown | ((input: Record<string, unknown>) => unknown)>) {
  const calls: [string, Record<string, unknown>][] = [];
  return {
    calls,
    daemon: {
      binding: async () => ({accountId: 7}) as never,
      async query(path: string, input?: object) {
        calls.push([path, input as Record<string, unknown>]);
        const reply = replies[path];
        if (reply === undefined) throw new Error(`No procedure found on path "${path}"`);
        return typeof reply === 'function' ? reply(input as Record<string, unknown>) : reply;
      },
    },
  };
}

test('a typed `@` query asks for commits, symbols or MCP resources with what follows its word', () => {
  assert.deepEqual(['commits', 'commit:fix', 'commits-a b', 'symbols:render', 'sym', 'mcp:docs', 'symbolic', 'diff'].map(contextQueryOf), [
    {kind: 'commits', query: ''}, {kind: 'commits', query: 'fix'}, {kind: 'commits', query: 'a b'}, {kind: 'symbols', query: 'render'},
    {kind: 'symbols', query: ''}, {kind: 'mcp', query: 'docs'}, undefined, undefined,
  ]);
});

test('@diff and @staged attach the diff with its stat; an empty one says so, and nothing is asked until chosen', async () => {
  const {daemon: d, calls} = daemon({'code.contextDiff': (input: Record<string, unknown>) => input.scope === 'staged' ? {diff: '', stat: '', files: []} : {diff: '+a', stat: ' a | 1 +', files: []}});
  const context = contextMentions({daemon: d, sessionId: 's1'});
  assert.deepEqual(context.quick.map(item => item.name), ['diff', 'staged', 'commits', 'symbols', 'console', 'network', 'mcp']);
  assert.equal(calls.length, 0);
  const diff = await context.quick[0]!.contextMention!.attach();
  assert.deepEqual([(diff as Attachment).name, textOf(diff), calls[0]], ['git-diff.diff', ' a | 1 +\n\n+a', ['code.contextDiff', {accountId: 7, sessionId: 's1', scope: 'all'}]]);
  assert.deepEqual(await context.quick[1]!.contextMention!.attach(), {error: 'Nothing is staged.'});
});

test('@console and @network attach the browser\'s log; a chat without a tab says so', async () => {
  const {daemon: d} = daemon({
    'code.contextConsole': {available: true, url: 'http://x', entries: [{id: '1', type: 'error', source: 'js', text: 'Boom', time: 0, url: 'app.js', line: 3}], errorCount: 1, warningCount: 0},
    'code.contextNetwork': {available: false, entries: []},
  });
  const context = contextMentions({daemon: d, accountId: 1, sessionId: 's'});
  const logged = await context.quick[4]!.contextMention!.attach();
  assert.equal((logged as Attachment).name, 'browser-console.log');
  assert.match(textOf(logged), /\[error\] Boom \(app\.js:3\)/);
  assert.deepEqual(await context.quick[5]!.contextMention!.attach(), {error: 'This chat has no browser tab to read.'});
});

test('@commits lists the daemon\'s commits and attaches the chosen one\'s diff; @symbols reads the lines around a symbol', async () => {
  const lines = Array.from({length: 200}, (_, index) => `line ${index + 1}`).join('\n');
  const {daemon: d, calls} = daemon({
    'code.contextCommits': (input: Record<string, unknown>) => input.sha ? {branch: 'main', commits: [], detail: {sha: 'abc123', message: 'Fix it', stat: 'x | 1', diff: '+y', truncated: false}}
      : {branch: 'main', commits: [{sha: 'abc123', shortSha: 'abc', subject: 'Fix it', author: 'Rob', date: '2026-12-01', relativeDate: '2 days ago'}]},
    'code.searchFiles': {symbols: [{name: 'render', kind: 'function', path: 'src/a.ts', line: 100}]},
    'code.file': {path: 'src/a.ts', text: lines},
  });
  const context = contextMentions({daemon: d, accountId: 1, sessionId: 's'});
  const [commit] = await context.commits('fix');
  assert.deepEqual([commit!.name, commit!.detail, calls[0]![1].query], ['abc Fix it', 'Rob · 2 days ago', 'fix']);
  const diff = await commit!.contextMention!.attach();
  assert.equal((diff as Attachment).name, 'commit-abc.diff');
  assert.match(textOf(diff), /^commit abc123\nAuthor: Rob[\s\S]*Fix it[\s\S]*\+y$/);
  const [symbol] = await context.symbols('rend');
  assert.deepEqual([symbol!.name, symbol!.detail, calls.at(-1)![1]], ['render', 'function · src/a.ts:100', {accountId: 1, sessionId: 's', query: '@rend', limit: 30}]);
  const code = textOf(await symbol!.contextMention!.attach());
  assert.deepEqual([code.split('\n')[0], code.includes('line 60\n'), code.includes('line 100\n'), code.includes('line 59\n'), code.endsWith('line 140')], ['src/a.ts:60-140 (function render)', true, true, false, true]);
});

test('@mcp lists resources once per five seconds and attaches one\'s text; MCP prompts carry their arguments and load their text', async () => {
  let now = 0;
  const {daemon: d, calls} = daemon({
    'mcp.listResources': {resources: [{server: 'docs', uri: 'docs://guide', name: 'guide.md', title: 'Guide'}], failures: []},
    'mcp.readResource': {server: 'docs', uri: 'docs://guide', contents: [{uri: 'docs://guide', text: '# Guide'}]},
    'mcp.listPrompts': {prompts: [{server: 'gh', name: 'review', description: 'Review a PR', arguments: [{name: 'pr', required: true}]}], failures: []},
    'mcp.getPrompt': (input: Record<string, unknown>) => ({text: `Review ${(input.arguments as {pr: string}).pr}`}),
  });
  const context = contextMentions({daemon: d, accountId: 1, sessionId: 's'}, () => now);
  const [resource] = await context.resources();
  await context.resources();
  assert.deepEqual([resource!.name, resource!.detail, calls.filter(([path]) => path === 'mcp.listResources').length], ['Guide', 'docs · docs://guide', 1]);
  now = 6_000;
  await context.resources();
  assert.equal(calls.filter(([path]) => path === 'mcp.listResources').length, 2);
  const read = await resource!.contextMention!.attach();
  assert.deepEqual([(read as Attachment).name, textOf(read)], ['guide.md', '# Guide']);
  const [prompt] = await mcpPromptList({daemon: d, accountId: 1})();
  assert.deepEqual([prompt!.name, prompt!.group, prompt!.detail, prompt!.mcpPrompt!.arguments], ['review', 'MCP prompts', 'gh · Review a PR', [{name: 'pr', required: true}]]);
  assert.deepEqual(await prompt!.mcpPrompt!.load({pr: '#5'}), {text: 'Review #5'});
  const none = await mcpPromptList({daemon: daemon({}).daemon, accountId: 1})();
  assert.deepEqual(none, []);
});
