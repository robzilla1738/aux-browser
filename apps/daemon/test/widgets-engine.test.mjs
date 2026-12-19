import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setImmediate as settled} from 'node:timers/promises';
import {parseWidgetSpec, widgetContent} from '../../shared/widgets.ts';
import {widgetTool} from '../src/tools/widget.ts';
import {createWriteBoundary, standInBroker} from '../src/boundary.ts';
import {createEventBus} from '../src/bus.ts';
import {connect} from '../src/data/sqlite.ts';
import {createStateSeal} from '../src/data/state-seal.ts';
import {create} from '../src/namespaces/widgets.ts';
import {createCore} from '../src/trpc/core.ts';
import {complete} from '../src/trpc/placeholders.ts';
import {createLibrary} from '../src/widgets/runtime.ts';
import {openWidgetStore} from '../src/widgets/store.ts';

const initial = Date.parse('2026-12-13T13:45:00Z');
const spec = {title: 'Open tasks', size: 'medium', pins: {home: true, mini: true}, intervalMinutes: 0.5, kind: 'metric',
  source: {kind: 'json', url: 'https://example.test/tasks'}};

const custom = {...spec, kind: 'custom', html: '<textarea></textarea>', source: {kind: 'manual'}, paused: true, intervalMinutes: 0};

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aux-widgets-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function setup(t, overrides = {}, file = ':memory:') {
  let now = initial;
  const timers = new Set(), notifications = [], signals = [];
  const store = openWidgetStore(file, connect);
  const services = {
    seal: createStateSeal(() => Buffer.alloc(32, 1)), now: () => now, timezone: () => 'America/Chicago',
    timer(work, ms) {
      const timer = {work, at: now + ms};
      timers.add(timer);
      return () => timers.delete(timer);
    },
    changed: () => {}, notify: widget => notifications.push(widget), failed: () => assert.fail('unexpected storage failure'),
    resolve: async secret => secret, source: async (_source, _key, signal) => { signals.push(signal); return {value: 3}; },
    summarize: async () => assert.fail('unexpected inference'), ...overrides,
  };
  const lib = createLibrary(4, store, services);
  t.after(() => lib.close());
  lib.start();
  return {lib, store, timers, services, notifications, signals, async advance(ms) {
    now += ms;
    for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.work();
    await settled();
  }};
}

test('a saved schedule recovers overdue work once after restart with no view open, then stops on pause or disable', async t => {
  const file = join(home(t), 'widgets.db'), first = setup(t, {}, file);
  const {id} = first.lib.save({spec});
  await first.lib.refresh(id);
  assert.equal(first.signals.length, 1);
  first.lib.close();
  assert.equal(first.timers.size, 0);
  const {lib, advance, timers, signals} = setup(t, {}, file);
  assert.deepEqual(lib.list().widgets[0].data, {value: 3});
  await advance(4 * 60_000);
  assert.equal(signals.length, 1);
  assert.equal(lib.list().widgets[0].nextAt, initial + 270_000);
  lib.enable(false);
  assert.equal(timers.size, 0);
  await advance(90_000);
  assert.equal(signals.length, 1);
  lib.enable(true);
  await advance(0);
  assert.equal(signals.length, 2);
  lib.save({id, spec: {...spec, paused: true}});
  assert.equal(timers.size, 0);
  await advance(90_000);
  assert.equal(signals.length, 2);
  await lib.refresh(id);
  assert.equal(signals.length, 3);
  assert.equal(timers.size, 0);
});

test('schedule uses local wall time, honors finite counts, and rejects overflow and malformed settings', async t => {
  const {lib, advance, timers} = setup(t);
  const {id} = lib.save({spec: {...spec, schedule: 'DTSTART:20261213T090000\nRRULE:FREQ=DAILY;COUNT=1'}});
  const widget = await lib.refresh(id);
  assert.equal(widget.nextAt, Date.parse('2026-12-13T15:00:00Z'));
  await advance(widget.nextAt - initial);
  assert.equal(timers.size, 0);
  assert.equal(lib.list().widgets[0].nextAt, undefined);
  for (const invalid of [{intervalMinutes: 1e308}, {intervalMinutes: -1}, {schedule: 'FREQ=HOURLY;INTERVAL=0'}]) {
    assert.throws(() => lib.save({spec: {...spec, ...invalid}}), {code: 'BAD_REQUEST'});
  }
});

test('coalesced refreshes summarize changes only, retain good data on errors, recover and notify once', async t => {
  let value = 1, requests = 0, inferences = 0;
  const {lib, notifications} = setup(t, {
    source: async () => { requests++; if (!value) throw Error('Could not fetch'); return {value}; },
    summarize: async (_account, {data}) => { inferences++; return {summary: String(data.value), tokens: 23}; },
  });
  const {id} = lib.save({spec: {...spec, instruction: 'Report the value', notify: true}});
  const [one, two] = await Promise.all([lib.refresh(id), lib.refresh(id)]);
  assert.deepEqual(one, two);
  assert.equal(one.summary, '1');
  assert.equal(one.runs[0].tokens, 23);
  assert.equal(requests, 1);
  await lib.refresh(id);
  assert.equal(requests, 2);
  assert.equal(inferences, 1);
  value = 0;
  const failed = await lib.refresh(id);
  assert.equal(failed.error, 'Could not fetch');
  assert.equal(failed.summary, '1');
  assert.deepEqual(failed.data, {value: 1});
  value = 2;
  const recovered = await lib.refresh(id);
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.summary, '2');
  assert.equal(inferences, 2);
  assert.equal(notifications.length, 1);
});

test('pause, publish and removal all invalidate late source responses even when the service ignores cancellation', async t => {
  const waiting = [];
  const {lib} = setup(t, {source: (_source, _key, signal) => new Promise(resolve => waiting.push({signal, resolve}))});
  const {id} = lib.save({spec});
  const initial = lib.refresh(id);
  lib.save({id, spec: {...spec, paused: true}});
  assert.equal(waiting[0].signal.aborted, true);
  waiting[0].resolve('late');
  await initial;
  assert.equal(lib.list().widgets[0].data, undefined);
  const stale = lib.refresh(id);
  await lib.publish(id, 'fresh');
  waiting[1].resolve('stale');
  await stale;
  assert.equal(lib.list().widgets[0].data, 'fresh');
  const last = lib.refresh(id);
  lib.remove(id);
  waiting[2].resolve('orphan');
  await last;
  assert.equal(lib.list().widgets.length, 0);
});

test('a credential is sealed for the exact destination and widget, hidden in history and never sent to the model', async t => {
  const dir = home(t), file = join(dir, 'widgets.db'), secret = 'test-credential-with-punctuation';
  const source = {...spec.source, auth: 'header', header: 'X-Key'};
  let calls = 0, summaries = 0;
  const {lib, store} = setup(t, {
    source: async (_source, key) => { calls++; assert.equal(key, secret); return {echo: key}; },
    summarize: async () => { summaries++; return {summary: 'not expected'}; },
  }, file);
  const saved = lib.save({spec: {...spec, source, instruction: 'Summarize'}, secret});
  assert.equal(saved.hasSecret, true);
  const first = await lib.refresh(saved.id);
  assert.match(first.error, /echoed/);
  assert.equal(summaries, 0);
  const renamed = lib.save({id: first.id, revision: first.revision, spec: {...first, title: 'Renamed'}});
  assert.equal(renamed.hasSecret, true);
  const wrong = lib.save({spec: {...spec, source, paused: true}});
  store.put({widget: wrong, credential: store.read(first.id).credential});
  assert.match((await lib.refresh(wrong.id)).error, /unlock/);
  assert.equal(calls, 1);
  for (const edit of [{url: 'https://other.test'}, {kind: 'feed'}, {header: 'Authorization'}, {auth: 'bearer'}]) {
    const row = lib.save({spec: {...spec, source, paused: true}, secret});
    assert.equal(lib.save({id: row.id, spec: {...row, source: {...source, ...edit}}}).hasSecret, false);
  }
  const cleared = lib.save({id: first.id, spec: renamed, secret: ''});
  assert.equal(cleared.hasSecret, false);
  const restored = lib.restore(first.id, 1);
  assert.equal(restored.title, spec.title);
  assert.equal(restored.hasSecret, false);
  assert.equal(JSON.stringify(lib.list()).includes(secret), false);
  for (const name of readdirSync(dir)) assert.equal(readFileSync(join(dir, name)).includes(secret), false);
});

test('the two surfaces keep independent order, paused manual data is immediately available, and stale edits conflict', t => {
  const {lib} = setup(t);
  const manual = {...spec, source: {kind: 'manual', data: {value: 7}}, intervalMinutes: 0, paused: true};
  const one = lib.save({spec: manual}), two = lib.save({spec: manual});
  assert.deepEqual(one.data, {value: 7});
  lib.reorder('home', [one.id, two.id]);
  const rows = lib.reorder('mini', [two.id, one.id]).widgets;
  assert.deepEqual(rows.map(row => row.order), [{home: 0, mini: 1}, {home: 1, mini: 0}]);
  assert.throws(() => lib.save({id: one.id, revision: one.revision, spec: manual}), {code: 'CONFLICT'});
});

test('the registered tRPC contract scopes published values and notifications to one account, rejects missing accounts', async t => {
  const dir = home(t), boundary = createWriteBoundary({native: standInBroker()}), stops = [], notifications = [], events = [];
  const bus = createEventBus();
  bus.on('widgets:changed', event => events.push(event.data));
  const daemon = {boundary, bus, logger: {info() {}, warn() {}, error() {}}, isRecovered: () => true, onStop: (_label, stop) => stops.push(stop),
    bridge: {runCommand: async (...args) => {notifications.push(args);}},
    data: {accounts: {getAccount: id => id < 2 ? {id} : undefined, requireAccount: id => assert.ok(id < 2),
      allAccountIds: () => [0, 1], onChange: () => () => {}}, paths: {accountRoot: id => join(dir, String(id))}}};
  t.after(async () => { await Promise.all(stops.map(stop => stop())); await boundary.beginShutdown(); });
  const core = createCore(daemon), bindings = {settings: () => ({get: () => 'UTC'})};
  const registered = complete(core, 'widgets', create(core, daemon, bindings));
  const api = core.createCallerFactory(core.router(registered))({clientKind: 'agent-manager-extension'});
  assert.deepEqual(await api.list({accountId: 0}), {enabled: true, widgets: []});
  assert.deepEqual(readdirSync(dir), []);
  await assert.rejects(api.list({accountId: 2}), {code: 'NOT_FOUND'});
  const {id} = await api.save({accountId: 0, spec: {...spec, notify: true, source: {kind: 'agent'}}});
  await assert.rejects(api.pin({accountId: 1, id, surface: 'home', pinned: false}), {code: 'NOT_FOUND'});
  assert.deepEqual((await api.pin({accountId: 0, id, surface: 'home', pinned: false})).pins, {home: false, mini: true});
  await api.publish({accountId: 0, id, data: 'status'});
  await api.publish({accountId: 0, id, data: 'updated'});
  assert.equal((await api.list({accountId: 0})).widgets[0].data, 'updated');
  assert.equal((await api.list({accountId: 1})).widgets.length, 0);
  await assert.rejects(api.publish({accountId: 1, id, data: 'wrong account'}), {code: 'NOT_FOUND'});
  const saved = await api.save({accountId: 0, spec: custom});
  const target = {id: saved.id, accountId: 0};
  assert.deepEqual(await api.state(target), {version: 0, values: {}});
  await assert.rejects(api.state({...target, accountId: 1}), {code: 'NOT_FOUND'});
  await assert.rejects(api.updateState({...target, accountId: 1, version: 0, values: {note: 'wrong account'}}), {code: 'NOT_FOUND'});
  for (const values of [{a: 42}, null, [], {note: {other: 'field'}}]) {
    await assert.rejects(api.updateState({...target, version: 0, values}), {code: 'BAD_REQUEST'});
  }
  assert.ok(events.some(({accountId}) => accountId === 0));
  assert.equal(notifications.at(-1)[0].params.clickPath, '/u/0/settings/experiments/widgets?edit=' + id);
  assert.deepEqual(notifications.at(-1)[1], {accountId: 0});
});

test('a routine push survives model downtime and reuses the input on retry, while paused pushes skip inference', async t => {
  let online = false;
  const inputs = [];
  const {lib} = setup(t, {summarize: async (_account, {data}) => {
    inputs.push(data);
    if (!online) throw Error('Model unavailable.');
    return {summary: 'Value ' + data};
  }});
  const agent = {...spec, source: {kind: 'agent'}, instruction: 'Summarize'};
  const {id} = lib.save({spec: agent});
  const failed = await lib.publish(id, 42);
  assert.equal(failed.data, 42);
  assert.equal(failed.error, 'Model unavailable.');
  online = true;
  const retry = await lib.refresh(id);
  assert.equal(retry.summary, 'Value 42');
  assert.equal(retry.error, undefined);
  await lib.refresh(id);
  lib.save({id, spec: {...agent, paused: true}});
  const count = inputs.length;
  const paused = await lib.publish(id, 99);
  assert.equal(paused.data, 99);
  assert.equal(paused.summary, undefined);
  assert.equal(inputs.length, count);
  assert.deepEqual(inputs.filter(value => value === 42), [42, 42]);
});

test('a timed model-only widget runs without a fetch and cancels its model on close', async t => {
  let calls = 0, pending;
  const {lib, signals, advance} = setup(t, {summarize: async (_account, {signal}) => {
    if (calls++ === 0) return {summary: 'First'};
    return new Promise(resolve => { pending = {signal, resolve}; });
  }});
  const {id} = lib.save({spec: {...spec, source: {kind: 'agent'}, model: 'fixture/model', instruction: 'Say hello'}});
  assert.equal((await lib.refresh(id)).summary, 'First');
  await advance(30_000);
  assert.equal(calls, 2);
  assert.equal(signals.length, 0);
  lib.close();
  assert.equal(pending.signal.aborted, true);
  pending.resolve({summary: 'Too late'});
  await settled();
});

test('an unusable connection leaves the prior widget untouched and never records secret input in a URL', async t => {
  const {lib} = setup(t, {seal: createStateSeal(() => undefined)});
  const widget = lib.save({spec: {...spec, paused: true}});
  assert.throws(() => lib.save({id: widget.id, revision: 1, spec: {...widget, source: {...widget.source, auth: 'bearer'}}, secret: 'fixture'}), {code: 'SERVICE_UNAVAILABLE'});
  assert.throws(() => lib.save({id: widget.id, revision: 1, spec: {...widget, source: {...widget.source, url: 'https://user:fixture@example.test'}}}), {code: 'BAD_REQUEST'});
  assert.deepEqual(lib.list().widgets, [widget]);
});

test('styling and restoring a widget preserve authenticated cache, summary, next run and in-flight updates', async t => {
  let summaries = 0;
  const {lib, advance, signals} = setup(t, {summarize: async () => {
    summaries++;
    return {summary: 'Three tasks', tokens: 5};
  }});
  const appearance = {preset: 'pearl', borderWidth: 0};
  const {id} = lib.save({spec: {...spec, source: {...spec.source, auth: 'bearer'}, instruction: 'Summarize', appearance}, secret: 'fixture'});
  const first = await lib.refresh(id);
  await advance(4000);
  const style = {preset: 'ink', borderWidth: 1, hideTitle: true};
  const changed = lib.save({id, revision: first.revision, spec: {...first, appearance: style}});
  assert.deepEqual(changed.appearance, style);
  const restored = lib.restore(id, first.revision);
  assert.deepEqual(restored.appearance, appearance);
  for (const saved of [changed, restored]) {
    assert.equal(saved.hasSecret, true);
    assert.equal(saved.summary, 'Three tasks');
    for (const key of ['refreshedAt', 'nextAt', 'data', 'runs']) assert.deepEqual(saved[key], first[key]);
  }
  await advance(0);
  assert.equal(signals.length, 1);
  const refreshing = lib.refresh(id);
  lib.save({id, revision: restored.revision, spec: {...restored, appearance: style}});
  assert.deepEqual((await refreshing).appearance, style);
  assert.equal(signals.length, 2);
  assert.equal(signals[1].aborted, false);
  assert.equal(summaries, 1);
});

test('widget versions restore prior authored settings, never old API results', async t => {
  const {lib} = setup(t);
  const {id} = lib.save({spec});
  const first = await lib.refresh(id);
  const manual = {...spec, title: 'Changed title', source: {kind: 'manual', data: 18}, paused: true};
  const changed = lib.save({id, revision: first.revision, spec: manual});
  assert.equal(changed.data, 18);
  const after = lib.restore(id, first.revision);
  assert.equal(after.revision, 3);
  assert.equal(after.title, first.title);
  assert.equal(after.data, undefined);
  assert.deepEqual(after.versions.map(({revision}) => revision), [2, 1]);
  assert.deepEqual((await lib.refresh(id)).data, {value: 3});
});

test('manual list previews decode complete JSON while literal text and custom inputs keep their original bytes', () => {
  const items = [{label: 'Follow up', value: 'Tomorrow', url: 'https://example.test/message'}];
  const json = JSON.stringify(items);
  const manual = {kind: 'manual', data: json};
  const list = {...spec, kind: 'list', source: manual};
  assert.deepEqual(parseWidgetSpec(list).source.data, items);
  assert.deepEqual(widgetContent(list).data, items);
  assert.deepEqual(widgetContent({...list, data: JSON.stringify({items})}).data, {items});
  for (const kind of ['text', 'custom']) {
    assert.equal(parseWidgetSpec({...list, kind}).source.data, json);
    assert.equal(widgetContent({...list, kind}).data, json);
  }
  for (const data of [json.slice(0, -1), 'See ' + json, '[] and []', '[done]', '{"name":"example"}']) {
    assert.equal(widgetContent({...list, data}).data, data);
  }
  assert.equal(manual.data, json);
});

test('structured replies never become captions or overwrite custom content, including legacy rows and long payloads', async t => {
  const data = {items: [{sender: 'Sam', subject: 'Project', snippet: 'A'.repeat(24000), time: '8 AM', unread: false}]};
  const modelData = {items: [{...data.items[0], sender: 'Reply'}]};
  const summary = '```json\n' + JSON.stringify(modelData) + '\n```';
  let calls = 0;
  const {lib, store, notifications} = setup(t, {summarize: async () => {
    calls++;
    return {summary, tokens: 30};
  }});
  const custom = {...spec, kind: 'custom', html: '<div></div>', source: {kind: 'agent'}, instruction: 'Describe', notify: true};
  const {id} = lib.save({spec: custom, initialData: data});
  const saved = await lib.refresh(id);
  assert.deepEqual(saved.modelData, modelData);
  assert.deepEqual(widgetContent(saved), {data, summary: undefined});
  assert.deepEqual(widgetContent({...custom, summary, data}), {data, summary: undefined});
  assert.deepEqual(widgetContent({...custom, summary}), {data: modelData, summary: undefined});
  assert.equal(saved.runs[0].tokens, 30);
  assert.equal(saved.summary, undefined);
  const styled = lib.save({id, revision: saved.revision, spec: {...saved, size: 'wide'}});
  assert.deepEqual(styled.modelData, modelData);
  await lib.refresh(id);
  assert.equal(calls, 1);
  const legacy = store.read(id);
  delete legacy.widget.modelData;
  legacy.widget.summary = summary;
  store.put(legacy);
  assert.deepEqual(widgetContent(lib.list().widgets[0]), {data, summary: undefined});
  assert.equal(store.read(id).widget.summary, undefined);
  assert.equal((await lib.refresh(id)).runs[0].changed, false);
  assert.equal(calls, 1);
  assert.equal(notifications.length, 0);
  assert.deepEqual(widgetContent({...custom, data, summary: 'One new message.'}), {data, summary: 'One new message.'});
});

test('model-only widgets retain structured output separately and re-run without feeding it back to the model', async t => {
  const seen = [];
  const {lib} = setup(t, {summarize: async (_account, {data}) => {
    seen.push(data);
    if (seen.length === 3) throw Error('Model offline');
    return {summary: JSON.stringify([{label: 'Items', value: seen.length}])};
  }});
  const {id} = lib.save({spec: {...spec, source: {kind: 'agent'}, kind: 'list', instruction: 'Show items'}});
  assert.deepEqual(widgetContent(await lib.refresh(id)).data, [{label: 'Items', value: 1}]);
  const second = await lib.refresh(id);
  assert.deepEqual(widgetContent(second).data, [{label: 'Items', value: 2}]);
  assert.equal(second.summary, undefined);
  const failed = await lib.refresh(id);
  assert.equal(failed.error, 'Model offline');
  assert.deepEqual(widgetContent(failed), widgetContent(second));
  assert.deepEqual(seen, [null, null, null]);
});

test('agent creation, publish, inspect and preview agree on list data and preserve pins changed during a chat edit', async t => {
  const {lib} = setup(t);
  const tool = widgetTool(4, async () => ({
    list: async () => lib.list(),
    save: async (_account, options) => lib.save(options),
    publish: async (_account, id, data) => lib.publish(id, data),
  }));
  const run = async input => JSON.parse((await tool.execute('call', input)).content[0].text);
  const initial = [{label: 'Task', value: 1}];
  const {id} = await run({action: 'create', spec: {title: 'Inbox', kind: 'list', source: {kind: 'agent'}, paused: true},
    data: JSON.stringify(initial)});
  assert.deepEqual(lib.list().widgets[0].data, initial);
  const rows = [{label: 'Follow up', value: '5 PM'}];
  await run({action: 'publish', id, data: JSON.stringify(JSON.stringify(rows))});
  const inspected = await run({action: 'inspect', id});
  assert.deepEqual(inspected.data, rows);
  assert.deepEqual(widgetContent(inspected).data, rows);
  lib.save({id, revision: inspected.revision, spec: {...inspected, pins: {home: true, mini: false}}});
  const edit = {action: 'update', id, spec: {title: 'Next', pins: {...inspected.pins, mini: true}}};
  await assert.rejects(run({...edit, revision: inspected.revision}), {code: 'CONFLICT'});
  assert.deepEqual((await run(edit)).pins, {home: true, mini: true});
  assert.deepEqual((await run({action: 'pin', id, surface: 'home', pinned: false})).pins, {home: false, mini: true});
  assert.deepEqual(lib.list().widgets[0].data, rows);
});

test('a chat pin merges with a newer edit, preserves the other surface and survives an in-flight refresh', async t => {
  const response = Promise.withResolvers();
  const {lib} = setup(t, {source: () => response.promise});
  const {id} = lib.save({spec: {...spec, pins: {home: false, mini: false}}});
  const refresh = lib.refresh(id);
  const edited = lib.save({id, spec: {...spec, title: 'Updated', pins: {mini: true, home: false}}});
  const pinned = lib.pin(id, 'home', true);
  assert.equal(pinned.revision, edited.revision + 1);
  assert.equal(lib.pin(id, 'home', true).revision, pinned.revision);
  response.resolve({value: 42});
  await refresh;
  const [current] = lib.list().widgets;
  assert.equal(current.title, 'Updated');
  assert.deepEqual(current.pins, {home: true, mini: true});
  assert.equal(current.data.value, 42);
  assert.deepEqual(lib.pin(id, 'mini', false).pins, {home: true, mini: false});
  lib.remove(id);
  assert.throws(() => lib.pin(id, 'home', true), /removed/);
});

test('custom edits survive reopening and restoring a design without entering exports, model data or history', t => {
  const file = join(home(t), 'widgets.db');
  let notifications = 0;
  const first = setup(t, {changed: () => { notifications++; }}, file);
  const {id} = first.lib.save({spec: custom});
  const values = {note: 'private 👋', ['__proto__']: 'also data', constructor: 'key', '': ''};
  const before = notifications;
  assert.deepEqual(first.lib.updateState(id, {version: 0, values}), {version: 1, values});
  assert.deepEqual(first.lib.updateState(id, {version: 0, values}), {version: 1, values}, 'retry after a lost acknowledgement');
  assert.equal(notifications, before + 1);
  assert.throws(() => first.lib.updateState(id, {version: 0, values: {note: 'stale'}}), {code: 'CONFLICT'});
  assert.equal(first.lib.list().widgets[0].stateVersion, 1);
  assert.equal(first.lib.list().widgets[0].revision, 1);
  assert.doesNotMatch(JSON.stringify(first.lib.list()), /private/);
  assert.doesNotMatch(first.store.state(id).sealed, /private/);
  first.lib.save({id, spec: {...custom, html: '<h1>New design</h1>'}});
  assert.doesNotMatch(JSON.stringify(first.store.version(id, 1)), /private/);
  first.lib.restore(id, 1);
  first.lib.close();
  assert.equal(readFileSync(file).includes('private 👋'), false);
  const {lib, store} = setup(t, {}, file);
  assert.deepEqual(lib.state(id), {version: 1, values});
  const other = lib.save({spec: custom});
  assert.deepEqual(lib.state(other.id), {version: 0, values: {}});
  store.putState(other.id, 1, store.state(id).sealed);
  assert.throws(() => lib.state(other.id), {code: 'SERVICE_UNAVAILABLE'});
  assert.throws(() => lib.updateState(other.id, {version: 1, values: {}}), {code: 'SERVICE_UNAVAILABLE'});
  assert.deepEqual(lib.updateState(id, {version: 1, values: {}}), {version: 2, values: {}});
  lib.remove(id);
  assert.equal(store.state(id), undefined);
  assert.throws(() => lib.updateState(id, {version: 2, values}), {code: 'NOT_FOUND'});
});

test('a missing device key preserves drafts off disk and a non-custom widget has no storage API', t => {
  const {lib, store} = setup(t, {seal: createStateSeal(() => undefined)});
  const {id} = lib.save({spec: custom});
  assert.throws(() => lib.updateState(id, {version: 0, values: {note: 'new text'}}), {code: 'SERVICE_UNAVAILABLE'});
  assert.equal(store.state(id), undefined);
  const metric = lib.save({spec: {...spec, paused: true}});
  assert.throws(() => lib.state(metric.id), {code: 'BAD_REQUEST'});
  assert.throws(() => lib.updateState(metric.id, {version: 0, values: {}}), {code: 'BAD_REQUEST'});
});

function tracker(lib, updaters) {
  const tool = widgetTool(4, async () => ({
    updaters, list: async () => lib.list(),
    save: async (_account, options) => lib.save(options),
    refresh: async (_account, id) => lib.refresh(id),
  }));
  return async input => JSON.parse((await tool.execute('call', input)).content[0].text);
}

test('new native trackers schedule real refreshes while snapshots, captions, explicit intervals and edits retain their intent', async t => {
  const {lib, signals, advance} = setup(t);
  const run = tracker(lib);
  const create = (patch, intent) => run({action: 'create', intent, spec: {title: 'Open issues', kind: 'metric', source: spec.source, ...patch}});
  const live = await create({});
  assert.deepEqual([live.intervalMinutes, live.scheduled], [5, true]);
  await settled();
  assert.equal(signals.length, 1);
  await advance(5 * 60_000);
  assert.equal(signals.length, 2);
  const snapshot = await create({}, 'snapshot');
  assert.equal(snapshot.scheduled, false);
  assert.equal((await run({action: 'update', id: snapshot.id, spec: {font: 'mono'}})).intervalMinutes, 0);
  assert.equal((await run({action: 'update', id: snapshot.id, intent: 'track'})).intervalMinutes, 5);
  assert.equal((await create({intervalMinutes: 0}, 'track')).intervalMinutes, 0);
  assert.equal((await create({intervalMinutes: 11}, 'track')).intervalMinutes, 11);
  assert.equal((await create({schedule: 'RRULE:FREQ=DAILY'})).intervalMinutes, 0);
  assert.equal((await create({paused: true, model: 'fixture'})).intervalMinutes, 0);
  for (const [kind, intervalMinutes] of [['weather', 30], ['feed', 15], ['github', 15]]) {
    const paused = await create({source: {kind, url: 'https://example.org', city: 'London'}, paused: true});
    assert.deepEqual([paused.intervalMinutes, paused.scheduled], [intervalMinutes, false]);
  }
});

test('a static dashboard can become a live connected tracker in place without losing the current frame or duplicating its publisher', async t => {
  const {lib} = setup(t, {source: async source => source.data});
  const publishers = [];
  const run = tracker(lib, async (account, id) => {
    assert.equal(account, 4);
    assert.equal(id, saved.id);
    return publishers;
  });
  const data = {value: 'private status'};
  const saved = await run({action: 'create', spec: {title: 'Launch', kind: 'metric', source: {kind: 'manual', data}}});
  const request = {intent: 'track', task: 'Read the launch checklist and count unfinished items.', rrule: 'FREQ=MINUTELY;INTERVAL=15'};
  const upgraded = await run({action: 'update', id: saved.id, ...request});
  assert.equal(upgraded.scheduled, false);
  assert.equal(upgraded.routine_update.mode, 'create');
  assert.match(upgraded.routine_update.prompt, new RegExp(saved.id));
  assert.doesNotMatch(upgraded.routine_update.prompt, /private status/);
  await settled();
  assert.equal(lib.list().widgets.length, 1);
  assert.equal(lib.list().widgets[0].source.kind, 'agent');
  assert.deepEqual(lib.list().widgets[0].data, data);
  publishers.push({id: 'existing', status: 'active', rrule: request.rrule});
  const inspected = await run({action: 'inspect', id: saved.id});
  assert.deepEqual(inspected.updates, {scheduled: true, publishers});
  const again = await run({action: 'prepareRoutine', id: saved.id, ...request});
  assert.deepEqual([again.routine_update.mode, again.routine_update.id], ['update', 'existing']);
  const fresh = await tracker(lib)({action: 'create', intent: 'track',
    spec: {title: 'Progress', kind: 'metric', source: {kind: 'manual', data}}});
  assert.equal(fresh.scheduled, false);
  assert.match(fresh.nextStep, /prepareRoutine/);
  assert.deepEqual(lib.list().widgets[1].data, data);
  const offline = tracker(lib, async () => { throw Error('Could not read routines'); });
  const edited = await offline({action: 'update', id: saved.id, spec: {title: 'Launch tasks'}});
  assert.equal(edited.title, 'Launch tasks');
  assert.equal(edited.routine_update, undefined);
  assert.match(edited.nextStep, /verify existing publishers/);
});
