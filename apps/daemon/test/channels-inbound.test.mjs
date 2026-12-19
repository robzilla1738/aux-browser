import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {ATTACHMENT_LIMITS, ATTACHMENT_TEXT, downloadTimeout, fetchPlatformFile, fetchTelegramFile, saveAttachments, storedName} from '../src/channels/attachments.ts';
import {CHANNEL_TEXT} from '../src/channels/pipeline.ts';
import {attachmentReference} from '../src/channels/platforms.ts';
import {storedAttachmentPath} from '../src/sync/chats.ts';
import {channel, DIRECT, OWNER, STRANGER} from './channels-harness.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-channel-files-'));
after(() => rmSync(scratch, {recursive: true, force: true}));
const publicHost = async () => ['93.184.216.34'];
/** A fetch that answers from `routes` (address → a Response, or a function of the request) and records each request. */
const fetcher = (routes, seen = []) => Object.assign(async (url, options) => {
  seen.push([String(url), options.headers?.authorization ?? null, options.redirect]);
  const answer = routes[String(url)];
  if (!answer) throw new Error(`unexpected request to ${url}`);
  return typeof answer === 'function' ? answer() : answer;
}, {seen});
const redirect = to => new Response(null, {status: 302, headers: {location: to}});

test('a platform file is fetched only from that platform\'s file hosts, over https, to no private address, each redirect checked again', async () => {
  const good = 'https://cdn.discordapp.com/attachments/1/2/a.png', options = {limit: 100, resolve: publicHost};
  const fetched = fetcher({[good]: redirect('https://media.discordapp.net/a.png'), 'https://media.discordapp.net/a.png': new Response('bytes')});
  assert.equal((await fetchPlatformFile('discord', good, {...options, fetcher: fetched})).toString(), 'bytes');
  assert.deepEqual(fetched.seen, [[good, null, 'manual'], ['https://media.discordapp.net/a.png', null, 'manual']]);
  // Refused before any request: another scheme, another host (another platform's too), credentials in the address, no address at all.
  const none = fetcher({});
  for (const href of ['http://cdn.discordapp.com/a.png', 'https://evil.example/a.png', 'https://files.slack.com/a.png', 'https://user:pw@cdn.discordapp.com/a.png', 'file:///etc/passwd', 'not an address'])
    await assert.rejects(fetchPlatformFile('discord', href, {...options, fetcher: none}), {message: ATTACHMENT_TEXT.refused}, href);
  await assert.rejects(fetchPlatformFile('discord', good, {limit: 100, fetcher: none, resolve: async () => ['93.184.216.34', '10.0.0.8']}), {message: ATTACHMENT_TEXT.privateAddress});
  await assert.rejects(fetchPlatformFile('discord', good, {limit: 100, fetcher: none, resolve: async () => { throw new Error('ENOTFOUND'); }}), {message: ATTACHMENT_TEXT.privateAddress});
  assert.deepEqual(none.seen, []);
  // A redirect off the allowlist is refused where it leads, and a fourth redirect is one too many.
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: fetcher({[good]: redirect('https://evil.example/a.png')})}), {message: ATTACHMENT_TEXT.refused});
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: fetcher({[good]: () => redirect(good)})}), {message: ATTACHMENT_TEXT.redirects});
  // Too large, declared or real; a failure names its status and never the address.
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: fetcher({[good]: new Response('x', {headers: {'content-length': '101'}})})}), {message: ATTACHMENT_TEXT.perFile});
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: fetcher({[good]: new Response('x'.repeat(101))})}), {message: ATTACHMENT_TEXT.perFile});
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: fetcher({[good]: new Response('no', {status: 404})})}), {message: 'Attachment download failed (HTTP 404)'});
  await assert.rejects(fetchPlatformFile('discord', good, {...options, fetcher: async () => { throw Object.assign(new Error(`connect failed for ${good}`), {code: 'ECONNRESET'}); }}), {message: 'Attachment download failed (ECONNRESET)'});
  // Slack's files need the bot token; it goes to Slack's file hosts only.
  const slack = fetcher({'https://files.slack.com/files-pri/T1-F1/a.pdf': new Response('pdf')});
  await fetchPlatformFile('slack', 'https://files.slack.com/files-pri/T1-F1/a.pdf', {...options, token: 'xoxb-test', fetcher: slack});
  assert.deepEqual(slack.seen[0].slice(0, 2), ['https://files.slack.com/files-pri/T1-F1/a.pdf', 'Bearer xoxb-test']);
});

test('a Telegram file is asked for by its id with the bot token, which no error repeats', async () => {
  const token = '123456:test-token', asked = `https://api.telegram.org/bot${token}/getFile?file_id=F%201`, options = {limit: 100, resolve: publicHost};
  const fetched = fetcher({[asked]: Response.json({ok: true, result: {file_path: 'voice/file 7.oga', file_size: 5}}), [`https://api.telegram.org/file/bot${token}/voice/file%207.oga`]: new Response('audio')});
  assert.equal((await fetchTelegramFile(token, 'F 1', {...options, fetcher: fetched})).toString(), 'audio');
  for (const result of [{ok: false}, {ok: true, result: {}}, {ok: true, result: {file_path: '../../etc/passwd'}}, {ok: true, result: {file_path: 'a//b'}}]) {
    const failure = await fetchTelegramFile(token, 'F 1', {...options, fetcher: fetcher({[asked]: Response.json(result)})}).catch(error => error);
    assert.equal(failure.message, 'Attachment download failed (Telegram gave no file)');
  }
  await assert.rejects(fetchTelegramFile(token, 'F 1', {...options, fetcher: fetcher({[asked]: Response.json({ok: true, result: {file_path: 'a.bin', file_size: 101}})})}), {message: ATTACHMENT_TEXT.perFile});
  const refused = await fetchTelegramFile(token, 'F 1', {...options, fetcher: fetcher({[asked]: new Response('no', {status: 401})})}).catch(error => error);
  assert.deepEqual([refused.message, refused.message.includes(token)], ['Attachment download failed (HTTP 401)', false]);
});

test('attachments are saved under names Aux makes, in the chat\'s own attachments folder, within the limits', async () => {
  assert.deepEqual(['Q3 report (final).pdf', '../../.ssh/id_rsa', '....', undefined, `${'a'.repeat(200)}.png`].map(storedName), ['Q3reportfinal.pdf', 'id_rsa', 'file.bin', 'file.bin', 'a'.repeat(120)]);
  const folder = path.join(scratch, 'chat-a'), download = async attachment => Buffer.from(`bytes of ${attachment.name}`), direct = write => write();
  const saved = await saveAttachments(folder, [{name: '../notes.txt', mimeType: 'text/plain', size: 5}, {type: 'image'}], download, direct);
  assert.deepEqual(saved.map(file => [file.type, file.name, file.mimeType, /^\.\/attachments\/[0-9a-f-]{36}-(notes\.txt|file\.bin)$/.test(file.path), storedAttachmentPath(file.path) !== null]),
    [['file', 'notes.txt', 'text/plain', true, true], ['file', 'file.bin', 'application/octet-stream', true, true]]);
  assert.equal(readFileSync(path.join(folder, saved[0].path), 'utf8'), 'bytes of ../notes.txt');
  assert.deepEqual(readdirSync(scratch), ['chat-a'], 'nothing was written outside the chat\'s folder');
  // Every file is taken, as large as one attached on the Mac; a declared or a real size over it fails before anything is handed on.
  const many = await saveAttachments(path.join(scratch, 'chat-b'), Array.from({length: 25}, (_, index) => ({name: `${index}.txt`})), download, direct);
  assert.deepEqual([many.length, ATTACHMENT_LIMITS.fileBytes], [25, 100 * 1024 * 1024]);
  // A download's time grows with what it may hold.
  assert.deepEqual([downloadTimeout(1), downloadTimeout(50 * 1024 * 1024), downloadTimeout()], [31_000, 80_000, 130_000]);
  const none = async () => assert.fail('nothing is downloaded once a declared size is over');
  await assert.rejects(saveAttachments(folder, [{name: 'big.zip', size: ATTACHMENT_LIMITS.fileBytes + 1}], none, direct), {message: ATTACHMENT_TEXT.perFile});
  await assert.rejects(saveAttachments(folder, [{name: 'big.zip'}], async () => Buffer.alloc(ATTACHMENT_LIMITS.fileBytes + 1), direct), {message: ATTACHMENT_TEXT.perFile});
  // A link planted where the attachments folder goes is not followed.
  const planted = path.join(scratch, 'chat-c'), elsewhere = path.join(scratch, 'elsewhere');
  mkdirSync(planted);
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(planted, 'attachments'));
  await assert.rejects(saveAttachments(planted, [{name: 'a.txt'}], download, direct), /not a folder/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('a principal\'s attachments reach the agent as files of the chat; a voice note stays an audio file and is said to be one', async () => {
  const folder = path.join(scratch, 'chat-d'), asked = [];
  const {say, turns, framed, calls} = channel({folder: () => folder, transport: {download: async (attachment, options) => (asked.push([attachment, options.limit]), Buffer.from('bytes'))}});
  await say(OWNER, 'Summarise these.', {attachments: [{type: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 5, url: 'https://x'}, {type: 'audio', name: 'voice-note.ogg', mimeType: 'audio/ogg', fileId: 'F1', voice: true}]});
  const [, user] = turns[0].messages;
  assert.deepEqual(user.attachments.map(file => [file.type, file.name, file.mimeType]), [['file', 'report.pdf', 'application/pdf'], ['file', 'voice-note.ogg', 'audio/ogg']]);
  for (const file of user.attachments) assert.equal(readFileSync(path.join(folder, file.path), 'utf8'), 'bytes');
  assert.deepEqual([asked.map(([attachment]) => attachment.name), asked[0][1]], [['report.pdf', 'voice-note.ogg'], ATTACHMENT_LIMITS.fileBytes]);
  assert.deepEqual([framed[0].attachments, framed[0].voiceNotes, framed[0].unreadAttachments], [['report.pdf', 'voice-note.ogg'], ['voice-note.ogg'], []]);
  assert.deepEqual(calls.filter(([name]) => name === 'react').map(([, , emoji]) => emoji), ['eyes', 'check']);
});

test('an unpaired sender\'s files are not fetched: their chat is told the names and nothing is written', async () => {
  const folder = path.join(scratch, 'chat-e');
  const {say, turns, framed} = channel({folder: () => folder, transport: {download: async () => assert.fail('an unpaired sender\'s file was fetched')}});
  await say(STRANGER, 'Open this.', {conversation: DIRECT, attachments: [{type: 'file', name: 'payload.pdf', size: 5, url: 'https://x'}, {type: 'audio', name: 'voice-note.ogg', voice: true}]});
  assert.equal('attachments' in turns[0].messages[1], false);
  assert.deepEqual([framed[0].attachments, framed[0].voiceNotes, framed[0].unreadAttachments], [[], [], ['payload.pdf', 'voice-note.ogg']]);
  assert.throws(() => readdirSync(folder), {code: 'ENOENT'});
});

test('a file that cannot be read stops the message: one plain line in the channel, the reaction taken back, and no run', async () => {
  for (const [transport, attachment, reason] of [[{download: async () => { throw new Error('Attachment download failed (HTTP 403)'); }}, {name: 'a.pdf'}, 'Attachment download failed (HTTP 403)'],
    [{download: async () => Buffer.from('x')}, {name: 'big.zip', size: ATTACHMENT_LIMITS.fileBytes + 1}, ATTACHMENT_TEXT.perFile], [{}, {name: 'a.pdf'}, ATTACHMENT_TEXT.unavailable]]) {
    const {say, runs, posted, calls} = channel({folder: () => path.join(scratch, 'chat-f'), transport});
    await say(OWNER, 'Read this.', {attachments: [attachment], failing: [reason]});
    assert.deepEqual([runs, posted, calls.map(([name, , emoji]) => [name, emoji])], [[], [CHANNEL_TEXT.attachmentsFailed(1, reason)], [['react', 'eyes'], ['unreact', 'eyes']]]);
  }
});

test('a message\'s attachment reference keeps no address that holds a secret, and marks a voice note', () => {
  const fetchData = async () => Buffer.alloc(0);
  // Telegram: the file's id only (its address is made with the bot token at download time); a voice note has no name of its own.
  assert.deepEqual(attachmentReference('telegram', {type: 'audio', mimeType: 'audio/ogg', size: 9, fetchMetadata: {fileId: 'F1'}, url: 'https://api.telegram.org/file/bot123:secret/voice.oga', fetchData}),
    {type: 'audio', name: 'voice-note.ogg', mimeType: 'audio/ogg', size: 9, fileId: 'F1', voice: true});
  assert.deepEqual(attachmentReference('telegram', {type: 'audio', name: 'song.mp3', fetchMetadata: {fileId: 'F2'}}), {type: 'audio', name: 'song.mp3', fileId: 'F2'});
  assert.deepEqual(attachmentReference('discord', {type: 'audio', name: 'voice-message.ogg', url: 'https://cdn.discordapp.com/a/voice-message.ogg'}), {type: 'audio', name: 'voice-message.ogg', url: 'https://cdn.discordapp.com/a/voice-message.ogg', voice: true});
  assert.deepEqual(attachmentReference('slack', {type: 'audio', name: 'audio_message.webm', url: 'https://files.slack.com/a', fetchMetadata: {url: 'https://files.slack.com/b'}}), {type: 'audio', name: 'audio_message.webm', url: 'https://files.slack.com/b', voice: true});
  assert.deepEqual(attachmentReference('slack', {type: 'image', name: 'a.png', mimeType: 'image/png', size: 0, url: 'https://files.slack.com/a'}), {type: 'image', name: 'a.png', mimeType: 'image/png', size: 0, url: 'https://files.slack.com/a'});
});

const CHANNEL = {transportThreadId: 'discord:G1:C1', transportChannelId: 'discord:G1:C1', kind: 'group', isThread: false, title: 'general'};
const THREAD = {...CHANNEL, transportThreadId: 'discord:G1:C1:T9', isThread: true};

test('Discord: a message in a channel gets a reply thread, the conversation moves into it, and the thread takes the chat\'s title', async () => {
  const threads = [], named = [], targets = [];
  const {say, chats, conversations, db} = channel({platform: 'discord', realOutbox: true, run: ({chatId, reply, status}) => (chats.set(chatId, {...chats.get(chatId), title: 'Friday flights'}), reply('Booked.'), status('idle')), transport: {
    createThread: async (to, messageId) => (threads.push([to.transportThreadId, messageId]), {transportThreadId: `discord:G1:C1:T${threads.length}`}),
    nameThread: async (to, title) => void named.push([to.transportThreadId, title]), post: async (to, message) => (targets.push([to.transportThreadId, message.markdown]), {messageId: `m${targets.length}`})}});
  await say(OWNER, 'Book the flights.', {conversation: CHANNEL});
  assert.deepEqual([threads, named, targets], [[['discord:G1:C1', 'message-1']], [['discord:G1:C1:T1', 'Friday flights']], [['discord:G1:C1:T1', 'Booked.']]]);
  assert.deepEqual(conversations(), [{scope_key: 'channel:c1:discord:G1:T1', session_id: 'chat-1'}]);
  assert.equal(db.prepare('SELECT route_key FROM channel_conversations').get().route_key, `channel:c1:discord:G1:T1:conversation:${db.prepare('SELECT id FROM channel_conversations').get().id}`);
  assert.equal(chats.get('chat-1').channelRouteKey.startsWith('channel:c1:discord:G1:T1:conversation:'), true);
  // A message in that thread stays in it and its chat, with no new thread and no new name; the next channel message gets its own.
  await say(OWNER, 'And a hotel.', {conversation: {...CHANNEL, transportThreadId: 'discord:G1:C1:T1', isThread: true}});
  await say(OWNER, 'Something else.', {conversation: CHANNEL});
  assert.deepEqual([threads.length, named.length, targets.map(([thread]) => thread)], [2, 2, ['discord:G1:C1:T1', 'discord:G1:C1:T1', 'discord:G1:C1:T2']]);
  assert.deepEqual(conversations(), [{scope_key: 'channel:c1:discord:G1:T1', session_id: 'chat-1'}, {scope_key: 'channel:c1:discord:G1:T2', session_id: 'chat-2'}]);
});

test('Discord: no thread in a direct message or inside a thread; a thread that cannot be made leaves the reply in the channel', async () => {
  const threads = [], targets = [];
  const transport = {createThread: async to => { threads.push(to.transportThreadId); throw new Error('Missing Permissions'); }, post: async (to, message) => (targets.push(to.transportThreadId), {messageId: `m${targets.length}`})};
  const {say, conversations} = channel({platform: 'discord', realOutbox: true, transport});
  await say(OWNER, 'Hello.', {conversation: {transportThreadId: 'discord:@me:D1', transportChannelId: 'discord:@me:D1', kind: 'direct', isThread: false}});
  await say(OWNER, 'In a thread.', {conversation: THREAD});
  assert.deepEqual(threads, []);
  await say(OWNER, 'In the channel.', {conversation: CHANNEL, failing: ['Missing Permissions']});
  assert.deepEqual([threads, targets], [['discord:G1:C1'], ['discord:@me:D1', 'discord:G1:C1:T9', 'discord:G1:C1']]);
  assert.equal(conversations().at(-1).scope_key, 'channel:c1:discord:G1:C1');
  // An unpaired sender's conversation stays theirs in its thread.
  const open = channel({platform: 'discord', transport: {createThread: async () => ({transportThreadId: 'discord:G1:C1:T5'})}});
  await open.say(STRANGER, 'Hello.', {conversation: CHANNEL});
  assert.deepEqual(open.conversations(), [{scope_key: 'channel:c1:discord:G1:T5:unpaired', session_id: 'chat-1'}]);
});
