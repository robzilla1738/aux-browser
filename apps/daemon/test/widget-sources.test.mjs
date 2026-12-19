import assert from 'node:assert/strict';
import test from 'node:test';
import {readWidgetSource} from '../src/widgets/source.ts';

const signal = new AbortController().signal;
const url = 'https://example.org/api';
test('authenticated JSON requests fail closed on redirects and preserve falsy data', async () => {
  let request;
  const data = await readWidgetSource(
    {kind: 'json', url, auth: 'header', header: 'X-Key', path: 'results.0.count'},
    'sample',
    signal,
    async (_, init) => {
      request = init;
      return Response.json({results: [{count: 0}]});
    },
  );
  assert.equal(request.headers['X-Key'], 'sample');
  assert.equal(request.redirect, 'error');
  assert.equal(data, 0);
});
test('private service errors omit URLs, response data and auth details', async () => {
  const spec = {kind: 'json', url: url + '?s=private', auth: 'bearer'};
  for (const fetcher of [
    async () => {
      throw Error('private');
    },
    async () => new Response('private', {status: 401}),
    async () => new Response('private'),
  ]) {
    await assert.rejects(readWidgetSource(spec, 'private', signal, fetcher), (e) => !e.message.includes('private'));
  }
  await assert.rejects(readWidgetSource(spec, undefined, signal), /Connect/);
  await assert.rejects(readWidgetSource(spec, 'private', AbortSignal.abort()), {name: 'AbortError'});
});
test('RSS and GitHub responses map to list items and actionable links', async () => {
  const rss =
    '<rss version="2.0"><channel><title>Updates</title><item><title>One</title><link>https://example.org/item</link></item></channel></rss>';
  const feed = await readWidgetSource(
    {kind: 'feed', url},
    undefined,
    signal,
    async () => new Response(rss, {headers: {'Content-Type': 'application/rss+xml'}}),
  );
  assert.deepEqual(feed.items, [{label: 'One', url: 'https://example.org/item'}]);
  const list = await readWidgetSource({kind: 'github', url: 'is:open'}, undefined, signal, async () =>
    Response.json({total_count: 1, items: [{title: 'Example', number: 13, html_url: url}]}),
  );
  assert.deepEqual(list, {value: 1, items: [{label: 'Example', value: '#13', url}]});
});
test('resolves ambiguous cities by region and requests the selected temperature unit', async () => {
  const calls = [];
  const forecast = await readWidgetSource({kind: 'weather', city: 'Portland, OR', unit: 'f'}, undefined, signal, async (address) => {
    calls.push(new URL(address));
    return Response.json(
      calls.length === 1
        ? {
            results: [
              {name: 'Portland', admin1: 'Maine'},
              {name: 'Portland', admin1: 'Oregon', country_code: 'US', latitude: 45, longitude: -122},
            ],
          }
        : {current: {temperature_2m: 51.8, weather_code: 1, is_day: 0}, daily: {temperature_2m_max: [56], temperature_2m_min: [43]}},
    );
  });
  assert.equal(calls[1].searchParams.get('temperature_unit'), 'fahrenheit');
  assert.equal(calls[1].searchParams.get('longitude'), '-122');
  assert.deepEqual(forecast, {label: 'Portland, Oregon', value: '52°', code: 1, night: true, detail: '56° / 43°'});
});
