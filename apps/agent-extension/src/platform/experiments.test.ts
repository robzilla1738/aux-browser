// Settings › Experiments: a switched-off experiment's commands leave every list.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ALL_ON, offersCommand} from './experiments.ts';

test("a switched-off experiment's commands are not offered; every other command is", () => {
  assert.deepEqual([34151, 34166, 34170, 1].map(id => offersCommand(id, ALL_ON)), [true, true, true, true]);
  assert.deepEqual([34151, 34166, 34170, 1].map(id => offersCommand(id, {...ALL_ON, liveFolders: false})), [false, true, true, true]);
  assert.deepEqual([34151, 34166, 34170, 1].map(id => offersCommand(id, {...ALL_ON, popOutSmartCopy: false})), [true, false, false, true]);
});
