import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {extractionTimeoutMs} from './stores/memoryCuration.mjs';
import {BRIEFING_BUDGET, briefing, keepsConfirmed, subjectOf, withoutHistory} from './memory/pages.mjs';
import {rank} from './memory/recall.mjs';
import {MIN_PIECE, append, parse, pieceChars, pieces, prompt} from './memory/extract.mjs';
import {review} from './memory/lint.mjs';
import {apply, chosen, evidence, fitsWhole, parsePlan, planPrompt} from './memory/curate.mjs';
import {create, lastDue} from './stores/memoryCuration.mjs';

const JANE = '---\ntype: person\naliases:\n  - J. Smith\n  - my manager\nautoInject:\n  url: ["https://acme.example/*"]\n---\n# Jane Smith\n\n## Confirmed\n- Jane is my manager.\n\n## Current\n- Works at Acme on the billing team.\n\n## History\n- 2026-11-01: joined Acme. Source: memory/episodic/2026-11-01.md\n';

test('a page gives its subject, keeps confirmed facts whole, and only a briefing past its room is cut, with them', () => {
  assert.deepEqual(subjectOf('people/jane.md', JANE), {path: 'people/jane.md', title: 'Jane Smith', type: 'person', aliases: ['J. Smith', 'my manager'], related: [], updatedAt: ''});
  assert.deepEqual(subjectOf('sites/acme-portal.md', 'aliases: [not, frontmatter]\n').aliases, []);
  assert.equal(subjectOf('sites/acme-portal.md', 'No heading.').title, 'acme portal');
  assert.ok(!withoutHistory(JANE).includes('joined Acme') && withoutHistory(JANE).includes('billing team'));
  assert.ok(keepsConfirmed(JANE, JANE.replace('billing team', 'payments team')));
  assert.ok(!keepsConfirmed(JANE, JANE.replace('Jane is my manager', 'Jane is my boss')), 'reworded');
  assert.ok(!keepsConfirmed(JANE, JANE.replace('- Jane is my manager.', '- Jane is my manager.\n- Jane likes tea.')), 'added to');
  const grown = `# User\n\n${'- A stable preference worth a line of its own.\n'.repeat(400)}\n## Confirmed\n- Lives in Birmingham.`;
  assert.ok(grown.length > 6000 && grown.length <= BRIEFING_BUDGET && briefing('USER.md', grown) === grown, 'a page curation may write reaches the prompt whole');
  const long = `# User\n\n${'- A stable preference worth a line of its own.\n'.repeat(1200)}\n## Confirmed\n- Lives in Birmingham.\n`;
  const cut = briefing('USER.md', long);
  assert.ok(cut.length <= BRIEFING_BUDGET && cut.includes('Lives in Birmingham') && cut.includes('memory_read("USER.md")'));
  assert.equal(briefing('USER.md', '# User\n\nShort.\n\n## History\n- old\n'), '# User\n\nShort.');
});

const hit = (page, excerpt, {score = 0.8, similarity, headings = [], title = page} = {}) => ({path: `/m/${page}`, title, headings, excerpt, line: 1, score, chunkId: `${page}:${excerpt}`, ...similarity !== undefined && {similarity}});

test('a search returns what is about the question, and nothing when nothing is', () => {
  const options = {root: '/m', maxResults: 5};
  // The helper's rank scores are high for anything; only the cosine or the question's own words say a hit is about it.
  assert.deepEqual(rank([hit('projects/aux.md', 'Release planning notes.', {similarity: 0.12}), hit('USER.md', 'Alex builds Aux.', {similarity: 0.22})], {...options, queries: ['quantum chromodynamics lattice']}), []);
  const tea = rank([hit('MEMORY.md', 'Prefers green tea over coffee.', {score: 1, similarity: 0.37}), hit('projects/aux.md', 'Paragraph about browsers.', {similarity: 0.13})], {...options, queries: ['tea']});
  assert.deepEqual(tea.map(result => result.page), ['MEMORY.md']);
  // A one-word question has a low cosine; its own word in the hit is enough.
  assert.equal(rank([hit('MEMORY.md', 'Uses fish as the login shell.', {similarity: 0.2})], {...options, queries: ['shell']}).length, 1);
  // An older helper reports no cosine: everything stays, as before.
  assert.equal(rank([hit('projects/aux.md', 'Anything.')], {...options, queries: ['unrelated']}).length, 1);
});

test('what is believed now outranks old evidence, a named subject comes forward, and repeats, archives and the filing rules stay out', () => {
  const options = {root: '/m', maxResults: 5, queries: ['where does my manager work']};
  const subjects = [subjectOf('people/jane.md', JANE)];
  const results = rank([
    hit('people/jane.md', '- 2026-11-01: joined Acme.', {score: 0.9, similarity: 0.5, headings: ['Jane Smith', 'History']}),
    hit('people/jane.md', '- Works at Acme on the billing team.', {score: 0.8, similarity: 0.5, headings: ['Jane Smith', 'Current']}),
    hit('people/jane.md', '- Jane is my manager.', {score: 0.7, similarity: 0.5, headings: ['Jane Smith', 'Confirmed']}),
    hit('episodic/2026-11-01.md', 'Works at Acme on the billing team.', {score: 0.85, similarity: 0.5}),
    hit('archive/people/j-smith.md', 'Works at Initech.', {score: 0.95, similarity: 0.6}),
    hit('TAXONOMY.md', 'people/: durable facts about other humans.', {score: 0.99, similarity: 0.6}),
  ], {...options, subjects});
  // Two chunks a page at most. The page the question names leads, the fact the user confirmed first, and its
  // history entry (the helper's best hit) is the one left out; the daily note repeats the page and goes too.
  assert.deepEqual(results.map(result => [result.page, result.section]), [['people/jane.md', 'confirmed'], ['people/jane.md', 'current']]);
  assert.ok(results[0].confirmed && !results[1].confirmed);
  // Asked for the evidence, history keeps its rank.
  assert.equal(rank([hit('people/jane.md', '- 2026-11-01: joined Acme.', {score: 0.9, similarity: 0.5, headings: ['History']})], {...options, history: true})[0].score, 0.9);
  // One common word of a five-word question is no sign either (seen live: "zebra-417 live check codeword" found "tabs live in").
  assert.deepEqual(rank([hit('episodic/2026-11-10.md', 'browser_open tabs live in a different browser profile.', {similarity: 0.2})], {root: '/m', queries: ['zebra-417 live check codeword']}), []);
  // Neighbouring chunks of one page that share most of their lines are one result.
  const windows = [{...hit('episodic/2026-11-10.md', 'manager note one two three', {similarity: 0.5}), line: 92, lineEnd: 97}, {...hit('episodic/2026-11-10.md', 'manager note three four five', {similarity: 0.5, score: 0.7}), line: 94, lineEnd: 98}];
  assert.equal(rank(windows, {root: '/m', queries: ['manager']}).length, 1);
  // A word nearly every hit carries (the user's own name) is no sign that a hit answers.
  const dana = ['USER.md', 'a.md', 'b.md', 'c.md'].map((page, index) => hit(page, `Dana note ${index}`, {similarity: index ? 0.2 : 0.5}));
  assert.deepEqual(rank(dana, {root: '/m', queries: ['what does Dana eat']}).map(result => result.page), ['USER.md']);
  // The budget stops a result before it grows past what the prompt can afford, but never at nothing.
  const big = [1, 2, 3].map(index => hit(`projects/p${index}.md`, `manager ${String(index).repeat(900)}`, {similarity: 0.5}));
  assert.equal(rank(big, {...options, budget: 1000}).length, 1);
});

test('extraction reads a chat as text, answers NONE or entries, and never saves a line twice', () => {
  const messages = [{role: 'user', content: 'My dentist is Dr. Okafor on 5th Avenue.'},
    {role: 'assistant', content: [{type: 'thinking', thinking: 'hidden'}, {type: 'text', text: 'Noted.'}, {type: 'toolCall', name: 'repl', arguments: {code: 'x'.repeat(500)}}]},
    {role: 'toolResult', toolName: 'repl', content: [{type: 'text', text: 'y'.repeat(900)}]}, {role: 'system-message', content: 'Relevant memory found'}];
  const [{text, said, end}] = pieces(messages);
  assert.match(text, /^User: My dentist is Dr\. Okafor on 5th Avenue\.\n\nAssistant: Noted\.\n\n\[tool repl\(/);
  // Tool steps are read whole; thinking and Aux's notices are left out.
  assert.ok(!text.includes('hidden') && !text.includes('Relevant memory') && text.includes('x'.repeat(500)) && text.includes('y'.repeat(900)) && said === 45 && end === 4);
  // A long chat is read whole, in pieces that each fit the budget; none is left out.
  const long = Array.from({length: 200}, (_, index) => ({role: 'user', content: `message ${index} ${'z'.repeat(400)}`})), split = pieces(long, 5000);
  assert.ok(split.length > 1 && split.every(piece => piece.text.length <= 5000) && split.at(-1).end === 200);
  assert.deepEqual(split.flatMap(piece => piece.messages), long);
  // A piece is what the memory model's window holds, never less than the floor.
  assert.deepEqual([pieceChars(undefined, 8192), pieceChars(128_000, 8192), pieceChars(1_000_000, 8192)], [MIN_PIECE, 341_424, 2_957_424]);
  // A call has the time its piece needs: 120 s, and 60 s for each 100,000 characters (32 minutes for a 1M-token window's).
  assert.deepEqual([extractionTimeoutMs(MIN_PIECE), extractionTimeoutMs(2_957_424)], [180_000, 1_920_000]);
  assert.deepEqual(parse('NONE'), []);
  assert.equal(parse(Array.from({length: 12}, (_, n) => `<memory title="F${n}">Fact ${n}.</memory>`).join('\n')).length, 12, 'every entry a reply holds, past the old 8');
  assert.deepEqual(parse('<memory title="Dentist">\nAlex\'s dentist is Dr. Okafor.\n</memory>\nthanks'), [{title: 'Dentist', text: "Alex's dentist is Dr. Okafor."}]);
  assert.match(prompt({text, related: [{page: 'people/jane.md', excerpt: 'Works at Acme.'}], briefing: '# User\n\n- Lives in Birmingham.', date: '2026-11-12'}),
    /<known_memories>\nThe user's briefing page:\n# User\n\n- Lives in Birmingham\.\n- people\/jane\.md: Works at Acme\./);
  const first = append('', parse('<memory title="Dentist">Alex\'s dentist is Dr. Okafor.</memory>'), {date: '2026-11-12', time: '09:05', sessionId: 's1'});
  assert.equal(first.text, '# 2026-11-12\n\n## 09:05 — Dentist\n\nAlex\'s dentist is Dr. Okafor.\n\nReference: sessions.get("s1")\n');
  assert.deepEqual(append(first.text, [{title: 'Again', text: "Alex's dentist is  Dr. Okafor."}], {date: '2026-11-12', time: '10:00', sessionId: 's2'}), {text: first.text, added: 0});
});

test('the review finds what is over budget, filed twice, said twice or past its retention', () => {
  const pages = new Map([['USER.md', `# User\n${'x'.repeat(BRIEFING_BUDGET + 10)}`], ['people/jane.md', JANE],
    ['people/j-smith.md', '---\naliases: [my manager]\n---\n# J. Smith\n\n## Current\n- Works at Acme on the billing team.\n'],
    ['episodic/2026-09-01.md', '# 2026-09-01\n'], ['episodic/2026-11-11.md', '# 2026-11-11\n']]);
  const {findings, expired} = review(pages, {now: new Date(2026, 10, 12), retentionDays: 30});
  assert.deepEqual(findings.map(finding => finding.kind), ['briefing-over-budget', 'same-subject', 'repeated']);
  assert.deepEqual(findings[1].pages, ['people/j-smith.md', 'people/jane.md']);
  assert.deepEqual(expired, ['episodic/2026-09-01.md']);
  // With no retention period nothing expires, and a citation of a page that is gone is reported.
  const kept = review(pages, {now: new Date(2026, 10, 12)});
  assert.deepEqual(kept.expired, []);
  assert.ok(kept.findings.some(finding => finding.kind === 'missing-source' && /2026-11-01/.test(finding.detail)));
});

test('curation reads only new notes and its plan cannot touch what it must not', () => {
  const day = '# 2026-11-12\n\n## 10:00\n\nJane moved to Globex.\n', pages = new Map([['people/jane.md', JANE], ['USER.md', '# User\n'], ['episodic/2026-11-12.md', day]]);
  const first = evidence(pages, {}, {now: new Date(2026, 10, 12)});
  assert.deepEqual(first.files.map(file => [file.path, file.partial]), [['episodic/2026-11-12.md', false]]);
  // Nothing new since: nothing to read. A page that grew gives only what was added.
  assert.deepEqual(evidence(pages, first.next).files, []);
  const grown = evidence(new Map([...pages, ['episodic/2026-11-12.md', `${day}\n## 11:00\n\nShe leads payments there.\n`]]), first.next);
  assert.deepEqual(grown.files, [{path: 'episodic/2026-11-12.md', text: '## 11:00\n\nShe leads payments there.', partial: true}]);
  // Over budget, the newest notes are read and the older ones keep their place for the next pass.
  const many = new Map([['episodic/2026-11-10.md', 'a'.repeat(600)], ['episodic/2026-11-11.md', 'b'.repeat(600)]]);
  const tight = evidence(many, {}, {budget: 1000, now: new Date(2026, 10, 12)});
  assert.deepEqual([tight.files.map(file => file.path), tight.omitted, Object.keys(tight.next)], [['episodic/2026-11-11.md'], true, ['episodic/2026-11-11.md']]);
  const oversizedDay = 'episodic/2026-11-12.md', body = 'Start.\n' + 'a'.repeat(64) + '\nFinish.';
  const oversized = new Map([[oversizedDay, body]]);
  const pieces = [];
  let receipt = {};
  for (let pass = 0; pass < 4; pass++) {
    const next = evidence(oversized, receipt, {budget: 32, now: new Date(2026, 10, 12)});
    receipt = next.next;
    pieces.push(...next.files.map(file => file.text));
    if (pass === 0) {
      assert.equal(next.omitted, true);
      assert.equal(receipt[oversizedDay].chars, 32);
    }
  }
  assert.ok(pieces[0].startsWith('Start.'));
  assert.ok(pieces.at(-1).includes('Finish.'));
  assert.equal(receipt[oversizedDay].chars, body.length);
  assert.equal(evidence(oversized, receipt).files.length, 0);

  const plan = parsePlan(['<append path="people/jane.md" section="History">\n- 2026-11-12: moved to Globex. Source: memory/episodic/2026-11-12.md\n</append>',
    '<page path="people/jane.md">\n# Jane\n\n## Confirmed\n- Jane is my boss.\n</page>', '<archive path="people/jane.md" reason="x"/>', '<page path="episodic/2026-11-12.md">rewritten</page>',
    '<page path="../outside.md">x</page>', '<page path="companies/globex.md">\n---\ntype: company\n---\n# Globex\n\n## Current\n- Jane Smith works here.\n</page>',
    `<page path="USER.md">\n# User\n${'y'.repeat(BRIEFING_BUDGET)}\n</page>`, '<summary>Jane moved to Globex.</summary>'].join('\n'));
  assert.equal(plan.summary, 'Jane moved to Globex.');
  const {changes, refused} = apply(pages, plan.steps);
  assert.deepEqual(refused.map(item => [item.path, item.reason]), [['people/jane.md', 'it changes a confirmed fact'], ['people/jane.md', 'the page holds confirmed facts'],
    ['episodic/2026-11-12.md', 'daily notes are evidence and are never rewritten'], ['../outside.md', 'not a memory page path'], ['USER.md', `over the ${BRIEFING_BUDGET}-character budget`]]);
  assert.deepEqual([...changes.keys()], ['people/jane.md', 'companies/globex.md']);
  assert.match(changes.get('people/jane.md'), /joined Acme\. Source: memory\/episodic\/2026-11-01\.md\n- 2026-11-12: moved to Globex\./);
  // A page without confirmed facts is archived: kept under archive/, gone from where it was.
  const archived = apply(new Map([['people/old.md', '# Old\n'], ['archive/people/old.md', '# Older\n']]), [{step: 'archive', path: 'people/old.md'}]);
  assert.deepEqual([...archived.changes], [['archive/people/old-2.md', '# Old\n'], ['people/old.md', null]]);
  // On a large store only the opened pages may be replaced; the rest can still gain a line.
  assert.deepEqual(apply(pages, [{step: 'page', path: 'people/jane.md', content: JANE.replace('Acme on', 'Globex on')}], {open: []}).refused.map(item => item.reason),
    ['the page was not opened, so replacing it would lose what it holds']);
  assert.ok(fitsWhole(pages) && planPrompt({date: '2026-11-12', findings: [], files: first.files, omitted: false, pages, open: ['people/jane.md']}).includes('<file path="people/jane.md">'));
  assert.deepEqual(chosen('<open path="people/jane.md"/>\n<open path="episodic/2026-11-12.md"/>\n<open path="people/nobody.md"/>', pages), ['people/jane.md']);
});

/** The store over a temporary account folder, with a model that answers from `replies` in turn. */
/** The date of a daily note `back` days before today, as curation's first window counts it (UTC): a first pass reads only
 * the last FIRST_WINDOW_DAYS, so a note a test means to be read is dated from the clock, never fixed. */
const noteDay = (back = 0) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);

function harness({memory = {}, replies = [], writers, complete, models, binding = {}} = {}) {
  const accountRoot = mkdtempSync(path.join(tmpdir(), 'aux-memory-test-')), root = path.join(accountRoot, 'memory'), calls = [], history = [], asked = [], errors = [], warnings = [], state = {messages: [], session: {id: 's1', title: 'Chat', status: 'idle', model: {provider: 'p', modelId: 'chat-model'}, runtimeConfig: {}}};
  mkdirSync(path.join(root, 'episodic'), {recursive: true});
  const settings = {memory: {enabled: true, episodicRetentionDays: 0, dreamingMinHours: 24, dreamingMinSessions: 5, nightly: false, nightlyHour: 3, model: 'auto', ...memory}, defaultModel: {provider: 'p', modelId: 'default-model'},
    modelCategories: {fast: {provider: 'p', modelId: 'fast-model'}}};
  let entries = 0;
  const m = {
    memoryDir: () => root, ensureMemoryDir: async () => root, getAccountRoot: () => accountRoot, controlAccountRoot: () => path.join(accountRoot, 'control'),
    settings: () => ({get: key => settings[key]}), models: () => models ?? ({resolve: async (modelId, provider) => ({model: {id: modelId, provider}, apiKey: 'key'})}),
    modelRuntime: {completeSimple: complete ?? (async (accountId, model, context, {cacheScope}) => {
      calls.push({accountId, cacheScope, model: model.id, system: context.systemPrompt, user: context.messages[0].content[0].text});
      const text = replies.shift();
      if (text instanceof Error) return {content: [], stopReason: 'error', errorMessage: text.message};
      return {content: [{type: 'text', text: text ?? 'NONE'}], usage: {input: 100, output: 20, totalTokens: 120, cost: {total: 0.001}}, stopReason: 'stop'};
    })},
    providerCli: {quickModel: selection => selection},
    SessionStore: {get: (_account, id) => state.sessions?.[id] ?? state.session, listAllMessages: async () => state.messages, listPreviewItems: () => [],
      update: (_account, id, changes) => { Object.assign(state.sessions?.[id] ?? state.session, changes); }},
    // The browser, as `state.browser` has it: `front`, the Space the profile's front window shows; `own`, the profile's
    // Spaces; `all`, every Space in sidebar order; `stale`, an older extension worker that doesn't know the question.
    sendCommandToExtension: async (command, route) => {
      asked.push([command.method, route.profileId]);
      const browser = state.browser;
      if (!browser) throw Error('The original browser profile extension is not connected');
      if (command.method === 'Aux.getOrganizationSyncState') return {spaces: (browser.all ?? []).map(space => ({spaceId: space.id, name: space.name, groupKey: space.group, afterSpaceId: space.after}))};
      if (command.method !== 'Aux.memorySpace' || browser.stale) throw Error(`Unsupported command: ${command.method}`);
      const own = browser.own ?? [], spaceId = browser.front ?? (own.length === 1 ? own[0].id : null);
      return {spaceId, how: browser.front ? 'window' : spaceId ? 'only' : 'none', name: own.find(space => space.id === spaceId)?.name ?? '', spaces: own, detail: browser.front ? '' : 'no window of this profile is in front'};
    },
    getRoutine: () => undefined, capture: async () => ({exitCode: 0, stdout: state.battery ? `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t${state.charge ?? 20}%; discharging; 3:10 remaining present: true\n` : "Now drawing from 'AC Power'\n"}),
    AccountRegistry: {getAll: () => ({accounts: [{id: 0}]})},
    isContextAwarenessReadable: () => false, isContextAwarenessMemoryPath: page => /context-awareness-/.test(page),
    lockFor: () => ({acquire: async () => ({[Symbol.dispose]() {}})}), atomicWrite: (file, text) => writeFile(file, text),
    diffMemorySnapshots: (before, after) => [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(page => before.get(page) === after.get(page) ? []
      : [{path: page, status: !before.has(page) ? 'added' : !after.has(page) ? 'deleted' : 'modified'}]),
    appendMemoryHistoryEntry: async (_root, entry) => { history.push(entry); return entry; }, createMemoryHistoryEntry: entry => ({id: `h${++entries}`, ...entry}),
    saveDreamState: (_root, change) => store.saveState(accountRoot, change),
    logger: {error: line => void errors.push(line), warn: (line, fields) => void warnings.push([line, fields]), info() {}}, backgroundWriters: () => writers ?? ({assertOpen() {}, run: work => Promise.resolve().then(work), aborter: () => () => {}}),
    managedInterval() {}, digestContextAwareness: async () => {}, runningStatuses: new Set(['running', 'suspended']),
    projectExtraction: async () => undefined, startBackfill: async () => {}, EventBus: {emit: async () => {}},
    isMemoryExtractionDisabledByPlan: () => false, isOnboardingSessionTrigger: () => false, DreamingModelResolveError: class extends Error {},
    ...binding,
  };
  const store = create({stores: {memoryCuration: m}});
  let manager = {indexing: false, searchMany: async () => []};
  m.MemoryManager = {forAccount: () => manager};
  const page = name => (existsSync(path.join(root, name)) ? readFileSync(path.join(root, name), 'utf8') : null);
  const write = (name, text) => { mkdirSync(path.dirname(path.join(root, name)), {recursive: true}); writeFileSync(path.join(root, name), text); };
  const record = () => JSON.parse(readFileSync(path.join(accountRoot, 'control/memory-private/.dream-state.json'), 'utf8'));
  test.after(() => rmSync(accountRoot, {recursive: true, force: true}));
  return {store, accountRoot, root, calls, history, asked, errors, warnings, state, settings, replies, page, write, record, setManager: next => { manager = next; }};
}

const SAID = [{role: 'user', content: 'Please remember for later that my dentist is Dr. Okafor, and her office is on 5th Avenue South in Birmingham, near the old theater.'},
  {role: 'assistant', content: [{type: 'text', text: 'Got it. Dr. Okafor on 5th Avenue South. I will keep that in mind whenever you ask me to book or look up an appointment.'}]}];

test('a coding CLI\'s chat is read on that CLI\'s own quick model when no Fast model is saved (memory plan, Coding CLIs)', async () => {
  const quick = selection => (selection.provider === 'claude-code' ? {...selection, modelId: 'claude-haiku-5-5'} : selection);
  const h = harness({replies: ['NONE'], binding: {providerCli: {quickModel: quick}}});
  delete h.settings.modelCategories;
  h.state.session.model = {provider: 'claude-code', modelId: 'claude-opus-5-5'};
  h.state.messages = SAID;
  await h.store.extractMemories({accountId: 0, accountRoot: h.accountRoot, sessionId: 's1', messages: h.state.messages, history: {trigger: 'session_completed', sessionRunId: 'r1'}});
  assert.equal(h.calls[0].model, 'claude-haiku-5-5', 'the CLI chat is not skipped, and is read on its quick model');
});

test('a chat is read once per new part, on the quick model, and its entries land on the day’s page', async () => {
  const h = harness({replies: ['<memory title="Dentist">Alex\'s dentist is Dr. Okafor, on 5th Avenue South in Birmingham.</memory>', 'NONE']});
  h.state.messages = SAID;
  const input = () => ({accountId: 0, accountRoot: h.accountRoot, sessionId: 's1', messages: h.state.messages, history: {trigger: 'session_completed', sessionRunId: 'r1'}});
  const first = await h.store.extractMemories(input());
  const today = first.targetEpisodicPath;
  assert.match(today, /^episodic\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(h.page(today), /## \d\d:\d\d — Dentist\n\nAlex's dentist is Dr\. Okafor, on 5th Avenue South in Birmingham\.\n\nReference: sessions\.get\("s1"\)\n$/);
  assert.deepEqual([h.calls[0].model, first.filesTouched, first.totalTokens, h.history[0].type, h.history[0].sessionRunId, h.history[0].changes[0].status],
    ['fast-model', [today], 120, 'extraction', 'r1', 'added']);
  assert.deepEqual([h.calls[0].accountId, h.calls[0].cacheScope], [0, 'memory-extract:0:s1']);
  // The next turn: only what was said since reaches the model, with today's entries so it doesn't repeat them.
  h.state.messages = [...SAID, {role: 'user', content: 'Thanks. Separately, what is the weather like in Birmingham this afternoon, and should I bring an umbrella when I walk to the dentist office later?'},
    {role: 'assistant', content: [{type: 'text', text: 'It is clear and mild this afternoon, with no rain expected before evening, so you can leave the umbrella at home.'}]}];
  const second = await h.store.extractMemories(input());
  assert.equal(h.calls[1].cacheScope, h.calls[0].cacheScope);
  assert.ok(!h.calls[1].user.includes('Please remember for later') && h.calls[1].user.includes('umbrella') && h.calls[1].user.includes('Already saved today'));
  assert.deepEqual([second.filesTouched, h.history.length, h.record().aux.extraction.s1.count], [[], 1, 4]);
  // Nothing new, or too little said: no call at all.
  await h.store.extractMemories(input());
  h.state.messages = [...h.state.messages, {role: 'user', content: 'ok thanks'}];
  await h.store.extractMemories(input());
  assert.equal(h.calls.length, 2);
  // A manual rerun reads the whole chat again and always leaves a history entry.
  h.replies.push('NONE');
  const rerun = await h.store.extractMemories({...input(), history: {trigger: 'manual_extraction', writeSkipped: true}});
  assert.ok(h.calls[2].user.includes('Please remember for later') && rerun.historyEntry.result.summary === 'NONE');
});

test('a long chat is read whole in pieces the memory model holds, each marked read once it was', async () => {
  const long = Array.from({length: 60}, (_, index) => ({role: index % 2 ? 'assistant' : 'user', content: index % 2 ? [{type: 'text', text: `Answer ${index} ${'a'.repeat(1000)}`}] : `Question ${index} ${'q'.repeat(1000)}`}));
  const h = harness({replies: ['NONE', Error('The memory model is down.')]});
  h.state.messages = long;
  const input = () => ({accountId: 0, accountRoot: h.accountRoot, sessionId: 's1', messages: h.state.messages, history: {trigger: 'session_completed'}});
  // The second piece fails: the first stays read, the rest unread.
  await assert.rejects(h.store.extractMemories(input()), /The memory model is down/);
  const first = h.record().aux.extraction.s1.count;
  assert.ok(h.calls.length === 2 && first > 0 && first < 60 && h.calls[0].user.includes('Question 0 ') && !h.calls[0].user.includes('Question 58 '));
  // The next run starts where the first stopped and reads to the end.
  h.replies.push('NONE', 'NONE', 'NONE');
  await h.store.extractMemories(input());
  assert.ok(h.calls[2].user.includes(`${first % 2 ? 'Answer' : 'Question'} ${first} `) && h.calls.at(-1).user.includes('Answer 59 '));
  assert.equal(h.record().aux.extraction.s1.count, 60);
});

test('a finished turn waits for quiet, and the record keeps the supplied fields beside Aux’s own', async () => {
  const h = harness({replies: ['NONE']});
  h.state.messages = SAID;
  await h.store.saveState(h.accountRoot, {lastDreamAt: 5, sessionsSinceLastDream: 2});
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: h.state.session, settings: {get: key => h.settings[key]}}, {sessionRun: {id: 'r1'}});
  assert.deepEqual([h.calls.length, Object.keys(h.record().aux.pending), h.record().lastDreamAt], [0, ['s1'], 5]);
  // A turn Aux itself started, an incognito chat or memory switched off marks nothing.
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: {...h.state.session, id: 's2'}, settings: {get: key => h.settings[key]}}, {systemTriggered: true});
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: {...h.state.session, id: 's3', incognito: true}, settings: {get: key => h.settings[key]}});
  assert.deepEqual(Object.keys(h.record().aux.pending), ['s1']);
  // Closing the chat reads it now; a chat that is still working is left for its next turn.
  h.state.session = {...h.state.session, status: 'running'};
  await h.store.readChat(0, 's1');
  assert.equal(h.calls.length, 0);
  h.state.session = {...h.state.session, status: 'idle'};
  await h.store.readChat(0, 's1');
  assert.deepEqual([h.calls.length, h.record().aux.pending, h.record().sessionsSinceLastDream], [1, {}, 3]);
});

test('curation writes a checked plan, logs it for revert, and spends no model call when nothing is new', async () => {
  const h = harness({memory: {episodicRetentionDays: 30}});
  h.write('people/jane.md', JANE);
  h.write('USER.md', '# User\n\nAlex builds Aux.\n');
  h.write('episodic/2020-01-01.md', '# 2020-01-01\n\nOld.\n');
  const today = `episodic/${new Date().toISOString().slice(0, 4)}-note.md`, note = '## 10:00\n\nJane moved from Acme to Globex, where she leads payments.\n';
  h.write(today, note);
  h.replies.push(['<page path="people/jane.md">', JANE.replace('Works at Acme on the billing team', 'Leads payments at Globex').trimEnd(), '- 2026-11-12: moved to Globex. Source: memory/episodic/2026-11-12.md', '</page>',
    '<page path="companies/globex.md">\n---\ntype: company\n---\n# Globex\n\n## Current\n- Jane Smith leads payments here.\n</page>',
    '<page path="people/jane.md">\n# Jane\n</page>', '<summary>Jane moved to Globex.</summary>'].join('\n'));
  const run = () => h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: true, history: {trigger: 'manual_dreaming'}});
  const first = await run();
  // The default model curates (it rewrites pages) unless the setting says the quick one; the plan's unsafe step is refused and said so.
  assert.equal(h.calls[0].model, 'default-model');
  assert.ok(h.calls[0].user.includes('Jane moved from Acme to Globex') && h.calls[0].user.includes('<file path="people/jane.md">'));
  assert.match(h.page('people/jane.md'), /## Confirmed\n- Jane is my manager\.\n\n## Current\n- Leads payments at Globex\.[^]*moved to Globex/);
  assert.match(h.page('companies/globex.md'), /Jane Smith leads payments here/);
  assert.equal(h.page('episodic/2020-01-01.md'), null, 'past the 30-day retention');
  assert.deepEqual(first.filesTouched, ['companies/globex.md', 'episodic/2020-01-01.md', 'people/jane.md']);
  assert.match(first.historyEntry.result.summary, /^Jane moved to Globex\. Removed 1 daily page older than 30 days\. Left alone: people\/jane\.md \(it changes a confirmed fact\)\.$/);
  assert.deepEqual(first.historyEntry.changes.map(change => change.status), ['added', 'deleted', 'modified']);
  assert.ok(h.record().lastDreamAt > 0 && h.record().aux.episodicSeen[today]);
  // Nothing written since: the review finds nothing and no model is asked.
  const second = await run();
  assert.deepEqual([h.calls.length, second.filesTouched, second.historyEntry.result.summary], [1, [], 'Nothing needed changing.']);
  // The Memory model setting: the quick model for curation too.
  h.settings.memory.model = 'quick';
  h.write(`episodic/${noteDay()}.md`, '## 09:00\n\nA later note.\n');
  h.replies.push('<summary>Nothing to change.</summary>');
  await run();
  assert.equal(h.calls.length, 2, 'the new daily note triggers curation within the retention window');
  assert.equal(h.calls.at(-1).model, 'fast-model');
  h.settings.memory.model = 'auto';
  // Unforced, the gate holds until a day or five chats have passed.
  assert.match((await h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: false, history: {trigger: 'session_completed'}})).reason, /^gate closed/);
  // A failing model leaves the pages and the unread notes as they were, and the failure in the history.
  h.write(today, `${note}\n## 12:00\n\nShe reports to Dana.\n`);
  h.replies.push(Error('rate limited'));
  await assert.rejects(run(), /rate limited/);
  assert.deepEqual([h.history.at(-1).status, h.record().aux.episodicSeen[today].chars], ['failed', note.length]);
});

test('the overnight pass runs once a night, catches up after a missed one, and never on the day it is turned on', async () => {
  const three = new Date(2026, 10, 12, 3).getTime();
  assert.equal(lastDue(new Date(2026, 10, 12, 9).getTime(), 3), three);
  assert.equal(lastDue(new Date(2026, 10, 12, 2).getTime(), 3), three - 86_400_000);
  const h = harness({memory: {nightly: true}});
  h.write('episodic/2026-11-12.md', '## 10:00\n\nA note.\n');
  // First sight of the option: the pass is scheduled, not run.
  await h.store.tick();
  assert.deepEqual([h.calls.length, h.record().aux.nightly.status], [0, 'scheduled']);
  // A night has passed since (the Mac was asleep at 3:00): the daemon must settle first, so nothing yet.
  await h.store.saveState(h.accountRoot, current => ({aux: {...current.aux, nightly: {at: Date.now() - 2 * 86_400_000, status: 'success'}}}));
  await h.store.tick();
  assert.equal(h.calls.length, 0);
});

test('a due overnight pass waits for mains power, then runs and records what it did', async () => {
  const h = harness({memory: {nightly: true}});
  h.write(`episodic/${noteDay()}.md`, '## 10:00\n\nThe user prefers the window seat.\n');
  h.replies.push('<page path="USER.md">\n# User\n\n- Prefers the window seat.\n</page>\n<summary>Noted the seat preference.</summary>');
  // The daemon has been up a while and a night has passed since the last pass.
  const realNow = Date.now;
  await h.store.saveState(h.accountRoot, {aux: {nightly: {at: realNow() - 2 * 86_400_000, status: 'success'}}});
  Date.now = () => realNow() + 600_000;
  try {
    h.state.battery = true;
    await h.store.tick();
    assert.equal(h.calls.length, 0, 'low on battery: not tonight, yet');
    h.state.charge = 80;
    await h.store.tick();
  } finally {
    Date.now = realNow;
  }
  assert.equal(h.calls.length, 1);
  assert.match(h.page('USER.md'), /Prefers the window seat/);
  const night = h.record().aux.nightly;
  assert.deepEqual([night.status, night.summary, night.files, h.history.at(-1).trigger], ['success', 'Noted the seat preference.', 1, 'nightly']);
});

test('every Space has its own memory: a chat keeps the Space it began in, and saves, searches and is briefed there', async () => {
  const PERSONAL = 'aaaa1111-0000-4000-8000-000000000001', WORK = 'bbbb2222-0000-4000-8000-000000000002';
  const spaces = [{id: WORK, name: 'Work', group: 'default', after: PERSONAL}, {id: PERSONAL, name: 'Personal', group: 'default', after: null}];
  const h = harness({replies: ['<memory title="Standup">The team standup is at 9:30 on weekdays.</memory>', '<memory title="Dentist">The dentist is Dr. Okafor.</memory>']});
  const chat = (id, extra = {}) => ({id, title: id, status: 'idle', model: {provider: 'p', modelId: 'chat-model'}, runtimeConfig: {}, toolState: {}, browserBinding: {profileId: 'Default'}, ...extra});
  h.state.sessions = {work: chat('work'), home: chat('home'), cli: chat('cli', {browserBinding: null}), child: chat('child', {parentId: 'work', browserBinding: null})};
  h.state.messages = SAID;

  // The work chat's prompt is built while its window shows the Work Space. Home is settled then, once: the first
  // Space in the sidebar (Personal), which keeps the memory folder itself.
  const both = [{id: PERSONAL, name: 'Personal'}, {id: WORK, name: 'Work'}];
  h.state.browser = {front: WORK, own: both, all: spaces};
  mkdirSync(path.join(h.root, 'spaces/work-bbbb2222'), {recursive: true});
  const work = await h.store.promptScope(0, h.state.sessions.work);
  assert.deepEqual(work, {space: WORK, name: 'Work', prefix: 'spaces/work-bbbb2222/', home: false});
  assert.deepEqual(h.asked, [['Aux.memorySpace', 'Default'], ['Aux.getOrganizationSyncState', 'Default']]);
  assert.deepEqual(h.record().aux.spaces, {home: PERSONAL, folders: {[WORK]: 'spaces/work-bbbb2222'}, names: {[PERSONAL]: 'Personal', [WORK]: 'Work'}, profiles: {Default: WORK}});
  // The chat is not asked again, wherever the user goes next; a subagent it starts is in its Space too.
  h.state.browser = {front: PERSONAL, own: both};
  assert.equal((await h.store.promptScope(0, h.state.sessions.work)).space, WORK);
  assert.equal((await h.store.scopeFor(0, h.state.sessions.child)).prefix, 'spaces/work-bbbb2222/');
  assert.equal(h.asked.length, 2);
  // A chat begun in Personal is home; one with no browser profile has no Space and remembers at home.
  assert.deepEqual(await h.store.promptScope(0, h.state.sessions.home), {space: PERSONAL, name: 'Personal', prefix: '', home: true});
  assert.equal((await h.store.promptScope(0, h.state.sessions.cli)).home, true);
  // With no window of that profile in front, and two Spaces it could be, there is no answer: the chat uses the
  // Space the profile was last seen in, is not marked, and asks again later.
  h.state.sessions.later = chat('later');
  h.state.browser = {front: null, own: both};
  assert.equal((await h.store.promptScope(0, h.state.sessions.later)).space, PERSONAL);
  assert.equal(h.state.sessions.later.toolState.memory, undefined);
  // Read for memory two minutes on, the user may have moved to another Space of the profile: the front window is
  // not taken as the chat's then, only a profile's one Space is.
  h.state.browser = {front: WORK, own: both};
  assert.equal((await h.store.scopeFor(0, h.state.sessions.later, {ask: 'sure'})).space, PERSONAL);
  assert.equal(h.state.sessions.later.toolState.memory, undefined);
  // An isolated Space is a profile of its own, with one Space: the chat is in it whatever is in front.
  const TEST = 'cccc3333-0000-4000-8000-000000000003';
  h.state.sessions.isolated = chat('isolated', {browserBinding: {profileId: 'Isolated'}});
  h.state.browser = {own: [{id: TEST, name: 'Bench Test'}]};
  assert.deepEqual(await h.store.scopeFor(0, h.state.sessions.isolated, {ask: 'sure'}), {space: TEST, name: 'Bench Test', prefix: `spaces/space-${TEST}/`, home: false});
  assert.equal(h.state.sessions.isolated.toolState.memory.space, TEST);
  // A profile never seen, whose extension worker is an older one that doesn't know the question (seen live right
  // after an update): home is another profile's, so the chat has no memory rather than home's, and saves nothing.
  h.state.sessions.unknown = chat('unknown', {browserBinding: {profileId: 'Other'}});
  h.state.browser = {stale: true};
  const closed = await h.store.promptScope(0, h.state.sessions.unknown);
  assert.deepEqual([closed.closed, closed.home], [true, false]);
  assert.equal(h.store.contextFile({accountRoot: h.accountRoot, auxMemoryScope: closed}, 'memory/USER.md'), path.join(h.root, 'spaces/.unknown/USER.md'));
  const unread = await h.store.extractMemories({accountId: 0, accountRoot: h.accountRoot, sessionId: 'unknown', messages: SAID, history: {trigger: 'session_completed'}});
  assert.deepEqual([unread.filesTouched, h.calls.length, h.record().aux.extraction?.unknown], [[], 0, undefined]);
  h.state.browser = {front: WORK, own: both};

  // The briefing pages a prompt loads are the Space's own.
  assert.equal(h.store.contextFile({accountRoot: h.accountRoot, auxMemoryScope: work}, 'memory/USER.md'), path.join(h.root, 'spaces/work-bbbb2222/USER.md'));
  assert.equal(h.store.contextFile({accountRoot: h.accountRoot, auxMemoryScope: work}, 'SOUL.md'), path.join(h.accountRoot, 'SOUL.md'));
  assert.equal(h.store.contextFile({accountRoot: h.accountRoot}, 'memory/USER.md'), path.join(h.accountRoot, 'memory/USER.md'));

  // Saving: each chat's entries land in its own Space's daily page.
  const day = (await h.store.extractMemories({accountId: 0, accountRoot: h.accountRoot, sessionId: 'work', messages: SAID, history: {trigger: 'session_completed'}})).targetEpisodicPath;
  assert.match(day, /^spaces\/work-bbbb2222\/episodic\/\d{4}-\d{2}-\d{2}\.md$/);
  const homeDay = (await h.store.extractMemories({accountId: 0, accountRoot: h.accountRoot, sessionId: 'home', messages: SAID, history: {trigger: 'session_completed'}})).targetEpisodicPath;
  assert.match(homeDay, /^episodic\//);
  assert.ok(h.page(day).includes('standup') && !h.page(day).includes('Okafor') && h.page(homeDay).includes('Okafor') && !h.page(homeDay).includes('standup'));

  h.write('spaces/work-bbbb2222/people/priya.md', '---\naliases: [my manager]\n---\n# Priya Raman\n\n## Current\n- Leads the design team.\n\n## History\n- 2026-11-01: joined.\n');
  // Searching: the one index holds every Space's pages; a chat gets only its own, and home never sees `spaces/`.
  const hits = [{path: path.join(h.root, 'spaces/work-bbbb2222/projects/atlas.md')}, {path: path.join(h.root, 'projects/garden.md')}, {path: path.join(h.root, 'spaces/other-cccc3333/x.md')}];
  const manager = {indexing: false, asked: [], searchMany: async options => { manager.asked.push(options); return hits; }};
  const found = async id => (await h.store.search(0, h.accountRoot, await h.store.scopeFor(0, h.state.sessions[id]), {queries: ['q'], maxResults: 5})).map(hit => path.relative(h.root, hit.path));
  // (The harness's manager is replaced for this check.)
  h.setManager(manager);
  assert.deepEqual([await found('work'), await found('home')], [['spaces/work-bbbb2222/projects/atlas.md'], ['projects/garden.md']]);
  // More candidates are asked for once Spaces share the index.
  assert.deepEqual([manager.asked[0].maxResults, manager.asked[0].range], [20, {from: '0001-01-01', to: '9999-12-31'}]);
  // A subject the question names by another of its names is a candidate even when the index did not return its page.
  const asked = await h.store.search(0, h.accountRoot, await h.store.scopeFor(0, h.state.sessions.work), {queries: ['who is my manager'], maxResults: 5});
  assert.deepEqual(asked.map(hit => [path.relative(h.root, hit.path), hit.excerpt]), [['spaces/work-bbbb2222/projects/atlas.md', undefined], ['spaces/work-bbbb2222/people/priya.md', '# Priya Raman\n\n## Current\n- Leads the design team.']]);
  assert.deepEqual((await h.store.search(0, h.accountRoot, await h.store.scopeFor(0, h.state.sessions.home), {queries: ['who is my manager'], maxResults: 5})).length, 1, "home does not get Work's page");
  // A site's memory page announces itself only in its own Space.
  const signal = id => h.store.signalPages({accountId: 0, accountRoot: h.accountRoot, session: h.state.sessions[id]}, hits.map(hit => ({citePath: hit.path})));
  assert.deepEqual([(await signal('work')).length, (await signal('home')).length], [1, 1]);
});

test('the pin of a restored chat resolves to its full Space ID, even without a local browser binding', async () => {
  const HOME = 'aaaa1111-0000-4000-8000-000000000001', WORK = 'aaaa1111-0000-4000-8000-000000000002';
  const h = harness();
  const chat = {id: 'restored', toolState: {memory: {space: WORK}}};
  assert.equal((await h.store.promptScope(0, chat)).closed, true, 'an unresolved pin never reads the root');
  await h.store.saveState(h.accountRoot, {aux: {spaces: {home: HOME, folders: {}, names: {}, profiles: {}}}});
  h.write(`spaces/space-${WORK}/USER.md`, 'Work');
  const scope = await h.store.promptScope(0, chat);
  assert.deepEqual(scope, {space: WORK, name: '', prefix: `spaces/space-${WORK}/`, home: false});
  assert.equal(h.store.contextFile({accountRoot: h.accountRoot, auxMemoryScope: scope}, 'memory/USER.md'), path.join(h.root, `spaces/space-${WORK}/USER.md`));
  assert.deepEqual(h.record().aux.spaces.profiles, {});
});

test('each Space is curated on its own, and the plan for one cannot reach another', async () => {
  const PERSONAL = 'aaaa1111-0000-4000-8000-000000000001', WORK = 'bbbb2222-0000-4000-8000-000000000002';
  const h = harness();
  await h.store.saveState(h.accountRoot, {aux: {spaces: {home: PERSONAL, folders: {[WORK]: 'spaces/work-bbbb2222'}, names: {[PERSONAL]: 'Personal', [WORK]: 'Work'}}}});
  h.write(`episodic/${noteDay(1)}.md`, '## 09:00\n\nThe tomatoes went into the east bed.\n');
  h.write(`spaces/work-bbbb2222/episodic/${noteDay(1)}.md`, '## 10:00\n\nThe Atlas launch moved to 15 January 2027.\n');
  h.write('spaces/work-bbbb2222/projects/atlas.md', '# Atlas\n\n## Current\n- Launches on 1 December 2026.\n');
  h.replies.push('<page path="projects/garden.md">\n# Garden\n\n## Current\n- Tomatoes are in the east bed.\n</page>\n<page path="spaces/work-bbbb2222/projects/atlas.md">\n# Hijacked\n</page>\n<summary>Filed the garden.</summary>',
    '<page path="projects/atlas.md">\n# Atlas\n\n## Current\n- Launches on 15 January 2027.\n\n## History\n- 2026-11-12: moved from 1 December 2026. Source: memory/episodic/2026-11-12.md\n</page>\n<summary>Atlas moved.</summary>');
  const result = await h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: true, history: {trigger: 'manual_dreaming'}});
  // Home's pass sees only home's notes and pages; Work's sees only Work's, and is told whose memory it is.
  assert.ok(h.calls[0].user.includes('tomatoes') && !h.calls[0].user.includes('Atlas') && h.calls[0].user.includes('"Personal" Space'));
  assert.ok(h.calls[1].user.includes('Atlas launch moved') && !h.calls[1].user.includes('tomatoes') && h.calls[1].user.includes('"Work" Space') && h.calls[1].user.includes('<file path="projects/atlas.md">'));
  assert.match(h.page('projects/garden.md'), /Tomatoes are in the east bed/);
  assert.match(h.page('spaces/work-bbbb2222/projects/atlas.md'), /Launches on 15 January 2027/);
  // Home's plan reached for Work's page: under `spaces/` it would have been a new page of home's, so it is refused outright.
  assert.equal(h.page('spaces/work-bbbb2222/spaces/work-bbbb2222/projects/atlas.md'), null);
  assert.deepEqual(result.filesTouched, ['projects/garden.md', 'spaces/work-bbbb2222/projects/atlas.md']);
  assert.match(result.summary, /^Personal: Filed the garden\. Left alone: spaces\/work-bbbb2222\/projects\/atlas\.md \(another Space's memory\)\. Work: Atlas moved\.$/);
  assert.deepEqual(Object.keys(h.record().aux.episodicSeen).sort(), [`episodic/${noteDay(1)}.md`, `spaces/work-bbbb2222/episodic/${noteDay(1)}.md`]);
  // A pass has a budget: a Space reached after it is spent keeps its notes unread for the next pass.
  h.write(`episodic/${noteDay()}.md`, '## 09:00\n\nBasil went in beside the tomatoes.\n');
  h.write(`spaces/work-bbbb2222/episodic/${noteDay()}.md`, '## 10:00\n\nAtlas testing starts on Monday.\n');
  h.replies.push('<summary>Nothing to change.</summary>');
  const tight = await h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: true, budget: 100, history: {trigger: 'manual_dreaming'}});
  assert.equal(h.calls.length, 3, 'one call, for home; Work waits');
  assert.match(tight.summary, /Work: Waits for the next pass\.$/);
  assert.deepEqual(Object.keys(h.record().aux.episodicSeen).sort(), [`episodic/${noteDay(1)}.md`, `episodic/${noteDay()}.md`, `spaces/work-bbbb2222/episodic/${noteDay(1)}.md`]);
});

test('Aux quitting while a chat is read: the stop aborts the model call, the read ends quietly and the chat stays unread', async () => {
  const {backgroundWriters} = await import(new URL('../../apps/daemon/src/background.ts', import.meta.url).href);
  const seen = {untracked: 0}, daemon = {shuttingDown: false, logger: {warn: () => void seen.warned++}, onStop() {},
    boundary: {assertOwner() {}, awaited: work => Promise.resolve().then(work), noteUntracked: () => void seen.untracked++, registerProducerStop() {}}};
  const writers = backgroundWriters(daemon);
  let called = 0;
  // A model that answers only when aborted, as pi-ai does: an "aborted" message, not a thrown error.
  const complete = (_accountId, _model, _context, {signal}) => (called++, new Promise(resolve => {
    const aborted = () => resolve({content: [], stopReason: 'aborted', errorMessage: 'Request was aborted'});
    if (signal.aborted) aborted(); else signal.addEventListener('abort', aborted, {once: true});
  }));
  const h = harness({writers, complete});
  h.state.messages = SAID;
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: h.state.session, settings: {get: key => h.settings[key]}});
  const reading = h.store.readChat(0, 's1');
  for (let tries = 0; !called; tries++) {
    assert.ok(tries < 500, 'the read asked its model');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await writers.stop();
  await reading;
  assert.deepEqual([seen.untracked, h.errors, h.history], [0, [], []], 'no failure, no error line, no failed history entry');
  assert.ok('s1' in h.record().aux.pending, 'the chat is still waiting to be read after the next start');
});

test('with no model to save memories with, a quiet chat stays unread without an error, and the quit after it is clean', async () => {
  // The daemon's own write boundary and background writers, and the daemon's own refusal (702: a plain Error here was
  // unknown work, so the quit failed its broker stage and waited out the 15 s budget).
  const {createWriteBoundary} = await import(new URL('../../apps/daemon/src/boundary.ts', import.meta.url).href);
  const {backgroundWriters} = await import(new URL('../../apps/daemon/src/background.ts', import.meta.url).href);
  const {DreamingModelResolveError} = await import(new URL('../../apps/daemon/src/memory/model-unavailable.ts', import.meta.url).href);
  const {managedProducers} = await import(new URL('../../apps/daemon/src/lifecycle/producers.ts', import.meta.url).href);
  const boundary = createWriteBoundary(), daemon = {shuttingDown: false, logger: {warn() {}}, onStop() {}, boundary};
  // Made at start, as the daemon's are: the background stop stops them.
  managedProducers(daemon);
  const h = harness({writers: backgroundWriters(daemon), models: {resolve: async () => undefined}, binding: {DreamingModelResolveError}});
  h.state.messages = SAID;
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: h.state.session, settings: {get: key => h.settings[key]}});
  await h.store.readChat(0, 's1');
  assert.deepEqual([h.calls.length, h.errors, h.history], [0, [], []], 'nothing asked, no error line, no history entry');
  assert.ok('s1' in h.record().aux.pending, 'the chat is read once a model is available');
  // Curation with notes to read and no model refuses as a request the user can fix; that is a known outcome too.
  h.write(`episodic/${noteDay()}.md`, '## 09:00\n\nThe frost cloth is in the shed.\n');
  await assert.rejects(h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: true, history: {trigger: 'manual_dreaming'}}), DreamingModelResolveError);
  await boundary.beginShutdown();
});

test('a model that is set but cannot be read is said once at warn, and named when no model is left; it is not "nothing set"', async () => {
  const {DreamingModelResolveError} = await import(new URL('../../apps/daemon/src/memory/model-unavailable.ts', import.meta.url).href);
  const h = harness({models: {resolve: async () => { throw Error('The API key could not be read from the Keychain'); }}, binding: {DreamingModelResolveError}});
  h.state.messages = SAID;
  await h.store.turnCompleted({accountId: 0, accountRoot: h.accountRoot, session: h.state.session, settings: {get: key => h.settings[key]}});
  await h.store.readChat(0, 's1');
  await h.store.readChat(0, 's1');
  assert.deepEqual([h.calls.length, h.errors], [0, []]);
  assert.ok('s1' in h.record().aux.pending, 'the chat waits for a model it can read');
  assert.deepEqual(h.warnings.map(([line, fields]) => [line, fields.error]), [['[Memory] A model for memory could not be read; the next choice is tried', 'Error: The API key could not be read from the Keychain']],
    'said once, though every choice and every read met it');
  h.write(`episodic/${noteDay()}.md`, '## 09:00\n\nThe frost cloth is in the shed.\n');
  await assert.rejects(h.store.runDreaming({accountId: 0, accountRoot: h.accountRoot, force: true, history: {trigger: 'manual_dreaming'}}),
    error => error instanceof DreamingModelResolveError && error.message === 'The model for memory could not be read: The API key could not be read from the Keychain');
});

test('opening Work settings first and reviewing memory uses only Work’s notes and search results', async () => {
  const h = harness(), accountId = 0, {accountRoot} = h;
  const scope = await h.store.settingsScope(accountId, {spaceId: 'work', homeSpaceId: 'personal'});
  const personal = await h.store.settingsScope(accountId, {spaceId: 'personal', homeSpaceId: 'work'});
  assert.equal(personal.home, true);
  assert.equal(scope.prefix, 'spaces/space-work/');
  h.write(`episodic/${noteDay()}.md`, '## 09:00\n\nThe tomatoes went into the east bed.\n');
  h.write(`${scope.prefix}episodic/${noteDay()}.md`, '## 10:00\n\nThe Atlas launch moved to 15 January 2027.\n');
  h.replies.push('<summary>Atlas moved.</summary>');
  const result = await h.store.runDreaming({accountId, accountRoot, scope, force: true, history: {trigger: 'manual_dreaming'}});
  assert.equal(result.historyEntry.spaceId, 'work');
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].user.includes('Atlas') && !h.calls[0].user.includes('tomatoes'));
  assert.deepEqual(Object.keys(h.record().aux.episodicSeen), [`${scope.prefix}episodic/${noteDay()}.md`]);
  const hits = ['home.md', scope.prefix + 'work.md'].map(page => ({path: path.join(h.root, page)}));
  h.setManager({searchMany: async () => hits});
  assert.deepEqual(await h.store.search(accountId, accountRoot, scope, {queries: ['projects'], maxResults: 1}), [hits[1]]);
});
