import assert from 'node:assert/strict';
import {test} from 'node:test';
import {calendarAddress, macCalendars, previewCalendars} from './appearance.ts';

test('a calendar address is https, or webcal read over https', () => {
  assert.equal(calendarAddress('  https://calendar.google.com/calendar/ical/a/private-b/basic.ics '), 'https://calendar.google.com/calendar/ical/a/private-b/basic.ics');
  assert.equal(calendarAddress('webcal://p01-caldav.icloud.com/published/2/abc'), 'https://p01-caldav.icloud.com/published/2/abc');
  assert.equal(calendarAddress('WEBCALS://outlook.office365.com/owa/calendar/x/reachcalendar.ics'), 'https://outlook.office365.com/owa/calendar/x/reachcalendar.ics');
  assert.equal(calendarAddress('http://example.com/cal.ics'), undefined);
  assert.equal(calendarAddress('file:///Users/me/cal.ics'), undefined);
  assert.equal(calendarAddress('not an address'), undefined);
});

test('calendars keep only well-formed entries, never an address', () => {
  assert.deepEqual(previewCalendars([{id: 'a', host: 'calendar.google.com', name: 'Work'}, {id: 'b', host: 'x'}, null, 'c']), [{id: 'a', host: 'calendar.google.com', name: 'Work'}]);
  assert.deepEqual(previewCalendars(undefined), []);
});

test('macOS Calendar keeps its calendars only once Aux may read them, each well formed', () => {
  const calendars = [{id: 'm1', title: 'Work', account: 'Exchange', color: '#1D7AFC', on: true}, {id: 'm2', title: 'Family', account: 'iCloud', color: 'blue', on: false}, {id: 'm3', title: 'No choice', account: ''}, null];
  assert.deepEqual(macCalendars({access: 'granted', calendars}), {access: 'granted', calendars: [{id: 'm1', title: 'Work', account: 'Exchange', color: '#1D7AFC', on: true}, {id: 'm2', title: 'Family', account: 'iCloud', color: '', on: false}]});
  assert.deepEqual(macCalendars({access: 'denied', calendars}), {access: 'denied', calendars: []});
  assert.deepEqual(macCalendars({access: 'writeOnly'}), {access: 'notDetermined', calendars: []});
  assert.deepEqual(macCalendars(undefined), {access: 'notDetermined', calendars: []});
});
