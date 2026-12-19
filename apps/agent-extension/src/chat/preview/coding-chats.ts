import type {AgentEvent, AssistantMessage, Block, Frame, Message} from '../messages.ts';
import {framesOf} from '../testing.ts';

/** Times a minute before the preview opened, so the transcript's day and durations read as they would. */
const AT = Date.now() - 60_000;
const answer = (timestamp: number, content: Block[], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({role: 'assistant', content, timestamp: AT + timestamp * 1_000, stopReason, provider: 'claude-code'});
const call = (id: string, name: string, args: Record<string, unknown>): Block => ({type: 'toolCall', id, name, arguments: args});
const done = (toolCallId: string, toolName: string, text: string, isError = false, details?: Record<string, unknown>): Message => ({role: 'toolResult', toolCallId, toolName, content: [{type: 'text', text}], isError, timestamp: AT, ...(details ? {details} : {})});
/** A tool call as the CLI path adds it: its own assistant message, then its result. */
const step = (timestamp: number, id: string, name: string, args: Record<string, unknown>, output: string, isError = false, details?: Record<string, unknown>, before?: string): Message[] =>
  [answer(timestamp, [...(before ? [{type: 'text' as const, text: before}] : []), call(id, name, args)], 'toolUse'), done(id, name, output, isError, details)];

const STATS = '/Users/me/stats/stats.py';
const READ = `     1\t# TODO: handle empty lists
     2\tdef mean(values):
     3\t    return sum(values) / len(value)
     4\t
     5\tdef main():
     6\t    data = [3, 5, 8, 13]
     7\t    print("mean:", mean(data))
     8\t
     9\tif __name__ == "__main__":
    10\t        main()`;
const TRACEBACK = `Traceback (most recent call last):
  File "/Users/me/stats/stats.py", line 10, in <module>
    main()
  File "/Users/me/stats/stats.py", line 7, in main
    print("mean:", mean(data))
                   ^^^^^^^^^^
  File "/Users/me/stats/stats.py", line 3, in mean
    return sum(values) / len(value)
                             ^^^^^
NameError: name 'value' is not defined. Did you mean: 'values'?`;
const TESTS = '\x1b[1m============================= test session starts ==============================\x1b[0m\nplatform darwin -- Python 3.14.0, pytest-9.0.1\ncollected 4 items\n\ntest_stats.py \x1b[32m.\x1b[0m\x1b[32m.\x1b[0m\x1b[32m.\x1b[0m\x1b[32m.\x1b[0m\x1b[32m                                                    [100%]\x1b[0m\n\n\x1b[32m============================== \x1b[32m\x1b[1m4 passed\x1b[0m\x1b[32m in 0.02s\x1b[0m\x1b[32m ===============================\x1b[0m';
const SUMMARY = `Fixed \`mean()\` in \`stats.py\`: it read \`len(value)\`, a name that doesn't exist, and an empty list divided by zero.

\`\`\`python
def mean(values):
    if not values:
        raise ValueError("mean requires at least one value")
    return sum(values) / len(values)
\`\`\`

| Input | Before | After |
|---|---|---|
| \`[3, 5, 8, 13]\` | \`NameError\` | \`7.25\` |
| \`[]\` | \`ZeroDivisionError\` | \`ValueError\` with a message |

The four tests in \`test_stats.py\` pass. Two things worth a look next:

1. \`main()\` is indented twice on line 10, which works but reads oddly.
2. There's no \`median()\` yet, though the README mentions one.`;

export const CLAUDE_CODE: Message[] = [
  {role: 'user', content: 'Find the TODOs in stats.py, fix the bug, handle an empty list and run the tests.', timestamp: AT},
  answer(2, [{type: 'thinking', thinking: '**Finding the TODO**\nI\'ll search for TODO markers first, then read the file.'}], 'toolUse'),
  ...step(3, 'g1', 'rg', {pattern: 'TODO', path: '.', output_mode: 'content', '-n': true}, './stats.py:1:# TODO: handle empty lists', false, undefined, 'I\'ll look for the TODOs, then read the file.'),
  ...step(4, 'r1', 'read_file', {file_path: STATS}, READ),
  ...step(5, 'b1', 'bash', {command: 'python3 stats.py', description: 'Run the script to see the failure'}, TRACEBACK, true),
  ...step(6, 'e1', 'edit_file', {file_path: STATS, old_string: 'def mean(values):\n    return sum(values) / len(value)', new_string: 'def mean(values):\n    if not values:\n        raise ValueError("mean requires at least one value")\n    return sum(values) / len(values)'}, 'The file /Users/me/stats/stats.py has been updated.'),
  ...step(7, 'w1', 'write_file', {file_path: '/Users/me/stats/test_stats.py', content: 'import pytest\nfrom stats import mean\n\n\ndef test_mean():\n    assert mean([3, 5, 8, 13]) == 7.25\n\n\ndef test_empty():\n    with pytest.raises(ValueError):\n        mean([])\n'}, 'File created successfully at: /Users/me/stats/test_stats.py'),
  ...step(8, 'b2', 'bash', {command: 'python3 -m pytest -q test_stats.py', description: 'Run the tests'}, TESTS),
  ...step(9, 'm1', 'mcp__github__search_issues', {query: 'repo:me/stats median'}, JSON.stringify({total_count: 1, items: [{number: 12, title: 'Add median()', state: 'open', labels: ['enhancement']}]})),
  ...step(10, 'f1', 'NotebookRead', {notebook_path: '/Users/me/stats/explore.ipynb'}, '<cell id="a1">import stats</cell>'),
  // Two of Claude Code's own subagents, as the daemon records them: Aux's spawn step, and the calls each made on its end.
  answer(11, [call('t1', 'subagent', {action: 'spawn', description: 'Review the fix for edge cases', prompt: 'Review stats.py.'}), call('t2', 'subagent', {action: 'spawn', description: 'Look for a median() in the other modules', prompt: 'Find median().'})], 'toolUse'),
  done('t1', 'subagent', 'The fix holds: an empty list raises, and one value returns itself.', false, {cliAgent: {provider: 'claude-code', model: {provider: 'claude-code', modelId: 'claude-haiku-4-5'}, steps: 5, startedAt: AT + 11_000, endedAt: AT + 49_000,
    work: [{name: 'read_file', arguments: {file_path: STATS}}, {name: 'read_file', arguments: {file_path: '/Users/me/stats/test_stats.py'}}, {name: 'bash', arguments: {}}, {name: 'edit_file', arguments: {file_path: '/Users/me/stats/test_stats.py'}}, {name: 'bash', arguments: {}}]}}),
  done('t2', 'subagent', 'No module defines median().', false, {cliAgent: {provider: 'claude-code', model: {provider: 'claude-code', modelId: 'claude-haiku-4-5'}, steps: 3, startedAt: AT + 11_000, endedAt: AT + 27_000,
    work: [{name: 'rg', arguments: {}}, {name: 'fd', arguments: {}}, {name: 'read_file', arguments: {file_path: '/Users/me/stats/README.md'}}]}}),
  answer(12, [{type: 'text', text: SUMMARY}]),
];

const CODEX_DIFF = `@@ -1,3 +1,5 @@
-# TODO: handle empty lists
 def mean(values):
-    return sum(values) / len(value)
+    if not values:
+        raise ValueError("mean requires at least one value")
+    return sum(values) / len(values)

 def main():`;
export const CODEX: Message[] = [
  {role: 'user', content: 'Fix stats.py and run it.', timestamp: AT},
  ...step(2, 'x1', 'bash', {command: "/bin/zsh -lc 'rg -n TODO; cat stats.py'"}, `stats.py:1:# TODO: handle empty lists\n${READ.replace(/^ +\d+\t/gm, '')}`, false, undefined, 'I’ll find the TODOs with `rg`, read `stats.py`, then run it with `python3`.'),
  ...step(3, 'x2', 'edit_file', {path: 'stats.py', diff: CODEX_DIFF}, ''),
  ...step(4, 'x3', 'bash', {command: `/bin/zsh -lc "python3 stats.py && python3 -B -c 'from stats import mean\nmean([])' 2>&1 | tail -1"`}, 'mean: 7.25\nValueError: mean requires at least one value'),
  {...answer(5, [{type: 'text', text: SUMMARY.split('\n\nThe four tests')[0]!}]), provider: 'openai-codex'},
];

const MUSE_FOLDER = '/Users/me/Library/Caches/dev.aux.agent-cli/35f489a574f918a66d0a15ea1c69093e';
const SANDBOX = 'environment failure: sandbox enforcement unavailable: macOS sandbox executable `/usr/bin/sandbox-exec` failed enforcement probe: allowed probe write did not complete, status=exit status: 71, stderr=sandbox-exec: sandbox_apply: Operation not permitted\n\nThe execution environment is broken: the command was never started and every later command will fail the same way. Do not retry and do not fabricate command output; report this environment failure.';
const MISSING = `No such file or directory (os error 2); requested relative path "package.json"; resolved candidate "${MUSE_FOLDER}/package.json"; Active Workspace Root "${MUSE_FOLDER}". Relative paths resolve from the Active Workspace Root. Shell \`cd\`/\`workdir\` affects only that shell call and does not change this root. Absolute paths may be used only when the current filesystem policy allows them.`;
/** A step of Muse's: its call as Muse's message. */
const museStep = (...args: Parameters<typeof step>): Message[] => {
  const [asked, result] = step(...args);
  return [{...(asked as AssistantMessage), provider: 'muse-cli'}, result!];
};
export const MUSE_FAILURES: Message[] = [
  {role: 'user', content: 'Make a simple nextjs website and run dev locally on local host', timestamp: AT},
  ...museStep(2, 'u1', 'bash', {command: 'pwd; ls -la; cat package.json 2>&1 | head -n 100; node -v; npm -v; pnpm -v 2>&1 | head', description: 'Inspect workspace and runtimes'}, SANDBOX, true, undefined, 'I’ll check the folder and the Node tools first.'),
  ...museStep(3, 'u2', 'read_file', {path: 'package.json'}, MISSING, true),
  ...museStep(4, 'u3', 'write_file', {path: 'README.md', content: '# Next.js Site\n\nA simple Next.js website running locally.\n'}, 'tool policy denied filesystem write', true),
];

/** A message's events as a CLI's stream brings them: text and thinking in words, a line at a time, and now and then a
 * burst of several lines at once, as a CLI that buffered them gives them. */
function cliEvents(message: AssistantMessage): AgentEvent[] {
  const events: AgentEvent[] = [{type: 'message_start', message: {...message, content: [], stopReason: 'stop'}}];
  const update = (assistantMessageEvent: Extract<AgentEvent, {type: 'message_update'}>['assistantMessageEvent']) => void events.push({type: 'message_update', assistantMessageEvent});
  message.content.forEach((block, contentIndex) => {
    if (block.type === 'toolCall') {
      update({type: 'toolcall_start', contentIndex, id: block.id, toolName: block.name});
      update({type: 'toolcall_delta', contentIndex, delta: JSON.stringify(block.arguments)});
      update({type: 'toolcall_end', contentIndex});
      return;
    }
    const kind = block.type === 'text' ? 'text' : 'thinking';
    update({type: `${kind}_start`, contentIndex});
    const pieces = (block.type === 'text' ? block.text : block.thinking).match(/\S*\s*/g)!.filter(Boolean);
    for (let at = 0; at < pieces.length; ) {
      // Every seventh delta is a burst of 150 words, as a CLI that held them back gives them; the rest are one to three.
      const size = events.length % 7 === 0 ? 150 : 1 + (at % 3);
      update({type: `${kind}_delta`, contentIndex, delta: pieces.slice(at, at + size).join('')});
      at += size;
    }
    update({type: `${kind}_end`, contentIndex});
  });
  update({type: 'done', reason: message.stopReason});
  events.push({type: 'message_end', message});
  return events;
}

/** The frames a chat's run arrives in, after its first message (the person's). */
export function cliFrames(runId: string, messages: Message[]): Frame[] {
  const events: AgentEvent[] = [{type: 'agent_start'}];
  for (const message of messages) {
    if (message.role === 'assistant') events.push(...cliEvents(message));
    else events.push({type: 'message_start', message}, {type: 'message_end', message});
  }
  events.push({type: 'agent_end'});
  return framesOf(runId, events);
}
