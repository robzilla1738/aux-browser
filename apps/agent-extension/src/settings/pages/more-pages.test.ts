// The rules of Statistics, Notification Use, Communications and Experimental: the acceptance lists of
// settings-statistics.md, settings-inbox.md, settings-communications.md and settings-experimental.md.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DEFAULTS, instructionsToSave, needsConnecting, pressApp} from './communications.ts';
import {appTooltip, detectSummary} from './experimental.ts';
import {recentMessages, revoke, siteName, stateLabel} from './inbox.ts';
import {dayOf, statistics, strength} from './statistics.ts';

// ---- Statistics

const NOW = new Date(2026, 10, 12, 15); // Thursday 12 November 2026
const daysAgo = (days: number) => new Date(2026, 10, 12 - days, 9).toISOString();

test('the three values: no chats; one chat today; chats only before the range', () => {
  const none = statistics([], NOW);
  assert.deepEqual([none.total, none.lastActive, none.average, none.weeks.flat().every(day => day.opacity === 0.1)], [0, 'Never', '0.0', true]);
  const one = statistics([daysAgo(0)], NOW);
  assert.deepEqual([one.total, one.lastActive, one.average, one.weeks.at(-1)!.at(-1)], [1, '2026-11-12', '0.1', {date: '2026-11-12', count: 1, opacity: 1}]);
  const old = statistics([daysAgo(200), daysAgo(201)], NOW);
  assert.deepEqual([old.total, old.lastActive, old.average, old.weeks.flat().some(day => day.count > 0)], [2, dayOf(new Date(2026, 10, 12 - 200)), '0.0', false]);
});

test('the grid starts on a Sunday twelve weeks back and ends today, with no future squares', () => {
  const {weeks} = statistics([], NOW);
  assert.deepEqual([weeks.length, weeks[0]![0]!.date, new Date(2026, 7, 16).getDay(), weeks.slice(0, 12).every(week => week.length === 7), weeks[12]!.map(day => day.date)], [13, '2026-08-16', 0, true, ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']]);
});

test('a square is 0.1 with no chats and 0.3 to 1 by its share of the busiest day; a month is named once, over the week holding its 1st', () => {
  assert.deepEqual([strength(0, 4), strength(0, 0), strength(1, 4), strength(4, 4)], [0.1, 0.1, 0.475, 1]);
  const {weeks, months} = statistics([daysAgo(1), daysAgo(1), daysAgo(1), daysAgo(1), daysAgo(3)], NOW);
  const day = (date: string) => weeks.flat().find(each => each.date === date)!;
  assert.deepEqual([day('2026-11-11').opacity, day('2026-11-09').opacity, day('2026-11-10').opacity], [1, 0.475, 0.1]);
  assert.deepEqual(months, [{week: 2, label: 'Sep'}, {week: 6, label: 'Oct'}, {week: 11, label: 'Nov'}]);
});

// ---- Notification Use

test('a site is its host without www; Aux’s own notifications are never listed, and five at most, newest first', () => {
  assert.deepEqual(['https://www.shop.example', 'https://mail.example:8443', 'not a url'].map(siteName), ['shop.example', 'mail.example:8443', 'not a url']);
  const messages = [...Array.from({length: 7}, (_, at) => ({content: `m${at}`, receivedAt: at * 1_000, deliveryState: 'delivered'})), {content: 'own', from: {address: 'ext-1'}, receivedAt: 99_000, deliveryState: 'delivered'}, {content: 'own too', from: {name: 'ext-1'}, receivedAt: 98_000, deliveryState: 'delivered'}];
  assert.deepEqual([recentMessages(messages, 'ext-1').map(message => message.content), stateLabel('pending')], [['m6', 'm5', 'm4', 'm3', 'm2'], 'Pending']);
  // The daemon names the sender of Aux's own pushes by its origin; those are left out too.
  assert.deepEqual(recentMessages([{content: 'own', from: {name: 'chrome-extension://ext-1'}, receivedAt: 2, deliveryState: 'delivered'}, {content: 'site', from: {name: 'mail.example'}, receivedAt: 1, deliveryState: 'delivered'}], 'ext-1').map(message => message.content), ['site']);
});

test('Revoke does the browser’s permission first and the daemon’s grant second, and stops if the first did not happen', async () => {
  const order: string[] = [];
  await revoke('https://a.example', {native: async () => (order.push('native'), {revoked: true}), daemon: async () => void order.push('daemon')});
  assert.deepEqual(order, ['native', 'daemon']);
  await assert.rejects(revoke('https://a.example', {native: async () => ({revoked: false}), daemon: async () => void order.push('daemon again')}), /Native notification permission was not revoked\./);
  assert.deepEqual(order, ['native', 'daemon']);
});

// ---- Communications

test('custom instructions save trimmed, and not when unchanged', () => {
  assert.deepEqual([instructionsToSave('Short.', '  Short.  '), instructionsToSave('Short.', ' Longer now. '), instructionsToSave('', '   ')], [undefined, 'Longer now.', undefined]);
});

test('the iMessage tile: not a Mac; a Mac with access; without access and set-up refused; without access and set-up granted', async () => {
  const off = {...DEFAULTS, apps: {...DEFAULTS.apps, imessage: false}};
  const setUps: boolean[] = [];
  const setUp = (granted: boolean) => async () => (setUps.push(granted), granted);
  assert.deepEqual([needsConnecting('imessage', {isMac: false, hasAccess: false}), needsConnecting('imessage', {isMac: true, hasAccess: true}), needsConnecting('imessage', {isMac: true, hasAccess: false}), needsConnecting('gmail', {isMac: true, hasAccess: false}), needsConnecting('imessage', {isMac: true, hasAccess: undefined})], [false, false, true, false, false]);
  assert.equal((await pressApp('imessage', off, {isMac: false, hasAccess: false}, setUp(true)))?.apps.imessage, true);
  assert.equal((await pressApp('imessage', DEFAULTS, {isMac: true, hasAccess: true}, setUp(true)))?.apps.imessage, false);
  assert.deepEqual(setUps, [], 'no set-up where none is needed');
  assert.equal(await pressApp('imessage', off, {isMac: true, hasAccess: false}, setUp(false)), undefined);
  assert.equal((await pressApp('imessage', off, {isMac: true, hasAccess: false}, setUp(true)))?.apps.imessage, true);
  assert.equal(await pressApp('imessage', DEFAULTS, {isMac: true, hasAccess: false}, setUp(true)), undefined, 'already on: a granted set-up changes nothing more');
  assert.deepEqual([(await pressApp('slack', DEFAULTS, {isMac: true, hasAccess: false}, setUp(true)))?.apps.slack, (await pressApp('slack', DEFAULTS, {isMac: true, hasAccess: false}, setUp(true)))?.identities], [false, DEFAULTS.identities]);
});

// ---- Experimental

test('Detect tools: the tile’s tooltip and the summary’s numbers', () => {
  const found = {apps: [{host: 'github.com', score: 90, activeDays: 28}], scannedVisits: 18_422, window: {days: 30}, droppedHosts: 311};
  assert.equal(appTooltip(found.apps[0]!), 'github.com · score 90 · 28 active days');
  assert.match(detectSummary(found), /^1 services from 18,422 visits over 30 days\. 311 hosts dropped\.$/);
});
