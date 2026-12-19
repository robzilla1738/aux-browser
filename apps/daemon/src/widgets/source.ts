import {widgetField, widgetUrl, type WidgetSource} from '../../../shared/widgets.ts';
import {US_STATES} from '../us-states.ts';
import {decodeText} from '../live-folders/decode.ts';
import {discard, readBody} from '../live-folders/http.ts';

type Fetcher = typeof globalThis.fetch;
type Reader = (url: string, headers?: Record<string, string>) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') throw new Error('The service returned unexpected data.');
  return value as Record<string, unknown>;
}

function coordinates(city: string): [number, number] | undefined {
  const parts = city.split(',').map((s) => s.trim());
  if (parts.length !== 2 || parts.some((s) => !s)) return;
  const latitude = Number(parts[0]),
    longitude = Number(parts[1]);
  if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) return [latitude, longitude];
}

async function weather(source: WidgetSource, read: Reader) {
  const city = source.city?.trim();
  if (!city) throw new Error('Enter a city or coordinates.');
  let position = coordinates(city);
  let name = city;
  if (!position) {
    const [query, ...filters] = city.split(',').map((s) => s.trim().toLowerCase());
    const params = new URLSearchParams({name: query!, count: '100'});
    const places = record(await read('https://geocoding-api.open-meteo.com/v1/search?' + params)).results;
    if (!Array.isArray(places)) throw new Error('No matching location. Try latitude, longitude.');
    const place = places
      .map(record)
      .find((item) =>
        filters.every((filter) =>
          (item.country_code === 'US' && typeof item.admin1 === 'string' && item.admin1 === US_STATES[filter.toUpperCase()]) ||
          [item.admin1, item.admin2, item.country, item.country_code].some((text) => typeof text === 'string' && text.toLowerCase() === filter),
        ),
      );
    if (!place || typeof place.latitude !== 'number' || typeof place.longitude !== 'number')
      throw new Error('No matching location. Try the full state name or coordinates.');
    position = [place.latitude, place.longitude];
    name = [place.name, place.admin1 ?? place.country].filter(Boolean).join(', ');
  }
  const [lat, lon] = position;
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    timezone: 'auto',
    forecast_days: '1',
    temperature_unit: source.unit === 'f' ? 'fahrenheit' : 'celsius',
    current: 'temperature_2m,weather_code,is_day',
    daily: 'temperature_2m_max,temperature_2m_min',
  });
  const report = record(await read('https://api.open-meteo.com/v1/forecast?' + params));
  const current = record(report.current),
    daily = record(report.daily);
  const temp = (n: unknown) => {
    if (typeof n !== 'number') throw new Error('Missing temperature in weather report.');
    return Math.round(n) + '°';
  };
  return {
    label: name,
    value: temp(current.temperature_2m),
    code: current.weather_code,
    night: current.is_day === 0,
    detail: temp(widgetField(daily, 'temperature_2m_max.0')) + ' / ' + temp(widgetField(daily, 'temperature_2m_min.0')),
  };
}

/** Network, parsing and credential errors never include a body, a token, a signed URL or a private query. */
export async function readWidgetSource(
  source: WidgetSource,
  secret: string | undefined,
  signal: AbortSignal,
  fetcher: Fetcher = fetch,
): Promise<unknown> {
  signal.throwIfAborted();
  if (source.kind === 'manual') return source.data ?? null;
  if (source.kind === 'clock' || source.kind === 'agent') return null;
  async function request(address: string, headers: Record<string, string> = {}) {
    const url = widgetUrl(address);
    if (!url) throw new Error('Enter an HTTP or HTTPS address without embedded credentials.');
    let response: Response;
    try {
      response = await fetcher(url, {headers, redirect: Object.keys(headers).length ? 'error' : 'follow', signal});
    } catch {
      signal.throwIfAborted();
      throw new Error('Could not reach the widget source. Check the connection and address.');
    }
    if (!response.ok) {
      discard(response);
      throw new Error('The widget source returned HTTP ' + response.status + '.');
    }
    try {
      const contentType = response.headers.get('content-type') ?? undefined;
      const bytes = await readBody(response, {signal, fetch: fetcher}, url, 'Response too large.');
      return {text: decodeText(bytes, contentType), contentType, url: response.url || url};
    } catch {
      signal.throwIfAborted();
      throw new Error('Unable to read the response. Check its format and size.');
    }
  }
  const read: Reader = async (url, headers) => {
    const {text} = await request(url, headers);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Expected JSON from the widget source.');
    }
  };
  if (source.kind === 'weather') return weather(source, read);
  const headers: Record<string, string> = Object.create(null);
  if (source.auth && !secret) throw new Error('Connect this widget to refresh it.');
  if (secret && source.auth === 'header') {
    if (!source.header) throw new Error('Enter the API header name.');
    headers[source.header] = secret;
  } else if (secret && (source.auth === 'bearer' || source.kind === 'github')) headers.Authorization = 'Bearer ' + secret;
  const address = source.url?.trim() ?? '';
  if (source.kind === 'feed') {
    const {text, contentType, url} = await request(address, headers);
    try {
      const {parseFeed} = await import('../live-folders/feed.ts');
      const feed = parseFeed(text, contentType, url);
      if (feed) return {items: feed.items.map((item) => ({label: item.title, url: item.url}))};
    } catch {
      /* Do not surface parser excerpts from a private feed. */
    }
    throw new Error('Expected an RSS, Atom or JSON feed.');
  }
  if (source.kind === 'github') {
    if (!address) throw new Error('Enter a GitHub issue search.');
    const url = 'https://api.github.com/search/issues?' + new URLSearchParams({q: address, sort: 'updated'});
    const {items, total_count} = record(await read(url, headers));
    if (!Array.isArray(items)) throw new Error('Expected a GitHub issue list.');
    return {
      value: total_count,
      items: items.map((row) => {
        const issue = record(row);
        return {label: issue.title, value: '#' + issue.number, url: issue.html_url};
      }),
    };
  }
  const result = widgetField(await read(address, headers), source.path);
  if (result === undefined) throw new Error('The selected field was missing. Check the data path.');
  return result;
}
