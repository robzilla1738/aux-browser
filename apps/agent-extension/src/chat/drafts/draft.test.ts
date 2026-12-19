import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {DRAFT_FENCES, draftFence, draftOf, isBlank, readJson} from './draft.ts';
import {postLength} from './post-length.ts';

const partialJson = (text: string) => readJson(text)?.value;

const POST = '{"profile":{"authorName":"Alex Rivera","handle":"demo_writer"},"body":"You type “git.”\\n\\nDo you mean the GitHub tab you already have open, the Git docs, or a web search?\\n\\nHow it works 👇\\nhttps://withaux.com/notes/launcher"}';

test('the post from the report is a card: author, handle, the words with their line breaks, and what Copy takes', () => {
  const draft = draftOf('x-tweet-draft', POST)!;
  assert.equal(draft.kind, 'post');
  assert.deepEqual(draft.author, {name: 'Alex Rivera', handle: 'demo_writer', headline: undefined, avatarUrl: undefined});
  assert.equal(draft.body.split('\n\n')[1], 'Do you mean the GitHub tab you already have open, the Git docs, or a web search?');
  assert.equal(draft.limit, 280);
  assert.equal(draft.isBroken, false);
});

test('every fence the draft-preview skill names has a card, and the skill names no other', () => {
  const skill = readFileSync(new URL('../../../../../vendor/aux-skills/builtin/draft-preview/SKILL.md', import.meta.url), 'utf8');
  const named = [...skill.matchAll(/^\| `([a-z-]+)` \|/gm)].map(match => match[1]);
  assert.deepEqual(named.sort(), [...DRAFT_FENCES].sort());
  // Each example the skill gives is a whole card.
  const examples = [...skill.matchAll(/^```([a-z-]+)\n([\s\S]*?)\n```$/gm)];
  assert.ok(examples.length >= 3);
  for (const [, fence, code] of examples) {
    const draft = draftOf(draftFence(fence)!, code!);
    assert.ok(draft && !isBlank(draft) && draft.body, `${fence} draws a card with words`);
    assert.deepEqual(readJson(code!), {value: JSON.parse(code!), isBroken: false, isCutOff: false}, `${fence} is valid JSON`);
  }
});

test('a fence written another way finds its card; any other fence is code', () => {
  assert.equal(draftFence('X-Tweet-Draft'), 'x-tweet-draft');
  assert.equal(draftFence(' slack-message-draft '), 'slack-draft');
  assert.equal(draftFence('linkedin_message_draft'), 'linkedin-draft');
  assert.equal(draftFence('tweet-draft'), 'x-tweet-draft');
  assert.equal(draftFence('json'), undefined);
  assert.equal(draftFence(''), undefined);
});

test('JSON still arriving is read as far as it has come, never as raw text', () => {
  assert.deepEqual(partialJson('{"profile":{"authorName":"Rob'), {profile: {authorName: 'Rob'}});
  assert.deepEqual(partialJson('{"profile":{"authorName"'), {profile: {}});
  assert.deepEqual(partialJson('{"profile":{"authorName":"Alex Rivera","handle":"rc"},"bo'), {profile: {authorName: 'Alex Rivera', handle: 'rc'}});
  assert.deepEqual(partialJson('{"body":"Line one\\nLine tw'), {body: 'Line one\nLine tw'});
  assert.deepEqual(partialJson('{"body":"quote \\'), {body: 'quote '}, 'a lone backslash waits for what it escapes');
  assert.deepEqual(partialJson('{"body":"dash \\u20'), {body: 'dash '}, 'a \\u escape waits for its four digits');
  assert.deepEqual(partialJson('{"to":["a@b.co",'), {to: ['a@b.co']});
  assert.deepEqual(partialJson('{"stats":{"likes":12,"views":tr'), {stats: {likes: 12}});
  assert.deepEqual(partialJson('{'), {});
  assert.equal(partialJson('Just words'), undefined);
});

test('raw line breaks inside a string, as models write them, are read as line breaks', () => {
  assert.deepEqual(partialJson('{"body":"one\ntwo"}'), {body: 'one\ntwo'});
});

test('every partial state of the reported block is a card or a blank frame, with the words only growing', () => {
  let words = '';
  for (let end = 0; end <= POST.length; end++) {
    const draft = draftOf('x-tweet-draft', POST.slice(0, end));
    assert.ok(draft, `a card at ${end}`);
    assert.ok(!draft.body.includes('{') && !draft.body.includes('"profile"'), `no JSON in the words at ${end}`);
    assert.ok(draft.body.startsWith(words), `the words never go back at ${end}`);
    words = draft.body;
    if (end < 10) assert.ok(isBlank(draft), `nothing to show yet at ${end}`);
  }
  assert.equal(words, JSON.parse(POST).body);
});

test('variations: flat author fields, an @ in the handle, the words under another name, plain words in the fence', () => {
  const flat = draftOf('x-tweet-draft', '{"authorName":"Sam","handle":"@sam","text":"Hi"}')!;
  assert.equal(flat.author?.handle, 'sam');
  assert.equal(flat.body, 'Hi');
  assert.equal(draftOf('x-tweet-draft', '  Ship it.\n\nToday. ')!.body, 'Ship it.\n\nToday.');
  assert.equal(draftOf('x-tweet-draft', '["a"]'), undefined);
  assert.equal(draftOf('x-tweet-draft', '{"profile":{}}')!.author, undefined);
});

test('an email, a Slack message with its thread, and an event read their own fields', () => {
  const email = draftOf('gmail-draft', '{"to":["casey@example.com"],"cc":"sam@example.com","subject":"Thursday review","body":"Could we move it?"}')!;
  assert.deepEqual(email.fields, [{name: 'to', value: 'casey@example.com'}, {name: 'cc', value: 'sam@example.com'}, {name: 'subject', value: 'Thursday review'}]);
  const slack = draftOf('slack-draft', '{"workspace":"North Team","channel":"#design","messages":[{"name":"Jay","timestamp":"2026-01-20T16:00:00Z","message":"Mockups?"}],"draft":"In the folder."}')!;
  assert.deepEqual(slack.fields, [{name: 'channel', value: '#design · North Team'}]);
  assert.deepEqual(slack.thread, [{name: 'Jay', isMe: false, text: 'Mockups?', time: '2026-01-20T16:00:00Z'}]);
  assert.equal(slack.body, 'In the folder.');
  const imessage = draftOf('imessage-draft', '{"to":"Mom","messages":[{"sender":"them","message":"Dinner?"},{"sender":"me","message":"Yes"}],"draft":"7 works","attachmentPath":"artifacts/menu.png"}')!;
  assert.deepEqual(imessage.thread.map(message => [message.name, message.isMe]), [[undefined, false], [undefined, true]]);
  assert.deepEqual(imessage.attachments, ['artifacts/menu.png']);
  const event = draftOf('calendar-event-draft', '{"title":"Review","time":"Thu 2 PM","attendees":[{"name":"Casey","email":"c@x.co"},{"email":"s@x.co"}],"description":"Agenda"}')!;
  assert.equal(event.title, 'Review');
  assert.deepEqual(event.fields, [{name: 'time', value: 'Thu 2 PM'}, {name: 'guests', value: 'Casey, s@x.co'}]);
  assert.equal(event.body, 'Agenda');
});

test('a post that exists keeps its counts in order and is not a draft', () => {
  const tweet = draftOf('tweet', '{"authorName":"Sam","handle":"sam","timestamp":"2h","body":"Hi","stats":{"likes":"1.2K","replies":4,"retweets":2}}')!;
  assert.equal(tweet.isDraft, false);
  assert.deepEqual(tweet.stats, [{name: 'replies', value: '4'}, {name: 'reposts', value: '2'}, {name: 'likes', value: '1.2K'}]);
});

test('JSON a model wrote slightly wrong is read as it meant: trailing commas, single quotes, bare keys, a quote left unescaped', () => {
  assert.deepEqual(readJson('{"body": "Hi",}'), {value: {body: 'Hi'}, isBroken: false, isCutOff: false});
  assert.deepEqual(readJson('{"to": ["a@b.co", "c@d.co",], "body": "Hi"}'), {value: {to: ['a@b.co', 'c@d.co'], body: 'Hi'}, isBroken: false, isCutOff: false});
  assert.deepEqual(readJson("{'body': 'Don\\'t wait', 'handle': 'sam'}"), {value: {body: "Don't wait", handle: 'sam'}, isBroken: false, isCutOff: false});
  assert.deepEqual(readJson("{'body': 'It's here'}"), {value: {body: "It's here"}, isBroken: false, isCutOff: false}, 'an apostrophe inside single quotes');
  assert.deepEqual(readJson('{body: "Hi", stats: {likes: 3}}'), {value: {body: 'Hi', stats: {likes: 3}}, isBroken: false, isCutOff: false});
  assert.deepEqual(readJson('{"body": "She said "ship it" and left"}'), {value: {body: 'She said "ship it" and left'}, isBroken: false, isCutOff: false});
  assert.deepEqual(readJson('{"body": "Hi"'), {value: {body: 'Hi'}, isBroken: false, isCutOff: false}, 'a closing brace left off');
  // What cannot be forgiven stops the reading, as broken: the block holds more than was read.
  assert.deepEqual(readJson('{"likes": 12 13, "body": "Hi"}'), {value: {likes: 12}, isBroken: true, isCutOff: false});
  assert.deepEqual(readJson('{"body": "Hi"} and a note'), {value: {body: 'Hi'}, isBroken: true, isCutOff: false});
  assert.equal(draftOf('x-tweet-draft', '{"likes": 12 13, "body": "Hi"}')!.isBroken, true);
});

test('a post is counted as X counts it (twitter-text 3.1.0 parseTweet)', () => {
  // Each figure is the package's own `parseTweet(text).weightedLength`.
  assert.equal(postLength('hello'), 5);
  assert.equal(postLength('Try getaux.co today'), 33, 'a domain without its https:// is a link, 23');
  assert.equal(postLength('See https://x.com/a.'), 28, 'the full stop after a link is not part of it');
  assert.equal(postLength('(see https://x.com)'), 29, 'nor the bracket round it');
  assert.equal(postLength('https://en.wikipedia.org/wiki/Foo_(bar)'), 23, 'a bracket the path opened is');
  assert.equal(postLength('é'), 1);
  assert.equal(postLength('e\u0301'), 1, 'a letter and its accent are one once normalised');
  assert.equal(postLength('see https://withaux.com/notes/launcher/a/very/long/path'), 4 + 23);
  assert.equal(postLength('readme.md and package.json'), 23 + 5 + 12, 'a ccTLD is a domain; .json is no TLD');
  assert.equal(postLength('a t.co b'), 27);
  assert.equal(postLength('mail me@example.com'), 19, 'an address is not a link');
  assert.equal(postLength('-x.com'), 6, 'nor a domain straight after a dash');
  assert.equal(postLength('👇'), 2);
  assert.equal(postLength('👨‍👩‍👧'), 2, 'an emoji sequence counts once');
  assert.equal(postLength('日本'), 4);
  assert.equal(postLength('“git.” — ok'), 11);
  assert.equal(postLength('…'), 2);
  assert.equal(postLength('™'), 2);
  assert.equal(postLength('©'), 1);
  assert.equal(postLength('éx.com'), 24, 'at the start, the accent may be what precedes the link');
  assert.equal(postLength('x éx.com'), 25, 'after a space, it is part of it');
});

test('a long word of dots is counted in time in proportion to its length', () => {
  const started = performance.now();
  assert.equal(postLength('a.'.repeat(50_000)), 100_000);
  assert.equal(postLength('a-'.repeat(50_000) + 'b.'), 100_002);
  assert.ok(performance.now() - started < 1_000, `${Math.round(performance.now() - started)} ms`);
});
