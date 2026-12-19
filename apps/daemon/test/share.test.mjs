// Sharing a chat, what the recorded cases do not reach (build-index.md S9, "What is left out or trimmed" and the
// refusals): the text a reply keeps, folding without tools, the 50,000,000-character trim, and an incognito chat refused.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {plainService} from './helpers.mjs';

await plainService();

const {fitSharedMessages, sessionSharing, SHARE_TEXT, toSharedMessages} = await import('../src/sync/share.ts');
const accessToken = async () => ({token: 't'});
const reply = (content, timestamp) => ({role: 'assistant', content, timestamp});

test('a reply keeps its text without the function-call mark or system messages; replies without tools fold into one, blank-line apart', () => {
  const messages = toSharedMessages([
    {role: 'user', content: [{type: 'text', text: '  Plan the beds  '}, {type: 'text', text: 'please'}], timestamp: 1},
    reply([{type: 'text', text: 'First<has_function_call> <system-message>hidden</system-message>part.'}], 2),
    {role: 'system-message', content: 'not shared', timestamp: 3},
    reply([{type: 'text', text: 'Second part.'}], 9),
    reply([], 10),
    {role: 'user', content: '   ', timestamp: 11},
  ]);
  assert.deepEqual(messages, [
    {role: 'user', content: 'Plan the beds  \n\nplease', timestamp: 1},
    {role: 'assistant', content: 'First part.\n\nSecond part.', tools: [], timestamp: 2, elapsedMs: 7},
  ]);
});

test('a share carries the conversation and no tool input, output, details or screenshot, unless tools are asked for', async () => {
  const rows = [
    {role: 'user', content: 'Find the logo', timestamp: 1},
    reply([{type: 'text', text: 'Looking.'}, {type: 'toolCall', id: 'a', name: 'repl', arguments: {code: 'SECRET_INPUT'}}], 2),
    {role: 'toolResult', toolCallId: 'a', content: [{type: 'text', text: 'SECRET_OUTPUT'}, {type: 'image', data: 'SECRET_IMAGE', mimeType: 'image/png'}], details: {currentUrl: 'https://secret.example/'}, timestamp: 5},
    reply([{type: 'toolCall', id: 'b', name: 'read_file', arguments: {path: 'SECRET_PATH'}}], 6),
    {role: 'toolResult', toolCallId: 'b', content: [{type: 'text', text: 'SECRET_FILE'}], isError: true, timestamp: 7},
    reply([{type: 'text', text: 'Here it is.'}], 8),
  ];
  const plain = toSharedMessages(rows);
  assert.deepEqual(plain, [
    {role: 'user', content: 'Find the logo', timestamp: 1},
    {role: 'assistant', content: 'Looking.\n\nHere it is.', tools: [], timestamp: 2, elapsedMs: 6},
  ]);
  assert.doesNotMatch(JSON.stringify(plain), /SECRET|repl|read_file/);
  // A turn that only called tools has nothing to show; one that also spoke keeps when it began and how long it ran.
  assert.deepEqual(toSharedMessages(rows.slice(3, 5)), []);
  assert.deepEqual(toSharedMessages(rows.slice(3)), [{role: 'assistant', content: 'Here it is.', tools: [], timestamp: 6, elapsedMs: 2}]);
  const [, full] = toSharedMessages(rows, {tools: true});
  assert.deepEqual(full.tools.map(tool => [tool.name, tool.input, tool.output, tool.images.length, tool.isError]),
    [['repl', {code: 'SECRET_INPUT'}, 'SECRET_OUTPUT', 1, false], ['read_file', {path: 'SECRET_PATH'}, 'SECRET_FILE', 0, true]]);
  assert.deepEqual(full.runItems.map(item => item.type), ['text', 'tool', 'tool']);
  assert.equal(full.content, 'Here it is.');
  // What is sent: nothing of the tools by default.
  const sent = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => (sent.push(String(options.body)), Response.json({id: 'share-1'}));
  try {
    const sharing = sessionSharing({accessToken, account: () => ({id: 0}), chat: () => ({id: 'c1', title: 'T'}), messages: async () => rows, awaited: work => work()});
    assert.deepEqual(await sharing.publishSharedSession(0, 'c1'), {id: 'share-1', url: 'https://share.withaux.com/s/share-1'});
    await sharing.publishSharedSession(0, 'c1', {tools: true});
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.doesNotMatch(sent[0], /SECRET|repl|read_file/);
  assert.deepEqual(JSON.parse(sent[0]).messages, plain);
  assert.match(sent[1], /SECRET_INPUT.*SECRET_OUTPUT.*SECRET_IMAGE/s);
});

test('over 50,000,000 characters, tool images go first, oldest first; then whole messages from the start', () => {
  const image = 'A'.repeat(1_999_999), tool = n => ({name: `t${n}`, input: {}, output: '', images: [{data: image, mimeType: 'image/png'}], isError: false});
  const turn = (n, tools) => ({role: 'assistant', content: 'x', tools: Array.from({length: tools}, (_, index) => tool(n * 13 + index)), timestamp: n, elapsedMs: 0});
  // 25 images of 1,999,999 characters, the two texts and each tool's input `{}`: 50,000,027, so one image goes.
  const fitted = fitSharedMessages([turn(0, 12), turn(1, 13)]);
  assert.equal(fitted.length, 2, 'dropping images was enough');
  assert.deepEqual(fitted.map(message => message.tools.filter(entry => entry.images.length).length), [11, 13], 'one image went, from the oldest tool');
  assert.equal(fitted[0].tools[0].images.length, 0, 'the first tool\'s');
  const text = {role: 'user', content: 'y'.repeat(30_000_000), timestamp: 0};
  assert.deepEqual(fitSharedMessages([text, {...text, timestamp: 1}]).map(message => message.timestamp), [1], 'the oldest message went');
});

test('an incognito chat is refused before anything is sent', async () => {
  const sharing = sessionSharing({accessToken, account: () => ({id: 0}), chat: () => ({id: 'c1', title: 'Secret', incognito: true}), messages: async () => [],
    awaited: work => work()});
  await assert.rejects(sharing.publishSharedSession(0, 'c1'), {code: 'BAD_REQUEST', message: SHARE_TEXT.incognito});
});

test('a body of exactly 3,500,000 bytes is posted as it is; one byte more goes up as a private upload', async () => {
  const routes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    routes.push(`${options.method} ${new URL(String(url)).pathname}`);
    return Response.json({id: 'not-a-uuid'});
  };
  try {
    for (const size of [3_500_000, 3_500_001]) {
      // User messages of 90,000 characters (each is cut at 100,000), the last one sized so the whole body is `size` bytes.
      const rows = Array.from({length: 38}, () => ({role: 'user', content: 'x'.repeat(90_000), timestamp: 1})), last = {role: 'user', content: 'x', timestamp: 1};
      const length = () => JSON.stringify({sourceSessionId: 'c1', title: 'T', messages: toSharedMessages([...rows, last])}).length;
      last.content = 'x'.repeat(1 + size - length());
      assert.equal(length(), size);
      const sharing = sessionSharing({accessToken, account: () => ({id: 0}), chat: () => ({id: 'c1', title: 'T'}),
        messages: async () => [...rows, last], awaited: work => work()});
      await sharing.publishSharedSession(0, 'c1').catch(() => {});
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(routes, ['POST /shared-sessions', 'POST /attachments/intents']);
});
