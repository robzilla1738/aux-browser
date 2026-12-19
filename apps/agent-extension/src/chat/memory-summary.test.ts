import assert from 'node:assert/strict';
import {test} from 'node:test';
import {memorySaved} from './memory-summary.ts';

const PAGE = ['memory/episodic/2026-12-02.md'];

test('a summary of several memories is one row per title', () => {
  assert.deepEqual(memorySaved('Saved 2 memories: Alex Rivera liked RSI hook; Aux 757 launcher shipped', PAGE), {count: 2, titles: ['Alex Rivera liked RSI hook', 'Aux 757 launcher shipped']});
});

test('one memory, several without titles, and a summary of another shape', () => {
  assert.deepEqual(memorySaved('Saved: Prefers trains to planes', PAGE), {count: 1, titles: ['Prefers trains to planes']});
  assert.deepEqual(memorySaved('Saved 3 memories', PAGE), {count: 3, titles: []});
  assert.deepEqual(memorySaved('Remembered that you travel to Porto by train.', PAGE), {titles: ['Remembered that you travel to Porto by train.']});
});

test('a title keeps its own semicolons when no space follows them', () => {
  assert.deepEqual(memorySaved('Saved 2 memories: Uses a;b syntax; Ships Fridays', PAGE)?.titles, ['Uses a;b syntax', 'Ships Fridays']);
});

test('nothing saved shows no mark', () => {
  assert.equal(memorySaved('NONE', []), undefined);
  assert.equal(memorySaved('  ', []), undefined);
  assert.deepEqual(memorySaved('', PAGE), {titles: []});
});
