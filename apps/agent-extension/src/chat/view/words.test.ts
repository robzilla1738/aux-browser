import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ToolStep} from '../rows.ts';
import {cutOutput, liveWords, runTime, thinkingBody, thinkingGist, thinkingTitle, toolTitle, toolWords} from './words.ts';

const withDetails = (details: Record<string, unknown>, text = '') => ({result: {role: 'toolResult' as const, toolCallId: 'c', toolName: 'x', content: text ? [{type: 'text' as const, text}] : [], isError: false, timestamp: 0, details}});
/** A finished step: done, with its result. */
const step = (name: string, args: Record<string, unknown> = {}, more: Partial<ToolStep> = {}): ToolStep => ({kind: 'tool', id: 'c', name, arguments: args, state: 'done', ...withDetails({}), interactions: [], ...more});

test('a tool the table does not name reads in words; a lookup of tools, a settings call and a thought say what they did', () => {
  assert.deepEqual([toolWords('getMcpTools'), toolWords('list_open_files'), toolWords('read_chat')], ['Get MCP tools', 'List open files', 'Read chat']);
  assert.deepEqual([toolTitle(step('getMcpTools', {server: 'aux', toolName: 'aux_settings'})), toolTitle(step('getMcpTools', {server: 'aux', pattern: 'aux_settings|memory'}))],
    [{action: 'Looked up', detail: 'aux_settings'}, {action: 'Looked up', detail: 'aux tools'}]);
  const call = (changes?: boolean) => toolTitle(step('aux_settings', {action: 'call', procedure: 'models.listAvailable'}, withDetails(changes === undefined ? {action: 'call'} : {action: 'call', changes})));
  assert.deepEqual([call(false), call(true), call()].map(title => title.action), ['Read', 'Updated', 'Ran']);
  assert.equal(call(false).detail, 'models list available');
  assert.deepEqual([thinkingGist('The user wants **Muse**.\nMore.'), thinkingGist('**Planning**\nfirst'), thinkingGist('- `a` b')], ['The user wants Muse.', '', 'a b']);
});

test('an apply_patch step reads as an edit of the files its patch names', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: docs/b.md\n+z\n*** End Patch';
  assert.deepEqual(toolTitle(step('apply_patch', {input: patch})), {action: 'Edited', detail: 'a.ts, b.md'});
});

test("a step's title is an action word and a detail", () => {
  assert.deepEqual(
    [step('read_file', {path: '/src/a/main.ts'}), step('read_file', {path: '/skills/pdf/SKILL.md'}), step('edit_file', {path: 'b.ts'}), step('bash', {command: 'ls -la'}), step('bash', {command: 'npm test', title: 'Run the tests'}), step('websearch', {query: 'lisbon'}), step('webfetch', {url: 'https://a.example/x'}), step('webfetch', {url: 'https://a.example/x'}, withDetails({title: 'A page'})), step('mcp__linear__search'), step('fixture_lookup')].map(toolTitle),
    [
      {action: 'Read', detail: 'main.ts'},
      {action: 'Used', detail: 'pdf skill'},
      {action: 'Edited', detail: 'b.ts'},
      {action: '', detail: 'ls -la'},
      {action: '', detail: 'Run the tests'},
      {action: 'Searched', detail: '“lisbon”'},
      {action: 'Fetched', detail: 'a.example'},
      {action: 'Fetched', detail: 'A page'},
      {action: 'Used', detail: 'linear · search'},
      {action: 'Fixture lookup', detail: ''},
    ],
  );
});

test('a step before it has a result or streams reads its idle form; a stopped shell reads Interrupted; listing agents is a find', () => {
  assert.deepEqual(['read_file', 'write_file', 'fd', 'bg_status', 'ask_user_question'].map(name => toolTitle(step(name, {}, {result: undefined})).action), ['Read', 'Write', 'Find', 'Check', 'Ask']);
  assert.deepEqual(toolTitle(step('bash', {title: 'Run the tests'}, {state: 'error', ...withDetails({}, 'Request was aborted')})), {action: '', detail: 'Interrupted'});
  assert.deepEqual(toolTitle(step('message_agent', {action: 'list'})), {action: 'Found', detail: ''});
  assert.deepEqual(toolTitle(step('ask_user_question', {}, {state: 'running'})).action, 'Preparing');
  assert.deepEqual([toolTitle(step('write_todos')), toolTitle(step('write_todos', {}, withDetails({previousTodos: [{}], updatedTodos: []}))), toolTitle(step('write_todos', {}, withDetails({previousTodos: [], updatedTodos: []})))], [{action: 'Updated', detail: 'to-do list'}, {action: 'Cleared', detail: 'to-do list'}, {action: 'Checked', detail: 'to-do list'}]);
});

test("a step's action word follows its phase: running, done, failed", () => {
  assert.deepEqual(
    (['running', 'done', 'error'] as const).map(state => toolTitle(step('read_file', {path: 'a.md'}, {state})).action),
    ['Reading', 'Read', 'Read failed'],
  );
});

test('the live label uses the open browser action’s title through commentary and completed parallel calls', () => {
  const active = step('repl', {title: 'Read the latest requests'}, {id: 'open', state: 'running', result: undefined});
  const done = step('repl', {title: 'Open the inbox'});
  const activity = {kind: 'steps' as const, key: 'actions', status: 'streaming' as const, steps: [active, done]};
  const commentary = {kind: 'content' as const, key: 'note', text: 'I found the inbox.'};
  assert.equal(liveWords([activity, commentary]), 'Read the latest requests');
  assert.equal(liveWords([{...activity, steps: [done]}]), '');
  assert.equal(toolTitle(done).action, 'Open the inbox');
});

test('thinking is titled with its last bold line, or "Thinking"', () => {
  assert.deepEqual([thinkingTitle('**Plan**\nfirst\n\n**Checking the dates**\nthen'), thinkingTitle('no heading, just **bold** inside'), thinkingTitle('')], ['Checking the dates', 'Thinking', 'Thinking']);
  assert.deepEqual([thinkingBody('**Finding the TODO**\nI will search.'), thinkingBody('**Plan**\nfirst\n\n**Checking the dates**\nthen'), thinkingBody('plain')], ['I will search.', '**Plan**\nfirst\n\n**Checking the dates**\nthen', 'plain'], 'the body leaves out a first line that is its title');
});

test('output over 8,000 characters is cut, keeping the end', () => {
  const long = `${'a'.repeat(5_000)}${'b'.repeat(8_000)}`;
  assert.deepEqual([cutOutput('short'), cutOutput(long).isCut, cutOutput(long).shown.length, cutOutput(long).shown.startsWith('b')], [{shown: 'short', isCut: false}, true, 8_000, true]);
});

test('a fetch reads Fetching, Fetched and Fetch failed; each tool fails in its own words, others as "<done> failed"', () => {
  assert.deepEqual((['running', 'done', 'error'] as const).map(state => toolTitle(step('webfetch', {url: 'https://a.example/'}, {state})).action), ['Fetching', 'Fetched', 'Fetch failed']);
  assert.deepEqual(['websearch', 'message_agent', 'notification', 'write_todos'].map(name => toolTitle(step(name, {}, {state: 'error'})).action), ['Search failed', 'Could not message', 'Notification failed', 'Failed to update']);
  assert.equal(toolTitle(step('read_file', {path: '/skills/pdf/SKILL.md'}, {state: 'error'})).action, 'Failed to read');
});

test("a run's time is the clock alone today, with the weekday within the week, else with its date", () => {
  const now = new Date(2026, 10, 13, 16, 0).getTime();
  assert.deepEqual(
    [runTime(new Date(2026, 10, 13, 15, 54).getTime(), now, 'en-US'), runTime(new Date(2026, 10, 12, 16, 42).getTime(), now, 'en-US'), runTime(new Date(2026, 10, 1, 9, 5).getTime(), now, 'en-US')],
    ['03:54 PM', 'Thursday 04:42 PM', 'Nov 1 09:05 AM'],
  );
});

test('the image tool: its action by phase, and the model with what it cost (a list price marked)', () => {
  const made = (details: Record<string, unknown>) => toolTitle(step('generate_image', {prompt: 'a fox'}, withDetails(details)));
  assert.deepEqual(toolTitle(step('generate_image', {prompt: 'a fox'}, {state: 'running', result: undefined})), {action: 'Generating image', detail: ''});
  assert.deepEqual(made({model: {name: 'GPT Image 2'}}), {action: 'Generated image', detail: 'GPT Image 2'});
  assert.deepEqual([made({model: {name: 'Grok Imagine Image'}, cost: 0.04, costSource: 'reported'}).detail, made({model: {name: 'FLUX 3 Image'}, cost: 0.048, costSource: 'listed'}).detail], ['Grok Imagine Image · $0.04', 'FLUX 3 Image · ~$0.048']);
  assert.equal(toolTitle(step('generate_image', {prompt: 'a fox'}, {state: 'error'})).action, 'Image generation failed');
});

test("a step in the chat's own tab or Mac window says what it does, never the tool's name (note 09)", () => {
  const running = (name: string, args: Record<string, unknown> = {}) => Object.values(toolTitle(step(name, args, {state: 'running', result: undefined}))).join(' ');
  assert.deepEqual(
    [running('browser_open'), running('browser_open', {url: 'https://nodejs.org/en/download'}), running('browser_observe', {handle: 'h'}), running('browser_observe', {handle: 'h', find: ' LTS '}), running('browser_act', {handle: 'h'}), running('browser_look', {handle: 'h'}), running('browser_close', {handle: 'h'})],
    ['Opening a page', 'Opening nodejs.org', 'Reading the page', 'Looking for “LTS”', 'Working in the page', 'Looking at the page', 'Closing the tab'],
  );
  assert.deepEqual(
    [running('mac_windows'), running('mac_open', {app: 'Calculator'}), running('mac_observe'), running('mac_act'), running('mac_look')],
    ['Finding open windows', 'Opening Calculator', 'Reading the window', 'Working in the window', 'Looking at the window'],
  );
  assert.deepEqual([toolTitle(step('browser_open', {url: 'https://nodejs.org/'})), toolTitle(step('browser_open', {url: 'https://nodejs.org/'}, {state: 'error'}))], [{action: 'Opened', detail: 'nodejs.org'}, {action: 'Could not open', detail: 'nodejs.org'}]);
});

test('a step that acts in the tab says its first action and what it is done to, with how many follow (pass 2, note 01)', () => {
  const acting = (actions: unknown, state: 'running' | 'done' | 'error' = 'running') => Object.values(toolTitle(step('browser_act', {handle: 'h', actions}, state === 'running' ? {state, result: undefined} : {state}))).filter(Boolean).join(' ');
  assert.deepEqual(
    [
      acting([{type: 'click', target: {role: 'button', name: 'Edit'}}]),
      acting([{type: 'click', target: 'd1:42'}]),
      acting([{type: 'type', target: 'd1:7', text: 'Kevin Jonas', submit: true}, {type: 'wait'}]),
      acting([{type: 'type', text: 'a'.repeat(60)}]),
      acting([{type: 'select', target: 'd1:3', value: 'Newest'}]),
      acting([{type: 'key', key: 'Enter'}]),
      acting([{type: 'navigate', url: 'https://en.wikipedia.org/wiki/Kevin_Jonas'}]),
      acting([{type: 'scroll', direction: 'down'}]),
      acting([{type: 'back'}]),
      acting([{type: 'wait'}, {type: 'click', target: {role: 'link', name: 'Early life'}}, {type: 'scroll'}]),
      acting([{type: 'wait', until: 'settled'}]),
    ],
    ['Clicking on “Edit”', 'Clicking on the page', 'Typing “Kevin Jonas” +1', `Typing “${'a'.repeat(40)}…”`, 'Choosing “Newest”', 'Pressing Enter', 'Going to en.wikipedia.org', 'Scrolling the page', 'Going back', 'Clicking on “Early life” +2', 'Waiting for the page'],
  );
  // Arguments still streaming in, or not the shape the tool takes, never throw and never show a raw name.
  assert.deepEqual([acting(undefined), acting([]), acting([{}]), acting([{type: 'hover'}]), acting('click')], Array(5).fill('Working in the page'));
  assert.deepEqual([acting([{type: 'click', target: {role: 'button', name: 'Save'}}], 'done'), acting([{type: 'click', target: {role: 'button', name: 'Save'}}], 'error')], ['Clicked on “Save”', 'Could not click on “Save”']);
});

test("a web search names its queries, and a look at a page names the page's site", () => {
  assert.deepEqual(toolTitle(step('websearch', {objective: 'Latest Bitcoin news', search_queries: ['bitcoin news today', ' ', 'BTC price']})), {action: 'Searched', detail: '“bitcoin news today”, “BTC price”'});
  assert.deepEqual(toolTitle(step('websearch', {objective: 'Latest Bitcoin news'}, {state: 'running', result: undefined})), {action: 'Searching', detail: '“Latest Bitcoin news”'});
  const page = '<page-content trust="untrusted">\n# Bitcoin news\nhttps://www.coindesk.com/markets\nHeadline';
  assert.deepEqual(toolTitle(step('browser_observe', {handle: 'h'}, withDetails({}, `A dialog was answered.\n${page}`))), {action: 'Read', detail: 'www.coindesk.com'});
  assert.deepEqual(toolTitle(step('browser_observe', {handle: 'h', read: true}, withDetails({}, page))), {action: 'Read', detail: 'the page'});
});

test('Desk note activity names the note without exposing its text', () => {
  assert.deepEqual(toolTitle(step('desk_note', {action: 'list'})), {action: 'Read', detail: 'Desk notes'});
  assert.deepEqual(toolTitle(step('desk_note', {action: 'create', title: 'Trip', text: 'private'})), {action: 'Created', detail: 'Trip'});
  assert.deepEqual(toolTitle(step('desk_note', {action: 'move', folder: 'Parks'}, withDetails({title: 'Trip'}))), {action: 'Updated', detail: 'Trip'});
  assert.deepEqual(toolTitle(step('desk_note', {action: 'append', text: 'body'}, withDetails({title: 'Research'}))), {action: 'Updated', detail: 'Research'});
});
