// Computer Use reads and pictures a later one covers leave the model's context (engine/retire-reads.ts): an earlier full
// read once a later result reads the same place of the same page or window in full, an earlier picture once two later
// ones show at least its region, and only when the cover comes soon enough to be worth the cache it rewrites.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PICTURE_LENGTH, RETIRED_PICTURE, RETIRED_READ, retireReads} from '../src/engine/retire-reads.ts';
import {convertToLlm} from '../src/engine/convert.ts';

const page = (lines = ['# Orders', 'https://shop.example/orders', 'button "Flag" [d1:4]']) => `<page-content trust="untrusted">\n${lines.join('\n')}\n</page-content>`;
const app = (lines = ['# Notes — Groceries (window 7)', '[e1] Button "New Note"']) => `<app-content trust="untrusted">\n${lines.join('\n')}\n</app-content>`;
const result = (text, reads, extra = []) => ({role: 'toolResult', toolName: 'browser_act', content: [{type: 'text', text}, ...extra], details: reads ? {reads} : {}});
const image = {type: 'image', mimeType: 'image/png', data: 'AAAA'};
const full = target => [{target, kind: 'full'}];
const texts = messages => messages.map(message => message.content.filter(part => part.type === 'text').map(part => part.text).join('|'));

test('an earlier full read leaves once a later one reads the same page in full; what is outside its fences stays', () => {
  const flagged = page(['# Orders', 'https://shop.example/orders', 'button "Unflag" [d1:4]', 'Flagged']);
  const messages = [result(`Opened s1.\n${page()}`, full('browser:s1')), result(`1. click: applied\n${flagged}`, full('browser:s1'))];
  const [first, second] = texts(retireReads(messages));
  assert.equal(first, `Opened s1.\n${RETIRED_READ('page', 3)}`);
  assert.equal(second, `1. click: applied\n${flagged}`);
  assert.deepEqual(texts(retireReads(retireReads(messages))), [first, second], 'the same ones retire on every request');
  // A Mac window reads as a window, and every fence of the result goes for the one note.
  const mac = retireReads([result(`Applied press e1.\n${app()}\nNew window: 9 Notes.\n${app(['x'])}`, full('mac:7')), result(app(), full('mac:7'))]);
  assert.equal(texts(mac)[0], `Applied press e1.\n${RETIRED_READ('window', 3)}\nNew window: 9 Notes.`);
});

test('a later read of another place does not cover: another page on the same surface, a view scrolled on, another document', () => {
  const kept = (earlier, later) => texts(retireReads([result(earlier, full('browser:s1')), result(later, full('browser:s1'))]))[0];
  const article = from => page(['# Returns policy', 'https://shop.example/returns', ...Array.from({length: 12}, (_, row) => `Paragraph ${from + row} of the policy.`)]);
  assert.equal(kept(page(), page(['# Cart', 'https://shop.example/cart', 'button "Check out" [d2:9]'])), page(), 'the surface went to another page');
  assert.equal(kept(article(0), article(12)), article(0), 'the same page a screen further on: the first screen is still what was read there');
  assert.equal(kept(article(0), article(2)), RETIRED_READ('page', 14), 'two lines further on is the same place');
  const notes = name => app([`# Notes — ${name} (window 7)`, ...Array.from({length: 6}, (_, row) => `"${name} line ${row}"`)]);
  assert.equal(texts(retireReads([result(notes('Groceries'), full('mac:7')), result(notes('Packing'), full('mac:7'))]))[0], notes('Groceries'), 'the same window showing another note');
});

test('what a later result does not cover stays: another target, a change, a search, a menu, no reads at all', () => {
  const kept = (earlier, later) => texts(retireReads([earlier, later]))[0];
  const first = result(page(), full('browser:s1'));
  assert.equal(kept(first, result(page(), full('browser:s2'))), page(), 'another surface');
  assert.equal(kept(first, result(app(), full('mac:7'))), page(), 'another kind of target');
  for (const kind of ['delta', 'same', 'find', 'menu', 'picture']) assert.equal(kept(first, result(page(), [{target: 'browser:s1', kind}])), page(), `a ${kind} covers nothing`);
  assert.equal(kept(first, result(page())), page(), 'a result that says nothing of what it holds');
  // Nothing but a full read goes, and a result that also holds a change or a search keeps its text: whose fence is whose is not told.
  for (const kind of ['delta', 'find', 'menu']) {
    assert.equal(kept(result(page(), [{target: 'browser:s1', kind}]), result(page(), full('browser:s1'))), page(), `a ${kind} stays`);
    assert.equal(kept(result(page(), [{target: 'browser:s1', kind: 'full'}, {target: 'browser:s1', kind}]), result(page(), full('browser:s1'))), page(), `a full read beside a ${kind} stays`);
  }
  // Only a tool result's own details count.
  assert.equal(kept({...first, role: 'user'}, result(page(), full('browser:s1'))), page());
});

test('a cover that comes further on than the read is long does not retire it', () => {
  // Between the read's end and its cover's start: the reply's text and the two breaks around it.
  const read = page(), near = 'x'.repeat(read.length - 2), far = 'x'.repeat(read.length - 1);
  const between = text => [result(read, full('browser:s1')), {role: 'assistant', content: [{type: 'text', text}]}, result(page(), full('browser:s1'))];
  assert.equal(texts(retireReads(between(near)))[0], RETIRED_READ('page', 3));
  assert.equal(texts(retireReads(between(far)))[0], read);
  // A picture between counts for what a model is charged for it.
  const long = page(Array.from({length: 200}, (_, index) => `row ${index} of the order table, with its customer and total`));
  assert.ok(long.length > PICTURE_LENGTH && page().length < PICTURE_LENGTH);
  const pictured = read => [result(read, full('browser:s1')), result('Observed.', undefined, [image]), result(read, full('browser:s1'))];
  assert.equal(texts(retireReads(pictured(long)))[0], RETIRED_READ('page', 200));
  assert.equal(texts(retireReads(pictured(page())))[0], page());
});

test('an earlier picture leaves once two later ones show at least its region, so the last two stay to be compared', () => {
  const shot = region => result('Window 7.', [{target: 'mac:7', kind: 'picture', ...region ? {region} : {}}], [image]);
  const kept = (earlier, later) => retireReads([earlier, later, later])[0].content[1];
  assert.deepEqual(retireReads([shot(), shot()]).map(row => row.content[1]), [image, image], 'before and after are both kept');
  const gone = {type: 'text', text: RETIRED_PICTURE('window')};
  assert.deepEqual(kept(shot(), shot()), gone, 'a whole window by a later whole window');
  assert.deepEqual(kept(shot([10, 10, 40, 40]), shot()), gone, 'a region by the whole window');
  assert.deepEqual(kept(shot([10, 10, 40, 40]), shot([0, 0, 50, 50])), gone, 'a region by one that holds it');
  assert.deepEqual(kept(shot([10, 10, 40, 40]), shot([20, 20, 40, 40])), image, 'a region by one that only overlaps it');
  assert.deepEqual(kept(shot(), shot([0, 0, 50, 50])), image, 'a whole window only by a whole window');
  assert.deepEqual(kept(shot(), result('Window 8.', [{target: 'mac:8', kind: 'picture'}], [image])), image, 'another window');
  assert.deepEqual(kept(shot(), result(app(), full('mac:7'))), image, 'a read is not a picture');
  assert.deepEqual(retireReads([shot(), shot(), shot()]).slice(1).map(row => row.content[1]), [image, image], 'the newest two stay');
  // The text beside the picture stays, and a read beside a picture goes by its own cover: a short one stays behind the
  // picture that follows it, a long one goes.
  const both = read => result(`Sent click.\n${read}`, [{target: 'mac:7', kind: 'full'}, {target: 'mac:7', kind: 'picture', region: [0, 0, 32, 32]}], [image]);
  const long = app(Array.from({length: 200}, (_, index) => `[e${index}] Button "Row ${index} of the long list of notes"`));
  assert.deepEqual(retireReads([both(app()), result(app(), full('mac:7'))])[0].content, both(app()).content);
  assert.deepEqual(retireReads([both(long), result(long, full('mac:7'))])[0].content, [{type: 'text', text: `Sent click.\n${RETIRED_READ('window', 200)}`}, image]);
  // A browser picture reads as a page's.
  const look = () => result('Observed s1.', [{target: 'browser:s1', kind: 'picture', region: [0, 0, 16, 16]}], [image]);
  assert.deepEqual(kept(look(), look()), {type: 'text', text: RETIRED_PICTURE('page')});
});

test('a transcript that grows retires the same content at every length, and never puts any back', () => {
  const long = index => page([`state ${index}`, ...Array.from({length: 300}, (_, row) => `row ${row} of the order table`)]);
  const steps = [];
  for (let index = 0; index < 10; index++) {
    steps.push({role: 'assistant', content: [{type: 'text', text: `step ${index}`}]});
    if (index % 4 === 3) steps.push(...[1, 2].map(() => result('Window 7.', [{target: 'mac:7', kind: 'picture'}], [image])));
    else steps.push(index % 4 === 1 ? result('The visible part changed.', [{target: 'browser:s1', kind: 'delta'}]) : result(`ok\n${long(index)}`, full('browser:s1')));
  }
  let retired = new Map();
  for (let length = 1; length <= steps.length; length++) {
    const out = retireReads(steps.slice(0, length));
    for (const [index, before] of retired) assert.deepEqual(out[index], before, `row ${index} stays as it was retired`);
    retired = new Map(out.flatMap((row, index) => row === steps[index] ? [] : [[index, row]]));
  }
  // Reads whose cover follows closely have gone, the newest read stays, and so do the two newest pictures.
  const last = retireReads(steps), kind = row => row.details?.reads?.[0].kind;
  const reads = last.filter(row => kind(row) === 'full').map(row => row.content[0].text.includes('<page-content')), shots = last.filter(row => kind(row) === 'picture').map(row => row.content[1].type);
  assert.equal(reads.at(-1), true);
  assert.ok(reads.includes(false), 'an earlier read went');
  assert.deepEqual(shots.slice(-2), ['image', 'image']);
});

test('content it cannot read is left as it was', () => {
  const odd = [{role: 'toolResult', content: [{type: 'text', text: page()}], details: {reads: [{target: 7, kind: 'full'}, null, {target: 'browser:s1'}, {target: 'browser:s1', kind: 'whole'}]}},
    {role: 'toolResult', content: 7, details: {reads: 'all'}}, result(page(), full('browser:s1'))];
  assert.deepEqual(retireReads(odd), odd);
  // A getter that throws while the messages are read: the messages come back untouched.
  const thrower = {role: 'toolResult', get content() { throw Error('unreadable'); }, details: {reads: full('browser:s1')}};
  const messages = [result(page(), full('browser:s1')), thrower];
  assert.deepEqual(retireReads(messages).map((row, index) => row === messages[index]), [true, true]);
});

test('the conversion retires them with the old snapshots, behind the tool-output markers too', () => {
  const rows = [{role: 'user', content: 'Flag the order.'},
    {role: 'assistant', content: [{type: 'toolCall', id: 'a', name: 'browser_open', arguments: {url: 'https://shop.example/orders'}}]},
    {role: 'toolResult', toolCallId: 'a', toolName: 'browser_open', content: [{type: 'text', text: `Opened s1.\n${page()}`}], details: {handle: 's1', reads: full('browser:s1')}},
    {role: 'assistant', content: [{type: 'toolCall', id: 'b', name: 'browser_act', arguments: {handle: 's1'}}]},
    {role: 'toolResult', toolCallId: 'b', toolName: 'browser_act', content: [{type: 'text', text: `1. click: applied\n${page(['# Orders', 'https://shop.example/orders', 'flagged'])}`}], details: {reads: full('browser:s1')}}];
  for (const id of ['claude-sonnet-5', 'an-unlisted-model']) {
    const out = convertToLlm(rows, {model: {api: 'anthropic-messages', provider: 'anthropic', id, input: ['text', 'image']}});
    const [opened, acted] = out.filter(row => row.role === 'toolResult').map(row => row.content.map(part => part.text).join('\n'));
    assert.ok(opened.includes(`Opened s1.\n${RETIRED_READ('page', 3)}`) && !opened.includes('<page-content'), id);
    assert.ok(acted.includes(page(['# Orders', 'https://shop.example/orders', 'flagged'])), id);
  }
});

test('a shortened answer does not cover an earlier full view, even when its preview contains a complete fence', () => {
  const older = result(page(), full('browser:s1'));
  const preview = result(page(), full('browser:s1'));
  preview.details.fullOutputPath = 'tmp/overflow';
  assert.equal(retireReads([older, preview])[0], older);
  const partial = result(page(), [{target: 'browser:s1', kind: 'full', coverage: 'partial'}]);
  assert.equal(retireReads([older, partial])[0], older);
  const document = id => result(page(), [{target: 'browser:s1', kind: 'full', document: id}]);
  const first = document('one');
  assert.equal(retireReads([first, document('two')])[0], first);
  assert.notEqual(retireReads([first, document('one')])[0], first);
});

test('browser delivery waits for the shared budget and ignores delayed results across reads and rewinds', async t => {
  const {mkdtempSync, readFileSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {createResultBudget} = await import('../src/tools/common.ts');
  const {createComputerTools} = await import('../../../vendor/aux-daemon/computer/tools.mjs');
  const {createOperator} = await import('../../../vendor/aux-daemon/computer/operator.mjs');
  const {fakeActor, renderFake} = await import('../../../vendor/aux-daemon/computer-harness.mjs');
  const root = mkdtempSync(join(tmpdir(), 'browser-delivery-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const context = {taskDir: join(root, 'sessions', 'fixture')};
  const url = 'https://shop.example/cart';
  const page = {title: 'Size', nodes: {'d:1': {role: 'button', name: 'Read'}}, text: 'First\n' + 'Size\n'.repeat(8500) + 'Last'};
  const operator = createOperator({bridge: fakeActor({[url]: page}), render: renderFake, deferDelivery: true});
  const tools = createComputerTools({typebox: new Proxy({}, {get: () => () => ({})}), operator,
    tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false}, requestOrigins: () => [url]});
  const tool = Object.fromEntries(tools({accountId: 1, session: {id: 'test', permissionMode: 'full-access'}}).map(entry => [entry.name, entry]));
  const open = await tool.browser_open.execute('open', {url});
  const {handle} = open.details;
  const act = () => tool.browser_act.execute('click', {handle, actions: [{type: 'click', target: 'd:1'}]});
  const observe = () => tool.browser_observe.execute('observe', {handle});
  const fit = answer => createResultBudget(context, 100_000).fit('browser_observe', 'o', answer);
  const cut = createResultBudget(context).fit('browser_open', 'open', open);
  assert.equal(cut.details.reads[0].coverage, 'partial');
  assert.doesNotMatch(cut.content[0].text, /Last/);
  assert.match(readFileSync(cut.details.fullOutputPath, 'utf8'), /Last/);
  const fullView = await act();
  assert.match(fullView.content[0].text, /Last/);
  fit(fullView);
  assert.equal((await act()).details.reads[0].coverage, 'unchanged');
  const late = await observe();
  const current = await observe();
  const shared = createResultBudget(context, 50_000);
  shared.fit('earlier', 'a', {content: [{type: 'text', text: 'x'.repeat(10000)}]});
  const preview = shared.fit('browser_observe', 'b', current);
  assert.equal(preview.details.reads[0].coverage, 'partial');
  fit(late);
  assert.match((await act()).content[0].text, /Last/);
  const beforeRewind = await observe();
  operator.forgetSeen('chat:test');
  fit(beforeRewind);
  assert.match((await act()).content[0].text, /Last/);
});
