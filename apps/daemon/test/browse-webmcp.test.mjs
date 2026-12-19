import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createWebMcp, webMcpFrames} from '../src/browse/webmcp.ts';

/** A page whose frames each hold a `globalThis` with (or without) a modelContext; evaluation runs the given source there. */
function fakePage(frames) {
  const worlds = new Map(), objects = new Map(), nodes = new Map();
  let next = 1;
  const snapshot = ({id, url, loaderId}) => ({id, url, loaderId});
  const run = async (scope, source, args = []) => {
    const saved = {document: globalThis.document, window: globalThis.window};
    Object.assign(globalThis, {document: scope.document, window: scope.window});
    try {
      return await new Function(`return (${source})`)().apply(scope.document, args);
    } finally {
      Object.assign(globalThis, saved);
    }
  };
  const page = {sent: [], get liveHandles() { return objects.size; }, url: () => frames[0].url, async send(method, params = {}) {
    page.sent.push(method);
    const frame = frames.find(item => item.id === params.frameId);
    switch (method) {
      case 'Page.getFrameTree': return {frameTree: {frame: snapshot(frames[0]), childFrames: frames.slice(1).map(frame => ({frame: snapshot(frame)}))}};
      case 'Page.createIsolatedWorld': {
        if (frame.hang) return new Promise(() => {});
        worlds.set(next, frame.scope);
        return {executionContextId: next++};
      }
      case 'Runtime.evaluate': {
        const scope = worlds.get(params.contextId);
        if (params.expression === 'document') {
          const objectId = `isolated-${next++}`;
          objects.set(objectId, scope);
          return {result: {objectId}};
        }
        return {result: {value: await run(scope, params.expression.replace(/\(\)$/, ''), [])}};
      }
      case 'DOM.describeNode': {
        const backendNodeId = next++;
        nodes.set(backendNodeId, objects.get(params.objectId));
        return {node: {backendNodeId}};
      }
      case 'DOM.resolveNode': {
        const objectId = `main-${next++}`;
        objects.set(objectId, nodes.get(params.backendNodeId));
        return {object: {objectId}};
      }
      case 'Runtime.releaseObject':
        objects.delete(params.objectId);
        return {};
      case 'Runtime.callFunctionOn': {
        try {
          return {result: {value: await run(objects.get(params.objectId), params.functionDeclaration, params.arguments.map(argument => argument.value))}};
        } catch (error) {
          return {exceptionDetails: {exception: {description: `Error: ${error.message}`}}};
        }
      }
      default: throw new Error(method);
    }
  }};
  return page;
}
const scopeWith = context => {
  const window = {};
  return {window, document: {modelContext: context}};
};

test('the listing: every frame asked, at most 100 tools, descriptions and schemas capped, annotations from the hints, frames named apart', async () => {
  const main = scopeWith({tools: [{name: 'search', title: 'Search', description: 'd'.repeat(1500), inputSchema: {type: 'object'}, annotations: {readOnlyHint: true}},
    {name: 'huge', description: 'x', inputSchema: {big: 'y'.repeat(40_000)}}, {name: 'elsewhere', description: 'x', window: {}}]});
  const many = scopeWith({tools: Array.from({length: 120}, (_, index) => ({name: `t${index}`, description: 'x', annotations: {destructiveHint: true, untrustedContentHint: true}}))});
  const page = fakePage([{id: 'F0', url: 'https://shop.test/', scope: main}, {id: 'F1', url: 'https://widget.test/', scope: many}, {id: 'F2', url: 'https://widget.test/', scope: scopeWith(undefined)},
    {id: 'F3', url: 'https://slow.test/', hang: true}]);
  const webmcp = createWebMcp(() => page);
  const started = Date.now(), quick = await webmcp.list();
  assert.ok(Date.now() - started < 1000, 'a frame that never answers does not hold ready tools');
  assert.equal(quick.available, true);
  assert.ok(quick.pending > 0, 'the caller can see that more frames may have tools');
  const completeStarted = Date.now(), listed = await webmcp.list(undefined, {complete: true});
  assert.ok(Date.now() - completeStarted >= 4900, 'complete listing still waits for all frames');
  assert.equal(listed.pending, 0);
  assert.equal(listed.available, true);
  assert.equal(listed.tools.length, 100);
  assert.equal(listed.omitted, 2 + 120 - 100);
  const search = listed.tools.find(tool => tool.name === 'search');
  assert.deepEqual({...search, description: search.description.length}, {name: 'search', title: 'Search', description: 1000, detailsAvailable: true, inputSchema: {type: 'object'}, annotations: {readOnly: true},
    frame: 'https://shop.test/', frameUrl: 'https://shop.test/'});
  assert.equal(listed.tools.find(tool => tool.name === 'huge').inputSchema, undefined, 'a schema above 32,000 characters is dropped');
  assert.equal(listed.nextOffset, 100);
  const second = await webmcp.list(page, {frame: 'https://widget.test/ (frame 1)', offset: 100});
  assert.deepEqual(second.tools.map(tool => tool.name), Array.from({length: 20}, (_, index) => `t${index + 100}`));
  assert.equal(second.nextOffset, null);
  const detail = await webmcp.list(page, {frame: 'https://shop.test/', name: 'huge'});
  assert.equal(detail.tools[0].inputSchema.big.length, 40_000);
  assert.ok(!listed.tools.some(tool => tool.name === 'elsewhere'), 'a tool scoped to another window is skipped');
  assert.deepEqual(listed.tools.find(tool => tool.name === 't0').annotations, {untrustedContent: true, consequential: true});
  assert.equal(listed.tools.find(tool => tool.name === 't0').frame, 'https://widget.test/ (frame 1)');
});

test('a call runs the page\'s tool in its frame (JSON text when it wants that, a JSON answer parsed), and says what went wrong', async () => {
  const calls = [];
  const context = {tools: [{name: 'add', description: 'adds'}], async executeTool(name, input) {
    if (typeof input !== 'string') throw new TypeError('input must be a JSON string');
    calls.push([name, input]);
    return JSON.stringify({sum: JSON.parse(input).a + 1});
  }};
  const page = fakePage([{id: 'F0', url: 'https://shop.test/', scope: scopeWith(context)}, {id: 'F1', url: 'https://b.test/', scope: scopeWith({tools: [{name: 'twin', description: 'x'}], invokeTool: async () => 'plain'})},
    {id: 'F2', url: 'https://c.test/', scope: scopeWith({tools: [{name: 'twin', description: 'x'}], invokeTool: async () => 'plain'})}]);
  const webmcp = createWebMcp(() => page);
  assert.deepEqual(await webmcp.call('add', {a: 2}, {inputFormat: 'json'}), {sum: 3});
  assert.deepEqual(calls, [['add', '{"a":2}']]);
  assert.equal(await webmcp.call('twin', {}, {frame: 'https://c.test/'}), 'plain');
  await assert.rejects(webmcp.call(), {message: 'webmcp.call needs a tool name'});
  await assert.rejects(webmcp.call('nope'), {message: 'No WebMCP tool named "nope". Available: add, twin.'});
  await assert.rejects(webmcp.call('twin'), {message: 'WebMCP tool "twin" is in several frames; pass { frame }: https://b.test/, https://c.test/'});
  const bare = createWebMcp(() => fakePage([{id: 'F0', url: 'https://plain.test/', scope: scopeWith(undefined)}]));
  await assert.rejects(bare.call('x'), {message: 'No WebMCP tool named "x". This page publishes no WebMCP tools.'});
  const slow = createWebMcp(() => fakePage([{id: 'F0', url: 'https://slow.test/', scope: scopeWith({tools: [{name: 'wait', description: 'x'}], invokeTool: () => new Promise(() => {})})}]));
  await assert.rejects(slow.call('wait', {}, {timeout: 50}), /timed out after 50 ms.*request was sent once/);
});

test('a failed page handler executes once, even if it throws after changing state', async () => {
  const inputs = [], context = {tools: [{name: 'save'}], executeTool(_name, value) {
    inputs.push(value);
    throw new TypeError('JSON error after saving');
  }};
  const page = fakePage([{id: 'F', url: 'https://example.test/', scope: scopeWith(context)}]);
  await assert.rejects(createWebMcp(() => page).call('save', {value: 1}), /JSON error after saving.*request was sent once/);
  assert.deepEqual(inputs, [{value: 1}]);
});

test('Chromium tools are invoked by their registered Tool object and a named frame skips other frames', async () => {
  const tool = {name: 'view'}, calls = [], context = {getTools: () => [tool], executeTool(selected, input) { calls.push([selected, input]); return 'viewed'; }};
  const page = fakePage([{id: 'F', url: 'https://view.test/', scope: scopeWith(context)}, {id: 'G', url: 'https://slow.test/', hang: true}]);
  const webmcp = createWebMcp(() => page);
  assert.equal(await webmcp.call('view', {id: 7}, {frame: 'https://view.test/'}), 'viewed');
  assert.deepEqual(calls, [[tool, {id: 7}]]);
  assert.equal(page.sent.filter(method => method === 'Page.createIsolatedWorld').length, 1);
});

test('inputFormat "json" reaches a Chromium tool, which takes the object its JSON encodes', async () => {
  const tool = {name: 'add'}, inputs = [], context = {getTools: () => [tool], executeTool(selected, input) {
    // Chromium's binding takes `object inputObject` and refuses anything else before the tool runs.
    if (typeof input !== 'object') throw new TypeError("Failed to execute 'executeTool' on 'ModelContext': parameter 2 is not of type 'object'.");
    inputs.push(input);
    return JSON.stringify({sum: input.a + 1});
  }};
  const webmcp = createWebMcp(() => fakePage([{id: 'F', url: 'https://add.test/', scope: scopeWith(context)}]));
  assert.deepEqual(await webmcp.call('add', {a: 2}, {inputFormat: 'json'}), {sum: 3});
  assert.deepEqual(await webmcp.call('add', '{"a":4}', {inputFormat: 'json'}), {sum: 5});
  assert.deepEqual(inputs, [{a: 2}, {a: 4}]);
});


test('a timeout resolving the document never starts the site command afterward', async () => {
  let writes = 0, release;
  const page = fakePage([{id: 'F', url: 'https://save.test/', scope: scopeWith({tools: [{name: 'save'}], executeTool() { writes++; }})}]);
  const send = page.send.bind(page);
  page.send = async (method, params) => {
    if (method === 'DOM.resolveNode') await new Promise(resolve => { release = resolve; });
    return send(method, params);
  };
  await assert.rejects(createWebMcp(() => page).call('save', {}, {timeout: 30}), {message: 'WebMCP tool "save" timed out after 30 ms'});
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 0);
  assert.equal(page.sent.filter(method => method === 'Runtime.releaseObject').length, 2);
  assert.equal(page.liveHandles, 0);
});


test('a frame that moves to another document before the call runs the same-named tool there, once', async () => {
  for (const replaceAt of ['Page.createIsolatedWorld', 'DOM.resolveNode']) {
    for (const replacementUrl of ['https://reports.test/april', 'https://reports.test/may']) {
      let runs = 0;
      const context = {tools: [{name: 'month'}], invokeTool() { runs++; return 'May'; }};
      const frame = {id: 'F', url: 'https://reports.test/april', loaderId: 'april', scope: scopeWith(context)};
      const page = fakePage([frame]), send = page.send.bind(page), selected = frame.url;
      page.send = (method, params) => {
        if (method === replaceAt) Object.assign(frame, {url: replacementUrl, loaderId: 'replacement', scope: scopeWith(context)});
        return send(method, params);
      };
      const web = createWebMcp(() => page);
      assert.equal(await web.call('month', {}, {frame: selected}), 'May', `${replaceAt} to ${replacementUrl}`);
      assert.equal(runs, 1);
      assert.equal(await web.call('month', {}, {frame: replacementUrl}), 'May');
      assert.equal(runs, 2);
    }
  }
});

test('a frame whose new document has no such tool fails before anything runs', async () => {
  let runs = 0;
  const frame = {id: 'F', url: 'https://reports.test/april', loaderId: 'april', scope: scopeWith({tools: [{name: 'month'}], invokeTool() { runs++; }})};
  const page = fakePage([frame]), send = page.send.bind(page);
  page.send = (method, params) => {
    if (method === 'DOM.resolveNode') Object.assign(frame, {loaderId: 'login', scope: scopeWith({tools: [{name: 'signIn'}], invokeTool() { runs++; }})});
    return send(method, params);
  };
  await assert.rejects(createWebMcp(() => page).call('month'), {message: 'The frame of WebMCP tool "month" moved to a document that publishes no such tool.'});
  assert.equal(runs, 0);
});

test('a frame that swaps process before dispatch is called through its new route', async () => {
  let runs = 0, session = 'one', swapped = false;
  const frame = {id: 'F', url: 'https://pay.test/', loaderId: 'pay', scope: scopeWith({tools: [{name: 'pay'}], invokeTool() { runs++; return 'paid'; }})};
  const page = fakePage([frame]), send = page.send.bind(page);
  page[webMcpFrames] = () => {
    const captured = session;
    return [{id: frame.id, url: frame.url, loaderId: frame.loaderId, session: captured, send(method, params) {
      if (session !== captured) throw new Error('route ended');
      if (method === 'Page.getFrameTree' && !swapped) { swapped = true; session = 'two'; }
      return send(method, params);
    }}];
  };
  assert.equal(await createWebMcp(() => page).call('pay'), 'paid');
  assert.equal(runs, 1);
});

test('the listing asks for a refresh when a frame reloaded during discovery', async () => {
  const frame = {id: 'F', url: 'https://reports.test/', loaderId: 'before', scope: scopeWith({tools: [{name: 'month'}]})};
  const page = fakePage([frame]), send = page.send.bind(page);
  page.send = (method, params) => {
    if (method === 'Page.createIsolatedWorld') frame.loaderId = 'after';
    return send(method, params);
  };
  const web = createWebMcp(() => page), prior = await web.list();
  assert.deepEqual([prior.tools, prior.pending, prior.nextOffset], [[], 1, 0]);
  assert.deepEqual((await web.list(page, {offset: 0})).tools.map(tool => tool.name), ['month']);
});


test('each completed or failed site call releases its own temporary document handles', async () => {
  const page = fakePage([{id: 'F', url: 'https://shop.test/', loaderId: 'shop', scope: scopeWith({tools: [{name: 'draft'}],
    executeTool(name, {fail}) { if (fail) throw Error('receipt failed'); return 'saved'; }})}]);
  const released = [], acquired = [], send = page.send.bind(page);
  page.send = async (method, params = {}) => {
    const reply = await send(method, params);
    if (method === 'Runtime.releaseObject') released.push(params.objectId);
    if (params.expression === 'document') acquired.push(reply.result.objectId);
    if (method === 'DOM.resolveNode') acquired.push(reply.object.objectId);
    return reply;
  };
  const web = createWebMcp(() => page);
  assert.equal(await web.call('draft'), 'saved');
  await assert.rejects(web.call('draft', {fail: true}), /receipt failed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Set(acquired).size, 4);
  assert.deepEqual(released.sort(), acquired.sort());
  assert.equal(page.liveHandles, 0);
});
