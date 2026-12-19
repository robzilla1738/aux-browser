import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const load = file => import(new URL(`../src/${file}`, import.meta.url).href);
const [{createImageTool, imageStem, formatCost, MAX_INPUT_BYTES, READ_ONLY_REFUSAL, NO_IMAGE_MODEL, NOT_ALLOWED}, {chatToolset}, {createPermissions}, images, {Skills}, {descriptions}, {chatSkills}] = await Promise.all([
  load('tools/image.ts'), load('engine/toolset.ts'), load('engine/permissions.ts'), load('models/image-models.ts'), load('skills/skills.ts'),
  import(new URL('../../../vendor/aux-daemon/models/models-dev.mjs', import.meta.url).href), load('prompts/scans.ts')]);
const {default: snapshot} = await import(new URL('../../../vendor/aux-daemon/models/models-dev-snapshot.json', import.meta.url).href, {with: {type: 'json'}});

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-image-tool-')));
after(() => rmSync(home, {recursive: true, force: true}));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
const OTHER_PNG = Buffer.concat([PNG, Buffer.from([0])]), JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const OPENAI = {provider: 'openai', id: 'gpt-image-2', name: 'GPT Image 2', family: 'openai'}, XAI = {provider: 'xai', id: 'grok-imagine-image', name: 'Grok Imagine Image', family: 'xai'};
const GOOGLE = {provider: 'google', id: 'gemini-3.1-flash-image', name: 'Nano Banana 2', family: 'google'}, FLUX = {provider: 'vercel-ai-gateway', id: 'bfl/flux-3-image', name: 'FLUX 3 Image', family: 'gateway-images', perImage: 0.048};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
let chats = 0;
/** A chat's folder and the tool on it, with a stand-in provider that records what it was asked. */
function tool({model = OPENAI, reply = () => json({data: [{b64_json: PNG.toString('base64')}]}), access = 'guard', asksFirst = false, allow = true, timeoutMs, made = []} = {}) {
  const taskDir = path.join(home, 'task/u/0/sessions', `c${++chats}`), calls = [], cards = [], state = {made, access};
  mkdirSync(path.join(taskDir, 'attachments'), {recursive: true});
  const made_ = createImageTool({cwd: taskDir, taskDir, memoryDir: path.join(home, 'memory')}, {
    resolve: async () => model && {model, apiKey: 'KEY'}, access: () => state.access, asksFirst: () => asksFirst,
    ask: async (toolCallId, request) => (cards.push({toolCallId, ...request}), allow), made: () => state.made, remember: hashes => void (state.made = hashes),
    fetch: async (url, init) => (calls.push({url: String(url), headers: init.headers, body: JSON.parse(init.body), signal: init.signal}), reply(calls.length, init)), ...timeoutMs ? {timeoutMs} : {}});
  return {tool: made_, taskDir, calls, cards, state, run: (args, signal) => made_.execute('call-1', args, signal), artifacts: () => existsSync(path.join(taskDir, 'artifacts')) ? readdirSync(path.join(taskDir, 'artifacts')).sort() : []};
}
const textOf = result => result.content.map(part => part.text).join('\n');

test('a picture is saved as a new private file in artifacts/, named from the prompt, with the model and no cost a provider did not state', async () => {
  const chat = tool(), result = await chat.run({prompt: 'A red fox, in the snow!'});
  const file = path.join(chat.taskDir, 'artifacts/a-red-fox-in-the-snow.png');
  assert.deepEqual([chat.artifacts(), readFileSync(file).equals(PNG), statSync(file).mode & 0o777], [['a-red-fox-in-the-snow.png'], true, 0o600]);
  assert.equal(textOf(result), 'Saved 1 picture:\nartifacts/a-red-fox-in-the-snow.png (70B)\nModel: GPT Image 2 (OpenAI).\nThe user sees them with this turn’s files.');
  assert.deepEqual(result.details, {images: [{path: 'artifacts/a-red-fox-in-the-snow.png', mimeType: 'image/png', bytes: 70}], model: {provider: 'openai', modelId: 'gpt-image-2', name: 'GPT Image 2'}, providerName: 'OpenAI'});
  assert.deepEqual([chat.calls.length, chat.calls[0].url, chat.calls[0].body, chat.calls[0].headers.authorization], [1, 'https://api.openai.com/v1/images/generations', {model: 'gpt-image-2', prompt: 'A red fox, in the snow!', n: 1}, 'Bearer KEY']);
  // The same name again is a second file, never the first one written over; the given name is used as a stem only.
  await chat.run({prompt: 'A red fox, in the snow!'});
  await chat.run({prompt: 'x', name: '../../Escape Me.png'});
  assert.deepEqual(chat.artifacts(), ['a-red-fox-in-the-snow-2.png', 'a-red-fox-in-the-snow.png', 'escape-me-png.png']);
  assert.deepEqual([imageStem('***'), imageStem('Déjà vu'), formatCost(0.04), formatCost(0.035), formatCost(1.2), formatCost(0.0021)], ['image', 'deja-vu', '$0.04', '$0.035', '$1.20', '$0.0021']);
});

test('nothing is written through a link a command of the chat\'s left in its place', async () => {
  const chat = tool(), outside = path.join(home, 'outside.png'), elsewhere = path.join(home, 'elsewhere');
  mkdirSync(path.join(chat.taskDir, 'artifacts'));
  symlinkSync(outside, path.join(chat.taskDir, 'artifacts/fox.png'));
  await chat.run({prompt: 'x', name: 'fox'});
  assert.deepEqual([existsSync(outside), chat.artifacts()], [false, ['fox-2.png', 'fox.png']], 'the name under a link counts as taken');
  // The folder itself a link: not followed either.
  const linked = tool();
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(linked.taskDir, 'artifacts'));
  await assert.rejects(linked.run({prompt: 'x'}), /reached through a link/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('several pictures: one call where the provider counts, one call each where it does not; a reported cost and a list price', async () => {
  const b64 = PNG.toString('base64'), grok = tool({model: XAI, reply: () => json({data: [{b64_json: b64, mime_type: 'image/png'}, {b64_json: b64, mime_type: 'image/png'}], usage: {cost_in_usd_ticks: 400_000_000}})});
  const two = await grok.run({prompt: 'two foxes', count: 2, shape: 'landscape'});
  assert.deepEqual([grok.calls.length, grok.calls[0].body, grok.artifacts(), two.details.cost, two.details.costSource], [1, {model: 'grok-imagine-image', prompt: 'two foxes', n: 2, response_format: 'b64_json', aspect_ratio: '3:2'}, ['two-foxes-2.png', 'two-foxes.png'], 0.04, 'reported']);
  assert.match(textOf(two), /Model: Grok Imagine Image \(xAI\)\. Cost: \$0\.04\.\n/);
  const banana = tool({model: GOOGLE, reply: () => json({candidates: [{content: {parts: [{inlineData: {mimeType: 'image/png', data: b64}}]}}], usageMetadata: {promptTokenCount: 5, candidatesTokenCount: 1290}})});
  const three = await banana.run({prompt: 'three', count: 3});
  assert.deepEqual([banana.calls.length, banana.artifacts().length, three.details.usage, three.details.cost], [3, 3, {inputTokens: 15, outputTokens: 3870}, undefined]);
  // A gateway's list price stands in where its reply states no charge, and is said to be the list price; a shape it has no option for is said so.
  const flux = tool({model: FLUX}), listed = await flux.run({prompt: 'a', count: 2, shape: 'portrait'});
  assert.deepEqual([listed.details.cost, listed.details.costSource, flux.calls[0].body], [0.048, 'listed', {model: 'bfl/flux-3-image', prompt: 'a', n: 2, response_format: 'b64_json'}]);
  assert.match(textOf(listed), /Cost: \$0\.048 at the list price\.\nThe shape was not asked for: Vercel AI Gateway documents no shape option for this call\.\n1 of 2 did not come back\./);
  // One of several calls failing keeps what came, and says why the rest did not.
  const partial = tool({model: GOOGLE, reply: at => at === 2 ? json({error: {message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED'}}, 429) : json({candidates: [{content: {parts: [{inlineData: {mimeType: 'image/png', data: b64}}]}}]})});
  assert.match(textOf(await partial.run({prompt: 'p', count: 2})), /Saved 1 picture:[\s\S]*1 of 2 did not come back\. Google is limiting requests right now\./);
});

test('the limits: how many, how long a prompt, what may be passed, what is kept of a reply', async () => {
  const chat = tool();
  await assert.rejects(chat.run({prompt: 'x', count: 11}), /count is 1 to 10/);
  await assert.rejects(chat.run({prompt: '   '}), /The prompt is empty/);
  await assert.rejects(chat.run({prompt: 'x'.repeat(32_001)}), /32000 at most/);
  await assert.rejects(chat.run({prompt: 'x', images: Array.from({length: 17}, (_, at) => `p${at}`)}), /16 pictures to edit at most/);
  const big = path.join(chat.taskDir, 'attachments/big.png'), notes = path.join(chat.taskDir, 'attachments/notes.png'), link = path.join(chat.taskDir, 'attachments/link.png');
  writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(MAX_INPUT_BYTES)]));
  writeFileSync(notes, 'not a picture');
  symlinkSync(big, link);
  await assert.rejects(chat.run({prompt: 'x', images: ['attachments/big.png']}), /a picture to edit may be 8\.0MB at most/);
  await assert.rejects(chat.run({prompt: 'x', images: ['attachments/notes.png']}), /is not a PNG, JPEG or WebP picture/);
  await assert.rejects(chat.run({prompt: 'x', images: ['attachments/link.png']}), {code: 'ELOOP'});
  await assert.rejects(chat.run({prompt: 'x', images: ['attachments/../../../../escape.png']}), /Path escapes its folder/);
  assert.equal(chat.calls.length, 0, 'nothing was asked of the provider');
  // More pictures than asked for are not kept; a reply that is no picture is refused; a link in a reply is not fetched.
  const b64 = PNG.toString('base64'), generous = tool({reply: () => json({data: [{b64_json: b64}, {b64_json: b64}, {b64_json: b64}]})});
  await generous.run({prompt: 'one'});
  assert.deepEqual(generous.artifacts(), ['one.png']);
  await assert.rejects(tool({reply: () => json({data: [{b64_json: Buffer.from('<html>').toString('base64')}]})}).run({prompt: 'x'}), /returned something that is not a picture Aux can save/);
  await assert.rejects(tool({reply: () => json({data: [{url: 'https://example.com/a.png'}]})}).run({prompt: 'x'}), /OpenAI answered without a picture/);
  await assert.rejects(tool({reply: () => new Response('<html>busy</html>', {status: 200})}).run({prompt: 'x'}), /OpenAI returned a reply Aux could not read/);
});

test('an edit sends the passed pictures, and a JPEG as a JPEG', async () => {
  const chat = tool();
  writeFileSync(path.join(chat.taskDir, 'attachments/photo.jpg'), JPEG);
  await chat.run({prompt: 'make it snow', images: ['attachments/photo.jpg']});
  assert.deepEqual([chat.calls[0].url, chat.calls[0].body.images], ['https://api.openai.com/v1/images/edits', [{image_url: `data:image/jpeg;base64,${JPEG.toString('base64')}`}]]);
});

test('Stop ends the request as Stop; the tool\'s own time limit and an unreachable provider say so in words', async () => {
  const stop = new AbortController();
  const hung = (_at, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const stopped = tool({reply: hung}), running = stopped.run({prompt: 'x'}, stop.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  stop.abort(new DOMException('Stopped', 'AbortError'));
  await assert.rejects(running, {name: 'AbortError'});
  assert.deepEqual([stopped.calls[0].signal.aborted, stopped.artifacts()], [true, []]);
  const slow = tool({reply: hung, timeoutMs: 30});
  await assert.rejects(slow.run({prompt: 'x'}), /OpenAI did not answer within 0 seconds\. Try again, or choose another image model in Settings › Models\./);
  assert.equal(slow.calls[0].signal.aborted, true);
  await assert.rejects(tool({reply: () => { throw new TypeError('fetch failed'); }}).run({prompt: 'x'}), /Couldn’t reach OpenAI\. Check the network, then try again\./);
  // A call stopped before it began asks nothing.
  const before = tool(), already = new AbortController();
  already.abort(new DOMException('Stopped', 'AbortError'));
  await assert.rejects(before.run({prompt: 'x'}, already.signal), {name: 'AbortError'});
  assert.equal(before.calls.length, 0);
});

test('a provider\'s refusal reads as the chat\'s own provider errors do, with its words', async () => {
  const failing = (status, body) => tool({reply: () => json(body, status)}).run({prompt: 'x'});
  await assert.rejects(failing(401, {error: {message: 'Incorrect API key provided.', code: 'invalid_api_key'}}), {message: 'OpenAI did not accept the API key (HTTP 401). Update the provider in Settings › Models. OpenAI said: Incorrect API key provided.'});
  await assert.rejects(failing(429, {error: {message: 'Rate limit reached'}}), /OpenAI is limiting requests right now\. Wait a moment and retry\./);
  await assert.rejects(failing(429, {error: {code: 'insufficient_quota', message: 'You exceeded your current quota'}}), /OpenAI is out of credits\. Add credits with them, or choose another image model/);
  await assert.rejects(failing(400, {error: {code: 'moderation_blocked', message: 'Rejected by the safety system'}}), /OpenAI refused this request under its content rules\./);
  await assert.rejects(failing(503, {}), /OpenAI returned a server error \(HTTP 503\)\. Try again in a few minutes\./);
  await assert.rejects(tool({model: GOOGLE, reply: () => json({candidates: [{content: {parts: []}, finishReason: 'IMAGE_SAFETY'}]})}).run({prompt: 'x'}), /Google made no picture: IMAGE_SAFETY/);
  await assert.rejects(tool({model: null}).run({prompt: 'x'}), {message: NO_IMAGE_MODEL});
  // The key never reaches a message.
  await assert.rejects(failing(401, {error: {message: 'bad'}}), error => !error.message.includes('KEY'));
});

test('Read only is refused; Ask before acting asks only for a picture that is neither the person\'s attachment nor the tool\'s own', async () => {
  const readOnly = tool({access: 'read-only'});
  await assert.rejects(readOnly.run({prompt: 'x'}), {message: READ_ONLY_REFUSAL});
  assert.equal(readOnly.calls.length, 0);
  // A chat turned Read only while a card waits is refused when the card is answered.
  const turned = tool({asksFirst: true});
  mkdirSync(path.join(turned.taskDir, 'tmp'));
  writeFileSync(path.join(turned.taskDir, 'tmp/page.png'), OTHER_PNG);
  const answered = turned.tool.execute('call-2', {prompt: 'x', images: ['tmp/page.png']});
  turned.state.access = 'read-only';
  await assert.rejects(answered, {message: READ_ONLY_REFUSAL});
  assert.equal(turned.calls.length, 0);
  const asking = tool({asksFirst: true}), place = file => path.join(asking.taskDir, file);
  mkdirSync(place('tmp'));
  writeFileSync(place('tmp/screenshot.png'), OTHER_PNG);
  writeFileSync(place('attachments/mine.png'), OTHER_PNG);
  // No picture passed, and the person's own attachment: no card.
  await asking.run({prompt: 'a fox'});
  await asking.run({prompt: 'edit mine', images: ['attachments/mine.png']});
  assert.deepEqual([asking.cards, asking.calls.length], [[], 2]);
  // What the tool made itself, wherever a copy of it lies: no card.
  writeFileSync(place('tmp/copy-of-result.png'), PNG);
  await asking.run({prompt: 'again', images: ['artifacts/a-fox.png', 'tmp/copy-of-result.png']});
  assert.deepEqual([asking.cards, asking.calls.length], [[], 3]);
  // A picture from anywhere else may hold a page's content: the card names it and where it would go.
  await asking.run({prompt: 'redraw this', images: ['attachments/mine.png', 'tmp/screenshot.png']});
  assert.deepEqual(asking.cards, [{toolCallId: 'call-1', prompt: 'redraw this', images: [realpathSync(place('tmp/screenshot.png'))], provider: 'OpenAI'}]);
  assert.equal(asking.calls.length, 4);
  // Declined: nothing is sent.
  const declined = tool({asksFirst: true, allow: false});
  mkdirSync(path.join(declined.taskDir, 'tmp'));
  writeFileSync(path.join(declined.taskDir, 'tmp/screenshot.png'), OTHER_PNG);
  await assert.rejects(declined.run({prompt: 'x', images: ['tmp/screenshot.png']}), {message: NOT_ALLOWED});
  assert.deepEqual([declined.calls.length, declined.cards.length], [0, 1]);
  // Without Ask before acting the same picture goes with no card.
  const acting = tool();
  mkdirSync(path.join(acting.taskDir, 'tmp'));
  writeFileSync(path.join(acting.taskDir, 'tmp/screenshot.png'), OTHER_PNG);
  await acting.run({prompt: 'x', images: ['tmp/screenshot.png']});
  assert.deepEqual([acting.cards.length, acting.calls.length], [0, 1]);
});

// ---- The toolset: which chats are offered the tool, and its card.
const account = path.join(home, 'task/u/0'), places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});
const chatIn = (mode, extra = {}) => ({id: `t${++chats}`, cwd: account, permissionMode: mode, permission: permissions.permissionForMode(mode, account, path.join(account, 'sessions/c'), account), ...extra});
const hostOf = (extra = {}) => ({...places, accountRoot: account, saveToolState() {}, images: {available: () => true, resolve: async () => ({model: OPENAI, apiKey: 'KEY'})},
  imageFetch: async () => json({data: [{b64_json: PNG.toString('base64')}]}), ...extra});
const offered = (chat, host = hostOf()) => chatToolset(chat, host).names.includes('generate_image');

test('the tool is offered to a chat of the person\'s own that may act, while a provider has an image model', () => {
  assert.deepEqual([offered(chatIn('guard')), offered(chatIn('full-access')), offered(chatIn('guard', {incognito: true})), offered(chatIn('guard', {routineId: 'r1', trigger: {type: 'routine'}}))], [true, true, true, true]);
  assert.deepEqual([offered(chatIn('guard', {parentId: 'p'})), offered(chatIn('guard', {parentId: 'p', routineId: 'r1', trigger: {type: 'routine'}}))], [true, true]);
  assert.deepEqual([offered(chatIn('read-only')), offered(chatIn('guard', {trigger: {type: 'onboarding'}})), offered(chatIn('guard'), hostOf({images: {available: () => false, resolve: async () => undefined}})), offered(chatIn('guard'), hostOf({images: undefined}))],
    [false, false, false, false]);
  // A channel chat for unpaired senders has no tools, this one included, and the gate refuses a call that reaches it; a paired principal's has it.
  const unpaired = chatToolset(chatIn('guard', {harnessId: 'channel', trigger: {type: 'channel', unpaired: true}}), hostOf());
  assert.deepEqual([unpaired.names, unpaired.permit({tool: 'generate_image', args: {prompt: 'x'}}).verdict], [[], 'deny']);
  assert.equal(offered(chatIn('guard', {harnessId: 'channel', trigger: {type: 'channel'}})), true);
  // It keeps its place after the recorded tools, so their order is as it was.
  const names = chatToolset(chatIn('guard'), hostOf()).names;
  assert.deepEqual([names.at(-1), names.filter(name => name !== 'generate_image')], ['generate_image', chatToolset(chatIn('guard'), hostOf({images: undefined})).names]);
});

test('in the toolset: a chat that turns Read only is refused at the gate and at the call; the card offers Do not ask again and persists the grant; the made pictures are kept in its tool state', async () => {
  const saved = [], asked = [], savedPermissions = [], chat = chatIn('guard', {runtimeConfig: {finalConfirm: true}}), toolset = chatToolset(chat, hostOf({saveToolState: changed => saved.push(changed), savePermission: next => savedPermissions.push(next)}));
  let answer = {verdict: 'deny'};
  toolset.bind({suspend: async (kind, toolCallId, request, options) => (asked.push([kind, toolCallId, request, !!options?.signal]), answer)});
  const image = toolset.tools.find(each => each.name === 'generate_image'), taskDir = path.join(account, 'sessions', chat.id);
  mkdirSync(path.join(taskDir, 'tmp'), {recursive: true});
  writeFileSync(path.join(taskDir, 'tmp/shot.png'), OTHER_PNG);
  const signal = new AbortController().signal;
  await assert.rejects(image.execute('call-9', {prompt: 'redraw', images: ['tmp/shot.png']}, signal), {message: NOT_ALLOWED});
  assert.deepEqual(asked, [['approval', 'call-9', {scope: {type: 'tool', tool: 'generate_image', args: {prompt: 'redraw', images: [path.join(taskDir, 'tmp/shot.png')], provider: 'OpenAI'}}}, true]]);
  answer = {verdict: 'allow'};
  const result = await image.execute('call-10', {prompt: 'redraw', images: ['tmp/shot.png']}, signal);
  assert.deepEqual([result.details.images[0].path, saved.at(-1).images.length, asked.length], ['artifacts/redraw.png', 1, 2]);
  // Its own result again: no card.
  await image.execute('call-11', {prompt: 'again', images: ['artifacts/redraw.png']}, signal);
  assert.equal(asked.length, 2);
  // Approving with always persists a lasting tool grant so subsequent unowned images skip the card.
  writeFileSync(path.join(taskDir, 'tmp/shot2.png'), OTHER_PNG);
  answer = {verdict: 'allow', always: true};
  await image.execute('call-11b', {prompt: 'third', images: ['tmp/shot2.png']}, signal);
  assert.equal(asked.length, 3);
  assert.ok(savedPermissions.at(-1)?.rules?.approved?.some(rule => rule.type === 'tool' && rule.tool === 'generate_image'));
  writeFileSync(path.join(taskDir, 'tmp/shot3.png'), OTHER_PNG);
  await image.execute('call-11c', {prompt: 'fourth', images: ['tmp/shot3.png']}, signal);
  assert.equal(asked.length, 3, 'approved tool rule skips prompting again');
  // A routine has nobody to ask: no card is raised for it.
  const routine = chatIn('guard', {routineId: 'r', trigger: {type: 'routine'}, runtimeConfig: {finalConfirm: true}}), unattended = chatToolset(routine, hostOf());
  unattended.bind({suspend: async () => { throw new Error('no card'); }});
  mkdirSync(path.join(account, 'sessions', routine.id, 'tmp'), {recursive: true});
  writeFileSync(path.join(account, 'sessions', routine.id, 'tmp/shot.png'), OTHER_PNG);
  await unattended.tools.find(each => each.name === 'generate_image').execute('call-12', {prompt: 'r', images: ['tmp/shot.png']}, signal);
  // Read only while loaded.
  assert.equal(toolset.permit({tool: 'generate_image', args: {prompt: 'x'}}).verdict, 'allow');
  toolset.policy({permissionMode: 'read-only'});
  assert.equal(toolset.permit({tool: 'generate_image', args: {prompt: 'x'}}).verdict, 'deny');
  await assert.rejects(image.execute('call-13', {prompt: 'x'}, signal), {message: READ_ONLY_REFUSAL});
});

// ---- Image models.
test('a direct provider\'s image models are the ones models.dev describes as such, a deprecated one kept and marked; the reader keeps their facts and no chat model gains any', () => {
  const read = descriptions({openai: {models: {
    'gpt-image-2': {name: 'GPT Image 2', type: 'image', release_date: '2026-04-21', modalities: {input: ['text', 'image'], output: ['image']}},
    'gpt-image-1': {name: 'GPT Image 1', type: 'image', status: 'deprecated', release_date: '2025-04-23', modalities: {input: ['text', 'image'], output: ['image']}},
    'text-only-image': {name: 'Text to image', type: 'image', modalities: {input: ['text'], output: ['image']}},
    'tts-1': {name: 'TTS', type: 'speech', modalities: {input: ['text'], output: ['audio']}},
    'gpt-6': {name: 'GPT-6', modalities: {input: ['text', 'image'], output: ['text']}, limit: {context: 400000, output: 128000}}}}});
  assert.deepEqual([read.openai['gpt-image-2'], read.openai['tts-1'], 'image' in read.openai['gpt-6']],
    [{notChat: true, image: {name: 'GPT Image 2', releaseDate: '2026-04-21', edits: true}}, {notChat: true}, false]);
  const current = {provider: 'openai', id: 'gpt-image-2', name: 'GPT Image 2', family: 'openai', edits: true, released: Date.parse('2026-04-21')};
  const deprecated = {provider: 'openai', id: 'gpt-image-1', name: 'GPT Image 1', family: 'openai', edits: true, released: Date.parse('2025-04-23'), deprecated: true};
  const textOnly = {provider: 'openai', id: 'text-only-image', name: 'Text to image', family: 'openai', edits: false};
  assert.deepEqual(images.describedImageModels('openai', read.openai), [current, deprecated, textOnly]);
  assert.deepEqual(images.describedImageModels('anthropic', read.openai), [], 'a provider with no image family has none');
  // The bundled snapshot has image models for the three direct providers.
  for (const provider of ['openai', 'google', 'xai']) assert.ok(images.describedImageModels(provider, snapshot.providers[provider]).length > 0, provider);
});

test('an image model models.dev has dropped stays while the provider\'s own list has it, or while that list is unread; a deprecated one is the default only with nothing current', () => {
  const read = descriptions({openai: {models: {
    'gpt-image-2': {name: 'GPT Image 2', type: 'image', status: 'deprecated', release_date: '2026-04-21', modalities: {input: ['text', 'image'], output: ['image']}}}}}).openai;
  const floor = descriptions({openai: {models: {
    'gpt-image-2': {name: 'GPT Image 2', type: 'image', release_date: '2026-04-21', modalities: {input: ['text', 'image'], output: ['image']}},
    'gpt-image-1.5': {name: 'GPT Image 1.5', type: 'image', release_date: '2025-11-20', modalities: {input: ['text', 'image'], output: ['image']}},
    'gpt-image-1-mini': {name: 'GPT Image 1 Mini', type: 'image', release_date: '2025-10-06', modalities: {input: ['text', 'image'], output: ['image']}}}}}).openai;
  const ids = models => models.map(model => `${model.id}${model.deprecated ? ' (deprecated)' : ''}`);
  // Unverified: the snapshot's own are kept with what it said of them; the live catalog's word wins where it has one.
  const unread = images.describedImageModels('openai', read, floor);
  assert.deepEqual(ids(unread), ['gpt-image-2 (deprecated)', 'gpt-image-1.5', 'gpt-image-1-mini']);
  assert.equal(unread.find(model => model.id === 'gpt-image-1.5').name, 'GPT Image 1.5');
  // Checked against the provider's list: what it still serves stays, what it no longer lists goes; models.dev's own stays.
  assert.deepEqual(ids(images.describedImageModels('openai', read, floor, ['gpt-image-1.5', 'gpt-4o'])), ['gpt-image-2 (deprecated)', 'gpt-image-1.5']);
  assert.equal(images.preferredImageModel(unread).id, 'gpt-image-1.5', 'a current one before the deprecated one');
  assert.equal(images.preferredImageModel(images.describedImageModels('openai', read)).id, 'gpt-image-2', 'with nothing current, the deprecated one');
  // The bundled snapshot still holds OpenAI's image models models.dev has dropped since.
  assert.ok(images.describedImageModels('openai', {}, snapshot.providers.openai).some(model => model.id === 'gpt-image-1.5'));
});

test('a gateway\'s image models come from its own list: Vercel\'s image models and its chat models that draw, OpenRouter\'s image list', () => {
  const vercel = images.vercelImageModels({data: [
    {id: 'bfl/flux-3-image', name: 'FLUX 3 Image', type: 'image', released: 1791158400, modalities: {input: ['text'], output: ['image']}, pricing: {image: '0.048'}},
    {id: 'google/gemini-3.1-flash-image', name: 'Nano Banana 2', type: 'language', released: 1779926400, tags: ['image-generation', 'vision'], modalities: {input: ['text', 'image'], output: ['text', 'image']}, pricing: {input: '0.0000005'}},
    {id: 'quiverai/arrow-2', name: 'Arrow 2', type: 'language', tags: ['tool-use'], modalities: {input: ['text', 'image'], output: ['text', 'image']}},
    {id: 'openai/gpt-6', name: 'GPT-6', type: 'language', modalities: {input: ['text'], output: ['text']}}, {id: 'google/veo', type: 'video'}, {id: 'bad id', type: 'image'}, null]});
  assert.deepEqual(vercel, [{provider: 'vercel-ai-gateway', id: 'bfl/flux-3-image', name: 'FLUX 3 Image', family: 'gateway-images', released: 1791158400000, perImage: 0.048},
    {provider: 'vercel-ai-gateway', id: 'google/gemini-3.1-flash-image', name: 'Nano Banana 2', family: 'gateway-chat', edits: true, released: 1779926400000}]);
  assert.deepEqual(images.openRouterImageModels({data: [{id: 'openai/gpt-image-2', name: 'OpenAI: GPT Image 2', created: 1776729600, architecture: {input_modalities: ['text', 'image'], output_modalities: ['image']}},
    {id: 'openai/gpt-6', architecture: {output_modalities: ['text']}}]}), [{provider: 'openrouter', id: 'openai/gpt-image-2', name: 'OpenAI: GPT Image 2', family: 'openrouter', edits: true, released: 1776729600000}]);
  assert.deepEqual([images.vercelImageModels(undefined), images.openRouterImageModels({data: 'no'})], [[], []]);
});

test('the default image model: general, current, the standard tier, a directly connected lab\'s on a gateway; the person\'s choice while it can be used', () => {
  const at = date => Date.parse(date), model = (provider, id, released, name = id) => ({provider, id, name, family: 'openai', ...released ? {released: at(released)} : {}});
  const google = [model('google', 'gemini-3-pro-image', '2026-05-28', 'Nano Banana Pro'), model('google', 'gemini-3.1-flash-lite-image', '2026-06-30', 'Nano Banana 2 Lite'), model('google', 'gemini-3.1-flash-image', '2026-05-28', 'Nano Banana 2'),
    model('google', 'gemini-4-image-preview', '2026-10-01')];
  assert.equal(images.preferredImageModel(google).id, 'gemini-3.1-flash-image', 'not the preview, the small tier or the top one');
  const gateway = [model('vercel-ai-gateway', 'topaz/wonder-3.5', '2026-10-06'), model('vercel-ai-gateway', 'bfl/flux-3-image', '2026-10-05'), model('vercel-ai-gateway', 'openai/gpt-image-1-mini', '2025-10-06'),
    model('vercel-ai-gateway', 'openai/gpt-image-2', '2026-04-21'), model('vercel-ai-gateway', 'openai/gpt-image-2.6-flare', '2026-11-01'), model('vercel-ai-gateway', 'openai/gpt-image-2.6-flare-20261101', '2026-11-01'), model('vercel-ai-gateway', 'google/gemini-3.1-flash-image', '2026-05-28')];
  assert.equal(images.preferredImageModel(gateway).id, 'openai/gpt-image-2.6-flare', 'the first lab\'s newest, its alias before the dated snapshot');
  assert.equal(images.preferredImageModel(gateway.filter(each => !each.id.startsWith('openai/') && !each.id.startsWith('google/'))).id, 'topaz/wonder-3.5', 'with no such lab, the newest general model');
  assert.equal(images.preferredImageModel([model('xai', 'grok-imagine-image', '2026-01-28'), model('xai', 'grok-imagine-image-2.0', '2026-08-07')]).id, 'grok-imagine-image-2.0');
  assert.equal(images.preferredImageModel([model('xai', 'only-fast', undefined)]).id, 'only-fast', 'with nothing left, the list\'s first');
  assert.equal(images.preferredImageModel([]), undefined);
  const available = [...gateway, ...google];
  assert.equal(images.chosenImageModel(available, null).id, 'gemini-3.1-flash-image', 'the first image provider in order that has a model');
  assert.equal(images.chosenImageModel(available, {provider: 'vercel-ai-gateway', modelId: 'bfl/flux-3-image'}).id, 'bfl/flux-3-image');
  assert.equal(images.chosenImageModel(available, {provider: 'openai', modelId: 'gpt-image-2'}).id, 'gemini-3.1-flash-image', 'a choice whose provider is gone falls back to the default');
  assert.equal(images.chosenImageModel([], null), undefined);
});

// ---- The skill.
test('the image-generation skill is offered with the tool and withheld without it; its text is the tool\'s', async () => {
  const root = path.join(home, 'skills-account'), builtin = path.join(root, 'skills/builtin/imagegen');
  mkdirSync(builtin, {recursive: true});
  const body = readFileSync(new URL('../../../vendor/aux-skills/builtin/imagegen/SKILL.md', import.meta.url), 'utf8');
  writeFileSync(path.join(builtin, 'SKILL.md'), body);
  const named = async options => (await new Skills([path.join(root, 'skills')], {platform: 'mac', ...options}).list()).map(skill => skill.name);
  assert.deepEqual([await named({imageTool: true}), await named({imageTool: false}), await named({})], [['Image Generation'], [], []]);
  const inChat = async imageTool => (await chatSkills({taskRoot: root, incognito: false, setting: () => undefined, imageTool})).map(skill => skill.name);
  assert.deepEqual([await inChat(true), await inChat(false), await inChat(undefined)], [['Image Generation'], [], []]);
  for (const said of ['generate_image', '`images`', 'up to 3', '8 MB', 'up to 4', 'square, landscape or portrait', 'artifacts/', 'Read only']) assert.ok(body.includes(said), said);
});
