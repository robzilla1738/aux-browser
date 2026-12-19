// A routine's proactive triggers: what the daemon's setTriggers is sent, and what it never is.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {activeCount, channelDeliveryInput, draftOf, isDirty, patternsOf, triggersInput, triggersOf, whyNotValid, type Draft, type Triggers} from './routine-triggers.ts';

const bare: Triggers = {routineId: 'r1', webhook: {enabled: false, secret: null, url: 'http://127.0.0.1:21520/hooks/r1'}, fileWatch: null, gitEvent: null, channelDelivery: null};
const edit = (change: (draft: Draft) => void) => {
  const draft = structuredClone(draftOf(bare));
  change(draft);
  return draft;
};

test('a reply from before triggers, or none, reads as no triggers', () => {
  for (const value of [null, undefined, 'x', [], {}, {webhook: null}, {webhook: {}}]) assert.equal(triggersOf(value), null);
  assert.equal(triggersOf(bare), bare);
});

test('untouched triggers send no blank field and nothing to refuse', () => {
  const input = triggersInput(4, 'r1', draftOf(bare));
  assert.deepEqual(input, {accountId: 4, routineId: 'r1', webhook: {enabled: false}, fileWatch: null, gitEvent: null, channelDelivery: null});
  assert.equal(isDirty(draftOf(bare), bare), false);
  assert.equal(whyNotValid(draftOf(bare)), undefined);
});

test('a file watch sends trimmed paths and patterns; an empty debounce is the daemon’s default; one out of bounds is refused here', () => {
  const draft = edit(draft => (draft.fileWatch = {enabled: true, cwd: ' ~/app ', patterns: 'src/**/*.ts,\n package.json, ', debounceMs: ''}));
  assert.deepEqual(triggersInput(4, 'r1', draft).fileWatch, {enabled: true, cwd: '~/app', patterns: ['src/**/*.ts', 'package.json']});
  assert.equal(triggersInput(4, 'r1', {...draft, fileWatch: {...draft.fileWatch, debounceMs: '2000'}}).fileWatch?.debounceMs, 2000);
  for (const debounceMs of ['10', '300001', '1.5']) assert.match(whyNotValid({...draft, fileWatch: {...draft.fileWatch, debounceMs}})!, /Debounce/);
  assert.match(whyNotValid({...draft, fileWatch: {...draft.fileWatch, cwd: ' '}})!, /folder/);
  assert.equal(isDirty(draft, bare), true);
});

test('git events need a path and an event when on; off without them is cleared; seconds become clamped milliseconds', () => {
  const draft = edit(draft => (draft.gitEvent = {enabled: true, cwd: '~/app', events: ['merge', 'commit'], pollSeconds: '0.5'}));
  assert.deepEqual(triggersInput(4, 'r1', draft).gitEvent, {enabled: true, cwd: '~/app', events: ['commit', 'merge'], pollIntervalMs: 500});
  assert.match(whyNotValid({...draft, gitEvent: {...draft.gitEvent, events: []}})!, /git event/);
  assert.match(whyNotValid({...draft, gitEvent: {...draft.gitEvent, pollSeconds: '0.1'}})!, /Poll interval/);
  assert.match(whyNotValid({...draft, gitEvent: {...draft.gitEvent, pollSeconds: '3601'}})!, /Poll interval/);
  assert.equal(triggersInput(4, 'r1', {...draft, gitEvent: {...draft.gitEvent, enabled: false, events: []}}).gitEvent, null);
  assert.deepEqual(triggersInput(4, 'r1', {...draft, gitEvent: {...draft.gitEvent, enabled: false}}).gitEvent, {enabled: false, cwd: '~/app', events: ['commit', 'merge'], pollIntervalMs: 500}, 'off keeps its settings');
});

test('channel delivery leaves out empty optional IDs and Auto, and is null without a connection and thread', () => {
  assert.deepEqual(channelDeliveryInput({enabled: true, connectionId: ' ch1 ', threadId: 'T1', channelId: ' ', platform: ''}), {enabled: true, connectionId: 'ch1', transportThreadId: 'T1'});
  assert.deepEqual(channelDeliveryInput({enabled: true, connectionId: 'ch1', threadId: 'T1', channelId: 'C1', platform: 'slack'}), {enabled: true, connectionId: 'ch1', transportThreadId: 'T1', transportChannelId: 'C1', platform: 'slack'});
  assert.equal(channelDeliveryInput({enabled: false, connectionId: '', threadId: 'T1', channelId: '', platform: ''}), null);
  assert.match(whyNotValid(edit(draft => (draft.channel = {enabled: true, connectionId: 'ch1', threadId: '', channelId: '', platform: ''})))!, /thread/);
});

test('a saved reply reads back as the same fields, and counts what is on', () => {
  const full: Triggers = {...bare, webhook: {...bare.webhook, enabled: true, secret: 's'}, fileWatch: {enabled: true, cwd: '~/a', patterns: ['*.md'], debounceMs: 1500},
    gitEvent: {enabled: false, cwd: '~/a', events: ['branch'], pollIntervalMs: 30_000}, channelDelivery: {enabled: true, connectionId: 'ch1', transportThreadId: 'T1', platform: 'telegram'}};
  const draft = draftOf(full);
  assert.deepEqual([draft.fileWatch.patterns, draft.gitEvent.pollSeconds, draft.channel.platform, isDirty(draft, full), activeCount(full)], ['*.md', '30', 'telegram', false, 3]);
  assert.deepEqual(patternsOf(' a , ,b\nc '), ['a', 'b', 'c']);
});
