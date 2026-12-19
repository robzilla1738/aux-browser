import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {runMoa} from '../src/engine/moa.ts';
import {repairToolCalls} from '../src/engine/convert.ts';
import {runWorkflow} from '../src/engine/workflow.ts';

test('runMoa handles synthesizer failure/empty reply with truthful fallback attribution and surfaces error', async () => {
  const models = [
    {provider: 'anthropic', modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5'},
    {provider: 'openai', modelId: 'gpt-5.4', displayName: 'GPT-5.4'},
  ];
  const synthesizer = {provider: 'google', modelId: 'gemini-3-pro', displayName: 'Gemini 3 Pro'};

  // Case 1: Synthesizer throws an error
  const resThrow = await runMoa({
    prompt: 'Explain QUIC',
    models,
    synthesizer,
    modelManager: {resolve: async () => undefined, streamSimple: () => { throw new Error('unused'); }},
    callModel: async (sel, args) => {
      if (args.system.includes('synthesizing')) throw new Error('Gemini 503 overloaded');
      return {text: `Answer from ${sel.displayName}`, stopReason: 'stop'};
    },
  });
  assert.equal(resThrow.answer, 'Answer from Claude Sonnet 5');
  assert.deepEqual(resThrow.attribution.synthesizer, {provider: 'anthropic', modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5'});
  assert.equal(resThrow.attribution.synthesizerFallback, true);
  assert.equal(resThrow.attribution.synthesizerError, 'Gemini 503 overloaded');
  assert.deepEqual(resThrow.attribution.requestedSynthesizer, {provider: 'google', modelId: 'gemini-3-pro', displayName: 'Gemini 3 Pro'});

  // Case 2: Synthesizer returns stopReason: 'error'
  const resErr = await runMoa({
    prompt: 'Explain QUIC',
    models,
    synthesizer,
    modelManager: {resolve: async () => undefined, streamSimple: () => { throw new Error('unused'); }},
    callModel: async (sel, args) => {
      if (args.system.includes('synthesizing')) return {text: '', stopReason: 'error', errorMessage: 'Rate limited'};
      return {text: `Answer from ${sel.displayName}`, stopReason: 'stop'};
    },
  });
  assert.equal(resErr.attribution.synthesizerFallback, true);
  assert.equal(resErr.attribution.synthesizerError, 'Rate limited');
  assert.equal(resErr.attribution.synthesizer.modelId, 'claude-sonnet-5');

  // Case 3: AbortError propagates instead of falling back
  const ctrl = new AbortController();
  await assert.rejects(() => runMoa({
    prompt: 'Explain QUIC',
    models,
    synthesizer,
    signal: ctrl.signal,
    modelManager: {resolve: async () => undefined, streamSimple: () => { throw new Error('unused'); }},
    callModel: async (sel, args) => {
      if (args.system.includes('synthesizing')) {
        ctrl.abort(new Error('Cancelled by user'));
        throw ctrl.signal.reason;
      }
      return {text: `Answer from ${sel.displayName}`, stopReason: 'stop'};
    },
  }), /Cancelled by user/);
});

test('convert.ts repairToolCalls pairs interleaved parallel early-recorded CLI tool calls without fabricating errors', () => {
  const callRow = (id, name, ts) => ({
    role: 'assistant',
    content: [{type: 'toolCall', id, name, arguments: {id}}],
    stopReason: 'toolUse',
    timestamp: ts,
  });
  const resRow = (id, name, text, ts) => ({
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: [{type: 'text', text}],
    isError: false,
    timestamp: ts,
  });

  // 1) Consecutive parallel early-recorded CLI calls: A(c1), A(c2), R(c1), R(c2)
  const p1 = repairToolCalls([
    {role: 'user', content: 'Check two files', timestamp: 1},
    callRow('c1', 'read_file', 2),
    callRow('c2', 'read_file', 3),
    resRow('c1', 'read_file', 'file 1', 4),
    resRow('c2', 'read_file', 'file 2', 5),
  ]);
  assert.equal(p1.length, 4);
  assert.equal(p1[1].role, 'assistant');
  assert.deepEqual(p1[1].content.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(p1.slice(2).map(r => [r.toolCallId, r.isError, r.content[0].text]), [
    ['c1', false, 'file 1'],
    ['c2', false, 'file 2'],
  ]);

  // 2) Out-of-order parallel results: A(c1), A(c2), R(c2), R(c1)
  const p2 = repairToolCalls([
    callRow('c1', 'bash', 1),
    callRow('c2', 'bash', 2),
    resRow('c2', 'bash', 'out 2', 3),
    resRow('c1', 'bash', 'out 1', 4),
  ]);
  assert.equal(p2.length, 3);
  assert.deepEqual(p2[0].content.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(p2.slice(1).map(r => [r.toolCallId, r.isError]), [['c1', false], ['c2', false]]);

  // 3) Early result before second assistant: A(c1), R(c2), A(c2), R(c1)
  const p3 = repairToolCalls([
    callRow('c1', 'rg', 1),
    resRow('c2', 'fd', 'found', 2),
    callRow('c2', 'fd', 3),
    resRow('c1', 'rg', 'matches', 4),
  ]);
  assert.equal(p3.length, 3);
  assert.deepEqual(p3[0].content.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(p3.slice(1).map(r => [r.toolCallId, r.isError, r.content[0].text]), [
    ['c1', false, 'matches'],
    ['c2', false, 'found'],
  ]);

  // 4) Normal sequential turns remain completely separate and unchanged
  const seq = [
    callRow('c1', 'read_file', 1),
    resRow('c1', 'read_file', 'one', 2),
    callRow('c2', 'read_file', 3),
    resRow('c2', 'read_file', 'two', 4),
  ];
  const p4 = repairToolCalls(seq);
  assert.equal(p4.length, 4);
  assert.deepEqual(p4.map(r => r.role), ['assistant', 'toolResult', 'assistant', 'toolResult']);

  // 5) Genuinely missing result does NOT merge with a later unrelated assistant call
  const p5 = repairToolCalls([
    callRow('c1', 'bash', 1),
    callRow('c2', 'read_file', 2),
    resRow('c2', 'read_file', 'two', 3),
  ]);
  assert.equal(p5.length, 4);
  assert.equal(p5[1].role, 'toolResult');
  assert.equal(p5[1].toolCallId, 'c1');
  assert.equal(p5[1].isError, true, 'genuinely missing result still repaired as error');
  assert.equal(p5[3].toolCallId, 'c2');
  assert.equal(p5[3].isError, false);

  // 6) Never merges across a user turn boundary
  const p6 = repairToolCalls([
    callRow('c1', 'bash', 1),
    {role: 'user', content: 'next turn', timestamp: 2},
    callRow('c2', 'read_file', 3),
    resRow('c1', 'bash', 'late', 4),
    resRow('c2', 'read_file', 'ok', 5),
  ]);
  assert.equal(p6[1].isError, true, 'turn boundary prevents merging c1 with later turn');
});

test('workflow supports persistent worker resume (agent.start) and direct structured llm() via host hooks', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-wf-slice4-'));
  try {
    const prompts = [];
    const resumed = [];
    const llmCalls = [];
    let taskSeq = 0;

    const host = {
      taskDir: dir,
      write: work => work(),
      async start({prompt}) {
        const id = `wf-child-${++taskSeq}`;
        prompts.push({id, prompt});
        return id;
      },
      async resume({taskId, prompt}) {
        resumed.push({taskId, prompt});
      },
      async complete({prompt, system, schema}) {
        llmCalls.push({prompt, system, schema});
        return {text: JSON.stringify({score: 9, verdict: 'pass'})};
      },
      structured: () => undefined,
      async settle(taskId) {
        const lastFollow = resumed.filter(r => r.taskId === taskId).at(-1);
        return {
          taskId,
          status: 'idle',
          model: {provider: 'openai', modelId: 'gpt-5.4'},
          selectionSource: 'inherit',
          result: lastFollow ? `follow-up reply to: ${lastFollow.prompt}` : 'initial reply',
        };
      },
      answered: async () => true,
      stop: async () => {},
      approval: async () => {},
      notify: async () => {},
      track: () => true,
      remember: () => {},
    };

    const out = await runWorkflow(host, {
      script: `
        const worker = await agent.start('Inspect module A');
        const second = await worker.ask('Now check module B');
        await worker.close();
        const judged = await llm('Score this', {
          system: 'Return JSON',
          schema: {type: 'object', required: ['score', 'verdict'], properties: {score: {type: 'number'}, verdict: {type: 'string'}}},
        });
        return {initial: worker.initial.output, second: second.output, judged: judged.structured};
      `,
    });

    assert.match(out.text, /completed/);
    const savedResult = JSON.parse(readFileSync(path.join(out.details.runDir, 'result.json'), 'utf8'));
    assert.equal(savedResult.status, 'completed');
    assert.deepEqual(savedResult.result, {
      initial: 'initial reply',
      second: 'follow-up reply to: Now check module B',
      judged: {score: 9, verdict: 'pass'},
    });
    assert.equal(resumed.length, 1);
    assert.equal(llmCalls.length, 1);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
