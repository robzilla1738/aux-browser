import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {fetchCoordinator} from '../src/agent/ask-first/machines.ts';
import {createSiteLimits, isPrivateAddress, normaliseSites, NO_COORDINATOR, refusal} from '../src/browse/sites.ts';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const resolve = async host => ({'shop.test': ['93.184.216.34'], 'intranet.shop.test': ['10.0.0.5'], 'mapped.test': ['::ffff:192.168.1.4']})[host] ?? ['203.0.113.9'];

test('sites: host names as a URL reads them, lowercased, without scheme or path, once each', () => {
  assert.deepEqual(normaliseSites(['https://Shop.Test/cart?x=1', 'shop.test', 'bücher.test', 'localhost:3000', '[::1]']), ['shop.test', 'xn--bcher-kva.test', 'localhost', '::1']);
  assert.throws(() => normaliseSites(['']), /allowSites takes a list of sites/);
});

test('private addresses: IPv4 ranges, IPv6 loopback, unspecified, unique local, link-local and mapped IPv4', () => {
  for (const address of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1'])
    assert.equal(isPrivateAddress(address), true, address);
  for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(address), false, address);
});

test('a document is refused: a file, another site, a private address behind a public name; named local addresses and other schemes pass', async () => {
  const sites = ['shop.test', 'localhost', '192.168.1.20'];
  assert.equal(await refusal('https://shop.test/cart', sites, resolve), undefined);
  assert.equal(await refusal('https://www.shop.test/', sites, resolve), undefined, 'a subdomain');
  assert.equal(await refusal('https://evilshop.test/', sites, resolve), 'evilshop.test isn\'t one of this task\'s sites (shop.test, localhost, 192.168.1.20)');
  assert.equal(await refusal('file:///Users/me/notes.txt', sites, resolve), 'files on this Mac aren\'t one of this task\'s sites (shop.test, localhost, 192.168.1.20)');
  assert.equal(await refusal('https://intranet.shop.test/', sites, resolve), 'intranet.shop.test resolves to a private address');
  assert.equal(await refusal('http://localhost:3000/', sites, resolve), undefined);
  assert.equal(await refusal('http://192.168.1.20/', sites, resolve), undefined);
  assert.equal(await refusal('data:text/html,hi', sites, resolve), undefined);
  assert.equal(await refusal('https://mapped.test/', ['mapped.test'], resolve), 'mapped.test resolves to a private address');
});

/** A coordinator over a recording client, and pages it can hold. */
function setup({asksFirst = false, confirm = async () => true} = {}) {
  const sent = [], coordinator = fetchCoordinator(async (sessionId, method, params) => void sent.push([sessionId, method, params]));
  const page = (targetId, url) => ({targetId, sessionId: `S-${targetId}`, address: url, url() { return this.address; }, async goto(next) { this.address = next; }});
  const tabs = [page('T1', 'https://shop.test/'), page('T2', 'https://news.test/')], asked = [];
  const limits = createSiteLimits({tabs: () => tabs, coordinator: () => coordinator, resolve, asksFirst: () => asksFirst, confirm: async request => (asked.push(request), confirm(request))});
  return {sent, coordinator, tabs, limits, asked};
}

test('limits hold each tab\'s documents through the shared coordinator, sites judged before Ask first, and let go when lifted', async () => {
  const {sent, coordinator, tabs, limits} = setup();
  assert.deepEqual(await limits.allowSites(['shop.test']), {sites: ['shop.test']});
  assert.deepEqual(sent.filter(([, method]) => method === 'Fetch.enable').map(([session]) => session), ['S-T1', 'S-T2']);
  assert.equal(tabs[1].address, 'about:blank', 'a tab already on another site is sent to about:blank');
  // Ask first holds the same session too: one Fetch owner, sites first.
  const judged = [];
  await coordinator.hold('S-T1', {name: 'ask', types: new Set(['Document', 'XHR']), judge: () => (judged.push('ask'), 'continue')});
  await coordinator.paused({sessionId: 'S-T1', requestId: 'r1', resourceType: 'Document', request: {url: 'https://elsewhere.test/', method: 'GET'}});
  assert.deepEqual([judged, sent.at(-1)[1]], [[], 'Fetch.failRequest'], 'refused by the sites before Ask first is asked');
  await coordinator.paused({sessionId: 'S-T1', requestId: 'r2', resourceType: 'Document', request: {url: 'https://shop.test/pay', method: 'GET'}});
  assert.deepEqual([judged, sent.at(-1)[1]], [['ask'], 'Fetch.continueRequest']);
  assert.deepEqual(await limits.allowSites(null), {sites: null});
  assert.equal(sent.filter(([session, method]) => session === 'S-T2' && method === 'Fetch.disable').length, 1, 'lifting lets go');
  await assert.rejects(createSiteLimits({tabs: () => [], coordinator: () => undefined}).allowSites(['shop.test']), {message: NO_COORDINATOR});
});

test('under Ask first, widening or lifting asks; narrowing and first limits don\'t; a refused change keeps the limits', async () => {
  const {limits, asked} = setup({asksFirst: true});
  await limits.allowSites(['shop.test', 'news.test']);
  await limits.allowSites(['shop.test']);
  assert.deepEqual(asked, [], 'first limits and narrowing');
  await limits.allowSites(['shop.test', 'maps.test']);
  await limits.allowSites(null);
  assert.deepEqual(asked.map(request => request.reason), ['This lets this task reach maps.test.', 'This lifts the sites this task is limited to.']);
  const refused = setup({asksFirst: true, confirm: async () => false});
  await refused.limits.allowSites(['shop.test']);
  await assert.rejects(refused.limits.allowSites(null), /not allowed/);
  assert.deepEqual(refused.limits.sites, ['shop.test']);
});

const browser = standInBrowser();
let server, repl;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-sites', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000});
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server?.close();
});

test('the REPL\'s openTab is refused outside the limits, and opens inside them', async () => {
  const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
  assert.equal((await repl.run('console.log(JSON.stringify(await allowSites(["fixtures.test"])))')).content[0].text, '{"sites":["fixtures.test"]}');
  const refused = await repl.run('await openTab("https://example.test/")');
  assert.equal(refused.isError, true);
  assert.match(text(refused), /Not opened: example\.test isn't one of this task's sites \(fixtures\.test\)\. allowSites\(\) sets this task's sites\./);
  const commandStart = browser.commands.length;
  const opened = await repl.run('page = await openTab("https://fixtures.test/article.html")\nconsole.log(page.url())');
  assert.equal(opened.isError, undefined, text(opened));
  const openedCommands = browser.commands.slice(commandStart);
  const fence = openedCommands.indexOf('Fetch.enable');
  assert.ok(fence > openedCommands.indexOf('Aux.createAgentTab') && openedCommands.indexOf('Page.navigate') > fence, openedCommands);
  assert.deepEqual(browser.history.slice(-2).map(visit => visit.url), ['about:blank', 'https://fixtures.test/article.html']);
});
