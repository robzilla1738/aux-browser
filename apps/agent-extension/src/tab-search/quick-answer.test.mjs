// Hermetic: the command bar's local math and unit answers.
import assert from 'node:assert/strict';
import test from 'node:test';
import {auxQuickAnswer} from './quick-answer.mjs';

const value = query => auxQuickAnswer(query)?.text;

test('arithmetic follows precedence, parentheses, powers and percents', () => {
  for (const [query, answer] of [['2+2', '4'], ['2 + 3 * 4', '14'], ['(2+3)*4', '20'], ['2^10', '1024'], ['2^3^2', '512'], ['10/4', '2.5'], ['-5 + 3', '-2'], ['1,000 * 3', '3000'],
    ['20% of 150', '30'], ['100 + 10%', '110'], ['200 - 25%', '150'], ['50%*10', '5'], ['6 × 7', '42'], ['24 x 3', '72'], ['24x3', '72'], ['24 X 3', '72'], ['9 ÷ 3', '3'], ['sqrt(16)', '4'], ['.5 * 2', '1'], ['0.1 + 0.2', '0.3']])
    assert.equal(value(query), answer, query);
});

test('anything that isn’t a sum gets no answer', () => {
  for (const query of ['', 'hello', '42', '1.5', '2026-10-30', '555-1234', '1.2.3', 'google.com', 'a/b', '1/0', '(1+2', 'what is 2+2', '2 +', '24 x', 'x.com', 'process.exit()', 'sqrt 4'])
    assert.equal(auxQuickAnswer(query), null, query);
});

test('units convert within a kind, and read with their units', () => {
  for (const [query, title] of [['5 km to mi', '3.106856 mi'], ['3 feet in inches', '36 in'], ['2 lb to kg', '0.907185 kg'], ['1 cup to ml', '236.588237 ml'], ['90 min to h', '1.5 h'],
    ['1.5 GB to MB', '1,500 MB'], ['1 GiB to MiB', '1,024 MiB'], ['30 mph to km/h', '48.28032 km/h'], ['100 c in f', '212 °F'], ['32 °f to c', '0 °C'], ['0 c to k', '273.15 K'], ['10 fl oz to ml', '295.735296 ml']])
    assert.equal(auxQuickAnswer(query).title, title, query);
  for (const query of ['5 km to kg', '5 apples to pears', 'km to mi', '5 km'])
    assert.equal(auxQuickAnswer(query), null, query);
});


test('time zones convert named times and answer current time without matching prose', () => {
  const now = Date.UTC(2026, 11, 1, 20, 0, 0);
  assert.equal(auxQuickAnswer('3pm EST to PST', now).text, '12:00 PM');
  assert.equal(auxQuickAnswer('14:30 UTC in CST', now).text, '8:30 AM');
  assert.equal(auxQuickAnswer('9:15 am Tokyo to New York', now).text, '7:15 PM');
  assert.equal(auxQuickAnswer('time in Tokyo', now).text, '5:00 AM');
  assert.equal(auxQuickAnswer('now in UTC', now).text, '8:00 PM');
  assert.equal(auxQuickAnswer('noon GMT to London', now).text, '12:00 PM');
  for (const query of ['time in a bottle', '3pm maybe to sometime', 'now in the kitchen']) assert.equal(auxQuickAnswer(query, now), null, query);
});

test('unix timestamps convert in both directions while bare numbers and dates stay plain', () => {
  const now = Date.UTC(2026, 11, 1, 20, 0, 0);
  for (const query of ['epoch 1700000000', 'unix 1700000000', '1700000000 to iso', '1700000000 to utc', '1700000000 to date'])
    assert.equal(auxQuickAnswer(query, now).text, '2023-11-14T22:13:20.000Z', query);
  assert.equal(auxQuickAnswer('1700000000000 to date', now).text, '2023-11-14T22:13:20.000Z');
  assert.equal(auxQuickAnswer('unix now', now).text, String(Math.floor(now / 1000)));
  assert.equal(auxQuickAnswer('epoch now', now).text, String(Math.floor(now / 1000)));
  assert.equal(auxQuickAnswer('2026-12-01T00:00:00Z to unix', now).text, String(Date.UTC(2026, 11, 1) / 1000));
  assert.equal(auxQuickAnswer('2026-12-01 to epoch', now).text, String(Date.UTC(2026, 11, 1) / 1000));
  for (const query of ['42', '2026-10-30', '1700000000']) assert.equal(auxQuickAnswer(query, now), null, query);
});

test('base conversions use exact 64-bit integers', () => {
  assert.equal(auxQuickAnswer('0xff').text, '255');
  assert.equal(auxQuickAnswer('0b101010').text, '42');
  assert.equal(auxQuickAnswer('0o755').text, '493');
  assert.equal(auxQuickAnswer('255 to hex').text, '0xff');
  assert.equal(auxQuickAnswer('255 in binary').text, '0b11111111');
  assert.equal(auxQuickAnswer('255 to octal').text, '0o377');
  assert.equal(auxQuickAnswer('0xff to dec').text, '255');
  assert.equal(auxQuickAnswer('0b1111 in hex').text, '0xf');
  assert.equal(auxQuickAnswer('0xff to binary').text, '0b11111111');
  assert.equal(auxQuickAnswer('0xffffffffffffffff').text, '18446744073709551615');
  assert.equal(auxQuickAnswer('0x10000000000000000'), null);
});

test('percentage delta answers signed change and refuses a zero base', () => {
  assert.equal(auxQuickAnswer('120 to 150 in %').text, '+25%');
  assert.equal(auxQuickAnswer('120 to 150 in percent').text, '+25%');
  assert.equal(auxQuickAnswer('150 to 120 in %').text, '-20%');
  assert.equal(auxQuickAnswer('percent change 120 to 150').text, '+25%');
  assert.equal(auxQuickAnswer('% change from 80 to 60').text, '-25%');
  assert.equal(auxQuickAnswer('0 to 1 in %'), null);
});

test('fixed abbreviations never season-shift while city zones follow DST', () => {
  const summer = Date.UTC(2026, 6, 15, 12, 0, 0);
  const winter = Date.UTC(2026, 0, 15, 12, 0, 0);
  assert.equal(auxQuickAnswer('noon GMT to UTC', summer).text, '12:00 PM');
  assert.equal(auxQuickAnswer('noon GMT to UTC', winter).text, '12:00 PM');
  assert.equal(auxQuickAnswer('noon London to UTC', summer).text, '11:00 AM');
  assert.equal(auxQuickAnswer('noon London to UTC', winter).text, '12:00 PM');
  assert.equal(auxQuickAnswer('3pm EST to EDT', summer).text, '4:00 PM');
});

test('days count to and from a date, and a date moves by days, weeks, months and years', () => {
  const now = new Date(2026, 11, 16, 15, 30).getTime();
  assert.equal(auxQuickAnswer('days until 2027-01-01', now).title, '16 days');
  assert.equal(auxQuickAnswer('days until Jan 1', now).subtitle, 'Friday, January 1, 2027');
  assert.equal(auxQuickAnswer('days since 2026-12-01', now).text, '15');
  assert.equal(auxQuickAnswer('how many days until christmas?', now), null);
  assert.equal(auxQuickAnswer('days until december 25', now).text, '9');
  assert.equal(auxQuickAnswer('weeks until 2027-01-13', now).title, '4 weeks');
  assert.equal(auxQuickAnswer('today + 30 days', now).text, '2027-01-15');
  assert.equal(auxQuickAnswer('tomorrow - 1 week', now).text, '2026-12-10');
  assert.equal(auxQuickAnswer('2027-01-31 + 1 month', now).text, '2027-02-28');
  assert.equal(auxQuickAnswer('2024-02-29 + 1 year', now).text, '2025-02-28');
  for (const query of ['days until', 'days until 2027-02-30', 'today + days', 'banana + 3 days', 'days until mayhem'])
    assert.equal(auxQuickAnswer(query, now), null, query);
});

test('colours read across hex, rgb and hsl', () => {
  assert.deepEqual(auxQuickAnswer('#ff8800'), {text: 'rgb(255, 136, 0)', title: 'rgb(255, 136, 0)', subtitle: '#ff8800 · hsl(32, 100%, 50%)', color: '#ff8800'});
  assert.equal(auxQuickAnswer('#f80').color, '#ff8800');
  assert.equal(auxQuickAnswer('rgb(0, 128, 255)').text, '#0080ff');
  assert.equal(auxQuickAnswer('hsl(120, 100%, 25%)').text, '#008000');
  assert.equal(auxQuickAnswer('#0080ff to hsl').text, 'hsl(210, 100%, 50%)');
  for (const query of ['#ff88', 'rgb(300, 0, 0)', 'hsl(400, 10%, 10%)', '#zzzzzz'])
    assert.equal(auxQuickAnswer(query), null, query);
});

test('exact units win over plurals and tiny results stay visible', () => {
  assert.equal(auxQuickAnswer('500 ms to s').title, '0.5 s');
  assert.equal(auxQuickAnswer('1 s to ms').title, '1,000 ms');
  assert.equal(auxQuickAnswer('1000 ms to ft'), null);
  assert.equal(value('500 milliseconds to s'), '0.5');
  assert.equal(auxQuickAnswer('1/10000000').title, '1e-7');
  assert.equal(auxQuickAnswer('1 B to GB').title, '1e-9 GB');
});

test('yearless dates follow the requested direction, including leap days', () => {
  const now = new Date(2026, 11, 28, 12).getTime();
  assert.equal(auxQuickAnswer('days since Dec 25', now).text, '3');
  assert.equal(auxQuickAnswer('days until Dec 25', now).text, '362');
  assert.equal(auxQuickAnswer('days since Dec 25 2027', now).text, '-362');
  assert.match(auxQuickAnswer('days since Feb 29', now).subtitle, /2024$/);
  assert.match(auxQuickAnswer('days until Feb 29', now).subtitle, /2028$/);
  assert.equal(auxQuickAnswer('days since Feb 30', now), null);
});

test('conversions label midnight crossings and keep the copied time simple', () => {
  const now = Date.UTC(2026, 11, 28, 18);
  const earlier = auxQuickAnswer('9am Tokyo to Chicago', now);
  assert.equal(earlier.title, '6:00 PM Chicago · previous day');
  assert.equal(earlier.text, '6:00 PM');
  assert.equal(auxQuickAnswer('6pm Chicago to Tokyo', now).title, '9:00 AM Tokyo · next day');
  assert.equal(auxQuickAnswer('10am EST to CST', now).title, '9:00 AM CST');
});

test('transparent colors retain alpha in the answer, swatch and other forms', () => {
  const red = auxQuickAnswer('rgba(255,0,0,0) to hex');
  assert.equal(red.text, '#ff000000');
  assert.equal(red.color, red.text);
  assert.match(red.subtitle, /hsla\(0, 100%, 50%, 0\)/);
  assert.equal(value('hsla(0,100%,50%,0.5) to hex'), '#ff000080');
  assert.equal(value('hsla(0,100%,50%,0.5) to rgb'), 'rgba(255, 0, 0, 0.5)');
});
