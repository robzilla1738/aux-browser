// The engine's one-shot call and what uses it: a chat's title from the account's title model, the
// user's compaction with its instructions (11.4), Tidy Tabs' plan and a download's name.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const {validateTidyPlan} = await import(new URL('../src/models/tidy-plan.ts', import.meta.url).href);
const MODEL = {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};
// The CLI fixture has a profile binding but no browser connected to the test daemon.
const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}}), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));

/** The fixture model: each request's system prompt and last user text are kept; the answer depends on what was asked. */
const asked = [], heldRequests = new Map(), realFetch = globalThis.fetch;
const textOf = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('');
globalThis.fetch = async (url, options = {}) => {
  if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return Promise.reject(new Error('network request refused'));
  const body = JSON.parse(options.body), system = textOf(body.messages.find(message => message.role === 'system')?.content), last = textOf(body.messages.at(-1).content);
  asked.push({system, last, model: body.model, maxTokens: body.max_completion_tokens ?? body.max_tokens});
  const hold = heldRequests.get(system.startsWith('Write a title') ? `title:${last}` : last);
  if (hold) await hold;
  const answer = system.startsWith('Write a title') ? 'Title: "Garden beds"' : system.startsWith('Group these tabs') ? '```json\n{"groups":[{"title":" Garden ","tabIds":["1","2"]},{"title":"Empty","tabIds":[]}]}\n```'
    : system.startsWith('Name a downloaded file') ? 'Spring seed catalogue\nextra' : last.startsWith('Summarize the conversation above') ? '## Goal\n- Short summary.' : 'Noted.';
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  return new Response([chunk({role: 'assistant', content: answer}), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
};
after(async () => {
  globalThis.fetch = realFetch;
  await server.close();
});
const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: Date.now()});
const until = async (condition, what) => {
  for (const deadline = Date.now() + 10_000; !await condition();) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

test('an old model placeholder runs on the current concrete default', async () => {
  const accountId = 0, placeholder = {provider: 'aux-best-available', modelId: 'best', thinkingLevel: 'medium', fastMode: false};
  const previous = (await caller.settings.getAll({accountId})).defaultModel;
  await caller.settings.set({accountId, key: 'defaultModel', value: MODEL});
  try {
    const prompt = 'Use the configured default.';
    const chat = await caller.sessions.createAndPrompt({accountId, model: placeholder, message: user(prompt)});
    await server.running.daemon.lifecycle.waitForIdle(accountId, chat.id);
    const saved = await caller.sessions.get({accountId, sessionId: chat.id});
    assert.deepEqual([saved.model.provider, saved.model.modelId, asked.find(request => request.last === prompt)?.model], [MODEL.provider, MODEL.modelId, MODEL.modelId]);
  } finally {
    await caller.settings.set({accountId, key: 'defaultModel', value: previous});
  }
});

test('a new chat is titled by the account\'s title model from the complete first message', async () => {
  const previousRequests = asked.length;
  const made = await caller.sessions.createAndPrompt({accountId: 0, model: MODEL, message: user('Help me plan the garden beds for spring\nWe have four beds.')});
  const id = made.session?.id ?? made.id;
  await until(async () => (await caller.sessions.get({accountId: 0, sessionId: id})).title === 'Garden beds', 'the title');
  const titled = asked.slice(previousRequests).find(request => request.system.startsWith('Write a title'));
  assert.equal(titled.last, 'Help me plan the garden beds for spring\nWe have four beds.');
  assert.equal(titled.maxTokens, 96, 'at most 96 output tokens');
});

test('a temporary CLI run gets a local task name without an extra model call, and resuming preserves its title', async () => {
  const accountId = 0, prompt = 'Count trailheads near Bryce Canyon';
  const {id: sessionId} = server.running.daemon.lifecycle.sessions.insert(accountId, {
    title: 'Aux CLI', ephemeral: true, model: MODEL, trigger: {type: 'user', source: 'cli'},
    browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 1, spaceId: 'test'},
  });
  const scope = {accountId, sessionId};
  const run = async prompt => {
    await caller.sessions.queue({...scope, prompt});
    await server.running.daemon.lifecycle.waitForIdle(accountId, sessionId);
    return caller.sessions.get(scope);
  };
  const chat = await run(prompt);
  assert.equal(chat.title, `CLI · ${prompt}`);
  assert.equal(chat.status, 'idle');
  assert.equal(chat.ephemeral, true);
  assert.equal(chat.trigger.source, 'cli');
  assert.ok(asked.some(request => request.last === prompt));
  assert.ok(!asked.some(request => request.last === prompt && request.system.startsWith('Write a title')));
  await caller.sessions.update({...scope, title: 'Hiking notes'});
  assert.equal((await run('Name them too.')).title, 'Hiking notes');
});

test('disabling automatic chat titles keeps the local title and skips the provider request', async () => {
  const accountId = 0, prompt = 'Plan new garden beds';
  assert.equal((await caller.settings.getAll({accountId})).autoChatTitles, true);
  await assert.rejects(caller.settings.set({accountId, key: 'autoChatTitles', value: 'false'}));
  await caller.settings.set({accountId, key: 'autoChatTitles', value: false});
  try {
    const chat = await caller.sessions.createAndPrompt({accountId, model: MODEL, message: user(prompt)});
    await server.running.daemon.lifecycle.waitForIdle(accountId, chat.id);
    assert.equal((await caller.sessions.get({accountId, sessionId: chat.id})).title, prompt);
    assert.ok(asked.some(request => request.last === prompt));
    assert.ok(!asked.some(request => request.last === prompt && request.system.startsWith('Write a title')));
  } finally {
    await caller.settings.set({accountId, key: 'autoChatTitles', value: true});
  }
});

test('a manual title identical to the local fallback wins over a pending AI title', async () => {
  const accountId = 0, prompt = 'Plan summer flower beds', key = `title:${prompt}`;
  const {promise, resolve} = Promise.withResolvers();
  heldRequests.set(key, promise);
  try {
    const chat = await caller.sessions.createAndPrompt({accountId, model: MODEL, message: user(prompt)});
    await until(() => asked.some(request => request.last === prompt && request.system.startsWith('Write a title')), 'the pending AI title');
    assert.equal((await caller.sessions.get({accountId, sessionId: chat.id})).title, prompt);
    await caller.sessions.update({accountId, sessionId: chat.id, title: prompt});
    resolve();
    await server.running.daemon.lifecycle.waitForIdle(accountId, chat.id);
    assert.equal((await caller.sessions.get({accountId, sessionId: chat.id})).title, prompt);
  } finally {
    resolve();
    heldRequests.delete(key);
  }
});

test('plan mode chosen with a new chat\'s first message is the chat\'s before its first turn', async () => {
  const made = await caller.sessions.createAndPrompt({accountId: 0, model: MODEL, planMode: true, message: user('Plan it first.')});
  assert.deepEqual(await caller.models.providerCliPlan({accountId: 0, sessionId: made.session?.id ?? made.id}), {on: true});
  const plain = await caller.sessions.createAndPrompt({accountId: 0, model: MODEL, message: user('Just do it.')});
  assert.deepEqual(await caller.models.providerCliPlan({accountId: 0, sessionId: plain.session?.id ?? plain.id}), {on: false});
});

test('a chat that runs has its task folder with artifacts/ (the native host refuses a chat without one)', async () => {
  const made = await caller.sessions.createAndPrompt({accountId: 0, model: MODEL, message: user('Reply with one word.')});
  const id = made.session?.id ?? made.id, folder = path.join(server.home, 'task/u/0/sessions', id, 'artifacts');
  await until(async () => { try { return statSync(folder).isDirectory(); } catch { return false; } }, 'the task folder');
  // Recursive mkdir applies the caller’s umask to each new directory.
  assert.equal(statSync(path.dirname(folder)).mode & 0o777, 0o755 & ~process.umask());
});

test('a remote task request starts one chat and one turn across concurrent and later retries', async () => {
  const request = {accountId: 0, requestId: '72490556-9cc0-4be5-bf39-e3d50c429daa', model: MODEL, message: user('Answer this remote task once.')};
  const [first, concurrent] = await Promise.all([caller.sessions.createAndPrompt(request), caller.sessions.createAndPrompt(request)]);
  assert.equal(first.id, `r_${createHash('sha256').update(request.requestId).digest('base64url').slice(0, 19)}`);
  assert.equal(concurrent.id, first.id);
  await server.running.daemon.lifecycle.waitForIdle(0, first.id);
  const retried = await caller.sessions.createAndPrompt(request);
  assert.equal(retried.id, first.id);
  const rows = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, first.id)).map(row => row.msg);
  assert.equal(rows.filter(row => row.role === 'user').length, 1);
  assert.equal(rows.filter(row => row.role === 'assistant').length, 1);
  await assert.rejects(caller.sessions.createAndPrompt({...request, message: user('A different task.')}), /Request ID already belongs to another task/);
  await assert.rejects(caller.sessions.createAndPrompt({...request, requestId: 'not-a-uuid'}), /Invalid UUID/);
});

test('a remote create acknowledges a persisted prompt while its provider turn is still running', async () => {
  const prompt = 'Hold this remote turn after admission.';
  let release;
  heldRequests.set(prompt, new Promise(resolve => { release = resolve; }));
  let id;
  try {
    const made = await caller.sessions.createAndPrompt({accountId: 0, requestId: '8e9775d2-4e11-44ea-8432-9786e17b5a15', model: MODEL, message: user(prompt)});
    id = made.id;
    const rows = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg);
    assert.deepEqual(rows.filter(row => row.role === 'turn-lifecycle' || row.role === 'user').map(row => row.role), ['turn-lifecycle', 'user']);
    assert.equal(rows.find(row => row.role === 'user').content[0].text, prompt);
    assert.equal(rows.some(row => row.role === 'assistant'), false, 'provider completion is separate from admission');
  } finally {
    release();
    heldRequests.delete(prompt);
  }
  await server.running.daemon.lifecycle.waitForIdle(0, id);
});

test('the user\'s compaction summarises the earlier turn with their instructions and keeps the latest', async () => {
  await caller.settings.set({accountId: 0, key: 'compaction', value: {enabled: true, reserveTokens: 1024, keepRecentTokens: 1, thresholdPercent: 85, modelThresholdTokens: {}}});
  const made = await caller.sessions.createAndPrompt({accountId: 0, title: 'Long', model: MODEL, message: user(`Notes on the beds: ${'compost and mulch, '.repeat(200)}`)});
  const id = made.session?.id ?? made.id;
  await server.running.daemon.lifecycle.waitForIdle(0, id);
  await caller.sessions.steer({accountId: 0, sessionId: id, prompt: 'And the paths?'});
  await until(async () => (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).filter(row => row.msg.role === 'assistant').length === 2, 'the second reply');
  await server.running.daemon.lifecycle.waitForIdle(0, id);
  await caller.sessions.compact({accountId: 0, sessionId: id, instructions: 'Keep the bed sizes.'});
  const rows = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg);
  assert.equal(rows.find(row => row.role === 'compaction')?.summary, '## Goal\n- Short summary.');
  // The summary is the chat's next request: its own system prompt, the instruction last.
  const summary = asked.find(request => request.last.startsWith('Summarize the conversation above')), reply = asked.find(request => request.last === 'And the paths?');
  assert.match(summary.last, /Keep the bed sizes\./);
  assert.equal(summary.system, reply.system);
  assert.ok(summary.system.length > 0);
  assert.equal(summary.maxTokens, 1024);
});

test('compacting an empty chat says there is nothing to compact, as a precondition the page can name', async () => {
  const made = await caller.sessions.create({accountId: 0, model: MODEL});
  const refused = await caller.sessions.compact({accountId: 0, sessionId: made.session?.id ?? made.id}).catch(error => error);
  assert.deepEqual([refused.message, refused.code, refused.cause?.appCode], ['Nothing to compact (session too small)', 'PRECONDITION_FAILED', 'NOTHING_TO_COMPACT']);
});

test('Tidy Tabs: the plan is checked and empty groups dropped; a download gets a stem; both refused for another profile\'s account', async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'tidy-profile', boundAccountId: 0});
  await caller.settings.set({accountId: 0, key: 'defaultModel', value: MODEL});
  const request = {accountId: 0, requestId: '6f1d2c3b-1111-4a2b-8c3d-000000000001', profileId: 'tidy-profile'};
  const tabs = [{id: '1', title: 'Seed catalogue', origin: 'https://seeds.example.com'}, {id: '2', title: 'Compost ratios', origin: 'https://compost.example.com'}];
  assert.deepEqual(await caller.models.productivityPlan({...request, tabs}), {groups: [{title: 'Garden', tabIds: ['1', '2']}]});
  assert.deepEqual(await caller.models.downloadNameProposal({...request, filename: 'IMG_0001.pdf', mime: 'application/pdf', sourceHost: 'seeds.example.com'}), {stem: 'Spring seed catalogue'});
  await assert.rejects(caller.models.productivityPlan({...request, profileId: 'someone-else', tabs}), /The originating profile account changed/);
});

test('with no model of its own, Tidy Tabs is refused by code, so the worker can say "choose a provider" in its language', async () => {
  const fresh = await startTestDaemon(), freshApi = await fresh.running.api();
  try {
    const call = freshApi.core.createCallerFactory(freshApi.router)({honoCtx: undefined, clientKind: 'chromium'});
    fresh.running.daemon.data.accounts.ensureProfileAccount({profileId: 'tidy-profile', boundAccountId: 0});
    const tabs = [{id: '1', title: 'Seed catalogue', origin: 'https://seeds.example.com'}, {id: '2', title: 'Compost ratios', origin: 'https://compost.example.com'}];
    await assert.rejects(call.models.productivityPlan({accountId: 0, requestId: '6f1d2c3b-1111-4a2b-8c3d-000000000009', profileId: 'tidy-profile', tabs}),
      error => error.code === 'PRECONDITION_FAILED' && error.cause?.appCode === 'AUX_NO_OWN_PROVIDER' && error.message === 'Choose your own provider in Settings > Models to use Tidy Tabs.');
  } finally {
    await fresh.close();
  }
});

test('a plan that names an unknown tab, a tab twice or an empty title is refused', () => {
  const tabs = [{id: 'a', title: '', origin: ''}, {id: 'b', title: '', origin: ''}];
  for (const reply of ['not json', '{"groups":[{"title":"X","tabIds":["c"]}]}', '{"groups":[{"title":"X","tabIds":["a"]},{"title":"Y","tabIds":["a"]}]}', '{"groups":[{"title":"  ","tabIds":["a"]}]}'])
    assert.throws(() => validateTidyPlan(reply, tabs), /usable tab plan/, reply);
});

test('download names queue per account: one after another, each capped at 256 tokens; a cancelled one leaves before its model call; a second tab plan is refused', async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'queue-profile', boundAccountId: 0});
  await caller.settings.set({accountId: 0, key: 'defaultModel', value: MODEL});
  // Each name's answer waits 200 ms, so the queue's order shows in when each request reached the model.
  const fixture = globalThis.fetch, reached = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body), naming = JSON.stringify(body.messages).includes('Name a downloaded file');
    if (naming) {
      reached.push({at: Date.now(), file: JSON.parse(body.messages.at(-1).content.map?.(part => part.text).join('') ?? body.messages.at(-1).content).filename});
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return fixture(url, options);
  };
  try {
    const name = (requestId, filename) => caller.models.downloadNameProposal({accountId: 0, requestId, profileId: 'queue-profile', filename, mime: 'application/pdf', sourceHost: 'seeds.example.com'});
    const before = asked.length;
    const [first, second] = await Promise.all([name('6f1d2c3b-1111-4a2b-8c3d-0000000000a1', 'one.pdf'), name('6f1d2c3b-1111-4a2b-8c3d-0000000000a2', 'two.pdf')]);
    assert.deepEqual([first, second], [{stem: 'Spring seed catalogue'}, {stem: 'Spring seed catalogue'}]);
    assert.deepEqual(reached.map(entry => entry.file), ['one.pdf', 'two.pdf']);
    assert.ok(reached[1].at - reached[0].at >= 190, 'the second waited for the first');
    assert.ok(asked.slice(before).every(entry => entry.maxTokens === 256));
    reached.length = 0;
    const running = name('6f1d2c3b-1111-4a2b-8c3d-0000000000a3', 'three.pdf'), waiting = name('6f1d2c3b-1111-4a2b-8c3d-0000000000a4', 'four.pdf');
    await caller.models.downloadNameCancel({accountId: 0, requestId: '6f1d2c3b-1111-4a2b-8c3d-0000000000a4', profileId: 'queue-profile'});
    await assert.rejects(waiting, /File review closed\./);
    assert.deepEqual(await running, {stem: 'Spring seed catalogue'});
    assert.deepEqual(reached.map(entry => entry.file), ['three.pdf'], 'the cancelled one never reached the model');
    const tabs = [{id: '1', title: 'Seed catalogue', origin: 'https://seeds.example.com'}, {id: '2', title: 'Compost ratios', origin: 'https://compost.example.com'}];
    const plan = request => caller.models.productivityPlan({accountId: 0, requestId: request, profileId: 'queue-profile', tabs});
    const [one, two] = await Promise.allSettled([plan('6f1d2c3b-1111-4a2b-8c3d-0000000000b1'), plan('6f1d2c3b-1111-4a2b-8c3d-0000000000b2')]);
    assert.equal(one.status, 'fulfilled');
    assert.match(String(two.reason?.message), /A tab organization request is already running for this profile\./);
  } finally {
    globalThis.fetch = fixture;
  }
});

test('oneShot raises tight token caps to ONE_SHOT_CALL.maxTokens for reasoning models like Muse Spark 1.3 Contributor', async () => {
  const {oneShot} = await import('../src/models/one-shot.ts');
  const seen = [];
  const muse = {id: 'muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor', provider: 'meta', api: 'openai-responses', baseUrl: 'https://api.meta.ai/v1',
    reasoning: true, availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'], input: ['text', 'image'], contextWindow: 1_048_576, maxTokens: 131_072};
  const plain = {...muse, id: 'plain-model', reasoning: false, availableThinkingLevels: undefined};
  const fakeModels = {
    resolve: async modelId => ({model: modelId === muse.id ? muse : plain, apiKey: 'test'}),
    streamSimple: (model, _context, options) => {
      seen.push({id: model.id, maxTokens: options.maxTokens, reasoning: options.reasoning});
      return {result: async () => ({stopReason: 'stop', content: [{type: 'text', text: 'Cloudflare stats'}]})};
    },
  };
  const reasoner = await oneShot(fakeModels, {provider: 'meta', modelId: muse.id}, {system: 'Title it', text: 'what are my cloudflare stats?', maxTokens: 96});
  const nonReasoner = await oneShot(fakeModels, {provider: 'meta', modelId: plain.id}, {system: 'Title it', text: 'what are my cloudflare stats?', maxTokens: 96});
  assert.deepEqual([reasoner.text, nonReasoner.text], ['Cloudflare stats', 'Cloudflare stats']);
  assert.deepEqual(seen, [
    {id: 'muse-spark-1.3-contributor', maxTokens: 512, reasoning: 'minimal'},
    {id: 'plain-model', maxTokens: 96, reasoning: undefined},
  ]);
});

test('small model review requests include the one-line diff and leave room for the response', async () => {
  const {inputTokens, oneShot} = await import('../src/models/one-shot.ts');
  const {REVIEW_GUIDE: system} = await import('../src/prompts/background.ts');
  const {reviewGuideRequest} = await import('../../../vendor/aux-daemon/namespaces/code-review-guide.mjs');
  const files = [{path: 'index.ts', status: 'modified', hunks: [{lines: [{right: 1, text: '+const answer = 42;'}]}]}];
  for (const contextWindow of [4096, 8192, 10000, 11000, 12000, 128000]) {
    const model = {id: 'test', api: 'openai-completions', provider: 'local', contextWindow, maxTokens: 4096, reasoning: false};
    let sent = false;
    await oneShot({
      resolve: async () => ({model}),
      streamSimple: (_model, context, options) => {
        sent = true;
        assert.match(JSON.stringify(context), /const answer = 42/);
        assert.ok(options.maxTokens > 0 && options.maxTokens <= model.maxTokens);
        assert.ok(options.maxTokens + Math.ceil(Buffer.byteLength(JSON.stringify(context)) / 3) <= contextWindow);
        return {result: async () => ({stopReason: 'stop', content: []})};
      },
    }, {provider: model.provider, modelId: model.id}, {
      system, text: resolved => reviewGuideRequest(files, 'The fix', inputTokens(resolved, system) * 3).json, maxTokens: 'fit',
    });
    assert.ok(sent);
  }
});
