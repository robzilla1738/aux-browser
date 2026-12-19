import assert from 'node:assert/strict';
import test from 'node:test';
import {mobilePreviews, pairedPreviews, privateServeRoutes} from './namespaces/code-mobile-preview.mjs';
import {mobileServersIn} from './namespaces/code-status.mjs';

const host = 'dev-mac.tailnet.ts.net';
const status = {BackendState: 'Running', Self: {DNSName: `${host}.`}};
const webRoute = (target = 'http://127.0.0.1:3000', name = host) => ({
  TCP: {443: {HTTPS: true}},
  Web: {[`${name}:443`]: {Handlers: {'/': {Proxy: target}}}},
});
const server = {port: 3000, command: 'vite'};

test('the same private HTTPS origin follows a dev server when its loopback port changes', () => {
  const first = mobilePreviews(privateServeRoutes(status, webRoute()), [server], {at: 1001, url: 'http://127.0.0.1:3000/orders/a%2Fb?sort=old#total'});
  assert.deepEqual(first, [{
    id: 'serve:443', title: 'vite', localURL: 'http://localhost:3000/', mobileURL: `https://${host}/`,
    readyAt: 1001, readyURL: 'http://127.0.0.1:3000/orders/a%2Fb?sort=old#total',
  }]);
  const second = mobilePreviews(privateServeRoutes(status, webRoute('http://127.0.0.1:5173')), [{...server, port: 5173}],
    {at: 1001, url: 'http://127.0.0.1:3000/orders'});
  assert.deepEqual(second, [{id: 'serve:443', title: 'vite', localURL: 'http://localhost:5173/', mobileURL: `https://${host}/`}]);
  assert.deepEqual(mobilePreviews(privateServeRoutes(status, webRoute()), [{...server, port: 5173}]), []);
});

test('only a private, exact root proxy on this running Mac qualifies', () => {
  const config = webRoute(), origin = `${host}:443`;
  const multiplexed = webRoute();
  multiplexed.Web[origin].Handlers['/second-app'] = {Proxy: 'http://127.0.0.1:3001'};
  for (const serve of [multiplexed, {...config, TCP: {443: {HTTP: true}}},
    {...config, AllowFunnel: {[origin]: true}},
    {...config, Foreground: {session: {AllowFunnel: {[origin]: true}}}},
    {...config, Foreground: {session: webRoute()}},
    webRoute('http://127.0.0.1:3000/subdir'),
    webRoute('http://127.0.0.1:3000/?auth=sample'),
    webRoute('http://user:secret@127.0.0.1:3000'),
    webRoute('http://api.example.com:3000'),
    webRoute('http://127.0.0.1:3000', 'other.tailnet.ts.net')]) {
    assert.deepEqual(privateServeRoutes(status, serve), []);
  }
  assert.deepEqual(privateServeRoutes({...status, BackendState: 'Stopped'}, config), []);
  assert.equal(privateServeRoutes(status, {...config, AllowFunnel: {[origin]: false}}).length, 1);
  assert.equal(privateServeRoutes(status, {Foreground: {session: config}}).length, 1);
});

test('only a unique IPv4 loopback listener owned by this chat qualifies', () => {
  const processes = new Map([[101, {pgid: 100}], [102, {pgid: 100}], [103, {pgid: 200}], [104, {pgid: 200}]]);
  const socket = (ports, ipv4Loopback) => ({command: 'node', ports: new Set(ports), ipv4Loopback: new Set(ipv4Loopback)});
  const byPid = new Map([[101, socket([3000, 3001], [3000, 3001])], [102, socket([3002], [])],
    [103, socket([3001], [])], [104, socket([3003], [3003])]]);
  assert.deepEqual(mobileServersIn({byPid, processes}, [100]).map(x => x.port), [3000]);
  assert.deepEqual(mobileServersIn({byPid, processes}, [200]).map(x => x.port), [3003]);
  byPid.get(104).sockets = new Map([[3003, '0xabc']]);
  assert.equal(mobileServersIn({byPid, processes}, [200])[0].socket, '0xabc', 'each with its socket');
});

test('paired preview ids follow the chat-owned listener and are invalidated by a new socket', () => {
  const devServer = {...server, pid: 1, socket: '0xcf3ecda9b450bca8'};
  const ready = {url: 'http://localhost:3000/products?layout=phone#last', at: 1500};
  const [first] = pairedPreviews('session/name', [devServer], ready);
  assert.match(first.id, /^[a-f0-9]{32}$/);
  assert.equal(first.openPath, `/sessions/session%2Fname/previews/${first.id}`);
  assert.equal(first.readyURL, ready.url);
  assert.equal(first.readyAt, 1500);
  const [restarted] = pairedPreviews('session/name', [{...devServer, socket: '0x2ecf2f559de1b745', port: 3001}], ready);
  const [relistened] = pairedPreviews('session/name', [{...devServer, socket: '0x2ecf2f559de1b745'}], ready);
  assert.notEqual(relistened.id, first.id, 'the same pid and port on a new socket is a new link');
  assert.notEqual(restarted.id, first.id);
  assert.equal(restarted.readyURL, undefined);
  assert.deepEqual(pairedPreviews('session/name', [server]), []);
});
