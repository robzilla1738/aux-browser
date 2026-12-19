import assert from 'node:assert/strict';
import {test} from 'node:test';
import {describeRoutine} from './describe-routine.ts';

test("a routine row's schedule, by the describer's rules", () => {
  const now = new Date(2026, 10, 13, 8);
  assert.deepEqual(
    [
      describeRoutine({rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0'}),
      describeRoutine({rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'}),
      describeRoutine({rrule: 'FREQ=MINUTELY;INTERVAL=30'}),
      describeRoutine({rrule: 'FREQ=HOURLY'}),
      describeRoutine({rrule: 'FREQ=DAILY;BYHOUR=9,10,11,12,13,14,15,16,17;BYMINUTE=0,30'}),
      describeRoutine({rrule: 'FREQ=DAILY;INTERVAL=2;BYHOUR=9,17;BYMINUTE=30'}),
      describeRoutine({rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;BYHOUR=21;BYMINUTE=15'}),
      describeRoutine({rrule: 'FREQ=MONTHLY;BYMONTHDAY=1,15;BYHOUR=8;BYMINUTE=0'}),
      describeRoutine({rrule: 'DTSTART:20261113T140000Z\nRRULE:FREQ=DAILY;COUNT=1'}, now).replace(/ .*$/, ''),
      describeRoutine({triggerKind: 'event', eventFilter: {source: 'webhook', from: 'https://hooks.example'}}),
      describeRoutine({rrule: 'FREQ=YEARLY'}),
      describeRoutine({}),
    ],
    ['Every Monday and Friday 9AM', 'Every day 9AM', 'Every 30 minutes', 'Every hour', 'Every 30 minutes, 9AM–5:30PM', 'Every 2 days 9:30AM and 5:30PM', 'Every 2 weeks on Tuesday 9:15PM', 'Every month on day 1 and day 15 8AM', 'Today', 'When webhook from hooks.example arrives', 'Custom schedule', 'Custom schedule'],
  );
});

test('each case is one whole sentence: the event with its sender and its place, an hourly run, a week with no days, a month with no days', () => {
  assert.deepEqual(
    [
      describeRoutine({triggerKind: 'event', eventFilter: {source: 'email', from: 'sam@example.com', externalConversationId: 'Trip'}}),
      describeRoutine({triggerKind: 'event', eventFilter: {source: 'agent-to-agent', externalConversationId: 'ops'}}),
      describeRoutine({triggerKind: 'event', eventFilter: {}}),
      describeRoutine({rrule: 'FREQ=DAILY;BYHOUR=9,10,11,12;BYMINUTE=0'}),
      describeRoutine({rrule: 'FREQ=WEEKLY;BYHOUR=8;BYMINUTE=0'}),
      describeRoutine({rrule: 'FREQ=MONTHLY;INTERVAL=3'}),
    ],
    ['When email from sam@example.com in Trip arrives', 'When agent message in ops arrives', 'When event arrives', 'Every hour, 9AM–12PM', 'Every week 8AM', 'Every 3 months'],
  );
  assert.match(describeRoutine({rrule: 'DTSTART:20270105T150000Z\nRRULE:FREQ=DAILY;COUNT=1'}, new Date(2026, 11, 10, 9)), /2027/);
});
