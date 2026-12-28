// The routine dialog's form: routine-dialog.md acceptance 4 to 7.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hasPassed, nextDay, createInput, descriptionOf, formOf, hasChanges, isEditable, isValid, newForm, whyNotValid, repeatOf, titleOf, updateInput, type Saved} from './routine-form.ts';

const MODEL = {provider: 'aux', modelId: 'm', thinkingLevel: 'medium', fastMode: false};
const defaults = {model: MODEL, permissionMode: 'guard'};
const saved = (more: Partial<Saved> = {}): Saved => ({id: 'r1', name: 'Morning brief', prompt: 'Summarize my inbox.', environment: 'device', deviceId: 'mac-1', status: 'active', revision: 3, rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', ...more});

test('a routine can be changed only on the computer it belongs to', () => {
  assert.deepEqual([isEditable('mac-1', undefined), isEditable('', undefined), isEditable(undefined, undefined), isEditable('mac-1', saved()), isEditable('mac-1', saved({deviceId: 'mac-2'})), isEditable('mac-1', saved({environment: 'cloud'}))], [true, false, false, true, false, false]);
  assert.deepEqual([titleOf(undefined, true), titleOf(saved(), false), titleOf(saved({environment: 'cloud'}), false), descriptionOf(saved({environment: 'cloud'}), false), descriptionOf(saved({deviceId: 'x'}), false)], ['Create routine', 'Edit routine', 'Cloud routine unavailable', 'Cloud routine preserved. Cloud execution and changes are unavailable.', 'This routine belongs to another device or this computer is not initialized.']);
});

test('title and prompt are required after trimming; a create sends everything with the tab’s binding', () => {
  const form = newForm(defaults);
  assert.deepEqual([isValid(form), isValid({...form, name: ' x ', prompt: '  '}), isValid({...form, name: 'x', prompt: 'y'}), isValid({...form, name: 'x', prompt: 'y', type: 'child'}), isValid({...form, name: 'x', prompt: 'y', schedule: {repeat: 'interval', minutes: 0}})], [false, false, true, false, false]);
  assert.deepEqual(createInput(4, {...form, name: ' Brief ', prompt: ' Do it. '}, null, {profileId: 'P'}), {accountId: 4, name: 'Brief', prompt: 'Do it.', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', projectId: null, type: 'standalone', environment: 'device', browserBinding: {profileId: 'P'}, sessionConfig: {model: MODEL, permissionMode: 'guard', notificationsEnabled: true}});
  assert.equal(createInput(4, {...form, type: 'child', parentSessionId: 'c1'}, 'p1', undefined).parentSessionId, 'c1');
});

test('an edit sends only what changed; the discard question needs a change', () => {
  const start = formOf(saved(), defaults);
  assert.deepEqual([hasChanges(start, start), hasChanges({...start, name: 'Other'}, start), repeatOf(start.schedule), repeatOf({repeat: 'raw', rule: 'x'})], [false, true, 'daily', 'custom']);
  assert.deepEqual(updateInput(4, saved(), {...start, name: 'Evening brief'}, start), {accountId: 4, routineId: 'r1', revision: 3, name: 'Evening brief', prompt: 'Summarize my inbox.'});
  assert.deepEqual(updateInput(4, saved(), {...start, schedule: {repeat: 'interval', minutes: 45}, notificationsEnabled: false}, start), {accountId: 4, routineId: 'r1', revision: 3, name: 'Morning brief', prompt: 'Summarize my inbox.', rrule: 'FREQ=MINUTELY;INTERVAL=45', sessionConfig: {notificationsEnabled: false}});
});


test('changing a saved time or interval retains the start time and explicit timezone', () => {
  const prefix = 'DTSTART;TZID=America/New_York:20261101T090000\nRRULE:';
  const routine = {...saved(), rrule: prefix + 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'};
  const original = formOf(routine, defaults);
  assert.equal(original.schedule.repeat, 'daily');
  const edited = {...original, schedule: {repeat: 'daily', time: {hour: 9, minute: 30}} as const};
  assert.equal(updateInput(4, routine, edited, original).rrule, prefix + 'FREQ=DAILY;BYHOUR=9;BYMINUTE=30');
  assert.equal(updateInput(4, routine, {...original, schedule: {repeat: 'interval', minutes: 15}}, original).rrule, prefix + 'FREQ=MINUTELY;INTERVAL=15');
});

test('a disabled Create says the first thing it still needs', () => {
  const form = {...newForm(defaults), name: 'Brief', prompt: 'Do it.'};
  assert.deepEqual(
    [whyNotValid({...form, name: ' '}), whyNotValid({...form, prompt: ''}), whyNotValid({...form, schedule: {repeat: 'interval', minutes: 0}}), whyNotValid({...form, schedule: {repeat: 'once', at: new Date(NaN)}}), whyNotValid({...form, model: undefined}), whyNotValid({...form, type: 'child'}), whyNotValid(form)],
    ['Add a name to continue.', 'Add a prompt to continue.', 'Finish the schedule to continue.', 'Finish the schedule to continue.', 'Choose a model to continue.', 'Choose a task to continue.', undefined],
  );
  assert.equal(repeatOf({repeat: 'once', at: new Date(Date.UTC(2026, 11, 11, 15, 0))}), 'once');
});

test('converting a one-time instant to a daily wall time preserves the date, not the UTC zone', () => {
  const at = new Date(2026, 11, 29, 9, 0, 0);
  const routine = saved({rrule: createInput(4, {...newForm(defaults), schedule: {repeat: 'once', at}}, null, undefined).rrule});
  const start = formOf(routine, defaults);
  const edited = {...start, schedule: {repeat: 'daily', time: {hour: 9, minute: 0}} as const};
  assert.equal(updateInput(4, routine, edited, start).rrule, 'DTSTART:20261229T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0');
  assert.equal(hasPassed(start.schedule, at.getTime() - 1), false);
  assert.equal(hasPassed(start.schedule, at.getTime()), true);
  assert.equal(hasPassed(start.schedule, at.getTime() + 1), true);
  assert.deepEqual(nextDay(at, new Date(2026, 11, 31, 23)), new Date(2027, 0, 1, 9));
});

test('the first repeat date follows the account across midnight', () => {
  const routine = saved({timezone: 'Asia/Tokyo', rrule: 'DTSTART:20261229T000000Z\nRRULE:FREQ=DAILY;COUNT=1'});
  const start = formOf(routine, defaults);
  const edit = (schedule: typeof start.schedule) => updateInput(4, routine, {...start, schedule}, start).rrule;
  assert.equal(edit({repeat: 'daily', time: {hour: 9, minute: 0}}), 'DTSTART:20261229T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0');
  assert.equal(edit({repeat: 'interval', minutes: 20}), 'DTSTART:20261229T090000\nRRULE:FREQ=MINUTELY;INTERVAL=20');
});
