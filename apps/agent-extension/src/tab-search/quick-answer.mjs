// Local answers for the command bar: arithmetic and unit conversions, worked out here with no eval
// and no network. Aux's own module.

const number = value => Number(value.replaceAll(',', ''));
const NUMBER = /^(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?/;

/** Tokens of an arithmetic expression, or null for anything else. */
function tokenize(text) {
  const tokens = [];
  for (let at = 0; at < text.length;) {
    const rest = text.slice(at), space = /^\s+/.exec(rest)?.[0];
    if (space) { at += space.length; continue; }
    const digits = NUMBER.exec(rest)[0];
    if (digits) { tokens.push({number: number(digits)}); at += digits.length; continue; }
    const word = /^(?:sqrt|pi|of)\b/i.exec(rest)?.[0].toLowerCase();
    if (word) { tokens.push({word}); at += word.length; continue; }
    const op = {x: '*', X: '*', '×': '*', '÷': '/', '−': '-'}[rest[0]] ?? rest[0];
    if (!'+-*/^%()'.includes(op)) return null;
    tokens.push({op});
    at++;
  }
  return tokens;
}

/** Recursive descent over the tokens: + and - (a percent on the right is a share of the left, as
 * on a calculator), then * / and "of", then powers, then unary minus, percent and parentheses. */
function evaluate(tokens) {
  let at = 0;
  const peek = op => tokens[at]?.op === op;
  const take = op => peek(op) && ++at;
  const primary = () => {
    const token = tokens[at];
    if (take('(')) { const value = sum(); if (!take(')')) throw Error('unbalanced'); return value; }
    if (token?.word === 'pi') { at++; return Math.PI; }
    if (token?.word === 'sqrt') { at++; if (!take('(')) throw Error('sqrt needs parentheses'); const value = sum(); if (!take(')')) throw Error('unbalanced'); return Math.sqrt(value); }
    if (token?.number === undefined) throw Error('expected a number');
    at++;
    return token.number;
  };
  const percent = () => {
    const value = primary();
    return take('%') ? {share: value / 100} : value;
  };
  const plain = value => typeof value === 'object' ? value.share : value;
  const unary = () => take('-') ? -plain(unary()) : take('+') ? plain(unary()) : percent();
  const power = () => {
    const base = unary();
    return take('^') ? plain(base) ** plain(power()) : base;
  };
  const product = () => {
    let value = power();
    for (;;) {
      if (take('*') || tokens[at]?.word === 'of' && ++at) value = plain(value) * plain(power());
      else if (take('/')) value = plain(value) / plain(power());
      else return value;
    }
  };
  function sum() {
    let value = plain(product());
    for (;;) {
      const sign = take('+') ? 1 : take('-') ? -1 : 0;
      if (!sign) return value;
      const right = product();
      value += sign * (typeof right === 'object' ? value * right.share : right);
    }
  }
  const value = sum();
  if (at !== tokens.length) throw Error('trailing input');
  return value;
}

/** A value for reading (grouped) and for pasting (plain): twelve significant digits. */
function format(value) {
  const rounded = Number(value.toPrecision(12));
  const text = String(rounded);
  if (rounded !== 0 && Math.abs(rounded) < 0.000001) return {text, title: text};
  return {text, title: rounded.toLocaleString('en-US', {maximumFractionDigits: 6})};
}

// Not arithmetic, whatever the digits suggest: dates, phone numbers, version-like runs.
const DASHED_DIGITS = /^\d+(?:-\d+)+$/;

function arithmetic(query) {
  const text = query.trim();
  if (DASHED_DIGITS.test(text) || /^0[xbo]/i.test(text)) return null;
  const tokens = tokenize(text);
  if (!tokens?.some(token => token.op && token.op !== '(' && token.op !== ')' || token.word)) return null;
  try {
    const value = evaluate(tokens);
    return Number.isFinite(value) ? {...format(value), subtitle: text} : null;
  } catch { return null; }
}

/** factor: how many base units one of it is. aliases: every spelling, lower case, singular. */
const unit = (label, factor, ...aliases) => ({label, factor, aliases: [label.toLowerCase(), ...aliases]});
const KINDS = [
  [unit('mm', 0.001, 'millimeter', 'millimetre'), unit('cm', 0.01, 'centimeter', 'centimetre'), unit('m', 1, 'meter', 'metre'),
    unit('km', 1000, 'kilometer', 'kilometre'), unit('in', 0.0254, 'inch', 'inches'), unit('ft', 0.3048, 'foot', 'feet'),
    unit('yd', 0.9144, 'yard'), unit('mi', 1609.344, 'mile')],
  [unit('mg', 0.001, 'milligram'), unit('g', 1, 'gram'), unit('kg', 1000, 'kilogram', 'kilo'), unit('t', 1e6, 'tonne'),
    unit('oz', 28.349523125, 'ounce'), unit('lb', 453.59237, 'pound')],
  [unit('ml', 0.001, 'milliliter', 'millilitre'), unit('l', 1, 'liter', 'litre'), unit('tsp', 0.00492892159375, 'teaspoon'),
    unit('tbsp', 0.01478676478125, 'tablespoon'), unit('fl oz', 0.0295735295625, 'floz', 'fluid ounce'),
    unit('cup', 0.2365882365), unit('pt', 0.473176473, 'pint'), unit('qt', 0.946352946, 'quart'), unit('gal', 3.785411784, 'gallon')],
  [unit('ms', 0.001, 'millisecond'), unit('s', 1, 'sec', 'second'), unit('min', 60, 'minute'), unit('h', 3600, 'hr', 'hour'),
    unit('day', 86400, 'd'), unit('week', 604800, 'wk'), unit('year', 31557600, 'yr')],
  [unit('B', 1, 'byte'), unit('KB', 1e3, 'kilobyte'), unit('MB', 1e6, 'megabyte'), unit('GB', 1e9, 'gigabyte'), unit('TB', 1e12, 'terabyte'),
    unit('KiB', 1024), unit('MiB', 1024 ** 2), unit('GiB', 1024 ** 3), unit('TiB', 1024 ** 4)],
  [unit('m/s', 1), unit('km/h', 1 / 3.6, 'kph', 'kmh'), unit('mph', 0.44704), unit('kn', 0.514444444, 'knot')],
];
const find = name => {
  const key = name.toLowerCase().replace(/\s+/g, ' ').replace(/^°/, ''), singular = key.endsWith('s') ? key.slice(0, -1) : key;
  for (const spelling of key === singular ? [key] : [key, singular]) {
    for (const kind of KINDS) for (const entry of kind) if (entry.aliases.includes(spelling)) return {kind, entry};
  }
  return null;
};
const TEMPERATURES = {c: 'celsius', f: 'fahrenheit', k: 'kelvin'};
const temperature = name => {
  const key = name.toLowerCase().replace(/^°/, '');
  return Object.keys(TEMPERATURES).find(short => key === short || key === TEMPERATURES[short]);
};
const toCelsius = {c: value => value, f: value => (value - 32) * 5 / 9, k: value => value - 273.15};
const fromCelsius = {c: value => value, f: value => value * 9 / 5 + 32, k: value => value + 273.15};
const temperatureLabel = {c: '°C', f: '°F', k: 'K'};

const CONVERSION = /^(-?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?)\s*(°?[a-z/]+(?: [a-z]+)?)\s+(?:to|in|as)\s+(°?[a-z/]+(?: [a-z]+)?)$/i;

function conversion(query) {
  const [, amount, from, to] = CONVERSION.exec(query.trim()) ?? [];
  if (!amount || !/\d/.test(amount)) return null;
  const value = number(amount), source = temperature(from), target = temperature(to);
  if (source && target) {
    const {text, title} = format(fromCelsius[target](toCelsius[source](value)));
    return {text, title: `${title} ${temperatureLabel[target]}`, subtitle: `${amount} ${temperatureLabel[source]}`};
  }
  const a = find(from), b = find(to);
  if (!a || !b || a.kind !== b.kind) return null;
  const {text, title} = format(value * a.entry.factor / b.entry.factor);
  return {text, title: `${title} ${b.entry.label}`, subtitle: `${amount} ${a.entry.label}`};
}

const FIXED_ZONES = {
  utc: 0, gmt: 0,
  est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420,
  bst: 60, cet: 60, cest: 120, ist: 330, jst: 540, kst: 540, sgt: 480, hkt: 480, aest: 600, aedt: 660,
};
const CITY_ZONES = {
  et: 'America/New_York', ct: 'America/Chicago', mt: 'America/Denver', pt: 'America/Los_Angeles',
  london: 'Europe/London', uk: 'Europe/London', paris: 'Europe/Paris', berlin: 'Europe/Berlin', tokyo: 'Asia/Tokyo',
  'new york': 'America/New_York', nyc: 'America/New_York', chicago: 'America/Chicago', denver: 'America/Denver',
  'los angeles': 'America/Los_Angeles', la: 'America/Los_Angeles', sf: 'America/Los_Angeles', 'san francisco': 'America/Los_Angeles', seattle: 'America/Los_Angeles',
  sydney: 'Australia/Sydney', singapore: 'Asia/Singapore', 'hong kong': 'Asia/Hong_Kong', seoul: 'Asia/Seoul',
  delhi: 'Asia/Kolkata', kolkata: 'Asia/Kolkata', mumbai: 'Asia/Kolkata',
};

function zoneOf(name) {
  const key = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (Object.hasOwn(FIXED_ZONES, key)) return {kind: 'fixed', offsetMinutes: FIXED_ZONES[key]};
  const timeZone = CITY_ZONES[key] ?? (/^[A-Za-z_]+\/[A-Za-z0-9_+\-/]+$/.test(name.trim()) ? name.trim() : undefined);
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', {timeZone}).format(0);
    return {kind: 'iana', timeZone};
  } catch { return undefined; }
}

const zonedParts = (timeZone, instant) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'}).formatToParts(instant).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));

function offsetAt(zone, instant) {
  if (zone.kind === 'fixed') return zone.offsetMinutes * 60_000;
  const wholeSeconds = new Date(Math.floor(instant.getTime() / 1000) * 1000);
  const parts = zonedParts(zone.timeZone, wholeSeconds);
  const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return local - wholeSeconds.getTime();
}

function zonedTimeToDate(zone, day, hour, minute) {
  const wanted = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute);
  let instant = wanted;
  for (let at = 0; at < 3; at++) {
    const next = wanted - offsetAt(zone, new Date(instant));
    if (Math.abs(next - instant) < 1000) return new Date(next);
    instant = next;
  }
  return new Date(instant);
}

const formatClock = (timeZone, instant) => new Intl.DateTimeFormat('en-US', {timeZone, hour: 'numeric', minute: '2-digit', hour12: true}).format(instant);
const clock = (zone, instant) => zone.kind === 'fixed'
  ? formatClock('UTC', new Date(instant.getTime() + zone.offsetMinutes * 60_000))
  : formatClock(zone.timeZone, instant);
const zoneName = name => name.trim().replace(/\b\w/g, letter => letter.toUpperCase());

function timezoneAnswer(query, now) {
  const text = query.trim().replace(/\s+/g, ' ');
  const current = /^(?:time|now) in ([A-Za-z0-9_+\-/ ]+)$/i.exec(text);
  if (current) {
    const zone = zoneOf(current[1]);
    if (!zone) return null;
    return {text: clock(zone, new Date(now)), title: `${clock(zone, new Date(now))} ${zoneName(current[1])}`, subtitle: `Time in ${zoneName(current[1])}`};
  }
  const conversionMatch = /^(?:(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?|(noon|midnight))\s+([A-Za-z0-9_+\-/ ]+?)\s+(?:to|in)\s+([A-Za-z0-9_+\-/ ]+)$/i.exec(text);
  if (!conversionMatch) return null;
  const [, hourText, minuteText, meridiem, named, fromName, toName] = conversionMatch;
  const from = zoneOf(fromName), to = zoneOf(toName);
  if (!from || !to) return null;
  let hour = named?.toLowerCase() === 'noon' ? 12 : named?.toLowerCase() === 'midnight' ? 0 : Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (!Number.isInteger(hour) || hour > 24 || minute > 59 || (meridiem && (hour < 1 || hour > 12)) || (!meridiem && hour > 23)) return null;
  if (meridiem?.toLowerCase() === 'pm' && hour !== 12) hour += 12;
  if (meridiem?.toLowerCase() === 'am' && hour === 12) hour = 0;
  const today = new Date(now + offsetAt(from, new Date(now)));
  const instant = zonedTimeToDate(from, today, hour, minute);
  const dayIn = zone => Math.floor((instant.getTime() + offsetAt(zone, instant)) / DAY);
  const shift = dayIn(to) - dayIn(from);
  const rollover = shift === 0 ? '' : shift === 1 ? ' · next day' : shift === -1 ? ' · previous day' : ' · ' + longDay(dayIn(to) * DAY);
  const answer = clock(to, instant);
  const source = `${named ? named.toLowerCase() : `${hourText}${minuteText ? `:${minuteText}` : ''}${meridiem ? ` ${meridiem.toLowerCase()}` : ''}`} ${zoneName(fromName)}`;
  return {text: answer, title: `${answer} ${zoneName(toName)}${rollover}`, subtitle: source};
}

function timestampAnswer(query, now) {
  const text = query.trim().replace(/\s+/g, ' ');
  if (/^(?:unix|epoch) now$/i.test(text)) {
    const seconds = Math.floor(now / 1000);
    return {text: String(seconds), title: seconds.toLocaleString('en-US'), subtitle: 'Current Unix time'};
  }
  const stamped = /^(?:(?:unix|epoch)\s+)?(\d{10}|\d{13})\s+to\s+(iso|utc|date)$/i.exec(text) ?? /^(?:unix|epoch)\s+(\d{10}|\d{13})$/i.exec(text);
  if (stamped) {
    const digits = stamped[1];
    const milliseconds = Number(digits) * (digits.length === 10 ? 1000 : 1);
    const date = new Date(milliseconds);
    if (!Number.isFinite(date.getTime())) return null;
    return {text: date.toISOString(), title: date.toISOString(), subtitle: `${digits} Unix ${digits.length === 10 ? 'seconds' : 'milliseconds'}`};
  }
  const dated = /^(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?)\s+to\s+(?:unix|epoch)$/i.exec(text);
  if (!dated) return null;
  const milliseconds = Date.parse(dated[1].length === 10 ? `${dated[1]}T00:00:00Z` : dated[1]);
  if (!Number.isFinite(milliseconds)) return null;
  const seconds = Math.floor(milliseconds / 1000);
  return {text: String(seconds), title: seconds.toLocaleString('en-US'), subtitle: new Date(milliseconds).toISOString()};
}

const BASE_NAMES = {hex: 16, hexadecimal: 16, binary: 2, octal: 8, decimal: 10, dec: 10};
const BASE_PREFIX = {16: '0x', 2: '0b', 8: '0o', 10: ''};
const parseBaseLiteral = text => {
  const match = /^0([xbo])([0-9a-f]+)$/i.exec(text);
  if (!match) return undefined;
  const base = {x: 16, b: 2, o: 8}[match[1].toLowerCase()];
  const digits = match[2].toLowerCase();
  if (!{16: /^[0-9a-f]+$/, 2: /^[01]+$/, 8: /^[0-7]+$/}[base].test(digits)) return undefined;
  return {base, digits};
};
const baseText = (value, base) => base === 10 ? value.toString(10) : `${BASE_PREFIX[base]}${value.toString(base)}`;

function baseAnswer(query) {
  const text = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const convert = /^((?:0[xbo][0-9a-f]+)|\d+)\s+(?:to|in)\s+(hex|hexadecimal|binary|octal|decimal|dec)$/i.exec(text);
  const literal = convert?.[1] ?? (/^(?:0[xbo][0-9a-f]+)$/i.test(text) ? text : undefined);
  if (!literal) return null;
  const parsed = parseBaseLiteral(literal);
  let value;
  try {
    value = parsed ? BigInt(`0${{16: 'x', 2: 'b', 8: 'o'}[parsed.base]}${parsed.digits}`) : BigInt(literal);
  } catch { return null; }
  if (value < 0n || value >= 1n << 64n) return null;
  const target = convert ? BASE_NAMES[convert[2].toLowerCase()] : 10;
  const answer = baseText(value, target);
  return {text: answer, title: target === 10 ? value.toLocaleString('en-US') : answer, subtitle: parsed ? baseText(value, parsed.base) : value.toLocaleString('en-US')};
}

function percentageDelta(query) {
  const text = query.trim().replace(/\s+/g, ' ');
  const match = /^(-?\d+(?:\.\d+)?)\s+to\s+(-?\d+(?:\.\d+)?)\s+in\s+(?:%|percent)$/i.exec(text)
    ?? /^percent change\s+(-?\d+(?:\.\d+)?)\s+to\s+(-?\d+(?:\.\d+)?)$/i.exec(text)
    ?? /^% change from\s+(-?\d+(?:\.\d+)?)\s+to\s+(-?\d+(?:\.\d+)?)$/i.exec(text);
  if (!match) return null;
  const from = Number(match[1]), to = Number(match[2]);
  if (!from) return null;
  const percent = (to - from) / Math.abs(from) * 100;
  const rounded = Number(percent.toPrecision(6));
  const answer = `${rounded >= 0 ? '+' : ''}${rounded}%`;
  return {text: answer, title: answer, subtitle: `${match[1]} to ${match[2]}`};
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DAY = 86_400_000;
/** Midnight UTC on the calendar day `now` falls on in the local zone: date math counts days, not hours. */
const localDay = now => {
  const date = new Date(now);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
};
/** A day typed as today, tomorrow, yesterday, 2027-01-15, 1/15/2027, Jan 15 or January 15, 2027 (direction selects the year when omitted). */
function dayOf(text, now, direction = 1) {
  const today = localDay(now);
  const word = {today: 0, now: 0, tomorrow: 1, yesterday: -1}[text];
  if (word !== undefined) return today + word * DAY;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (match) return valid(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (match) return valid(Number(match[3]), Number(match[1]) - 1, Number(match[2]));
  match = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(text);
  if (!match || match[1].length < 3) return undefined;
  const month = MONTHS.findIndex(name => name.startsWith(match[1]));
  if (month < 0) return undefined;
  if (match[3]) return valid(Number(match[3]), month, Number(match[2]));
  const year = new Date(today).getUTCFullYear();
  // February 29 can be eight years apart around a non-leap century.
  for (let step = 0; step <= 8; step++) {
    const day = valid(year + step * direction, month, Number(match[2]));
    if (day !== undefined && (day - today) * direction >= 0) return day;
  }
  return undefined;
}
function valid(year, month, day) {
  const time = Date.UTC(year, month, day);
  const date = new Date(time);
  return date.getUTCMonth() === month && date.getUTCDate() === day ? time : undefined;
}
const longDay = time => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'}).format(time);
const isoDay = time => new Date(time).toISOString().slice(0, 10);
const plural = (count, word) => `${count.toLocaleString('en-US')} ${word}${Math.abs(count) === 1 ? '' : 's'}`;

function dateAnswer(query, now) {
  const text = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const counting = /^(?:how many )?(days|weeks) (until|till|to|since|from) (.+?)\??$/.exec(text);
  if (counting) {
    const direction = counting[2] === 'since' || counting[2] === 'from' ? -1 : 1;
    const day = dayOf(counting[3], now, direction);
    if (day === undefined) return null;
    const days = Math.round((day - localDay(now)) / DAY) * direction;
    const amount = counting[1] === 'weeks' ? Number((days / 7).toFixed(1)) : days;
    const answer = plural(amount, counting[1] === 'weeks' ? 'week' : 'day');
    return {text: String(amount), title: answer, subtitle: longDay(day)};
  }
  const shifted = /^(.+?) ([+-]) (\d{1,5}) (day|week|month|year)s?$/.exec(text);
  if (!shifted) return null;
  const start = dayOf(shifted[1], now);
  if (start === undefined) return null;
  const sign = shifted[2] === '-' ? -1 : 1;
  const count = Number(shifted[3]) * sign;
  const date = new Date(start);
  if (shifted[4] === 'day' || shifted[4] === 'week') date.setUTCDate(date.getUTCDate() + count * (shifted[4] === 'week' ? 7 : 1));
  else {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    if (shifted[4] === 'month') date.setUTCMonth(date.getUTCMonth() + count);
    else date.setUTCFullYear(date.getUTCFullYear() + count);
    // The 31st of a shorter month is its last day, as calendars count it.
    date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
  }
  const time = date.getTime();
  return {text: isoDay(time), title: longDay(time), subtitle: `${shifted[1]} ${shifted[2]} ${plural(Number(shifted[3]), shifted[4])}`};
}

const clamp = (value, max) => Math.min(max, Math.max(0, value));
const hex2 = value => Math.round(value).toString(16).padStart(2, '0');
const hexOf = ([r, g, b]) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
const rgbText = ([r, g, b]) => `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
function hslOf([r, g, b]) {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue), min = Math.min(red, green, blue);
  const light = (max + min) / 2;
  const delta = max - min;
  if (!delta) return [0, 0, light * 100];
  const saturation = delta / (1 - Math.abs(2 * light - 1));
  const hue = max === red ? ((green - blue) / delta) % 6 : max === green ? (blue - red) / delta + 2 : (red - green) / delta + 4;
  return [(hue * 60 + 360) % 360, saturation * 100, light * 100];
}
const hslText = ([h, s, l]) => `hsl(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%)`;
function rgbFromHsl(h, s, l) {
  const sat = s / 100, light = l / 100;
  const chroma = (1 - Math.abs(2 * light - 1)) * sat;
  const x = chroma * (1 - Math.abs((h / 60) % 2 - 1));
  const m = light - chroma / 2;
  const [r, g, b] = h < 60 ? [chroma, x, 0] : h < 120 ? [x, chroma, 0] : h < 180 ? [0, chroma, x] : h < 240 ? [0, x, chroma] : h < 300 ? [x, 0, chroma] : [chroma, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
/** A colour typed as #hex, rgb() or hsl(), shown in the other two; "to rgb", "to hex" or "to hsl" picks which is copied. */
function colorAnswer(query) {
  const text = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const [, value, target] = /^(.+?)(?: (?:to|in|as) (hex|rgb|hsl))?$/.exec(text) ?? [];
  if (!value) return null;
  let rgb;
  let alpha;
  let from;
  let match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value);
  if (match) {
    const digits = match[1].length === 3 ? [...match[1]].map(digit => digit + digit).join('') : match[1];
    rgb = [0, 2, 4].map(at => parseInt(digits.slice(at, at + 2), 16));
    from = 'hex';
  } else if ((match = /^rgba?\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})(?:,\s*(0|1(?:\.0+)?|0?\.\d+))?\)$/.exec(value))) {
    rgb = [match[1], match[2], match[3]].map(Number);
    if (rgb.some(part => part > 255)) return null;
    alpha = match[4];
    from = 'rgb';
  } else if ((match = /^hsla?\((\d{1,3}(?:\.\d+)?),\s*(\d{1,3}(?:\.\d+)?)%,\s*(\d{1,3}(?:\.\d+)?)%(?:,\s*(0|1(?:\.0+)?|0?\.\d+))?\)$/.exec(value))) {
    const [h, s, l] = [match[1], match[2], match[3]].map(Number);
    if (h > 360 || s > 100 || l > 100) return null;
    rgb = rgbFromHsl(h % 360, s, l).map(part => clamp(part, 255));
    alpha = match[4];
    from = 'hsl';
  } else return null;
  const forms = {hex: hexOf(rgb), rgb: rgbText(rgb), hsl: hslText(hslOf(rgb))};
  if (alpha !== undefined) {
    forms.hex += hex2(Number(alpha) * 255);
    forms.rgb = 'rgba' + forms.rgb.slice(3, -1) + ', ' + alpha + ')';
    forms.hsl = 'hsla' + forms.hsl.slice(3, -1) + ', ' + alpha + ')';
  }
  const pick = target ?? (from === 'hex' ? 'rgb' : 'hex');
  const others = Object.entries(forms).filter(([key]) => key !== pick).map(([, form]) => form);
  return {text: forms[pick], title: forms[pick], subtitle: others.join(' · '), color: forms.hex};
}

/** {title, subtitle, text} for a local answer; null for anything else. `text` is what Copy gives. A colour also carries
 * `color`, its hex, for the row's swatch. */
export const auxQuickAnswer = (query, now = Date.now()) =>
  timezoneAnswer(query, now) ?? timestampAnswer(query, now) ?? dateAnswer(query, now) ?? colorAnswer(query) ?? baseAnswer(query) ?? percentageDelta(query) ?? conversion(query) ?? arithmetic(query);
