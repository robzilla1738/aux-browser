// Unit tests for Verify-on-Stop evidence folding inside "Worked for…" and /moa source attribution rows.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildRows} from './rows.ts';
import {findMatches, foldOf, turnsOf} from './view/turns.ts';
import type {Message} from './messages.ts';

test('verify-evidence row folds inside "Worked for…" and stays invisible when disabled', () => {
  const plainMessages: Message[] = [
    {role: 'user', content: [{type: 'text', text: 'Explain WAL mode'}], timestamp: 1000},
    {role: 'assistant', content: [{type: 'text', text: 'WAL writes ahead.'}], timestamp: 2500, stopReason: 'stop'},
  ];
  const plainTurns = turnsOf(buildRows(plainMessages, {isStreaming: false, isLatest: true}));
  const plainFold = foldOf(plainTurns[0]!);
  assert.ok(plainFold);
  assert.equal(plainFold.verify, undefined, 'no verification evidence when disabled');
  assert.equal(plainFold.hasMore, false);

  const verifiedMessages: Message[] = [
    {role: 'user', content: [{type: 'text', text: 'Fix the failing test'}], timestamp: 1000},
    {role: 'assistant', content: [{type: 'text', text: 'Fixed the test.'}], timestamp: 3000, stopReason: 'stop'},
    {
      role: 'verify-evidence',
      turnId: 'turn-1',
      timestamp: 4500,
      passed: true,
      durationMs: 1420,
      cwd: '/repo',
      checks: [
        {command: 'pnpm run typecheck', exitCode: 0, durationMs: 620, passed: true, summary: '0 errors'},
        {command: 'pnpm test', exitCode: 0, durationMs: 800, passed: true, summary: '14 passed'},
      ],
    },
  ];
  const rows = buildRows(verifiedMessages, {isStreaming: false, isLatest: true});
  assert.equal(rows.some(row => row.type === 'verify-evidence'), true);
  const turns = turnsOf(rows);
  const fold = foldOf(turns[0]!);
  assert.ok(fold);
  assert.equal(fold.hasMore, true, 'fold opens to reveal verification evidence');
  assert.equal(fold.verify?.passed, true);
  assert.equal(fold.verify?.checks.length, 2);
  // Folded view hides the raw verify-evidence block until expanded!
  assert.equal(fold.folded.some(row => row.type === 'verify-evidence'), false);
  // Full turn rows include verify-evidence when expanded!
  assert.equal(turns[0]!.rows.some(row => row.type === 'verify-evidence'), true);
  // Cmd+F finds verification command output.
  assert.equal(findMatches(turns, 'typecheck', s => s).matches.length, 1);
});

test('/moa assistant message carries structured attribution and stays absent on ordinary turns', () => {
  const messages: Message[] = [
    {role: 'user', content: [{type: 'text', text: '/moa compare SQLite vs DuckDB'}], timestamp: 1000},
    {
      role: 'assistant',
      content: [{type: 'text', text: 'Unified synthesis answer.'}],
      timestamp: 5000,
      stopReason: 'stop',
      auxMoa: {
        prompt: 'compare SQLite vs DuckDB',
        synthesizer: {provider: 'anthropic', modelId: 'claude-sonnet', displayName: 'Claude Sonnet'},
        durationMs: 3200,
        models: [
          {provider: 'anthropic', modelId: 'claude-sonnet', displayName: 'Claude Sonnet', text: 'SQLite for OLTP.', durationMs: 1500, status: 'ok'},
          {provider: 'openai', modelId: 'gpt-5', displayName: 'GPT-5', text: 'DuckDB for OLAP.', durationMs: 1700, status: 'ok'},
        ],
      },
    } as Message,
  ];
  const rows = buildRows(messages, {isStreaming: false, isLatest: true});
  const assistantRow = rows.find(row => row.type === 'assistant-activity');
  assert.ok(assistantRow && assistantRow.type === 'assistant-activity');
  assert.equal(assistantRow.moa?.models.length, 2);
  assert.equal(assistantRow.moa?.synthesizer.displayName, 'Claude Sonnet');
});
