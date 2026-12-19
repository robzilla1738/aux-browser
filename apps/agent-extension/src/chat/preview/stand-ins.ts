import type {AssistantMessage, Block, Message} from '../messages.ts';
import type {FileActions} from '../view/changed-files.ts';

/** A chat's files over nothing: every file reads as a plain red circle, and each action only says what it would do. */
export const FILES: FileActions = {
  open: path => window.alert(`Would open ${path}`),
  apps: async () => [],
  openWith: async () => {},
  openOnMac: async () => {},
  reveal: async () => {},
  copyFile: async () => {},
  copyPath: async () => {},
  rename: async () => {},
  remove: async () => {},
  read: async () => new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#fff"/><circle cx="48" cy="48" r="36" fill="#f00"/></svg>'], {type: 'image/svg+xml'}),
  toast: (_kind, title) => window.alert(title),
};

const answer = (timestamp: number, content: Block[], stopReason: AssistantMessage['stopReason'] = 'stop', errorMessage?: string): AssistantMessage => ({role: 'assistant', content, timestamp, stopReason, ...(errorMessage ? {errorMessage} : {})});
const say = (text: string): Block => ({type: 'text', text});
const call = (id: string, name: string, args: Record<string, unknown>): Block => ({type: 'toolCall', id, name, arguments: args});
const done = (toolCallId: string, toolName: string, text: string, isError = false, details?: Record<string, unknown>): Message => ({role: 'toolResult', toolCallId, toolName, content: [{type: 'text', text}], isError, timestamp: 0, ...(details ? {details} : {})});

const MARKDOWN = `# Trip plan

A **three-day** visit, with \`inline code\`, a [link](https://example.com) and a list:

- Day one: the old town
- Day two: the coast
  - by train
- Day three: museums

1. Book the train
2. Reserve dinner

| Day | Place | Cost |
|---|---|---|
| 1 | Old town | 40 |
| 2 | Coast | 65 |

> Trains leave every half hour.

\`\`\`ts
const days = ['old town', 'coast', 'museums'];
console.log(days.length);
\`\`\`
`;

/** A reply with cited passages: a chip per passage, its card of sources on hover. */
export const CITED: Message[] = [
  {role: 'user', content: 'When do the trains to Porto run?', timestamp: 1},
  answer(2, [call('w1', 'webfetch', {url: 'https://www.cp.pt/trains'})], 'toolUse'),
  done('w1', 'webfetch', 'timetable', false, {sources: [{id: 's1', url: 'https://www.cp.pt/trains', title: 'Lisbon to Porto timetable', excerpt: 'Trains leave hourly from Santa Apolonia.'}, {id: 's2', url: 'https://example.com/fares', title: 'Fares and passes'}]}),
  answer(3, [say('Trains run <citation refs="s1,s2">every hour from early morning</citation>, and a day pass is cheaper than two singles. A second passage sits <citation refs="s1">lower in the reply</citation> for the card to open over.\n\n' + 'More text.\n\n'.repeat(12))]),
];

const page = (title: string, url: string) => `<page-content trust="untrusted">\n# ${title}\n${url}\nHeadlines`;
export const RESEARCH: Message[] = [
  {role: 'user', content: 'A few paragraphs about some recent news on bitcoin', timestamp: Date.now() - 60_000},
  answer(Date.now() - 59_000, [say('Pulling the latest Bitcoin news for you now.'), call('r1', 'websearch', {objective: 'Recent Bitcoin news', search_queries: ['bitcoin news this week', 'bitcoin ETF outflows November']})], 'toolUse'),
  done('r1', 'websearch', 'results', false, {sources: [{id: 'b1', url: 'https://cointelegraph.com/news/bitcoin-57k', title: 'Bitcoin falls toward $57K'}, {id: 'b2', url: 'https://decrypt.co/etf-outflows', title: 'ETF outflows'}]}),
  answer(Date.now() - 55_000, [call('r2', 'websearch', {objective: 'Bitcoin price', search_queries: ['bitcoin price today']}), call('r3', 'webfetch', {url: 'https://cointelegraph.com/news/bitcoin-57k'}), call('r4', 'webfetch', {url: 'https://decrypt.co/etf-outflows'}), call('r5', 'webfetch', {url: 'https://www.coindesk.com/markets'})], 'toolUse'),
  done('r2', 'websearch', 'results'), done('r3', 'webfetch', 'article'), done('r4', 'webfetch', 'article'), done('r5', 'webfetch', 'article'),
  answer(Date.now() - 50_000, [say('Found the headlines — now I\'m reading the details to write it up.'), call('r6', 'browser_open', {url: 'https://www.coindesk.com/markets'}), call('r7', 'browser_act', {handle: 'h1', actions: [{type: 'navigate', url: 'https://www.coindesk.com/markets'}]}), call('r8', 'browser_observe', {handle: 'h1', find: 'Bitcoin'}), call('r9', 'browser_act', {handle: 'h1', actions: [{type: 'click', target: {ref: 'e12'}}]})], 'toolUse'),
  done('r6', 'browser_open', 'Opened h1.', false, {handle: 'h1'}), done('r7', 'browser_act', 'done'), done('r8', 'browser_observe', 'matches'), done('r9', 'browser_act', 'done'),
  answer(Date.now() - 45_000, [say('That piece is behind a registration wall. Let me get the details another way.'), call('r10', 'browser_observe', {handle: 'h1'})], 'toolUse'),
  done('r10', 'browser_observe', page('Bitcoin news', 'https://www.coindesk.com/markets')),
  answer(Date.now() - 35_000, [say('Bitcoin is trading around $59,292 after a broad risk-off week <citation refs="b1">as the Nasdaq dropped 4%</citation>, and spot ETFs posted <citation refs="b2">record November outflows</citation>.\n\n' + 'Analysts expect volatility to stay high into December, with funding rates reset and open interest down from its peak. '.repeat(6) + '\n\n' + 'Long-time holders have also soured on the cycle, calling it the toughest yet. '.repeat(8))]),
];

export const EVERY_ROW: Message[] = [
  {role: 'session-branch', parentSession: {id: 'chat-1', title: 'Trip plan'}, timestamp: 1},
  {role: 'system-message', kind: 'routine_trigger', content: 'Morning brief\nSummarise what changed overnight.', timestamp: 2},
  {role: 'user-message-metadata', attachments: [{id: 'f1', type: 'file', name: 'itinerary.pdf'}, {id: 't1', type: 'tab', name: 'Trains to the coast'}], timestamp: 9},
  {role: 'user', content: 'Plan three days from this itinerary.\nKeep it short.', timestamp: 10},
  answer(11, [{type: 'thinking', thinking: 'The file has dates.\n\n**Reading the itinerary**\nThen the trains.'}, call('c1', 'read_file', {path: '/Users/me/itinerary.pdf'}), call('c2', 'websearch', {query: 'coast trains timetable'}), call('c3', 'webfetch', {url: 'https://trains.example/coast'}), say('I have the dates and the trains.')], 'toolUse'),
  done('c1', 'read_file', 'three pages'),
  done('c2', 'websearch', 'results'),
  done('c3', 'webfetch', 'timetable'),
  {role: 'steering', id: 's1', content: 'Add museums on day three.', timestamp: 12},
  answer(13, [call('c4', 'bash', {command: 'python plan.py --days 3'}), call('c5', 'edit_file', {path: 'plan.md'})], 'toolUse'),
  done('c4', 'bash', `Traceback (most recent call last):\n  File "plan.py", line 3\nNameError: name 'days' is not defined\n${'more output\n'.repeat(900)}`, true),
  done('c5', 'edit_file', 'ok', false, {additions: 12, deletions: 3}),
  answer(14, [say(MARKDOWN)]),
  {role: 'compaction', summary: 'Earlier: the user asked for a three-day plan from an itinerary; trains were checked.', timestamp: 15},
  {role: 'user', content: 'Now book it.', timestamp: 20},
  answer(21, [say('Booking needs your approval.'), call('c6', 'fixture_lookup', {name: 'booking', seats: 2})], 'toolUse'),
];

export const FAILED: Message[] = [{role: 'user', content: 'Summarise the report.', timestamp: 1}, answer(2, [say('Reading it now.')], 'error', 'The provider returned an error: overloaded.')];
/** A run that failed sign-in: Reconnect, where the host knows the account. */
export const SIGNED_OUT: Message[] = [{role: 'user', content: 'Summarise the report.', timestamp: 1}, {...answer(2, [], 'error', '401 Unauthorized: invalid  api key'), provider: 'openai'}];
/** A run the person stopped: the aborted box with Retry. */
const LOGO_QUESTIONS = [{header: 'Which logo?', question: 'Which logo don’t you like, and what would you want changed?', options: [{label: 'The Aux app logo'}, {label: 'A logo in a project'}]}];
export const QUESTION_ANSWERED: Message[] = [
  {role: 'user', content: 'Send this feedback about Aux to the Aux team: I don’t like the logo', timestamp: 1},
  answer(2, [call('q1', 'ask_user_question', {questions: LOGO_QUESTIONS})], 'toolUse'),
  done('q1', 'ask_user_question', 'Answers from the user (1 requested)\n\n- Which logo?: The Aux app logo', false, {answers: [{header: 'Which logo?', answer: 'The Aux app logo'}]}),
  answer(3, [call('f1', 'submit_feedback', {category: 'idea', message: 'I don’t like the Aux app logo.'})], 'toolUse'),
  done('f1', 'submit_feedback', 'Sent to the Aux team as an idea.'),
  answer(4, [say('Sent — the Aux team has your feedback about the app logo.')]),
];
/** A question still open: the conversation says it waits, the composer holds the card. */
export const QUESTION_OPEN: Message[] = [
  {role: 'user', content: 'Send this feedback about Aux to the Aux team: I don’t like the logo', timestamp: 1},
  answer(2, [call('q1', 'ask_user_question', {questions: LOGO_QUESTIONS})], 'toolUse'),
];

export const STOPPED: Message[] = [{role: 'user', content: 'Summarise the report.', timestamp: 1}, answer(2, [say('Reading it now.')], 'aborted', 'Request was aborted')];

const CHART = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABgCAIAAAAVRe7OAAABF0lEQVR42u3Ryw2DQBBEQSJyaERMAIBhzUfymRQaVuKwKundR9PVjeUfNmXNWd+4JWvNKnG/rC1rjzuyzqwOMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMOD3gD/98DjAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMOC2gWuGBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDbhu45mHAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMOC2gWsOAwYMGDBgwIABAwYMGDBgwIABAwYMGDBgwIABAwYMGDBgwIABAwYM+C7wBe5Sr6SaJMQuAAAAAElFTkSuQmCC';
export const PICTURES: Message[] = [
  {role: 'user', content: 'Chart the fares by month.', timestamp: 1},
  answer(2, [say(`Here is the chart:

![Fares by month](${CHART})

The source table is on [the operator’s site](https://www.cp.pt/passageiros/en), and their own chart is here: ![CP’s fare chart](https://www.cp.pt/fares/chart.png).`)]),
];

/** A long chat, to see that scrolling stays cheap. */
export const LONG: Message[] = Array.from({length: 500}, (_, turn): Message[] => [
  {role: 'user', content: `Question ${turn + 1}: what about item ${turn + 1}?`, timestamp: turn * 10 + 1},
  answer(turn * 10 + 2, [call(`l${turn}`, 'read_file', {path: `notes/item-${turn + 1}.md`}), say(`Item ${turn + 1} is fine. ${'It has been checked against the list. '.repeat(1 + (turn % 5))}`)]),
  done(`l${turn}`, 'read_file', 'ok'),
]).flat();

const spawn = (id: string, description: string): Block => call(id, 'subagent', {action: 'spawn', description, prompt: `${description}.`, run_in_background: true});
const spawned = (id: string, taskId: string): Message => done(id, 'subagent', `task_id: ${taskId}\nstatus: running`, false, {taskId});
const SPAWNS = ['Check memory preferences', 'Draft parallel workflow', 'Research subagent best practices', 'Compare hotel prices near the harbour for three nights in late spring, with breakfast'];
const spawnRun = (prefix: string, after: Block[] = []): Message[] => [
  {role: 'user', content: 'Spin up a few sub-agents', timestamp: 1},
  answer(2, [say('Spinning up four sub-agents in parallel: your preferences, a parallel-workflow template, best practices and hotel prices.'), ...SPAWNS.map((description, index) => spawn(`${prefix}s${index}`, description)), ...after], 'toolUse'),
  ...SPAWNS.map((_, index) => spawned(`${prefix}s${index}`, `${prefix}${index}`)),
];
export const SUBAGENTS_RUNNING: Message[] = spawnRun('k');
export const SUBAGENTS_DONE: Message[] = [
  ...spawnRun('d', [call('dr', 'read_file', {path: 'notes/subagents.md'})]),
  done('dr', 'read_file', 'ok'),
  {role: 'steering', id: 'old1', content: 'Subagent d1 (Draft parallel workflow) finished: idle. Use subagent_wait for its result.', timestamp: 4},
  {role: 'steering', id: 'new1', sourceRole: 'system-message', content: 'Sub-agents finished: d0 ("Check memory preferences"): idle. Use subagent_wait for their results.', timestamp: 5},
  answer(6, [say('All four are back: no saved preferences, a three-step workflow, five practices worth keeping and two hotels under budget.')]),
];
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const LAST_WORDS = [
  '**Result: no memory found.**\n1. The `USER.md` and `MEMORY.md` briefings contain no preferences on sub-agents, parallel work, or delegation.',
  '**3-Agent Parallel Workflow**\n\n**1. Scout —** Gather source facts/context, no changes. *Returns:* bullet list: fact + URL/file path',
  '## Best practices\n\n- Give each sub-agent **one** clear task\n- Ask for a short, structured result',
  'Two hotels fit: [Harbour View](https://example.com) at €140 and _Casa do Cais_ at €155 a night.',
];
/** What `sessions.listPreviewItems` answers for those sub-agents: the third of the running ones still at work. */
export const subagentPreviews = (ids: readonly string[]) => ids.map(id => {
  const index = Number(id.slice(1)), isRunning = id === 'k2';
  return {id, status: isRunning ? 'running' : 'idle', model: index === 3 ? {provider: 'anthropic', modelId: 'claude-sonnet-4-5'} : {provider: 'muse-cli', modelId: 'ember'},
    updatedAt: minutesAgo(index + 1), latestRun: {startedAt: minutesAgo(index + 2)}, previewText: isRunning ? undefined : LAST_WORDS[index]};
});

export const CARDS: Message[] = [
  {role: 'user', content: 'How does the week look?', timestamp: 1},
  answer(2, [say(`\`\`\`visual
<!doctype html><html><head><title>Lisbon forecast</title></head><body>
<article class="aux-card">
<h2>Lisbon</h2><small>Three-day outlook · Sample data</small>
<div class="aux-value">19 °C</div>
<ol>
<li><time>Today</time><data>20° / 12°</data><small>Sunny until late afternoon</small></li>
<li><time>Tomorrow</time><data>18° / 10°</data><small>Light rain before noon, overcast later</small></li>
<li><time>Friday</time><data>21° / 14°</data><small>Clear</small></li>
</ol></article></body></html>
\`\`\`

\`\`\`visual
<!doctype html><html><head><title>Daily close</title></head><body>
<article class="aux-card"><h2>Daily close</h2><small>USD · Sample data</small>
<div class="aux-value">$52.30</div><small>+$2.50 this week</small>
<details><summary>Daily values</summary><ol class="aux-trend">
<li><time>Mon</time><data value="49.8">$49.80</data></li>
<li><time>Tue</time><data value="51.4">$51.40</data></li>
<li><time>Wed</time><data value="50.7">$50.70</data></li>
<li><time>Thu</time><data value="52.9">$52.90</data></li>
<li><time>Fri</time><data value="52.3">$52.30</data></li>
</ol></details></article></body></html>
\`\`\``)]),
];
