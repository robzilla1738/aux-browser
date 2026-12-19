import assert from 'node:assert/strict';
import {test} from 'node:test';
import {needsDevices, runsOn, shownSummary, when, type RoutineSummary} from './routine-details.ts';

const routine = (more: Partial<RoutineSummary> = {}): RoutineSummary => ({id: 'r1', name: 'Brief', status: 'active', environment: 'device', deviceId: 'D2', ...more});

test('a missing or deleted routine shows no card', () => {
  assert.equal(shownSummary(null), undefined);
  assert.equal(shownSummary({...routine(), status: 'deleted'}), undefined);
  assert.equal(shownSummary(routine())?.id, 'r1');
});

test('runs on: cloud, this computer, the other device by name, or a stand-in', () => {
  const devices = [{id: 'D2', deviceName: 'Studio', platform: 'macos', isCurrent: false}];
  assert.equal(runsOn(routine({environment: 'cloud'}), undefined), 'Cloud');
  assert.equal(runsOn(routine({isCurrentDevice: true}), devices), 'This computer');
  assert.equal(runsOn(routine(), devices), 'Studio');
  assert.equal(runsOn(routine(), undefined), 'Another computer');
  assert.equal(needsDevices(routine({isCurrentDevice: true})), false);
  assert.equal(needsDevices(routine()), true);
});

test('a run time reads relatively, with the full date for its tooltip', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  assert.equal(when(new Date(now + 9 * 3_600_000).toISOString(), now).words, 'in 9 hours');
  assert.equal(when(new Date(now - 2 * 3_600_000).toISOString(), now).words, '2 hours ago');
  assert.match(when('2026-11-14T12:00:00Z', now).full, /^Nov 14, 2026, \d{1,2}:00:00 [AP]M$/);
});
