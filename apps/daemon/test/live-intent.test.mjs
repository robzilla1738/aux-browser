import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLiveCoordinator, createLiveIntent, hasCorrectionPrefix, parseLiveIntent} from '../src/computer/live-intent.ts';

function session(overrides = {}) {
  const calls = [];
  const live = createLiveIntent({
    async perform(action) { calls.push(action); return 'done'; },
    async ask(text) { calls.push({ask: text}); },
    stop() { calls.push('stop'); },
    ...overrides,
  });
  return {calls, ...live};
}

test('Live resolves complete control names, preserves literal dictation and keeps pointing distinct from clicking', async () => {
  const live = session();
  for (const text of ['Click “Next round”.', 'Show me  Straße 4', 'Point to Continue', 'Press "Enter"', 'Type  Stop.\nKeep clicking →  ']) {
    assert.equal(await live.submit(text), 'done');
  }
  assert.deepEqual(live.calls, [
    {kind: 'click', label: 'Next round'}, {kind: 'point', label: 'Straße 4'}, {kind: 'point', label: 'Continue'},
    {kind: 'click', label: 'Enter'}, {kind: 'type', text: ' Stop.\nKeep clicking →  '},
  ]);
});

test('one command takes the first local step synchronously and preserves every repeated direction', async () => {
  const live = session();
  const result = live.submit('Press Left, Down, left up, left down. Right, up left, down, Right.');
  assert.deepEqual(live.calls, [{kind: 'key', key: 'left'}]);
  assert.equal(await result, 'done');
  assert.deepEqual(live.calls, 'left down left up left down right up left down right'.split(' ').map(key => ({kind: 'key', key})));
});

test('scrolls and named keys stay distinct from directional keys', () => {
  for (const direction of ['left', 'right', 'up', 'down', 'top', 'bottom']) {
    assert.deepEqual(parseLiveIntent('Scroll ' + direction), {kind: 'actions', actions: [{kind: 'scroll', direction}]});
  }
  for (const key of ['enter', 'tab', 'escape', 'space', 'backspace']) {
    assert.deepEqual(parseLiveIntent('Press ' + key), {kind: 'actions', actions: [{kind: 'key', key}]});
  }
  assert.deepEqual(parseLiveIntent('Scroll to the bottom.'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'bottom'}]});
});

test('partial directions, unsupported watches and unfamiliar language pass through exactly once, unchanged', async () => {
  const live = session();
  const prompts = ['Left, right, then click Continue.', 'Scroll until you see Q4.', 'Translate “Stop.”', 'Stop playing the video',
    'Keep clicking Cedar whenever it changes.', 'Click', 'Click “”', 'No, use the one above!'];
  for (const text of prompts) assert.equal(await live.submit(text), 'done');
  assert.deepEqual(live.calls, prompts.map(ask => ({ask})));
});

test('an unresolved target can ask the selected provider only before dispatch', async () => {
  const live = session({perform: async () => 'unresolved'});
  await live.submit('Click Continue');
  assert.deepEqual(live.calls, [{ask: 'Click Continue'}]);
  const sequence = session({perform: async action => action.key === 'left' ? 'done' : 'unresolved'});
  await assert.rejects(sequence.submit('left, down, right'), /target changed/);
  assert.deepEqual(sequence.calls, []);
  const uncertain = session({async perform() { throw Error('Timed out after dispatch'); }});
  await assert.rejects(uncertain.submit('Click Continue'), /after dispatch/);
  assert.deepEqual(uncertain.calls, []);
});

test('again re-resolves exactly one previous successful action and never replays a sequence or another session', async () => {
  const live = session();
  await live.submit('Next round.');
  await live.submit('Again!');
  assert.deepEqual(live.calls, Array.from({length: 2}, () => ({kind: 'click', label: 'Next round'})));
  await live.submit('Down, down');
  await live.submit('Again');
  assert.deepEqual(live.calls.at(-1), {ask: 'Again'});
  const other = session();
  await other.submit('Again');
  assert.deepEqual(other.calls, [{ask: 'Again'}]);
});

test('a correction cancels the remaining sequence and late resolution cannot trigger a provider or overwrite the new action', async () => {
  const pending = Promise.withResolvers(), signals = [];
  const live = session({async perform(action, signal) {
    signals.push(signal);
    live.calls.push(action);
    return action.kind === 'key' ? pending.promise : 'done';
  }});
  const old = live.submit('Left, left, right');
  const correction = live.submit('No, click Cedar');
  assert.equal(signals[0].aborted, true);
  assert.equal(await old, 'cancelled');
  assert.equal(await correction, 'done');
  pending.resolve('unresolved');
  await live.submit('Again');
  assert.deepEqual(live.calls, [{kind: 'key', key: 'left'}, {kind: 'click', label: 'Cedar'}, {kind: 'click', label: 'Cedar'}]);
});

test('one watch owns the button until an interrupt, never replays it and leaves Live usable', async () => {
  const watching = Promise.withResolvers(), pending = Promise.withResolvers();
  const live = session({watch(action, signal) {
    assert.deepEqual(action, {kind: 'click', label: 'Next round'});
    watching.resolve(signal);
    return pending.promise;
  }});
  const task = live.submit('Keep clicking Next round whenever it changes.');
  const signal = await watching.promise;
  assert.equal(await live.submit('Cancel'), 'cancelled');
  assert.equal(signal.aborted, true);
  assert.equal(await task, 'cancelled');
  pending.resolve('unresolved');
  assert.equal(await live.submit('Scroll up'), 'done');
  assert.deepEqual(live.calls, [{kind: 'scroll', direction: 'up'}]);
});

test('stop disarms synchronously during a hung provider call, closes only once and ignores late submissions', async () => {
  const deferred = Promise.withResolvers();
  let signal;
  const live = session({async ask(_, current) { signal = current; await deferred.promise; }});
  const pending = live.submit('Find the sunglasses.');
  const stop = live.submit('Stop Live');
  assert.equal(signal.aborted, true);
  live.stop();
  assert.equal(await stop, 'stopped');
  assert.equal(await pending, 'cancelled');
  deferred.reject(new Error('Late provider failure'));
  assert.equal(await live.submit('Next round'), 'stopped');
  assert.deepEqual(live.calls, ['stop']);
});

test('Show me and Do that require the preceding matched control and resolve it again at the time of the command', async () => {
  const live = session();
  await live.submit('Show me');
  await live.submit('Click Cedar');
  await live.submit('Show me.');
  await live.submit('Do that');
  await live.submit('Do that');
  assert.deepEqual(live.calls, [
    {ask: 'Show me'}, {kind: 'click', label: 'Cedar'}, {kind: 'point', label: 'Cedar'},
    {kind: 'click', label: 'Cedar'}, {ask: 'Do that'},
  ]);
});

test('fresh form commands, corrections, and explicit link roles keep the actual values', async () => {
  const live = session();
  for (const text of ['Please focus Destination', 'Set Destination to Austin', 'Actually, make that Dallas',
    'Choose Express from Service', 'Uncheck Fragile', 'Show me the Tracking link', 'Do that', 'Click the Review button']) {
    await live.submit(text);
  }
  assert.deepEqual(live.calls, [
    {kind: 'focus', label: 'Destination'}, {kind: 'fill', label: 'Destination', value: 'Austin'},
    {kind: 'fill', label: 'Destination', value: 'Dallas'}, {kind: 'select', label: 'Service', value: 'Express'},
    {kind: 'check', label: 'Fragile', checked: false}, {kind: 'point', label: 'Tracking', role: 'link'},
    {kind: 'click', label: 'Tracking', role: 'link'}, {kind: 'click', label: 'Review', role: 'button'},
  ]);
});

test('finish exact steps once before asking the model about the remaining goal', async () => {
  const live = session();
  const pending = live.submit('Fill Name with Mary Jane, then check Pickup and then find the earliest time');
  assert.deepEqual(live.calls, [{kind: 'fill', label: 'Name', value: 'Mary Jane'}]);
  await pending;
  assert.deepEqual(live.calls.slice(1), [{kind: 'check', label: 'Pickup', checked: true}, {ask: 'find the earliest time'}]);
  await live.submit('Type click then stop');
  assert.deepEqual(live.calls.at(-1), {kind: 'type', text: 'click then stop'});
});

test('a changed mind cancels the remainder even if the first operation arrives late', async () => {
  const first = Promise.withResolvers();
  const live = session({perform(action) {
    live.calls.push(action);
    return action.kind === 'fill' ? first.promise : 'done';
  }});
  const pending = live.submit('Set Title to Work then click Next');
  await live.submit('No, click the Back button');
  first.resolve('done');
  assert.equal(await pending, 'cancelled');
  assert.deepEqual(live.calls.map(action => action.label), ['Title', 'Back']);
});

test('spoken and written dollar limits identify the same explicit comparison', () => {
  const parse = words => parseLiveIntent('Pick the fastest trip for at most ' + words);
  assert.deepEqual(parse('40 dollars').actions[0].choice, {rank: 'duration', group: 'trip', maxCents: 4000});
  assert.deepEqual(parse('40.25 dollars').actions[0].choice, parse('$40.25').actions[0].choice);
  assert.equal(parse('40 dollars unless it is sold out').kind, 'ask');
});

test('Slipstream draws guidance without pressing and accepts its spoken name to exit', async () => {
  const live = session();
  for (const command of ['Circle the Preview button', 'Do that', 'Underline the Guide link', 'Stop Slipstream']) {
    await live.submit(command);
  }
  assert.deepEqual(live.calls, [
    {kind: 'point', mark: 'circle', label: 'Preview', role: 'button'}, {kind: 'click', label: 'Preview', role: 'button'},
    {kind: 'point', mark: 'underline', label: 'Guide', role: 'link'}, 'stop',
  ]);
});

test('spoken application commands resolve locally while compound requests stay with the agent', () => {
  for (const command of ['Open Notes', 'Open up Notes.', 'Okay, I want you to open the Notes app on my computer.', 'Open Notes app please.', 'Launch Notes!', 'Can you open the Notes app?', 'Bring Notes forward', 'Bring Notes to the front', 'Switch over to Notes', 'Could you please open Notes for me?']) {
    assert.deepEqual(parseLiveIntent(command), {kind: 'actions', actions: [{kind: 'activate', app: 'Notes'}]}, command);
  }
  // Valid bare domains (like example.com / github.com) now navigate directly via newTab;
  // invalid, credentialed, ambiguous, or compound strings still route to the model.
  for (const text of ['Open Notes if Mail is closed', 'Open Notes then add a note', 'Open Notes and add a note', 'Open a link', 'Open foo@bar.com', 'Open notes.txt', 'Open example.com and scroll', 'Open https://example.com and scroll', 'Open https://foo@bar.com']) {
    assert.deepEqual(parseLiveIntent(text), {kind: 'ask', text}, text);
  }
});

test('bare domain URLs navigate directly with strict hostname and ICANN TLD validation', () => {
  assert.deepEqual(parseLiveIntent('Open github.com'), {kind: 'actions', actions: [{kind: 'newTab', url: 'https://github.com/'}]});
  assert.deepEqual(parseLiveIntent('Go to linear.app'), {kind: 'actions', actions: [{kind: 'newTab', url: 'https://linear.app/'}]});
  assert.deepEqual(parseLiveIntent('Visit news.ycombinator.com.'), {kind: 'actions', actions: [{kind: 'newTab', url: 'https://news.ycombinator.com/'}]});
  assert.deepEqual(parseLiveIntent('Open example.com'), {kind: 'actions', actions: [{kind: 'newTab', url: 'https://example.com/'}]});
  assert.deepEqual(parseLiveIntent('Can you open github.com/owner/repo?'), {kind: 'actions', actions: [{kind: 'newTab', url: 'https://github.com/owner/repo'}]});
  assert.deepEqual(parseLiveIntent('Open Aux.app'), {kind: 'actions', actions: [{kind: 'activate', app: 'Aux.app'}]});
  for (const text of ['Open foo@bar.com', 'Open a link', 'Open bad..domain.com', 'Open foo.notarealtldxyz']) {
    assert.equal(parseLiveIntent(text).kind, 'ask', text);
  }
});

test('browser navigation, tabs, zoom, shortcuts, scroll amounts, and Mac window ops parse locally', () => {
  assert.deepEqual(parseLiveIntent('Go back'), {kind: 'actions', actions: [{kind: 'navigate', direction: 'back'}]});
  assert.deepEqual(parseLiveIntent('Go forward'), {kind: 'actions', actions: [{kind: 'navigate', direction: 'forward'}]});
  assert.deepEqual(parseLiveIntent('Reload'), {kind: 'actions', actions: [{kind: 'navigate', direction: 'reload'}]});
  assert.deepEqual(parseLiveIntent('Refresh this page'), {kind: 'actions', actions: [{kind: 'navigate', direction: 'reload'}]});
  assert.deepEqual(parseLiveIntent('Close tab'), {kind: 'actions', actions: [{kind: 'tabOp', op: 'close'}]});
  assert.deepEqual(parseLiveIntent('Close this tab'), {kind: 'actions', actions: [{kind: 'tabOp', op: 'close'}]});
  assert.deepEqual(parseLiveIntent('Next tab'), {kind: 'actions', actions: [{kind: 'tabOp', op: 'next'}]});
  assert.deepEqual(parseLiveIntent('Previous tab'), {kind: 'actions', actions: [{kind: 'tabOp', op: 'previous'}]});
  assert.deepEqual(parseLiveIntent('Reopen closed tab'), {kind: 'actions', actions: [{kind: 'tabOp', op: 'reopen'}]});
  assert.deepEqual(parseLiveIntent('Zoom in'), {kind: 'actions', actions: [{kind: 'zoom', op: 'in'}]});
  assert.deepEqual(parseLiveIntent('Zoom out'), {kind: 'actions', actions: [{kind: 'zoom', op: 'out'}]});
  assert.deepEqual(parseLiveIntent('Reset zoom'), {kind: 'actions', actions: [{kind: 'zoom', op: 'reset'}]});

  assert.deepEqual(parseLiveIntent('Copy'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+c'}]});
  assert.deepEqual(parseLiveIntent('Paste'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+v'}]});
  assert.deepEqual(parseLiveIntent('Cut'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+x'}]});
  assert.deepEqual(parseLiveIntent('Undo'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+z'}]});
  assert.deepEqual(parseLiveIntent('Redo'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+Shift+z'}]});
  assert.deepEqual(parseLiveIntent('Select all'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+a'}]});
  assert.deepEqual(parseLiveIntent('Save'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+s'}]});
  assert.deepEqual(parseLiveIntent('Hit Enter'), {kind: 'actions', actions: [{kind: 'key', key: 'enter'}]});
  assert.deepEqual(parseLiveIntent('Delete'), {kind: 'actions', actions: [{kind: 'key', key: 'delete'}]});
  assert.deepEqual(parseLiveIntent('Page up'), {kind: 'actions', actions: [{kind: 'key', key: 'pageup'}]});
  assert.deepEqual(parseLiveIntent('Page down'), {kind: 'actions', actions: [{kind: 'key', key: 'pagedown'}]});
  assert.deepEqual(parseLiveIntent('Press Command+K'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Meta+k'}]});
  assert.deepEqual(parseLiveIntent('Press Shift+Tab'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Shift+Tab'}]});
  assert.deepEqual(parseLiveIntent('Press Control+R'), {kind: 'actions', actions: [{kind: 'shortcut', keys: 'Control+r'}]});

  assert.deepEqual(parseLiveIntent('Scroll down a bit'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'down', amount: 220}]});
  assert.deepEqual(parseLiveIntent('Scroll way down'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'down', amount: 1200}]});
  assert.deepEqual(parseLiveIntent('Scroll down 400'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'down', amount: 400}]});
  assert.deepEqual(parseLiveIntent('Scroll up 300'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'up', amount: 300}]});
  assert.deepEqual(parseLiveIntent('Back to top'), {kind: 'actions', actions: [{kind: 'scroll', direction: 'top'}]});

  assert.deepEqual(parseLiveIntent('Hide Slack'), {kind: 'actions', actions: [{kind: 'appOp', app: 'Slack', op: 'hide'}]});
  assert.deepEqual(parseLiveIntent('Quit Notes'), {kind: 'actions', actions: [{kind: 'appOp', app: 'Notes', op: 'quit'}]});
  assert.deepEqual(parseLiveIntent('Minimize'), {kind: 'actions', actions: [{kind: 'windowOp', op: 'minimize'}]});
  assert.equal(parseLiveIntent('Hide the sidebar').kind, 'ask');
});

test('role-agnostic clicks leave role unset while explicit button and link roles stay strict', () => {
  assert.deepEqual(parseLiveIntent('Click Settings'), {kind: 'actions', actions: [{kind: 'click', label: 'Settings'}]});
  assert.deepEqual(parseLiveIntent('Click the Preview button'), {kind: 'actions', actions: [{kind: 'click', label: 'Preview', role: 'button'}]});
  assert.deepEqual(parseLiveIntent('Click the Guide link'), {kind: 'actions', actions: [{kind: 'click', label: 'Guide', role: 'link'}]});
});

test('correction prefixes and control interrupts set isCorrection while leaving non-correction waits alone', () => {
  for (const text of ['No, click Back', 'Actually, scroll up', 'Wait, click Cancel', 'Instead, open Safari', 'Scratch that, reload']) {
    const parsed = parseLiveIntent(text);
    assert.equal(parsed.isCorrection, true, text);
    assert.equal(hasCorrectionPrefix(text), true, text);
  }
  assert.deepEqual(parseLiveIntent('Scratch that'), {kind: 'interrupt', isCorrection: true});
  assert.deepEqual(parseLiveIntent('Cancel'), {kind: 'interrupt', isCorrection: true});
  assert.deepEqual(parseLiveIntent('Pause'), {kind: 'interrupt', isCorrection: true});
  assert.deepEqual(parseLiveIntent('Stop watching'), {kind: 'stopWatch', isCorrection: true});
  assert.deepEqual(parseLiveIntent('Make that Dallas'), {kind: 'correct', value: 'Dallas', isCorrection: true});
  assert.equal(parseLiveIntent('Wait 5 seconds').isCorrection, undefined);
  assert.equal(parseLiveIntent('Wait 5 seconds').kind, 'ask');
  assert.equal(parseLiveIntent('Instead of Safari, open Chrome').isCorrection, undefined);
  assert.equal(parseLiveIntent('Instead of Safari, open Chrome').kind, 'ask');
});

test('compound sequences split safe clauses while protecting quotes, Type literals, and conditionals', () => {
  assert.deepEqual(
    parseLiveIntent('Set Destination to Boston, choose Express from Service, and click Preview'),
    {
      kind: 'actions',
      actions: [
        {kind: 'fill', label: 'Destination', value: 'Boston'},
        {kind: 'select', label: 'Service', value: 'Express'},
        {kind: 'click', label: 'Preview'},
      ],
    },
  );
  assert.deepEqual(
    parseLiveIntent('Fill Name with "Rock and Roll" and click Save'),
    {kind: 'actions', actions: [{kind: 'fill', label: 'Name', value: 'Rock and Roll'}, {kind: 'click', label: 'Save'}]},
  );
  assert.deepEqual(
    parseLiveIntent('Fill Name with Jack and Jill, and click Save'),
    {kind: 'actions', actions: [{kind: 'fill', label: 'Name', value: 'Jack and Jill'}, {kind: 'click', label: 'Save'}]},
  );
  assert.deepEqual(
    parseLiveIntent('Focus Search and type hello and goodbye'),
    {kind: 'actions', actions: [{kind: 'focus', label: 'Search'}, {kind: 'type', text: 'hello and goodbye'}]},
  );
  for (const text of ['Click Save if valid', 'Set Name to Bob unless empty', 'Check Terms before clicking Save', 'Scroll down or click Next']) {
    assert.deepEqual(parseLiveIntent(text), {kind: 'ask', text}, text);
  }
});

test('concurrent coordinator runs fast local actions without killing or waiting behind a running model ask', async () => {
  const askDeferred = Promise.withResolvers();
  const events = [];
  let askSignal;
  const coordinator = createLiveCoordinator({
    async perform(action) { events.push(['perform', action.kind]); return 'done'; },
    async ask(text, _target, signal) {
      askSignal = signal;
      events.push(['ask:start', text]);
      await askDeferred.promise;
      events.push(['ask:done', text]);
      return 'Summary ready';
    },
    stop() { events.push(['stop']); },
  });

  const browser = {bundleId: 'dev.aux.browser', pid: 1};
  const askPromise = coordinator.submit('Summarize this article', browser);
  const scrollOutcome = await coordinator.submit('Scroll down', browser);
  const openOutcome = await coordinator.submit('Open Calendar', browser);
  assert.equal(scrollOutcome, 'done');
  assert.equal(openOutcome, 'done');
  assert.equal(askSignal.aborted, false, 'fast actions must not abort running model ask');
  assert.deepEqual(events, [['ask:start', 'Summarize this article'], ['perform', 'scroll'], ['perform', 'activate']]);

  askDeferred.resolve();
  assert.equal(await askPromise, 'done');
});

test('concurrent coordinator runs two independent model asks in parallel and supports cancelTask on just one', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const signals = new Map();
  const taskSnapshots = [];
  const coordinator = createLiveCoordinator({
    async perform() { return 'done'; },
    async ask(text, _target, signal) {
      signals.set(text, signal);
      await (text.includes('first') ? first.promise : second.promise);
      return 'Done: ' + text;
    },
    stop() {},
    onTasksChange(list) { taskSnapshots.push(list.map(t => ({id: t.id, state: t.state, label: t.label}))); },
    recentTaskTtlMs: 0,
  });

  const browser = {bundleId: 'dev.aux.browser', pid: 1};
  const p1 = coordinator.submit('Research first topic', browser);
  const p2 = coordinator.submit('Research second topic', browser);
  assert.equal(signals.size, 2, 'both asks must start immediately in parallel');
  assert.equal(signals.get('Research first topic').aborted, false);
  assert.equal(signals.get('Research second topic').aborted, false);

  const active = coordinator.tasks();
  assert.equal(active.length, 2);
  assert.equal(coordinator.cancelTask(active[0].id), true);
  assert.equal(signals.get('Research first topic').aborted, true);
  assert.equal(signals.get('Research second topic').aborted, false);
  assert.equal(await p1, 'cancelled');

  second.resolve();
  assert.equal(await p2, 'done');
  assert.equal(coordinator.tasks().length, 0);
  assert.ok(taskSnapshots.some(snap => snap.length === 2));
});

test('concurrent coordinator serializes same-surface fast actions FIFO while explicit corrections abort immediately without stalling', async () => {
  const firstAction = Promise.withResolvers();
  const secondAction = Promise.withResolvers();
  const order = [];
  const signals = [];
  const coordinator = createLiveCoordinator({
    async perform(action, _target, signal) {
      signals.push(signal);
      order.push('start:' + action.label);
      if (action.label === 'One') await firstAction.promise;
      if (action.label === 'Two') await secondAction.promise;
      order.push('end:' + action.label);
      return 'done';
    },
    async ask() { return 'ok'; },
    stop() {},
  });

  const browser = {bundleId: 'dev.aux.browser', pid: 1};
  const p1 = coordinator.submit('Click One', browser);
  const p2 = coordinator.submit('Click Two', browser);
  assert.deepEqual(order, ['start:One'], 'second same-surface action waits in FIFO queue behind first');

  // Explicit correction aborts queued & active same-surface actions and runs immediately without waiting for firstAction!
  const correction = await coordinator.submit('No, click Back', browser);
  assert.equal(correction, 'done');
  assert.equal(signals[0].aborted, true);
  assert.equal(await p1, 'cancelled');
  assert.equal(await p2, 'cancelled');
  assert.deepEqual(order, ['start:One', 'start:Back', 'end:Back']);

  // Late resolution of dead first action does not cause extra work.
  firstAction.resolve();
  secondAction.resolve();
});

test('cancelling a queued app request preserves order and never blocks later commands', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const coordinator = createLiveCoordinator({
    async perform(action) {
      calls.push(action.app);
      if (action.app === 'Slack') await gate.promise;
      return 'done';
    },
    async ask() { assert.fail('App names should resolve locally'); },
    stop() {},
    recentTaskTtlMs: 0,
  });

  const first = coordinator.submit('Please open the Slack app.');
  const cancelled = coordinator.submit('Open Music');
  const tail = coordinator.submit('Can you open the Plexamp app please?');
  assert.equal(coordinator.cancelTask(coordinator.tasks()[1].id), true);
  assert.equal(await cancelled, 'cancelled');
  assert.deepEqual(calls, ['Slack']);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, tail]), ['done', 'done']);
  assert.deepEqual(calls, ['Slack', 'Plexamp']);
});

test('completed playback requests distinguish the system player from a named player', () => {
  assert.deepEqual(parseLiveIntent('Play the next song please.'), {kind: 'actions', actions: [{kind: 'track', direction: 'next'}]});
  assert.deepEqual(parseLiveIntent('Play the next song in Plexamp.'), {kind: 'actions', actions: [{kind: 'track', direction: 'next', app: 'Plexamp'}]});
  assert.deepEqual(parseLiveIntent('Can you play the previous track on Music?'), {kind: 'actions', actions: [{kind: 'track', direction: 'previous', app: 'Music'}]});
  assert.equal(parseLiveIntent('What is the next song in Plexamp?').kind, 'ask');
});

test('watch lane survives unrelated fast actions and model asks, stopping only on Stop watching or cancelTask', async () => {
  const watchPending = Promise.withResolvers();
  let watchSignal;
  const actions = [];
  const coordinator = createLiveCoordinator({
    async perform(action) { actions.push(action.kind); return 'done'; },
    async watch(action, _target, signal) {
      watchSignal = signal;
      actions.push('watch:' + action.label);
      await watchPending.promise;
      return 'done';
    },
    async ask(text) { actions.push('ask:' + text); return 'Answer'; },
    stop() {},
  });

  const browser = {bundleId: 'dev.aux.browser', pid: 1};
  const watchTask = coordinator.submit('Keep clicking Next round whenever it changes', browser);
  assert.equal(watchSignal.aborted, false);
  assert.equal(await coordinator.submit('Scroll down', browser), 'done');
  assert.equal(await coordinator.submit('What is the weather?', browser), 'done');
  assert.equal(await coordinator.submit('No, click Refresh', browser), 'done');
  assert.equal(watchSignal.aborted, false, 'watch must survive unrelated commands and non-watch corrections');

  assert.equal(await coordinator.submit('Stop watching', browser), 'done');
  assert.equal(watchSignal.aborted, true);
  assert.equal(await watchTask, 'cancelled');
  assert.deepEqual(actions, ['watch:Next round', 'scroll', 'ask:What is the weather?', 'click']);
});

test('multi-task HUD retains completed tasks briefly when multiple tasks were active and collapses cleanly after TTL', async () => {
  const askGate = Promise.withResolvers();
  const coordinator = createLiveCoordinator({
    async perform() { return 'done'; },
    async ask() { await askGate.promise; return 'Finished'; },
    stop() {},
    recentTaskTtlMs: 25,
  });
  const browser = {bundleId: 'dev.aux.browser', pid: 1};
  const askTask = coordinator.submit('Long question', browser);
  assert.equal(await coordinator.submit('Scroll down', browser), 'done');
  // Completed fast task remains visible alongside the active ask until TTL expires.
  assert.equal(coordinator.tasks().length, 2);
  assert.equal(coordinator.tasks().find(t => t.label === 'Scroll down')?.state, 'done');
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(coordinator.tasks().length, 1);
  assert.equal(coordinator.tasks()[0].label, 'Long question');
  askGate.resolve();
  assert.equal(await askTask, 'done');
  assert.equal(coordinator.tasks().length, 0);
});

test('cancelling or correcting an active async ask that rejects post-abort triggers zero unhandledRejection events', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const askGate = Promise.withResolvers();
    const coordinator = createLiveCoordinator({
      async perform() { return 'done'; },
      async ask(_text, _target, signal) {
        await askGate.promise;
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return 'ok';
      },
      stop() {},
    });
    const browser = {bundleId: 'dev.aux.browser', pid: 1};
    const pending = coordinator.submit('Long question', browser);
    assert.equal(await coordinator.submit('No, scroll down', browser), 'done');
    assert.equal(await pending, 'cancelled');
    // Reject the aborted ask after Promise.race has already returned 'cancelled'.
    askGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('direct navigation preserves the exact HTTP address and never binds the next step to the previous tab', () => {
  for (const command of ['New tab', 'Open a new tab.', 'Could you open a new tab?']) {
    assert.deepEqual(parseLiveIntent(command), {kind: 'actions', actions: [{kind: 'newTab'}]});
  }
  const url = 'https://example.com/docs?q=abc&ok=1#section!';
  assert.deepEqual(parseLiveIntent('Open ' + url), {kind: 'actions', actions: [{kind: 'newTab', url}]});
  for (const text of ['Open a new tab then click Save', 'Open a new tab and find my ticket', 'Open file:///tmp/test']) {
    assert.deepEqual(parseLiveIntent(text), {kind: 'ask', text});
  }
});

test('a correction replaces only its own watch and a finished gesture yields the HUD to the watch', async () => {
  const watched = new Map(), states = [];
  const live = createLiveCoordinator({
    async perform() { return 'done'; },
    async watch(action, _, signal) {
      watched.set(action.label, signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
    },
    async ask() { assert.fail(); },
    onStatus(state, text) { states.push([state, text]); },
    stop() {},
  });
  const first = {bundleId: 'dev.aux.browser', browserTab: {id: 1, windowId: 11}};
  const second = {bundleId: 'dev.aux.browser', browserTab: {id: 2, windowId: 11}};
  const alpha = live.submit('Keep clicking Alpha whenever it changes', first);
  const other = live.submit('Keep clicking Other whenever it changes', second);
  const beta = live.submit('Actually, keep clicking Beta whenever it changes', first);
  assert.ok(watched.get('Alpha').aborted);
  assert.ok(!watched.get('Other').aborted && !watched.get('Beta').aborted);
  assert.equal(await alpha, 'cancelled');
  await live.submit('Scroll down', first);
  assert.deepEqual(states.at(-1), ['working', 'Watching button']);
  live.cancelTask(live.tasks().find(task => task.label.includes('Beta')).id);
  assert.equal(await beta, 'cancelled');
  assert.ok(!watched.get('Other').aborted);
  await live.submit('Stop watching');
  assert.equal(await other, 'cancelled');
  await live.submit('Scroll down', first);
  assert.deepEqual(states.at(-1), ['done', '']);
});

test('Do that binds to the immediately preceding finished action and its same window and tab', async () => {
  const calls = [], late = Promise.withResolvers();
  const live = createLiveCoordinator({
    async perform(action) {
      if (action.label === 'Late') await late.promise;
      calls.push(action);
      return 'done';
    },
    async ask(text) { calls.push(text); return 'Answer'; },
    stop() {},
  });
  const a = {bundleId: 'dev.aux.browser', pid: 7, browserTab: {windowId: 5, id: 1}};
  for (const b of [{...a, browserTab: {windowId: 5, id: 2}}, {...a, browserTab: {windowId: 6, id: 1}}, {pid: 8, windowId: 2}]) {
    await live.submit('Show me Alpha', a);
    await live.submit('Do that', b);
    assert.equal(calls.at(-1), 'Do that');
  }
  await live.submit('Show me Alpha', a);
  await live.submit('Do that', a);
  assert.deepEqual(calls.at(-1), {kind: 'click', label: 'Alpha'});
  await live.submit('Show me Alpha', a);
  await live.submit('What is 2+2?', a);
  await live.submit('Do that', a);
  assert.equal(calls.at(-1), 'Do that');
  const pending = live.submit('Show me Late', a);
  await live.submit('What is 5+5?', a);
  late.resolve();
  await pending;
  await live.submit('Do that', a);
  assert.equal(calls.at(-1), 'Do that');
});

test('check separates observation from a checkbox request', () => {
  for (const text of ['Check the total on the screen', 'Check whether it shipped']) assert.equal(parseLiveIntent(text).kind, 'ask');
  for (const text of ['Check Subscribe', 'Check "Total on the screen"', 'Check the checkbox on this page']) assert.equal(parseLiveIntent(text).actions[0].kind, 'check');
});
