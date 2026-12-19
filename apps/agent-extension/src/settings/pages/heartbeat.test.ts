// Settings › Routines › Heartbeat check-in: what setHeartbeat is sent for the Space or a Project.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {draftOf, heartbeatOf, intervalMsOf, isDirty, isTime, lastRunLine, scopeOf, settingsInput, statusWord, whyNotValid, type Heartbeat} from './heartbeat.ts';

const saved: Heartbeat = {filePath: '/Users/me/.aux/HEARTBEAT.md', exists: true, content: '- [ ] Build green', enabled: true, intervalMs: 1_800_000, activeHours: null, channelDelivery: null, lastRunAt: null, lastStatus: null, lastSummary: null};

test('a reply from before heartbeats, or none, reads as no heartbeat', () => {
  for (const value of [null, undefined, 0, [], {}, {enabled: true}]) assert.equal(heartbeatOf(value), null);
  assert.equal(heartbeatOf(saved), saved);
});

test('the Space’s heartbeat sends only the account; never an empty projectId', () => {
  assert.deepEqual([scopeOf(4, undefined), scopeOf(4, ''), scopeOf(4, 'p1')], [{accountId: 4}, {accountId: 4}, {accountId: 4, projectId: 'p1'}]);
});

test('a preset interval reads back as itself; another is custom minutes, checked from 1 to 10080', () => {
  assert.deepEqual([draftOf(saved).interval, intervalMsOf(draftOf(saved))], ['1800000', 1_800_000]);
  const custom = draftOf({...saved, intervalMs: 7 * 60_000});
  assert.deepEqual([custom.interval, custom.customMinutes, intervalMsOf(custom)], ['custom', '7', 420_000]);
  for (const customMinutes of ['0', '10081', '', '1.5']) assert.match(whyNotValid({...custom, customMinutes})!, /minutes/);
  assert.equal(intervalMsOf({...custom, customMinutes: '10080'}), 604_800_000);
});

test('active hours are 24-hour HH:MM and null when off; channel delivery uses the shared builder', () => {
  for (const time of ['00:00', '09:30', '23:59']) assert.equal(isTime(time), true);
  for (const time of ['24:00', '9:30', '12:60', '12:3', 'noon']) assert.equal(isTime(time), false);
  const draft = {...draftOf(saved), hasActiveHours: true, start: '08:00', end: '18:30'};
  assert.deepEqual(settingsInput(4, undefined, draft), {accountId: 4, enabled: true, intervalMs: 1_800_000, activeHours: {start: '08:00', end: '18:30'}, channelDelivery: null});
  assert.match(whyNotValid({...draft, end: '25:00'})!, /HH:MM/);
  assert.deepEqual(settingsInput(4, 'p1', {...draft, hasActiveHours: false, channel: {enabled: true, connectionId: 'ch1', threadId: 'T1', channelId: '', platform: ''}}),
    {accountId: 4, projectId: 'p1', enabled: true, intervalMs: 1_800_000, activeHours: null, channelDelivery: {enabled: true, connectionId: 'ch1', transportThreadId: 'T1'}});
  assert.equal(isDirty(draftOf(saved), saved), false);
  assert.equal(isDirty(draft, saved), true);
});

test('the last run reads as a time, a calm status word and its summary', () => {
  assert.equal(lastRunLine(saved), 'Not run yet');
  assert.match(lastRunLine({lastRunAt: Date.UTC(2026, 11, 14, 15, 30), lastStatus: 'alert', lastSummary: ' CI is red '}), /^Dec 14, \d{1,2}:30 [AP]M · Alert · CI is red$/);
  assert.deepEqual((['ok', 'alert', 'error', 'skipped'] as const).map(statusWord), ['OK', 'Alert', 'Error', 'Skipped']);
});
