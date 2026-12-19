// lasso.transform: extension pages only; the account's `fast` model; the reply streamed as
// plain text; a failure before any text as one `__AUX_LASSO_ERROR__:` chunk; and the http(s) preview fetched under D20's
// rules (the account's network permission, no local or private address, 5 MB), quietly dropped when refused.
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const {fetchPreview, isPrivateAddress, overlayAnswer} = await import(new URL('../src/lasso.ts', import.meta.url).href);
const conformance = await import('./sample-model.mjs');
const ORIGIN = 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const server = await startTestDaemon(), realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; return server.close(); });
const control = path.join(server.home, 'control/u/0');
mkdirSync(control, {recursive: true});
// The fixture provider, and a second one whose service fails.
writeFileSync(path.join(control, 'models.json'), JSON.stringify({providers: {...conformance.SESSION_MODELS_JSON.providers,
  broken: {baseUrl: 'http://broken.invalid/v1', api: 'openai-completions', apiKey: 'k', models: [{id: 'b-1', input: ['text'], contextWindow: 100000, maxTokens: 4096}]}}}));
globalThis.fetch = async (url, options) => String(url).startsWith('http://broken.invalid/') ? new Response('{"error":{"message":"down"}}', {status: 500, headers: {'content-type': 'application/json'}})
  : (await conformance.modelServiceStandIn(url, options)) ?? realFetch(url, options);
const settings = (await (await server.running.api()).bindings()).settings(0);
const fast = selection => settings.setAsync('modelCategories', value => ({...value, fast: {...selection, thinkingLevel: 'off'}}));
const transform = (body, headers = {origin: ORIGIN}) => server.authorized('POST', '/lasso/transform', {headers, body});
const asked = {selection: {text: 'hello there', selectionKind: 'text', sourceKind: 'document'}, messages: [{role: 'user', content: 'Make it formal: {text}'}]};

test('the reply streams as plain text from the account\'s fast model; only extension pages may ask', async () => {
  await fast(conformance.SESSION_MODEL);
  const answer = await transform(asked);
  assert.deepEqual([answer.status, answer.headers['content-type'], answer.headers['cache-control'], answer.text], [200, 'text/plain; charset=utf-8', 'no-cache', 'Noted: Make it formal: {text}']);
  assert.equal((await transform(asked, {origin: 'https://example.com'})).status, 403);
});

test('the page\'s request, as frames/lasso-rules.ts request() builds it, is the input lasso.transform takes; another shape is 400', async () => {
  await fast(conformance.SESSION_MODEL);
  const {request} = await import(path.join(REPO, 'apps/agent-extension/src/frames/lasso-rules.ts'));
  // The content script's selection (content/selection.ts), the popup's own fields included: request() drops those.
  const selection = {text: 'The garden beds are ready.', selectionKind: 'text', sourceKind: 'document', canApply: true, requestKey: 'k1', focusPolicy: 'popup-focused'};
  const page = await transform(request(selection, [{role: 'user', content: 'Make this shorter.'}]));
  assert.deepEqual([page.status, page.text], [200, 'Noted: Make this shorter.']);
  const other = await transform({accountId: 0, instruction: 'Make this shorter.', selection: {text: 'The garden beds are ready.'}});
  assert.equal(other.status, 400);
  assert.deepEqual(JSON.parse(other.text).error.details.map(detail => detail.path.join('.')), ['selection.selectionKind', 'selection.sourceKind', 'messages']);
});

test('a provider failure before any text is one marked chunk', async () => {
  await fast({provider: 'broken', modelId: 'b-1'});
  const answer = await transform(asked);
  assert.equal(answer.status, 200);
  assert.match(answer.text, /^__AUX_LASSO_ERROR__:/);
});

test('with no fast model of its own, a lasso runs on the account\'s default model, whichever provider that is', async () => {
  await settings.setAsync('modelCategories', () => ({}));
  await settings.setAsync('defaultModel', () => ({...conformance.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}));
  const answer = await transform(asked);
  assert.deepEqual([answer.status, answer.text], [200, 'Noted: Make it formal: {text}']);
});

test('a preview address is fetched when the account allows it, one on this Mac or its network too, and within 5 MB', async () => {
  const image = async () => new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  assert.deepEqual(Buffer.from(await fetchPreview('https://93.184.216.34/p.png', () => true, image)), PNG);
  assert.equal(await fetchPreview('https://93.184.216.34/p.png', () => false, image), undefined, 'the account\'s permission refuses');
  assert.equal(await fetchPreview('https://93.184.216.34/p.png', undefined, image), undefined, 'no account, no fetch');
  for (const local of ['http://127.0.0.1/p.png', 'http://localhost/p.png', 'http://[::1]/p.png', 'http://192.168.0.2/p.png'])
    assert.deepEqual(Buffer.from(await fetchPreview(local, () => true, image)), PNG, local);
  const moved = async (url) => String(url).endsWith('/latest') ? image() : new Response(null, {status: 302, headers: {location: 'https://93.184.216.35/latest'}});
  assert.equal(await fetchPreview('https://93.184.216.34/p.png', url => !url.includes('.35'), moved), undefined, 'a redirect is checked again');
  const huge = async () => new Response(PNG, {status: 200, headers: {'content-length': String(6 * 1024 * 1024)}});
  assert.equal(await fetchPreview('https://93.184.216.34/p.png', () => true, huge), undefined);
  let cancelled = false;
  const streamedHuge = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)); },
    cancel() { cancelled = true; },
  }), {status: 200});
  assert.equal(await fetchPreview('https://93.184.216.34/big.png', () => true, streamedHuge), undefined);
  assert.equal(cancelled, true, 'oversized streamed preview cancels response.body');
  assert.deepEqual(['10.0.0.1', '172.20.1.1', '172.32.0.1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '8.8.8.8', '2606:4700::1'].map(isPrivateAddress), [true, true, false, true, true, true, false, false]);
});

test('a selection can open several named sites in its own window and retry partial failures without duplicates', async () => {
  const {selectionTabs} = await import('../src/selection-tabs.ts');
  const browser = {tabId: 16, windowId: 3, profileId: 'home', accountId: 0, browserMode: 'default'};
  const opened = [];
  let fail = true;
  const tool = selectionTabs(browser, async (method, arg) => {
    if (method === 'chrome.tabs.get') return {id: arg, windowId: 3};
    assert.equal(method, 'chrome.tabs.create');
    assert.equal(arg.windowId, 3);
    assert.equal(arg.active, false);
    if (fail && arg.url === 'https://tabler.io/') throw Error('Try again');
    opened.push(arg.url);
    return {id: opened.length, windowId: 3};
  }, () => true);
  const urls = ['https://phosphoricons.com','https://tabler.io','https://lucide.dev','https://remixicon.com','https://lucide.dev/', 'javascript:void(0)'];
  const first = await tool.execute('one', {urls});
  assert.equal(first.details.length, 5);
  assert.equal(first.details[1].error, 'Try again');
  assert.equal(opened.length, 3);
  fail = false;
  await Promise.all([tool.execute('two', {urls}), tool.execute('three', {urls})]);
  assert.deepEqual(opened, ['https://phosphoricons.com/', 'https://lucide.dev/', 'https://remixicon.com/', 'https://tabler.io/']);
  await fast(conformance.SESSION_MODEL);
  const answer = await transform({...asked, browser});
  assert.equal(answer.headers['content-type'], 'application/x-ndjson');
  assert.equal(answer.text.trim().split('\n').map(line => JSON.parse(line).chunk).join(''), 'Noted: Make it formal: {text}');
});

test('a model tool turn opens tabs through the origin profile and replaces its provisional text', async t => {
  const browser = {tabId: 5, windowId: 8, accountId: 0, profileId: 'space', browserMode: 'default'};
  const created = [], urls = ['https://www.wikivoyage.org/', 'https://www.wiktionary.org/', 'https://www.wikibooks.org/'];
  const {bridge} = server.running.daemon;
  t.mock.method(bridge, 'runCommand', async ({method, params}, route) => {
    assert.equal(method, 'Aux.callExtensionMV3Api');
    assert.deepEqual(route, {accountId: 0, profileId: 'space', browserMode: 'default'});
    if (params.method === 'chrome.tabs.get') return {id: params.args[0], windowId: 8};
    assert.equal(params.method, 'chrome.tabs.create');
    created.push(params.args[0]);
    return {id: 9 + created.length, windowId: 8};
  });
  await fast(conformance.SESSION_MODEL);
  const prior = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return prior(url, options);
    const {tools, model, messages} = JSON.parse(options.body);
    assert.ok(tools.some(tool => tool.function.name === 'open_tabs'));
    const first = ++calls === 1;
    if (!first) assert.equal(messages.at(-1).role, 'tool');
    const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({id: 'example', object: 'chat.completion.chunk', created: 1767225600, model,
      choices: [{index: 0, delta, finish_reason}]}) + '\n\n';
    const opening = chunk({tool_calls: [{index: 0, id: 'call_1', type: 'function', function: {name: 'open_tabs', arguments: JSON.stringify({urls})}}]});
    return new Response(chunk({role: 'assistant', content: first ? 'Opening…' : 'Opened three.'}) +
      (first ? opening : '') + chunk({}, first ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
  });
  const reply = await transform({...asked, browser, messages: [{role: 'user', content: 'Open these in new tabs'}]});
  const text = reply.text.trim().split('\n').map(line => JSON.parse(line)).reduce((s, event) => (event.replace ? '' : s) + event.chunk, '');
  assert.equal(text, 'Opened three.');
  assert.deepEqual(created, urls.map(url => ({windowId: 8, active: false, url})));
  assert.equal(calls, 2);
});

test('a Lasso answer separates text blocks, omits commentary and leaves literal code untouched', () => {
  const block = (text, phase) => ({type: 'text', text, textSignature: phase && JSON.stringify({v: 1, id: 'a', phase})});
  const code = '    ::browser-complete{title="Literal example"}';
  assert.equal(overlayAnswer({content: [block('First.'), block('Second.')]}), 'First.\n\nSecond.');
  assert.equal(overlayAnswer({content: [block('Working…', 'commentary')]}), '');
  assert.equal(overlayAnswer({content: [block('Progress'), block('Done.', 'commentary'), block(code, 'final_answer')]}), code);
});

test('a CLI selection opens three background tabs via its own MCP turn, with only the final reply on the wire', async t => {
  const executable = path.join(server.home, 'codex');
  const fixture = path.resolve(import.meta.dirname, 'provider-cli/fixtures/fake-cli.mjs');
  writeFileSync(executable, `#!/bin/sh\nFAKE_CLI_MODE=lasso exec "${process.execPath}" "${fixture}" codex "$@"\n`, {mode: 0o700});
  const modelId = 'gpt-5.6-luna';
  const cli = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [server.home], providers: [
    {id: 'codex', state: 'ready', path: executable, models: [{id: modelId, name: modelId}]},
  ]})}});
  t.after(() => cli.close());
  const account = (await (await cli.running.api()).bindings()).settings(0);
  await account.setAsync('modelCategories', () => ({fast: {provider: 'openai-codex', modelId, thinkingLevel: 'off'}}));
  const browser = {tabId: 5, windowId: 8, accountId: 0, profileId: 'space', browserMode: 'default'};
  const created = [];
  t.mock.method(cli.running.daemon.bridge, 'runCommand', async ({params}, route) => {
    assert.deepEqual(route, {accountId: 0, profileId: 'space', browserMode: 'default'});
    if (params.method === 'chrome.tabs.get') return {id: params.args[0], windowId: 8};
    assert.equal(params.method, 'chrome.tabs.create');
    created.push(params.args[0]);
    return {id: 9 + created.length, windowId: 8};
  });
  const body = {...asked, browser, messages: [{role: 'user', content: 'Open Wikivoyage, Wiktionary and Wikibooks in separate Aux tabs. Just those three public sites.'}]};
  const ask = async () => cli.authorized('POST', '/lasso/transform', {headers: {origin: ORIGIN}, body});
  assert.equal((await ask()).text, '{"chunk":"Opened 3 tabs."}\n');
  assert.deepEqual(created, ['wikivoyage', 'wiktionary', 'wikibooks'].map(name => ({windowId: 8, active: false, url: `https://www.${name}.org/`})));
  await account.setAsync('defaultPermissionMode', () => 'read-only');
  assert.equal((await ask()).text, '{"chunk":"No tools."}\n');
  assert.equal(created.length, 3);
});
