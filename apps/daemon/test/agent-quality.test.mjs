import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChatSession, isRetryable, memoryChatStore, retryDelay, retryHint} from '../src/engine/session.ts';
import {smallToolCatalog, toolsForModel} from '../src/engine/model-tools.ts';
import {variantsFor} from '../src/engine/toolset.ts';
import {parseActionPreview} from '../src/schemas/bound.ts';
import {handoff} from '../src/provider-cli/handoff.mjs';
import {MODEL, call, reply, scripted, text} from './engine-fixtures.mjs';

const user = content => ({role: 'user', content, timestamp: Date.now()});

test('the confirmation preview accepts a plain form action and validates any attached artifact', () => {
  const preview = variantsFor({runtimeConfig: {finalConfirm: true}}).find(tool => tool.name === 'request_action_confirmation');
  assert.deepEqual(preview.parameters.required, ['title', 'message']);
  const input = {title: 'Save settings', message: 'Save Deutsch as the dashboard language'};
  assert.deepEqual(parseActionPreview(input), input);
  const screenshot = {...input, artifact: {type: 'screenshot', path: 'artifacts/settings.png'}};
  assert.deepEqual(parseActionPreview(screenshot), screenshot);
  assert.throws(() => parseActionPreview({...input, artifact: {type: 'screenshot'}}), /screenshot requires a path/);
  assert.throws(() => parseActionPreview({title: 'Save'}), /title and a message/);
});

test('4K chat loads an available tool and executes it through the permission gate', async () => {
  const contextWindow = 4096, seen = [], gated = [], executed = [];
  const tools = Array.from({length: 45}, (_, i) => ({name: 'source_' + i, label: 'Read', description: 'Read the selected passage. '.repeat(7),
    parameters: {type: 'object', properties: {url: {type: 'string'}}}, async execute() { executed.push(i); return {content: [{type: 'text', text: 'Price $17. Source P1.'}], details: {}}; }}));
  const made = new ChatSession({model: {...MODEL, contextWindow}, tools, systemPrompt: () => 'Compare sources.',
    streamFn: scripted({advance() {}}, [reply([call('choose', 'select_tools', {names: ['source_41']})], 'toolUse'), reply([call('read', 'source_41', {url: 'local'})], 'toolUse'), reply([text('$17, P1.')])], seen),
    store: memoryChatStore().store, permit: ({tool}) => (gated.push(tool), 'allow')});
  await made.prompt(user('Find the price on source 41.'));
  assert.deepEqual(executed, [41]);
  assert.deepEqual(gated, ['select_tools', 'source_41']);
  assert.deepEqual(seen.slice(0, 2).map(request => request.messages[0].toolsAdded.map(tool => tool.name)), [['select_tools'], ['select_tools', 'source_41']]);
  for (const request of seen) {
    assert.match(request.messages[0].content, /load it with `select_tools`/);
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages[0].toolsAdded)) < contextWindow / 2);
  }
});

test('prepared browser routes follow the actual tools, including a cached REPL chat and a small model', async () => {
  const {buildSystemPrompt, promptForModel} = await import('../src/prompts/system.ts');
  const {SAMPLE_AGENT} = await import('../src/prompts/inventory.ts');
  const {createComputerTools} = await import('../../../vendor/aux-daemon/computer/tools.mjs');
  const {typebox} = await import('../../../vendor/aux-daemon/own-layer/packages/typebox.mjs');
  const url = 'https://chart.example/';
  const tools = createComputerTools({typebox, tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false},
    requestOrigins: () => [url], operator: {open: async () => ({handle: 's1', observation: {text: 'Chart', observationId: 1}})}})({accountId: 0, session: {id: 'example'}});
  const names = tools.map(tool => tool.name);
  for (const harness of ['agent', 'worker']) {
    const options = {...SAMPLE_AGENT, harness, modes: {finalConfirm: true}};
    const initial = [...options.tools, 'request_action_confirmation'];
    const cached = buildSystemPrompt({...options, tools: initial});
    const prepared = buildSystemPrompt({...options, tools: [...initial, ...names]});
    for (const contextWindow of [4096, 128000]) {
      const current = promptForModel(cached, [...initial, ...names], contextWindow);
      assert.equal(current, promptForModel(prepared, [...initial, ...names], contextWindow));
      assert.match(current, /start with `browser_open`.*live background tab/i);
      assert.match(current, /attached tab.*`repl`/);
      assert.doesNotMatch(current, /browser_look|browser_console|browser_network|browser_screenshot_diff/);
      assert.match(current, /upload action \(files: \[absolutePath\], no preliminary file read\)/);
      assert.doesNotMatch(current, /choose `repl` from the start|setInputFiles/);
      assert.doesNotMatch(promptForModel(prepared, names, contextWindow), /setInputFiles|choose `repl`/);
      assert.match(promptForModel(cached, [...initial, ...names, 'browser_look'], contextWindow), /reported region to `browser_look`/);
      assert.match(promptForModel(cached, [...initial, ...names, 'browser_console', 'browser_network'], contextWindow), /`browser_console`, `browser_network`.*tab handle/);
      assert.match(current, /within.*expect or waitFor/);
      assert.match(current, /Then attempt the step once: Aux shows the user its approval card/);
      assert.doesNotMatch(current, /You drive the browser with|computer_handoff/);
      const disabled = promptForModel(prepared, initial, contextWindow);
      assert.doesNotMatch(disabled, /browser_open|browser_act|browser_observe/);
      assert.match(disabled, /locator.setInputFiles/);
      const research = promptForModel(prepared, ['webfetch'], contextWindow);
      assert.match(research, /For read-only public research, use webfetch/);
      assert.doesNotMatch(research, /browser_open|browser_act|browser_observe|request_action_confirmation/);
    }
  }
  const catalog = smallToolCatalog(tools, 4096);
  assert.ok(catalog);
  const open = catalog.tools().find(tool => tool.name === 'browser_open');
  assert.ok(open, 'the first model call can open the site directly');
  assert.equal((await open.execute('open', {url})).details.handle, 's1');
  assert.ok(catalog.declarations().some(tool => tool.name === 'browser_act'));
});

test('an existing chat routes drawing through the available Mac tools', async () => {
  const {buildSystemPrompt, promptForModel} = await import('../src/prompts/system.ts');
  const {SAMPLE_AGENT} = await import('../src/prompts/inventory.ts');
  const names = ['mac_open', 'mac_observe', 'mac_act', 'mac_look', 'mac_pointer'];
  const oldPrompt = buildSystemPrompt(SAMPLE_AGENT);
  const visual = promptForModel(oldPrompt, [...SAMPLE_AGENT.tools, ...names], 4096);
  assert.match(visual, /## Mac apps[\s\S]+use the known window or mac_open by app name[\s\S]+inspect the canvas with mac_look/i);
  assert.match(visual, /shape tool.*draw curves brush strokes.*close.*verify the returned picture.*mac_look/i);
  assert.match(visual, /attached reference as visual guidance/);
  assert.doesNotMatch(promptForModel(oldPrompt, SAMPLE_AGENT.tools, 128000), /## Mac apps/);
  const textOnly = promptForModel(oldPrompt, names.filter(name => name !== 'mac_look'), 128000);
  assert.match(textOnly, /ask the user to choose an image-capable model/);
  assert.doesNotMatch(textOnly, /with mac_look/);
});

test('a 4K hand-off keeps tool provenance', () => {
  const rows = [user('Delivery by Friday.'), {role: 'toolResult', toolName: 'webfetch', toolCallId: 'P1', content: [{type: 'text', text: 'A paragraph of real text. '.repeat(400) + ' Price $17.'}]}];
  assert.match(handoff([...rows, user('Continue.')], {window: 4096}).prompt, /Tool: Result of webfetch/);
});

test('a throttle waits what it names (capped at 15m), or ±25%-jittered backoff held to maxDelayMs; auth, billing and quota require attention', () => {
  for (const [message, expected] of [['429. Try again in 0.15s', 150], ['Rate limit. Retry-After: 2', 2000], ['429 Retry-After-ms: 220', 220],
    ['429', undefined], ['429. Retry in 40 seconds', 40_000], ['insufficient quota 429. Retry in 2s', undefined], ['401 and 429. Retry in 2s', undefined]]) assert.equal(retryHint(message), expected);
  assert.deepEqual(['429', 'rate limit exceeded', '429. Retry in 40 seconds', 'insufficient quota 429', 'daily limit reached (429)'].map(isRetryable), [true, true, true, false, false]);
  const policy = {baseDelayMs: 2000, maxDelayMs: 60_000};
  assert.deepEqual(['429. Retry in 90 seconds', '429. Retry-After: 3600'].map(message => retryDelay(message, policy, 1)), [90_000, 900_000], 'Retry-After is honored up to the 15-minute cap');
  assert.deepEqual([1, 2, 5, 6, 10].map(attempt => retryDelay('503 overloaded', policy, attempt, {jitter: false})), [2000, 4000, 32_000, 60_000, 60_000], 'the base backoff, held to maxDelayMs');
  assert.equal(retryDelay('503 overloaded', policy, 1, {random: () => 0}), 1500, '-25% jitter lower bound');
  assert.equal(retryDelay('503 overloaded', policy, 1, {random: () => 1}), 2500, '+25% jitter upper bound');
});

test('a text model can use labeled controls and rejects visual readback before sending the action', async () => {
  let performed = 0;
  const act = {name: 'mac_act', execute: async () => (++performed, {content: [{type: 'image', data: 'secret', mimeType: 'image/png'}], details: {}})};
  const filtered = toolsForModel([act, {...act, name: 'mac_look'}], {input: ['text']});
  assert.deepEqual(filtered.map(tool => tool.name), ['mac_act']);
  const denied = await filtered[0].execute('id', {readBack: {region: [0, 0, 20, 20]}});
  assert.equal(denied.details.performed, false);
  assert.equal(performed, 0);
  assert.equal((await filtered[0].execute('id', {})).content[0].type, 'text');
  assert.equal(performed, 1);
  assert.deepEqual(toolsForModel([act], {supportsTools: false}), []);
});

test('a real 429 Retry-After header recovers the same chat; exhausted quota makes one request', async t => {
  const {createServer} = await import('node:http');
  const {once} = await import('node:events');
  const {streamSimple} = await import('@earendil-works/pi-ai/api/openai-completions');
  const {address, close} = await (async () => {
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return void response.writeHead(404).end();
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts));
      const quota = JSON.stringify(body.messages).includes('Exhausted quota');
      const calls = quota ? quotaCalls : shortCalls;
      calls.push(body.messages);
      if (quota || calls.length === 1) {
        response.writeHead(429, {'content-type': 'application/json', 'retry-after': '0.025'});
        return response.end(JSON.stringify({error: {message: quota ? 'insufficient quota' : 'rate limit reached'}}));
      }
      const chunk = (delta, finish = null) => 'data: ' + JSON.stringify({id: '1', model: 'fixture', choices: [{index: 0, delta, finish_reason: finish}]}) + '\n\n';
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.end(chunk({role: 'assistant', content: 'Recovered.'}) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {address: server.address(), close: () => server.close()};
  })();
  t.after(close);
  const quotaCalls = [], shortCalls = [], waits = [];
  const session = () => new ChatSession({model: {...MODEL, api: 'openai-completions', provider: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`},
    systemPrompt: () => 'Reply briefly.', tools: [], store: memoryChatStore().store,
    streamFn: (model, context, options) => streamSimple(model, context, {...options, apiKey: 'loopback-fixture'}),
    sleep: async ms => { waits.push(ms); await new Promise(resolve => setTimeout(resolve, ms)); }});
  const good = session(), errors = [];
  good.subscribe(event => { if (event.type === 'agent_error' || event.message?.stopReason === 'error') errors.push(event.errorMessage ?? event.message?.errorMessage); });
  await good.prompt(user('Transient throttle'));
  assert.equal(good.status, 'idle', errors.join(' | '));
  assert.deepEqual(waits, [25]);
  assert.equal(shortCalls.length, 2);
  assert.deepEqual(shortCalls[0], shortCalls[1]);
  const quota = session();
  await quota.prompt(user('Exhausted quota'));
  assert.equal(quotaCalls.length, 1);
  assert.deepEqual(waits, [25]);
  assert.equal(quota.status, 'errored');
});

test('reopening a chat declares only the selected model’s current tools', async () => {
  const seen = [];
  const stored = {role: 'system', content: 'Previously a vision model.', timestamp: 0,
    toolsAdded: [{name: 'mac_look', description: 'Screenshot', parameters: {type: 'object'}}]};
  const made = new ChatSession({model: MODEL, tools: [], systemPrompt: () => 'Answer with text.', context: [stored, user('Earlier turn.')],
    streamFn: scripted({advance() {}}, [reply([text('Done.')])], seen), store: memoryChatStore().store});
  await made.prompt(user('Continue.'));
  assert.deepEqual(seen[0].messages[0].toolsAdded, []);
});

test('a cached inventory keeps every skill address, and large models keep descriptions', async () => {
  const {buildSystemPrompt, promptForModel} = await import('../src/prompts/system.ts');
  const {SAMPLE_AGENT} = await import('../src/prompts/inventory.ts');
  const root = '/synthetic/account/with/a/long/path/to/skills/builtin';
  const skills = Array.from({length: 46}, (_, n) => ({name: 'skill-' + n, path: root + '/folder-' + n + '/SKILL.md', description: 'Distinct instructions for task ' + n + '.'}));
  const instructions = 'Preserve the building owner’s exact Friday deadline.';
  const prompt = buildSystemPrompt({...SAMPLE_AGENT, account: {skills, instructions}});
  for (const window of [4096, 128000]) {
    const compact = promptForModel(prompt, SAMPLE_AGENT.tools, window);
    assert.ok(compact.length < prompt.length);
    assert.ok(compact.includes(instructions));
    assert.ok(compact.includes(root));
    for (const [n, skill] of skills.entries()) {
      assert.ok(compact.includes(skill.name) && compact.includes('[1/folder-' + n + '/]'));
      if (window > 8192) assert.ok(compact.includes(skill.description));
    }
  }
  assert.equal(promptForModel('An unrelated custom prompt.', [], 4096), 'An unrelated custom prompt.');
});

test('skills in a folder inside another skill folder share its root, so no root sits inside another', async () => {
  const {buildSystemPrompt, promptForModel} = await import('../src/prompts/system.ts');
  const {SAMPLE_AGENT} = await import('../src/prompts/inventory.ts');
  const root = '/synthetic/Tasks/aux-task-1/u/0/skills/builtin';
  const skills = [['x-twitter', ''], ['github', ''], ['linkedin', 'site-specific/'], ['trello', 'site-specific/'], ['notion', 'site-specific/']]
    .map(([name, folder]) => ({name, path: `${root}/${folder}${name}/SKILL.md`, description: `Using ${name}.`}));
  const compact = promptForModel(buildSystemPrompt({...SAMPLE_AGENT, account: {skills}}), SAMPLE_AGENT.tools, 128000);
  assert.ok(compact.includes(`1 = ${root}/`) && !compact.includes('2 = '), 'one root');
  assert.ok(compact.includes('x-twitter: Using x-twitter. [1/x-twitter/]'));
  assert.ok(compact.includes('linkedin: Using linkedin. [1/site-specific/linkedin/]'));
});

test('a switched CLI receives the prior summary and can page through partial results', async () => {
  const {readHistory} = await import('../src/provider-cli/handoff.mjs');
  const rows = [{role: 'compaction', summary: 'Friday deadline. Order 9 was submitted; delivery is unconfirmed.'},
    {role: 'toolResult', toolName: 'webfetch', content: 'Receipt. '.repeat(300), details: {sources: [{id: 'P1', url: 'https://example.test/9'}]}}, user('Continue.')];
  const imported = handoff(rows, {window: 4096});
  assert.match(imported.prompt, /Summary: Friday deadline/);
  assert.match(imported.prompt, /"P1","https:\/\/example.test\/9"/);
  assert.equal(imported.partial, true);
  assert.equal(imported.omitted, 0);
  assert.match(readHistory(rows, {from: 2, offset: 1000}), /Receipt/);
});
