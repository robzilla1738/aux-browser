import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isPlanReady} from './plan.ts';
import {assistant, call, system, text, user} from '../testing.ts';

test('a plan is ready once a planning chat has settled on a whole reply, and not before', () => {
  const planning = {status: 'idle', toolState: {plan: true}}, asked = [user(1, 'Plan it')];
  const replied = [...asked, assistant(2, [text('1. Read the parser. 2. Split it.')]), system('turn-end', 3)];
  assert.deepEqual([
    isPlanReady(planning, replied),
    isPlanReady({...planning, toolState: {}}, replied),
    isPlanReady({...planning, status: 'running'}, replied),
    isPlanReady(planning, [...asked, assistant(2, [call('c1', 'read_file')], {stopReason: 'toolUse'})]),
    isPlanReady(planning, [...asked, assistant(2, [text('Half a pl')], {stopReason: 'aborted'})]),
    isPlanReady(planning, [...replied, user(4, 'Change step two')]),
  ], [true, false, false, false, false, false]);
});
