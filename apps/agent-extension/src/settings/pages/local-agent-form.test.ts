// A custom agent's optional settings: parsed from the form, left out when empty on add, sent as null when cleared on update.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addOptions, agentLine, EMPTY_OPTIONS, hasOptions, optionsOf, parseEnv, updateOptions} from './local-agent-form.ts';

test('environment lines: KEY=value with a valid name, values kept as typed', () => {
  assert.deepEqual(parseEnv('API_BASE=http://x:1/?a=b\n\n  _TOKEN= spaced \nEMPTY='), {env: {API_BASE: 'http://x:1/?a=b', _TOKEN: ' spaced ', EMPTY: ''}});
  assert.deepEqual(parseEnv('1BAD=x'), {error: '“1BAD=x” isn’t KEY=VALUE with a valid variable name.'});
  assert.deepEqual(parseEnv('NOVALUE'), {error: '“NOVALUE” isn’t KEY=VALUE with a valid variable name.'});
  assert.equal('error' in parseEnv(`K=${'x'.repeat(4097)}`), true);
  assert.equal('error' in parseEnv(`${'K'.repeat(129)}=1`), true);
});

test('adding leaves empty options out', () => {
  assert.deepEqual(addOptions(EMPTY_OPTIONS), {input: {}});
  assert.deepEqual(addOptions({...EMPTY_OPTIONS, model: ' gpt-6 ', fullAccessArgs: '--yolo\n\n--trust', env: 'A=1'}), {input: {model: 'gpt-6', env: {A: '1'}, fullAccessArgs: ['--yolo', '--trust']}});
  assert.deepEqual(addOptions({...EMPTY_OPTIONS, noToolsArgs: Array.from({length: 65}, (_, index) => `-${index}`).join('\n')}), {error: 'No-tools args takes at most 64 arguments.'});
  assert.deepEqual(addOptions({...EMPTY_OPTIONS, auth: 'x'.repeat(129)}), {error: 'Auth note is longer than 128 characters.'});
});

test('updating sends a cleared option as null', () => {
  assert.deepEqual(updateOptions({...EMPTY_OPTIONS, updateCommand: 'npm i -g a'}), {input: {model: null, env: null, fullAccessArgs: null, noToolsArgs: null, auth: null, updateCommand: 'npm i -g a'}});
});

test('an agent’s options round-trip through the form, and its row line', () => {
  const agent = {id: 'a1', name: 'Goose', command: 'goose acp', model: 'm', env: {A: '1', B: 'two'}, fullAccessArgs: ['--yolo'], auth: 'Signs in itself'};
  const options = optionsOf(agent);
  assert.deepEqual(options, {model: 'm', env: 'A=1\nB=two', fullAccessArgs: '--yolo', noToolsArgs: '', auth: 'Signs in itself', updateCommand: ''});
  assert.deepEqual(addOptions(options), {input: {model: 'm', auth: 'Signs in itself', env: {A: '1', B: 'two'}, fullAccessArgs: ['--yolo']}});
  assert.deepEqual([hasOptions(options), hasOptions(EMPTY_OPTIONS)], [true, false]);
  assert.deepEqual([agentLine(agent), agentLine({id: 'a2', name: 'X', command: 'x --acp'})], ['goose acp · m', 'x --acp']);
});
