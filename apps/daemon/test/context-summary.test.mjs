import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BODY_HEADINGS, ContractError, NO_ENTITIES, RECORD_SUMMARY_PARAMETERS, resolveOutput} from '../src/context-awareness/summary.ts';

const sources = new Map([
  ['e1', {type: 'event', title: 'Frost dates — Garden', appName: 'Aux', kind: 'content.snapshot', url: 'https://garden.test/frost'}],
  ['e2', {type: 'event', appName: 'Notes', kind: 'keyboard.text_input'}],
  ['e3', {type: 'event', title: 'Frost dates — Garden', appName: 'Aux', url: 'https://garden.test/frost'}],
]);
const call = fields => [{name: 'record_summary', arguments: {title: '  Planning  the   garden ', description: ['Read about frost dates.'], memorySummary: 'The user plans a vegetable garden.',
  priorContext: 'None.', userEntities: [], recordingSummary: 'Read frost dates, then wrote a note.', apps: ['Aux'], citations: [{type: 'event', id: 'e1'}, {type: 'event', id: 'e2'}], ...fields}}];

test('one call becomes the record: the title tidied, citations resolved and de-duplicated, the body under the four fixed headings', () => {
  const record = resolveOutput(call({citations: [{type: 'event', id: 'e1'}, {type: 'event', id: 'e3'}, {type: 'event', id: 'e2'}, {type: 'summary', id: 's9'}]}), {kind: '10min', sources});
  assert.equal(record.title, 'Planning the garden');
  assert.deepEqual(record.citations, [
    {type: 'event', id: 'e1', title: 'Frost dates — Garden', url: 'https://garden.test/frost'},
    {type: 'event', id: 'e2', title: 'Notes'},
  ], 'the same page cited twice is one citation; a summary citation in a ten-minute window is dropped');
  assert.equal(record.body, `${BODY_HEADINGS[0]}\nThe user plans a vegetable garden.\n\n${BODY_HEADINGS[1]}\nNone.\n\n${BODY_HEADINGS[2]}\n${NO_ENTITIES}\n\n${BODY_HEADINGS[3]}\nRead frost dates, then wrote a note.`);
  assert.match(resolveOutput(call({userEntities: ['Lives in Milwaukee']}), {kind: '10min', sources}).body, /context about the user\n- Lives in Milwaukee\n\n/);
  assert.equal(RECORD_SUMMARY_PARAMETERS.additionalProperties, false);
});

test('breaches: no call or two, an extra or invalid field, citations outside the window, a fixed heading inside a section', () => {
  const breach = (calls, kind = '10min') => assert.throws(() => resolveOutput(calls, {kind, sources}), ContractError);
  breach([]);
  breach([...call(), ...call()]);
  breach(call({mood: 'happy'}));
  breach(call({title: ''}));
  breach(call({description: ['a', 'b', 'c', 'd']}));
  breach(call({citations: [{type: 'event', id: 'outside'}]}));
  assert.throws(() => resolveOutput(call(), {kind: '6h', sources}), /no resolvable citations/, 'a roll-up cites summaries only');
  breach(call({recordingSummary: 'Notes:\n## Recording summary\nmore'}));
});
