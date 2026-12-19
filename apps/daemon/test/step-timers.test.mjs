import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {stepTimers} from '../src/engine/step-timers.ts';
import {MODEL, TOOLS, call, reply, scripted, text} from './engine-fixtures.mjs';
import {loadBundle} from './helpers.mjs';

test('off without the file in Aux\'s home; with it, each stage once, every step, one line, then over again', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-step-timers-'));
  try {
    const lines = [];
    let clock = 0;
    const off = stepTimers({home, log: line => lines.push(line), now: () => clock});
    assert.equal(off.on, false);
    off.start('openTab').stage('created');
    assert.deepEqual(lines, []);
    writeFileSync(path.join(home, 'step-timers'), '');
    const timer = stepTimers({home, log: line => lines.push(line), now: () => clock}).start('turn c1');
    clock = 5;
    timer.stage('turn_start');
    clock = 9;
    timer.stage('turn_start');
    timer.step('tool:bash');
    clock = 20;
    timer.step('tool:bash');
    timer.end('agent_end');
    clock = 30;
    timer.stage('turn_start');
    timer.end();
    assert.deepEqual(lines, ['[timing] turn c1 turn_start=5 tool:bash=9 tool:bash=20 agent_end=20', '[timing] turn c1 turn_start=10']);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('a chat\'s run is timed through its events: every stage the first time, every tool, ending at agent_end', async () => {
  const engine = await (await loadBundle()).loadEngine(), lines = [];
  const timer = stepTimers({home: '/nowhere', enabled: true, log: line => lines.push(line)}).start('turn chat-1');
  const replies = [reply([text('Looking.'), call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('Done.')])];
  const session = new engine.ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn: scripted({advance() {}}, replies), store: engine.memoryChatStore().store,
    sleep: async () => {}, timer});
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Look it up.'}], timestamp: Date.now()});
  assert.equal(lines.length, 1);
  const stages = lines[0].replace(/^\[timing\] turn chat-1 /, '').split(' ').map(mark => mark.split('=')[0]);
  assert.equal(stages.at(-1), 'agent_end');
  assert.equal(stages.filter(stage => stage === 'turn_start').length, 1, 'a stage once, though the run had two turns');
  assert.deepEqual(stages.filter(stage => stage.startsWith('tool:')), ['tool:fixture_lookup']);
});
