import assert from 'node:assert/strict';
import {test} from 'node:test';
import {allowed, canSave, DEFAULT_SHORTCUTS, hotkeyDescription, hotkeyOptions, moved, offered, ordered, removed, saved, shown, textError, toSave, whyNotSaved, type Draft} from './lasso.ts';
import {activity, description, disabled, otherDescription, runTime, split, type Routine} from './routines.ts';
import {daysInWords, ruleOf, scheduleInWords, scheduleOf, typedTime, type Schedule} from './schedule.ts';

// ---- The schedule

const nine = {hour: 9, minute: 0};

test('from the fields to the rule, and back to the same fields', () => {
  const cases: [Schedule, string][] = [
    [{repeat: 'interval', minutes: 30}, 'FREQ=MINUTELY;INTERVAL=30'],
    [{repeat: 'daily', time: nine}, 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'],
    [{repeat: 'weekdays', time: {hour: 17, minute: 45}}, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=17;BYMINUTE=45'],
    [{repeat: 'weekly', days: ['MO', 'FR'], time: nine}, 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0'],
    [{repeat: 'custom', every: 'day', interval: 3, time: nine}, 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0;INTERVAL=3'],
    [{repeat: 'custom', every: 'week', interval: 2, days: ['TU'], time: nine}, 'FREQ=WEEKLY;BYDAY=TU;BYHOUR=9;BYMINUTE=0;INTERVAL=2'],
    [{repeat: 'once', at: new Date(Date.UTC(2026, 10, 20, 14, 30))}, 'DTSTART:20261120T143000Z\nRRULE:FREQ=DAILY;COUNT=1'],
  ];
  for (const [schedule, rule] of cases) assert.deepEqual([ruleOf(schedule), scheduleOf(rule)], [rule, schedule]);
  assert.equal(ruleOf({repeat: 'weekly', days: ['FR', 'MO'], time: nine}), 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0', 'days are written in week order');
});

test('an hourly rule is an interval in minutes; a rule the fields cannot express stays as typed', () => {
  assert.deepEqual(scheduleOf('FREQ=HOURLY;INTERVAL=2'), {repeat: 'interval', minutes: 120});
  assert.deepEqual(scheduleOf('FREQ=MINUTELY'), {repeat: 'interval', minutes: 1});
  for (const rule of ['FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=30', 'FREQ=DAILY;BYHOUR=9', 'FREQ=WEEKLY;BYDAY=XX;BYHOUR=9;BYMINUTE=0', 'FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0', 'nonsense']) assert.deepEqual([scheduleOf(rule), ruleOf(scheduleOf(rule))], [{repeat: 'raw', rule}, rule]);
  assert.deepEqual(scheduleOf('DTSTART:20261101T090000Z\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;INTERVAL=2'), {repeat: 'custom', every: 'day', interval: 2, time: nine});
});

test('the daemon’s normalized interval, daily and weekly rules use the same controls as fresh rules', () => {
  for (const rule of ['FREQ=MINUTELY;INTERVAL=30', 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0']) {
    assert.deepEqual(scheduleOf(`DTSTART:20261121T220000\nRRULE:${rule}`), scheduleOf(rule));
  }
  const oneTime = 'DTSTART;TZID=America/New_York:20261121T220000\nRRULE:FREQ=DAILY;COUNT=1';
  assert.deepEqual(scheduleOf(oneTime), {repeat: 'raw', rule: oneTime});
});

test('days in words: Weekdays, Every day, else the names as a list', () => {
  assert.deepEqual([daysInWords(['MO', 'TU', 'WE', 'TH', 'FR']), daysInWords(['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']), daysInWords(['FR', 'MO', 'WE']), daysInWords(['SA', 'SU']), daysInWords(['TU'])], ['Weekdays', 'Every day', 'Monday, Wednesday, and Friday', 'Saturday and Sunday', 'Tuesday']);
  assert.deepEqual([scheduleInWords(scheduleOf('FREQ=DAILY;BYHOUR=9;BYMINUTE=0')), scheduleInWords(scheduleOf('FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=21;BYMINUTE=5')), scheduleInWords({repeat: 'interval', minutes: 30})], ['Daily at 9:00 AM', 'Monday and Friday at 9:05 PM', 'Every 30 minutes']);
});

test('a typed time is read in each of its forms, and a bare hour means the next such time', () => {
  const read = (typed: string, showing = nine) => typedTime(typed, showing);
  assert.deepEqual(['930', '9:30', '9pm', '9:30 p.m.', '21:30', '12am', '12 PM', '0930', '2130'].map(typed => read(typed)), [{hour: 9, minute: 30}, {hour: 9, minute: 30}, {hour: 21, minute: 0}, {hour: 21, minute: 30}, {hour: 21, minute: 30}, {hour: 0, minute: 0}, {hour: 12, minute: 0}, {hour: 9, minute: 30}, {hour: 21, minute: 30}]);
  assert.deepEqual([read('10'), read('8'), read('9'), read('12'), read('8', {hour: 22, minute: 0})], [{hour: 10, minute: 0}, {hour: 20, minute: 0}, {hour: 21, minute: 0}, {hour: 12, minute: 0}, {hour: 8, minute: 0}]);
  assert.deepEqual(['9:75', '25', '13pm', 'nine', '', '9:3', '0pm', '12345'].map(typed => read(typed)), Array(8).fill(undefined));
});

// ---- Routines

const routine = (more: Partial<Routine>): Routine => ({id: 'r1', name: 'Morning brief', environment: 'device', status: 'active', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', ...more});

test('internal routines never show; read-only ones only under On other Macs', () => {
  const {mine, others} = split([routine({id: 'a'}), routine({id: 'b', type: 'internal'}), routine({id: 'c', readOnly: true}), routine({id: 'd', type: 'internal', readOnly: true})]);
  assert.deepEqual([mine.map(each => each.id), others.map(each => each.id)], [['a'], ['c']]);
});

test('a row’s description for a device routine, a cloud routine and a pending sync; and for one on another Mac', () => {
  assert.deepEqual([description(routine({})), description(routine({environment: 'cloud'})), description(routine({revision: 3})), description(routine({revision: 3, appliedRevision: 2})), description(routine({revision: 3, appliedRevision: 3})), description(routine({environment: 'cloud', revision: 3}))], [['Every day 9AM'], ['Cloud routine unavailable · Preserved'], ['Every day 9AM', 'Pending sync'], ['Every day 9AM', 'Pending sync'], ['Every day 9AM'], ['Cloud routine unavailable · Preserved']]);
  assert.deepEqual([otherDescription(routine({readOnly: true, runsOn: {deviceName: 'Studio'}, status: 'paused'})), otherDescription(routine({readOnly: true, status: 'completed'}))], ['Every day 9AM · Runs on Studio · Paused', 'Every day 9AM · Runs on another Mac · Completed']);
});

test('the switch and each menu item follow their disabling rules', () => {
  const off = (more: Partial<Routine>, isBusy = false) => Object.entries(disabled(routine(more), {isBusy})).filter(([, isOff]) => isOff).map(([name]) => name);
  assert.deepEqual([off({}), off({status: 'paused'}), off({status: 'completed'}), off({environment: 'cloud'}), off({}, true)], [[], ['runNow'], ['toggle'], ['toggle', 'runNow', 'history', 'edit', 'remove'], ['toggle', 'runNow', 'remove']]);
});

// ---- Lasso

test('an old setting with enabled: false shows both switches off; a list never saved is the defaults; what is written drops the old field', () => {
  assert.deepEqual([shown({enabled: false, textSelectionEnabled: true}).textSelectionEnabled, shown({enabled: false}).lassoSelectionEnabled, shown(undefined).shortcuts, shown({}).hotkey], [false, false, DEFAULT_SHORTCUTS, 'Alt']);
  assert.deepEqual(Object.keys(toSave({enabled: false}, shown({enabled: false}), {hotkey: 'Shift'})).sort(), ['hotkey', 'lassoSelectionEnabled', 'shortcuts', 'textSelectionEnabled']);
});

test('the list is written text selection first; reordering one kind never changes the other; add goes last in its kind and an edit replaces', () => {
  const mixed = [DEFAULT_SHORTCUTS[2]!, DEFAULT_SHORTCUTS[0]!, DEFAULT_SHORTCUTS[3]!, DEFAULT_SHORTCUTS[1]!];
  const ids = (list: {id: string}[]) => list.map(each => each.id);
  assert.deepEqual(ids(ordered(mixed)), ['summarize', 'translate', 'copy-code', 'search-image']);
  assert.deepEqual(ids(moved(DEFAULT_SHORTCUTS, 'lasso', 'search-image', -1)), ['summarize', 'translate', 'search-image', 'copy-code']);
  assert.deepEqual(ids(moved(DEFAULT_SHORTCUTS, 'text-selection', 'translate', 1)), ids(DEFAULT_SHORTCUTS));
  // A second press before the first reply moves on from where the first put it, never back (SET-403).
  assert.deepEqual(ids(moved(moved(DEFAULT_SHORTCUTS, 'text-selection', 'summarize', 1), 'text-selection', 'summarize', 1)), ['translate', 'summarize', 'copy-code', 'search-image']);
  const added = saved(DEFAULT_SHORTCUTS, {id: 'new', icon: 'sparkles', color: 'mono', type: 'text-selection', name: 'Explain', action: {type: 'prompt', prompt: 'Explain {text}'}});
  assert.deepEqual(ids(added), ['summarize', 'translate', 'new', 'copy-code', 'search-image']);
  assert.deepEqual([saved(added, {...added[2]!, name: 'Explain it'})[2]!.name, ids(removed(added, 'translate'))], ['Explain it', ['summarize', 'new', 'copy-code', 'search-image']]);
});

test('each validation rule and its message; the save button is off while any holds or the name is empty', () => {
  const draft = (more: Partial<Draft>): Draft => ({name: 'Explain', kind: 'text-selection', action: 'prompt', text: 'Explain {text}', ...more});
  assert.deepEqual(
    [textError(draft({})), textError(draft({text: '  '})), textError(draft({text: 'Explain this'})), textError(draft({action: 'open-url', text: 'https://x.y?q={query}'})), textError(draft({action: 'open-url', kind: 'lasso', text: 'https://x.y?q={image}'})), textError(draft({text: 'Read {code}'})), textError(draft({text: 'See {image} and {text}'})), textError(draft({action: 'open-url', text: 'https://x.y?q={code}'})), textError(draft({kind: 'lasso', text: 'Read {code} {image}'})), textError(draft({action: 'copy', text: ''}))],
    [undefined, 'Prompt is required.', 'Prompt must include at least one token. e.g. {text}.', 'Only {code}, {image}, {text} placeholders are supported.', '{image} is only available for prompt shortcuts.', '{code} is only available for lasso shortcuts.', '{image} is only available for lasso shortcuts.', '{code} is only available for lasso shortcuts.', undefined, undefined],
  );
  assert.deepEqual([canSave(draft({})), canSave(draft({name: '   '})), canSave(draft({text: ''})), canSave(draft({action: 'copy', text: ''})), canSave(draft({action: 'open-url', text: ''}))], [true, false, false, true, false]);
});

test('the placeholder list offers only what the table allows; the hotkey’s options and description name the key', () => {
  assert.deepEqual([allowed('text-selection', 'prompt'), allowed('text-selection', 'open-url'), allowed('lasso', 'prompt'), allowed('lasso', 'open-url'), allowed('lasso', 'copy')], [['{text}'], ['{text}'], ['{text}', '{code}', '{image}'], ['{text}', '{code}'], []]);
  assert.deepEqual([offered('lasso', 'prompt', '').map(each => each.label), offered('lasso', 'prompt', 'IM').map(each => each.token), offered('text-selection', 'prompt', 'code')], [['Selected text', 'Selected code', 'Selected image'], ['{image}'], []]);
  assert.deepEqual([hotkeyOptions(true, 'Alt').map(option => option.label), hotkeyOptions(false, 'Alt').map(option => option.value), hotkeyOptions(false, 'Meta').at(-1)?.label, hotkeyDescription('Meta', true)], [['⌥ + ⌥', '⇧ + ⇧', '⌃ + ⌃', '⌘ + ⌘'], ['Alt', 'Shift', 'Control'], 'Super + Super', 'Press ⌘ twice and draw a circle.']);
});

test('Lasso writes back the fields it does not know, and drops only the old enabled switch', () => {
  const saved = {enabled: false, hotkey: 'Alt' as const, futureOption: {x: 1}};
  const written = toSave(saved as never, shown(saved as never), {hotkey: 'Shift'}) as Record<string, unknown>;
  assert.deepEqual([written.futureOption, 'enabled' in written, written.hotkey], [{x: 1}, false, 'Shift']);
});

test('a lasso shortcut’s disabled Save says what the text’s own message does not', () => {
  const draft = (more: Partial<Draft>): Draft => ({name: 'Explain', kind: 'text-selection', action: 'prompt', text: 'Explain {text}', ...more});
  assert.deepEqual([whyNotSaved(draft({name: ' '})), whyNotSaved(draft({action: 'open-url', text: ''})), whyNotSaved(draft({text: ''})), whyNotSaved(draft({}))], ['Add a name to continue.', 'Add a URL to continue.', undefined, undefined]);
});

test('a missed occurrence never reads like a successful run, and a later run replaces the skip', () => {
  const routine: Routine = {id: 'r', name: 'Daily', status: 'active', environment: 'device', timezone: 'America/Chicago',
    nextRunAt: '2026-12-30T15:00:00Z', metadata: {lastSkip: {reason: 'archived', at: '2026-12-29T15:00:00Z'}}};
  assert.match(activity(routine)[0]!, /this Mac/);
  assert.deepEqual(activity({...routine, environment: 'cloud'}), []);
  assert.ok(otherDescription({...routine, timezone: 'Asia/Tokyo'}).endsWith(runTime(routine.nextRunAt!, 'Asia/Tokyo')));
  assert.match(activity(routine)[1]!, /Parent task archived/);
  assert.match(activity({...routine, lastRun: {status: 'errored', at: '2026-12-29T16:00:00Z'}})[1]!, /Failed/);
  assert.deepEqual(activity({...routine, status: 'completed', metadata: {}, lastRun: null}), ['Schedule ended without a run']);
});
