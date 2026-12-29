import assert from 'node:assert/strict';
import {runOf} from '../runs.ts';
import {runFrames} from '../testing.ts';
import {test} from 'node:test';
import {DaemonError, type Daemon} from '../../platform/daemon.ts';
import type {Binding} from '../../platform/binding.ts';
import {textFile} from '../composer/attachments.ts';
import {panelConversations} from '../page/panel-conversations.ts';
import {createDraftStore} from '../composer/draft-store.ts';
import type {PromptStash, StashedPrompt} from '../composer/prompt-stash.ts';
import type {Attachment, Frame, Message} from '../messages.ts';
import {assistant, call, framesOf, result, text, user} from '../testing.ts';
import {openStream, type Command, type ConnectionState, type Socket} from './stream-client.ts';
import {createChat, messageControlKey, messageControlsOf, messageControlStatus, queueOf, type Session, type StoreOptions} from './store.ts';

type Handlers = Parameters<StoreOptions['openStream']>[1];
const settle = () => new Promise(resolve => setImmediate(resolve));
/** `models.listAvailable` as the daemon replies: one flat list of model info. */
const MODELS = [{id: 'm', name: 'Model', provider: 'p', reasoning: true, contextWindow: 200_000, maxTokens: 64_000, availableThinkingLevels: ['off', 'low', 'high'], supportsFastMode: false, supportsVision: true, isCustom: false}];
const MODEL = {provider: 'p', modelId: 'm', thinkingLevel: 'off', fastMode: false};
/** A new chat on the account's first model, with no level saved for it: the level fitted as the daemon fits one, High. */
const FIRST_MODEL = {...MODEL, thinkingLevel: 'high'};

/** A chat over a recording daemon and stream. `replies` answers daemon calls by path; a function is called with the input. */
async function chat(given: {desk?: Pick<StoreOptions, 'draftScope' | 'initialDraft' | 'deskContext' | 'deskTabs' | 'watchDesk'>; handoffOnCreate?: boolean; pagedTranscript?: boolean; session?: Partial<Session> | null; messages?: Message[]; replies?: Record<string, unknown>; whileRunning?: 'steer' | 'queue'; profileId?: string; browserBinding?: StoreOptions['browserBinding']; followed?: StoreOptions['followed']; subscribe?: StoreOptions['subscribe']; preferences?: Record<string, string>; isAway?: boolean; onCompared?: StoreOptions['onCompared']; githubTask?: StoreOptions['githubTask']; promptStash?: PromptStash; drafts?: StoreOptions['drafts']; now?: () => number; holdsAnswers?: boolean; openStream?: StoreOptions['openStream']; seed?: StoreOptions['seed']} = {}) {
  const calls: unknown[][] = [];
  let cliStatusQueries = 0;
  const sent: Command[] = [];
  const timers: {run: () => void; ms: number}[] = [];
  const created: string[] = [];
  let handlers!: Handlers;
  let streamsClosed = 0;
  /** What the daemon answers the next confirmed commands with, once set: a refusal. */
  let refusal: string | undefined;
  /** With `holdsAnswers`, the confirmed commands still waiting for the daemon's answer, which the test gives. */
  const answers: {ack(): void; refuse(message: string): void}[] = [], holdsAnswers = given.holdsAnswers;
  const streamAccounts: number[] = [];
  const preferences: Record<string, string> = {...given.preferences};
  let record: Session | undefined = given.session === null ? undefined : {id: 'chat1', status: 'idle', model: MODEL, ...given.session};
  const replies: Record<string, unknown> = {'models.listAvailable': MODELS, 'sessions.get': () => record, 'sessions.messages': given.messages ?? [], 'sessions.createAndPrompt': {id: 'new1', status: 'running', model: MODEL}, ...given.replies};
  const answer = (kind: string) => async (path: string, input?: object) => {
    if (path === 'chats.cliStatus') cliStatusQueries++;
    if (!['sessions.get', 'sessions.messages', 'sessions.messageRows', 'sessions.listRuns', 'models.listAvailable', 'settings.getAll', 'chats.cliStatus', 'models.getSubscriptionUsage', 'chats.rewindState'].includes(path)) calls.push([path, input]);
    const reply = replies[path];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  const daemon = {binding: async () => ({accountId: 4, browserProfile: {profileId: given.profileId ?? 'P1'}}), query: answer('query'), mutate: answer('mutate')} as unknown as Daemon;
  const store = createChat({
    ...given.desk,
    sessionId: record?.id,
    source: given.handoffOnCreate ? 'tasks-page' : 'sidepanel',
    handoffOnCreate: given.handoffOnCreate,
    pagedTranscript: given.pagedTranscript,
    daemon,
    ...(given.drafts ? {drafts: given.drafts} : {}),
    subscribe: given.subscribe,
    ...(given.browserBinding ? {browserBinding: given.browserBinding} : {}),
    ...(given.followed ? {followed: given.followed} : {}),
    openStream: given.openStream ?? ((_id, given, accountId) => ((handlers = given), streamAccounts.push(accountId), {send: command => (sent.push(command), `cmd-${sent.length}`),
      close() {
        streamsClosed++;
        for (const answer of answers.splice(0)) answer.refuse('The connection to the chat closed.');
      },
      async sendConfirmed(command, onSent) {
        sent.push(command);
        onSent?.();
        if (refusal) throw Error(refusal);
        if (holdsAnswers) await new Promise<void>((resolve, reject) => void answers.push({ack: resolve, refuse: message => reject(Error(message))}));
      }})),
    whileRunning: given.whileRunning ?? 'steer',
    now: given.now ?? (() => 5_000),
    later: (run, ms) => void timers.push({run, ms}),
    onCreated: id => void created.push(id),
    ...(given.onCompared ? {onCompared: given.onCompared} : {}),
    ...(given.githubTask ? {githubTask: given.githubTask} : {}),
    ...(given.promptStash ? {promptStash: given.promptStash} : {}),
    ...(given.seed ? {seed: given.seed} : {}),
    preferences: {getItem: key => preferences[key] ?? null, setItem: (key, value) => void (preferences[key] = value)},
  });
  // A daemon that is away is waited for: the opening settles when it answers, after the test's own timers.
  const opening = store.open();
  if (!given.isAway) await opening;
  await settle();
  return {store, calls, preferences, sent, timers, created, frames: (frames: Frame[]) => handlers.onFrames(frames), connection: (state: ConnectionState) => handlers.onConnection(state), refused: (message: string, commandId: string) => handlers.onError(message, commandId), refuses: (message: string) => void (refusal = message), answers, gone: () => handlers.onGone?.(), streamsClosed: () => streamsClosed, streamAccounts, setRecord: (next: Partial<Session>) => (record = {...record!, ...next}), replies, cliStatusQueries: () => cliStatusQueries};
}

test('a stored chat with the SQLite default model opens with its transcript and no selection', async () => {
  for (const model of [{}, {provider: 'p'}, {modelId: 'm'}, MODEL]) {
    const {store} = await chat({messages: [user(1, 'Hello'), assistant(2, [text('Hi')])],
      replies: {'sessions.get': {id: 'chat1', status: 'idle', model}}});
    assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:1', 'agent-run/assistant:2']);
    assert.deepEqual(store.session.get()?.model, model === MODEL ? MODEL : undefined);
    store.close();
  }
});

test('opening loads the chat, its messages and the models, and connects', async () => {
  const {store, cliStatusQueries} = await chat({messages: [user(1, 'Hello'), assistant(2, [text('Hi')])]});
  assert.deepEqual([store.transcript.get().rows.map(row => row.key), store.session.get()?.id, store.models.get()?.length, store.chatState()], [['user:1', 'agent-run/assistant:2'], 'chat1', 1, 'idle']);
  assert.equal(cliStatusQueries(), 0);
});

test('desktop history keeps its order through replay and refreshes pages only after a repair', async () => {
  const oldest = {id: '40', msg: user(40, 'Oldest')}, recent = {id: '100', msg: user(100, 'Recent')};
  let current = {generation: 'a', rows: [recent], runs: [], nextBefore: 100};
  const {store, calls, connection, frames} = await chat({pagedTranscript: true, replies: {
    'sessions.transcriptPage': ({cursor}: {cursor?: {before: number}}) => cursor ? {generation: 'a', rows: [oldest], runs: []} : current,
  }});
  assert.deepEqual(store.transcript.get().stream.messages, [recent.msg]);
  assert.equal(store.history.get().hasOlder, true);
  await store.loadEarlier();
  assert.deepEqual(store.transcript.get().stream.messages, [oldest.msg, recent.msg]);
  assert.equal(store.rowIndex.get()?.ids['user:40'], '40');
  const later = {id: '140', msg: user(140, 'New')};
  current = {...current, rows: [recent, later]};
  connection({status: 'reconnecting', since: 5_000});
  connection({status: 'open', since: 5_000});
  frames([{op: 'event', runId: 'r', seq: 1, event: {type: 'message_end', message: later.msg}}]);
  await settle();
  assert.deepEqual(store.transcript.get().stream.messages, [oldest.msg, recent.msg, later.msg]);
  assert.equal(store.history.get().hasOlder, false);
  assert.deepEqual(calls.filter(([name]) => name === 'sessions.transcriptPage').map(([, input]) => (input as {cursor?: unknown}).cursor), [undefined, {generation: 'a', before: 100}]);

  current = {generation: 'b', rows: [later], runs: [], nextBefore: 140};
  frames([
    {op: 'resync'},
    {op: 'snapshot', rows: [later], truncated: false, checkpoint: {runId: null, seq: 0, live: null}},
  ]);
  await settle();
  assert.deepEqual(store.transcript.get().stream.messages, [later.msg]);
  assert.equal(store.rowIndex.get()?.ids['user:40'], undefined);
  assert.equal(store.history.get().hasOlder, true);
  assert.deepEqual(calls.filter(([name]) => name === 'sessions.transcriptPage').map(([, input]) => (input as {cursor?: unknown}).cursor), [undefined, {generation: 'a', before: 100}, undefined]);
});

test('an idle reconnect reloads the transcript when the session changed off-socket without a resync', async () => {
  const initial = user(1, 'Initial'), offSocket = assistant(2, [text('Finished on phone')]);
  let sessionState: Record<string, unknown> = {id: 'chat1', status: 'idle', updatedAt: '2026-11-24T00:00:00.000Z', transcriptRevision: 1};
  let stored: Message[] = [initial];
  const {store, connection} = await chat({
    messages: stored,
    replies: {
      'sessions.get': () => sessionState,
      'sessions.messages': () => stored,
    },
  });
  assert.deepEqual(store.transcript.get().stream.messages, [initial]);
  // While disconnected, another device runs and completes a turn with no replay/resync on reconnect.
  sessionState = {...sessionState, updatedAt: '2026-11-24T00:05:00.000Z'};
  stored = [initial, offSocket];
  connection({status: 'reconnecting', since: 5_000});
  connection({status: 'open', since: 5_000});
  await settle();
  assert.deepEqual(store.transcript.get().stream.messages, [initial, offSocket]);
});


test('a delayed reconnect read cannot mark a finished turn as running again', async () => {
  const {store, frames, connection, replies} = await chat({session: {status: 'running'}});
  let finish!: (reply: Session) => void;
  replies['sessions.get'] = () => new Promise(resolve => (finish = resolve));
  connection({status: 'reconnecting', since: 5_000});
  connection({status: 'open', since: 5_001});
  replies['sessions.get'] = {id: 'chat1', status: 'idle', model: MODEL};
  frames(framesOf('r', [{type: 'agent_end'}]));
  await settle();
  assert.equal(store.chatState(), 'idle');
  finish({id: 'chat1', status: 'running', model: MODEL});
  await settle();
  assert.equal(store.chatState(), 'idle');
});

test('desktop restores the existing transcript path with an older daemon', async () => {
  const original = user(1, 'Legacy fallback');
  const {store} = await chat({pagedTranscript: true, messages: [original], replies: {
    'sessions.transcriptPage': new DaemonError('No procedure found on path "sessions.transcriptPage"', 404, 'NOT_FOUND'),
  }});
  assert.deepEqual(store.transcript.get().stream.messages, [original]);
  assert.equal(store.history.get().hasOlder, false);
});

test('a paged chat reads finished turns without their tool output, reads a turn\'s when asked, and keeps it through later reads', async () => {
  const omitted = {...result('c1', '', {content: [], outputOmitted: true}), timestamp: 3}, whole = {...result('c1', 'the build log'), timestamp: 3};
  const page = {generation: 'g', runs: [], rows: [{id: '0', msg: user(1, 'Build?')}, {id: '10', msg: assistant(2, [call('c1', 'bash')], {stopReason: 'toolUse'})}, {id: '20', msg: omitted}, {id: '30', msg: assistant(4, [text('Green.')])}]};
  const {store, calls, frames} = await chat({pagedTranscript: true, replies: {
    'sessions.transcriptPage': page,
    'sessions.toolOutput': ({ids}: {ids: string[]}) => ({rows: ids.map(id => ({id, msg: whole}))}),
  }});
  const reads = (name: string) => calls.filter(([path]) => path === name).map(([, input]) => input);
  assert.deepEqual(reads('sessions.transcriptPage'), [{accountId: 4, sessionId: 'chat1', withoutToolOutput: true}]);
  await store.loadToolOutput([omitted]);
  assert.deepEqual(reads('sessions.toolOutput'), [{accountId: 4, sessionId: 'chat1', ids: ['20'], generation: 'g'}]);
  assert.deepEqual(store.transcript.get().stream.messages[2], whole);
  // Read again (a repair), the page still leaves it out: what was read is put back.
  frames([{op: 'resync'}]);
  await settle();
  assert.equal(reads('sessions.transcriptPage').length, 2);
  assert.deepEqual(store.transcript.get().stream.messages[2], whole);
  // What was read is not asked for again.
  await store.loadToolOutput('all');
  assert.equal(reads('sessions.toolOutput').length, 1);
});

test('a run\'s end reads only what it appended to the page', async () => {
  const first = {id: '0', msg: user(1, 'Hi')}, reply = {id: '10', msg: assistant(2, [text('Hello')])};
  const asked = {id: '20', msg: user(3, 'Again')}, again = {id: '30', msg: assistant(4, [text('Hello again')])};
  const {store, calls, frames} = await chat({pagedTranscript: true, replies: {
    'sessions.transcriptPage': ({after}: {after?: unknown}) => ({generation: 'g', runs: [], rows: after ? [asked, again] : [first, reply]}),
  }});
  frames(runFrames('r', [asked.msg, again.msg]));
  await settle();
  assert.deepEqual(store.transcript.get().stream.messages, [first.msg, reply.msg, asked.msg, again.msg]);
  assert.deepEqual(calls.filter(([path]) => path === 'sessions.transcriptPage').map(([, input]) => input),
    [{accountId: 4, sessionId: 'chat1', withoutToolOutput: true}, {accountId: 4, sessionId: 'chat1', after: {id: '10', generation: 'g'}}]);
  assert.equal(store.rowIndex.get()?.ids['user:3'], '20');
});

function memoryStash(): PromptStash {
  const messages = new Map<string, StashedPrompt[]>();
  return {
    list: async scope => (messages.get(scope) ?? []).map(prompt => ({id: prompt.id, savedAt: prompt.savedAt, preview: prompt.text, attachmentCount: prompt.attachments.length})),
    read: async (scope, id) => messages.get(scope)?.find(prompt => prompt.id === id),
    save: async (scope, prompt) => { messages.set(scope, [...(messages.get(scope) ?? []), prompt]); },
    remove: async (scope, id) => { messages.set(scope, (messages.get(scope) ?? []).filter(prompt => prompt.id !== id)); },
  };
}

test('creating a saved prompt leaves the current draft untouched', async () => {
  const {store, sent} = await chat({promptStash: memoryStash(), session: null});
  store.typed('Unrelated draft');
  await store.savePromptText('   ');
  await store.savePromptText('Reusable message');
  assert.deepEqual((await store.listStashedPrompts()).map(item => item.preview), ['Reusable message']);
  assert.equal(store.composer.get().input.text, 'Unrelated draft');
  assert.deepEqual(sent, []);
  store.close();
});

test('saved prompts survive a reopened composer and keep their own attachments and profile', async () => {
  const promptStash = memoryStash();
  const {store, sent} = await chat({promptStash, session: null});
  store.followTab({id: 'tab', type: 'tab', url: 'https://example.test'});
  store.typed('First bug report');
  await store.attach({id: 'a', type: 'file', name: 'capture.png', mimeType: 'image/png', data: 'aW1hZ2U='});
  await store.stashPrompt();
  assert.deepEqual([store.composer.get().input.text, store.composer.get().attachments.map(each => each.id), sent], ['', ['followed-tab'], []]);
  store.typed('Second draft');
  await store.stashPrompt();
  store.close();

  const {store: reopened} = await chat({promptStash, session: null});
  const [first, second] = await reopened.listStashedPrompts();
  assert.deepEqual([first?.preview, second?.preview], ['First bug report', 'Second draft']);
  await reopened.restoreStashedPrompt(first!.id);
  assert.deepEqual([reopened.composer.get().input.text, reopened.composer.get().attachments.map(each => each.data)], ['First bug report', ['aW1hZ2U=']]);
  await assert.rejects(reopened.restoreStashedPrompt(second!.id), /Save or clear/);
  const {store: otherProfile} = await chat({promptStash, session: null, profileId: 'P2'});
  assert.deepEqual(await otherProfile.listStashedPrompts(), []);
  const {store: privateChat} = await chat({promptStash, session: {incognito: true}});
  assert.equal(privateChat.canUseStash(), false);
});

test('a restored draft reports missing uploads and a failed save leaves the composer intact', async () => {
  const promptStash = memoryStash();
  const {store} = await chat({promptStash, replies: {'sessions.files.metadata': new DaemonError('Missing', 404, 'NOT_FOUND')}});
  await store.attach({id: 'a', type: 'file', name: 'capture.png', path: './attachments/capture.png'});
  store.typed('Look at this');
  await store.stashPrompt();
  const [saved] = await store.listStashedPrompts();
  await store.restoreStashedPrompt(saved!.id);
  assert.deepEqual([store.composer.get().input.text, store.composer.get().attachments, store.composer.get().notice], ['Look at this', [], 'Attach these files again before sending: capture.png']);
  promptStash.save = async () => { throw Error('Disk full'); };
  await assert.rejects(store.stashPrompt(), /Disk full/);
  assert.equal(store.composer.get().input.text, 'Look at this');
  assert.equal((await store.listStashedPrompts()).length, 1);
});

test('a first reply that finishes while opening is recovered from the stored turn', async () => {
  const prompt = user(1, 'Hello');
  const {store, frames, replies, setRecord} = await chat({session: {status: 'running'}, messages: [prompt]});
  assert.equal(store.transcript.get().stream.isStreaming, true);
  replies['sessions.messages'] = [prompt, assistant(2, [text('Hi')])];
  setRecord({status: 'idle'});
  frames([{op: 'ready', running: false}]);
  await settle();
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:1', 'agent-run/assistant:2']);
  assert.equal(store.chatState(), 'idle');
});

test('typing changes the composer and nothing else: the transcript, the chat and the connection are not told', async () => {
  const {store} = await chat({messages: [user(1, 'Hello'), assistant(2, [text('Hi')])]});
  const told = {transcript: 0, session: 0, connection: 0, composer: 0};
  for (const name of ['transcript', 'session', 'connection', 'composer'] as const) store[name].subscribe(() => void told[name]++);
  const rows = store.transcript.get().rows;
  for (const typed of ['W', 'Wh', 'Why', 'Why?']) store.typed(typed);
  assert.deepEqual([told, store.transcript.get().rows === rows, store.composer.get().input.text], [{transcript: 0, session: 0, connection: 0, composer: 4}, true, 'Why?']);
});

test('an idle chat is sent a prompt; the draft clears and the chat reads as running at once', async () => {
  const {store, sent} = await chat();
  store.typed(' Hello ');
  await store.send(false);
  assert.deepEqual(sent, [{type: 'prompt', message: {role: 'user', content: 'Hello', timestamp: 5_000}}]);
  assert.deepEqual([store.composer.get().input.text, store.session.get()?.status, store.composer.get().sender.phase, store.chatState()], ['', 'running', 'idle', 'running']);
});

test('with attachments the message goes as the attachments entry and then the message', async () => {
  const {store, sent} = await chat();
  store.attach({id: 'f1', type: 'file', name: 'plan.pdf'});
  store.typed('Look');
  await store.send(false);
  const [command] = sent;
  assert.deepEqual(command?.type === 'prompt' && Array.isArray(command.message) && command.message.map(entry => entry.role), ['user-message-metadata', 'user']);
  assert.deepEqual(store.composer.get().attachments, []);
});

test('a skill the text names goes with the message as its attachment; a command of the person\'s goes with the prompt it sent', async () => {
  const pdf = {name: 'pdf', path: 'builtin/pdf', creator: 'builtin'};
  const review = {name: 'review', description: '', source: 'aux', path: '/r.md', enabled: true, notes: [], kind: 'command', template: 'Review $ARGUMENTS', subagent: false};
  const {store, sent} = await chat({replies: {'projects.listSkills': [pdf], 'projects.listAgentFiles': {agents: [], commands: [review], problems: []}}});
  await store.readAgentFiles();
  store.typed('$pdf merge these');
  await store.send(false);
  await store.runCustomCommand(review as never, 'the diff');
  // The second goes into the run the first started.
  const attachments = sent.map(command => ('message' in command && Array.isArray(command.message) && command.message[0]?.role === 'user-message-metadata' ? command.message[0].attachments : []));
  assert.deepEqual(attachments, [[{id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf', creator: 'builtin'}], [{id: 'command:review', type: 'command', name: 'review'}]]);
});

test('Live starts separately with the chosen model, permissions, profile and plan, keeping the composer intact', async () => {
  const {store, calls} = await chat({session: null, replies: {'sessions.create': {id: 'live'}}});
  const binding = {accountId: 4, browserProfile: {profileId: 'P1'}};
  const anchor = {profileId: 'P1', browserMode: 'incognito' as const, windowId: 7, anchorTargetId: 'T'};
  store.setProject('p1');
  await store.setPlan(true);
  store.typed('Draft, not sent');
  await assert.rejects(store.createLiveSession({...binding, accountId: 5}, anchor, true), /Account changed/);
  const {message: _message, ...choices} = await store.newChatRequest('');
  const created = await store.createLiveSession(binding, anchor, true);
  assert.equal(created.id, 'live');
  assert.deepEqual(calls.filter(([name]) => name === 'sessions.create'), [['sessions.create', {
    accountId: 4, trigger: {type: 'user', source: 'slipstream'}, ...choices, incognito: true, browserBinding: anchor,
  }]]);
  assert.equal(store.composer.get().input.text, 'Draft, not sent');
  assert.equal(store.session.get(), undefined);
});

test('a new chat request made beside the composer carries its choices, plan mode and the skills its text activates', async () => {
  const pdf = {name: 'pdf', path: 'builtin/pdf', creator: 'builtin'};
  const {store} = await chat({session: null, replies: {'projects.listSkills': ({projectId}: {projectId: string | null}) => (projectId === 'p1' ? [pdf] : [])}});
  store.setProject('p1');
  await store.setPlan(true);
  store.typed('Separate draft');
  const request = await store.newChatRequest('$pdf merge these');
  assert.equal(request.projectId, 'p1');
  assert.equal(request.planMode, true);
  assert.deepEqual(request.message.map(entry => entry.role), ['user-message-metadata', 'user']);
  assert.deepEqual(request.message[1], {role: 'user', content: '$pdf merge these', timestamp: 5_000});
  assert.equal(store.composer.get().input.text, 'Separate draft');
});

test('Return while a file is being read sends once the read attaches it, once, and a failed read is counted done', async () => {
  const {store, calls} = await chat({session: null});
  const file = {id: 'f1', type: 'file', name: 'notes.txt', data: 'YQ==', mimeType: 'text/plain'} as const;
  let finish!: (read: {attached: Attachment[]; notice: string}) => void;
  const reading = store.whileReading(new Promise<{attached: Attachment[]; notice: string}>(resolve => (finish = resolve)), [file]);
  store.typed('Read the attached file');
  assert.equal(store.composer.get().reading, 1);
  assert.deepEqual(store.composer.get().readingFiles.map(item => item.name), ['notes.txt']);
  const sends = [store.send(false), store.send(false)];
  await settle();
  assert.deepEqual(calls.filter(([path]) => path === 'sessions.createAndPrompt'), []);
  finish({attached: [file], notice: ''});
  await reading;
  await Promise.all(sends);
  const made = calls.filter(([path]) => path === 'sessions.createAndPrompt');
  assert.equal(made.length, 1);
  assert.deepEqual(((made[0]![1] as {message: {attachments?: Attachment[]}[]}).message[0]!.attachments ?? []).map(each => each.id), ['f1']);
  await store.whileReading(Promise.reject(new Error('unreadable'))).catch(() => {});
  assert.equal(store.composer.get().reading, 0);
  assert.deepEqual(store.composer.get().readingFiles, []);
});

test('while a run is going, Return follows the preference and Command-Return is the other', async () => {
  const commands = async (whileRunning: 'steer' | 'queue', isCommandReturn: boolean) => {
    const {store, sent} = await chat({session: {status: 'running'}, whileRunning});
    store.typed('More');
    await store.send(isCommandReturn);
    return sent.map(command => command.type);
  };
  assert.deepEqual([await commands('steer', false), await commands('steer', true), await commands('queue', false), await commands('queue', true)], [['steer'], ['queue'], ['queue'], ['steer']]);
});

test('an open chat applies the saved follow-up preference and follows changes for its own account', async () => {
  let changed!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  let followUpBehavior = 'queue';
  const {store, sent} = await chat({
    session: {status: 'running'},
    replies: {'settings.getAll': () => ({followUpBehavior})},
    subscribe: (_patterns, listener) => ((changed = listener), () => {}),
  });
  assert.equal(store.followUpBehavior.get(), 'queue');
  followUpBehavior = 'steer';
  changed({name: 'settings:changed', data: {accountId: 7, key: 'followUpBehavior'}});
  await settle();
  assert.equal(store.followUpBehavior.get(), 'queue');
  changed({name: 'settings:changed', data: {accountId: 4, key: 'followUpBehavior'}});
  await settle();
  store.typed('More');
  await store.send(false);
  assert.equal(store.followUpBehavior.get(), 'steer');
  assert.deepEqual(sent.map(command => command.type), ['steer']);
});

test('a follow-up waits for the saved preference when the settings read is still in flight', async () => {
  let finish!: (settings: {followUpBehavior: string}) => void;
  const {store, sent} = await chat({session: {status: 'running'}, whileRunning: 'queue',
    replies: {'settings.getAll': () => new Promise(resolve => { finish = resolve; })}});
  store.typed('More');
  const sending = store.send(false);
  await settle();
  assert.equal(sent.length, 0);
  finish({followUpBehavior: 'steer'});
  await sending;
  assert.deepEqual(sent.map(command => command.type), ['steer']);
});

test('settings changed after Return apply to the next follow-up while this one captures its tab', async () => {
  let changed!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  let finish!: () => void;
  let followUpBehavior = 'queue';
  const capture = new Promise<void>(resolve => { finish = resolve; });
  const {store, sent} = await chat({session: {status: 'running'}, followed: () => capture,
    replies: {'settings.getAll': () => ({followUpBehavior})},
    subscribe: (_patterns, listener) => ((changed = listener), () => {}),
  });
  store.typed('First');
  const sending = store.send(false);
  followUpBehavior = 'steer';
  changed({name: 'settings:changed', data: {accountId: 4, key: 'followUpBehavior'}});
  await settle();
  finish();
  await sending;
  store.typed('Second');
  await store.send(false);
  assert.deepEqual(sent.map(command => command.type), ['queue', 'steer']);
});

test('an open chat reads the settings only for the keys it uses, and a burst of changes costs one more read', async () => {
  let changed!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  let reads = 0, followUpBehavior = 'queue';
  const {store} = await chat({
    session: {status: 'running'},
    replies: {'settings.getAll': () => (reads++, {followUpBehavior})},
    subscribe: (_patterns, listener) => ((changed = listener), () => {}),
  });
  const before = reads;
  changed({name: 'settings:changed', data: {accountId: 4, key: 'mcp'}});
  changed({name: 'settings:changed', data: {accountId: 4, key: 'routineDeviceId'}});
  await settle();
  assert.equal(reads, before, 'keys a chat does not read');
  followUpBehavior = 'steer';
  for (let at = 0; at < 5; at++) changed({name: 'settings:changed', data: {accountId: 4, key: 'experimental'}});
  await settle();
  assert.deepEqual([reads - before, store.followUpBehavior.get()], [2, 'steer']);
});

test('an interrupted chat is steered with interrupt; with messages queued it asks first, and cancel keeps the draft', async () => {
  const plain = await chat({session: {status: 'interrupted'}});
  plain.store.typed('Go on');
  await plain.store.send(false);
  assert.deepEqual(plain.sent, [{type: 'steer', interrupt: true, message: {role: 'user', content: 'Go on', timestamp: 5_000}}]);

  const queued = [user(900, 'first queued'), user(901, 'second queued')];
  const asking = await chat({session: {status: 'interrupted', queuedMessages: queued}, replies: {'sessions.removeQueuedMessage': null}});
  asking.store.typed('Instead');
  await asking.store.send(false);
  assert.deepEqual([asking.store.composer.get().asksAboutQueue, asking.sent], [true, []]);
  await asking.store.answerQueueQuestion('cancel');
  assert.deepEqual([asking.store.composer.get().asksAboutQueue, asking.store.composer.get().input.text, asking.sent, asking.calls], [false, 'Instead', [], []]);
  await asking.store.send(false);
  await asking.store.answerQueueQuestion('clear');
  assert.deepEqual([asking.calls.map(call => call[0]), asking.sent.map(command => command.type)], [['sessions.removeQueuedMessage', 'sessions.removeQueuedMessage'], ['steer']]);

  const keeping = await chat({session: {status: 'interrupted', queuedMessages: queued}});
  keeping.store.typed('Also');
  await keeping.store.send(false);
  await keeping.store.answerQueueQuestion('send');
  assert.deepEqual([keeping.calls, keeping.sent.map(command => command.type)], [[], ['steer']]);
});

test('plan mode chosen in a new chat goes with its first message, on any model; a goal set there leaves it behind', async () => {
  const {store, calls} = await chat({session: null, replies: {'sessions.create': {id: 'new2', status: 'idle'}, 'sessions.goal': {id: 'new2', status: 'running'}}});
  await store.setPlan(true);
  store.typed('Start');
  await store.send(false);
  assert.equal((calls[0]![1] as {planMode?: boolean}).planMode, true);
  const goal = await chat({session: null, replies: {'sessions.create': {id: 'new2', status: 'idle'}, 'sessions.goal': {id: 'new2', status: 'running'}}});
  await goal.store.setPlan(true);
  await goal.store.runGoal('Ship it');
  assert.deepEqual([goal.calls[0]![0], (goal.calls[0]![1] as {planMode?: boolean}).planMode, goal.store.plan.get()], ['sessions.create', undefined, false]);
});

test('an open chat\'s plan mode is the chat\'s; Build turns it off and goes ahead, and a refusal takes it back', async () => {
  const planned = await chat({session: {toolState: {plan: true}}, messages: [user(1, 'Plan it'), assistant(2, [text('1. Read. 2. Change.')])], replies: {'models.providerCliSetPlan': {on: false}}});
  assert.equal(planned.store.plan.get(), true);
  planned.replies['models.providerCliSetPlan'] = () => {
    planned.setRecord({toolState: {}, status: 'running'});
    return {on: false, accepted: true};
  };
  await planned.store.buildPlan();
  assert.equal(planned.calls.length, 1);
  const [procedure, input] = planned.calls[0] as [string, {accountId: number; sessionId: string; on: boolean; build: {id: string; replyAt: number; prompt: string}}];
  assert.match(input.build.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual([procedure, input.accountId, input.sessionId, input.on, input.build.replyAt, input.build.prompt],
    ['models.providerCliSetPlan', 4, 'chat1', false, 2, 'Go ahead with the plan.']);
  assert.deepEqual([planned.store.plan.get(), planned.store.session.get()?.status, planned.sent], [false, 'running', []]);
  const refused = await chat({replies: {'models.providerCliSetPlan': new Error('Session not found')}});
  await refused.store.setPlan(true);
  assert.deepEqual([refused.store.plan.get(), refused.store.composer.get().notice], [false, 'Session not found']);
});

test('a new chat creates its first message with a connected model when the saved selection is retired', async () => {
  const {store, calls, created} = await chat({session: null, replies: {'settings.getAll': {
    defaultModel: {provider: 'aux-best-available', modelId: 'best'}, modelRoutingPolicy: {categories: {chat: true}},
  }}});
  assert.equal(store.chatState(), 'new');
  store.typed('Start');
  await store.send(false);
  assert.deepEqual(calls, [['sessions.createAndPrompt', {accountId: 4, trigger: {type: 'user', source: 'sidepanel'}, model: FIRST_MODEL, runtimeConfig: {finalConfirm: true}, message: [{role: 'user', content: 'Start', timestamp: 5_000}]}]]);
  assert.deepEqual([created, store.composer.get().input.text], [['new1'], '']);
});

// ── Per-chat MCP servers: begin ──
test('a new chat is made with the MCP servers chosen for it; back on its Project’s, it is made without a choice', async () => {
  for (const [mcpOff, runtimeConfig] of [[['linear'], {finalConfirm: true, mcpOff: ['linear']}], [null, {finalConfirm: true}]] as const) {
    const {store, calls} = await chat({session: null});
    store.chooseMcpOff(['notion']);
    store.chooseMcpOff(mcpOff);
    store.typed('Start');
    await store.send(false);
    assert.deepEqual((calls.find(([path]) => path === 'sessions.createAndPrompt')![1] as {runtimeConfig?: unknown}).runtimeConfig, runtimeConfig);
  }
});
// ── Per-chat MCP servers: end ──

test('a new chat left while it is being made opens no stream and moves no page', async () => {
  const made = Promise.withResolvers<Session>();
  const {store, created, streamAccounts} = await chat({session: null, replies: {'sessions.createAndPrompt': () => made.promise}});
  store.typed('Start');
  const sending = store.send(false);
  await settle();
  store.close();
  made.resolve({id: 'new1', status: 'running', model: MODEL});
  await sending;
  assert.deepEqual([created, streamAccounts], [[], []]);
});

test("a new chat started here has its record from the reply, during its first run; the daemon's title follows", async () => {
  let changed: (event: {name: string; data: Record<string, unknown>}) => void = () => {};
  const {store, setRecord} = await chat({session: null, subscribe: (_names, listener) => ((changed = listener), () => {}),
    replies: {'sessions.createAndPrompt': {id: 'new1', status: 'running', model: MODEL, projectId: 'p1', browserBinding: {windowId: 3}}}});
  store.typed('Start');
  await store.send(false);
  // What the header, the Project menu, the agent tab card and the Mac view read is there before any run ended.
  assert.deepEqual([store.session.get()?.id, store.session.get()?.status, store.session.get()?.projectId, store.chatState()], ['new1', 'running', 'p1', 'running']);
  setRecord({id: 'new1'});
  changed({name: 'session:updated', data: {accountId: 4, sessionId: 'new1', session: {id: 'new1', status: 'running', model: MODEL, projectId: 'p1', title: 'Trip plan'}}});
  assert.equal(store.session.get()?.title, 'Trip plan');
});

test('a new chat\'s first message is its run\'s prompt, never shown as queued, though the daemon keeps it on the queue until the run takes it', async () => {
  const first = {role: 'user', content: 'Start', timestamp: 5_000}, later = {role: 'user', content: 'Then this', timestamp: 6_000};
  const {store} = await chat({session: null, replies: {'sessions.createAndPrompt': {id: 'new1', status: 'running', model: MODEL, queuedMessages: [first, later]}}});
  store.typed('Start');
  await store.send(false);
  // Before the transcript has it there is no "Send now" row for it; a message queued after it is still one.
  assert.equal(store.session.get()?.id, 'new1');
  assert.deepEqual(queueOf(store.session.get()).map(each => each.text), ['Then this']);
});

test('a new chat\'s first message its run never took (the run failed first) then shows as queued, with Send now', async () => {
  const first = {role: 'user', content: 'Start', timestamp: 5_000};
  const {store, frames, setRecord} = await chat({session: null, replies: {'sessions.createAndPrompt': {id: 'new1', status: 'running', model: MODEL, queuedMessages: [first]}}});
  store.typed('Start');
  await store.send(false);
  assert.deepEqual(queueOf(store.session.get()), []);
  // The run ends without having taken it: the chat's record still holds it, and now it waits.
  setRecord({id: 'new1', status: 'errored', model: MODEL, queuedMessages: [first] as Message[]});
  frames(framesOf('r', [{type: 'agent_start'}]));
  frames(framesOf('r', [{type: 'agent_end'}], 2));
  await settle();
  assert.deepEqual(queueOf(store.session.get()).map(each => each.text), ['Start']);
});

test('a newly created panel shows the first prompt and recovers a reply that finished before the socket opened', async () => {
  const first = user(5_000, 'Start'), reply = assistant(5_001, [text('Already finished')]);
  const {store, frames, setRecord} = await chat({session: null, messages: [first, reply],
    replies: {'sessions.createAndPrompt': {id: 'new1', status: 'running', model: MODEL, queuedMessages: [first]}}});
  store.typed('Start');
  await store.send(false);
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:5000']);
  setRecord({id: 'new1', status: 'idle', model: MODEL, queuedMessages: []});
  frames([{op: 'ready', running: false}]);
  await settle();
  assert.deepEqual(store.transcript.get().stream.messages, [first, reply]);
  assert.equal(store.chatState(), 'idle');
});

test('a terminal provider error ahead of the prompt acknowledgment releases the composer', async () => {
  const {store, frames, answers, setRecord} = await chat({holdsAnswers: true});
  store.typed('Hello');
  const sending = store.send(false);
  await settle();
  setRecord({status: 'errored'});
  frames(framesOf('r1', [{type: 'agent_start'}, {type: 'agent_error', errorMessage: 'Provider failed'}]));
  answers[0]!.ack();
  await sending;
  assert.deepEqual([store.chatState(), store.transcript.get().rows.at(-1)?.type], ['idle', 'error']);
});

test('an open chat whose record has not arrived takes it from its first update, and an older read then gives way to it', async () => {
  let changed: (event: {name: string; data: Record<string, unknown>}) => void = () => {};
  let answer!: (record: unknown) => void;
  const {store} = await chat({isAway: true, subscribe: (_names, listener) => ((changed = listener), () => {}), replies: {'sessions.get': () => new Promise(resolve => (answer = resolve))}});
  await settle();
  assert.equal(store.session.get(), undefined);
  changed({name: 'session:updated', data: {accountId: 4, sessionId: 'chat1', session: {id: 'chat1', status: 'running', title: 'Read first'}}});
  assert.deepEqual([store.session.get()?.title, store.session.get()?.status], ['Read first', 'running']);
  answer({id: 'chat1', status: 'idle', title: 'Older'});
  await settle();
  assert.deepEqual([store.session.get()?.title, store.session.get()?.status], ['Read first', 'running']);
});

test('a GitHub task opens as an editable draft and reuses the same send request on retry', async () => {
  const url = 'https://github.com/team/repo/pull/1/files#diff-123R47';
  let failed = false;
  const {store, calls} = await chat({session: null,
    githubTask: {id: 'id', url, pullRequest: true, label: 'team/repo#1', selected: 'Check the total.', at: 5000},
    replies: {'sessions.createAndPrompt': () => {
      if (!failed) { failed = true; throw Error('Retry me'); }
      return {id: 'new1'};
    }},
  });
  assert.equal(calls.length, 0);
  assert.equal(store.canSend(), false);
  assert.match(store.composer.get().input.text, /diff-123R47\n\nSelected from GitHub\n> Check the total\./);
  store.setProject('storefront');
  store.typed('Check the selected line.');
  assert.equal(store.canSend(), true);
  await store.send(false);
  assert.equal(store.composer.get().input.text, 'Check the selected line.');
  await store.send(false);
  const admissions = calls.filter(([path]) => path === 'sessions.createAndPrompt');
  assert.equal(admissions.length, 2);
  assert.deepEqual(admissions[0], admissions[1]);
  const [procedure, request] = admissions[0] as [string, {githubTask: string; projectId: string; requestId: string}];
  assert.equal(procedure, 'sessions.createAndPrompt');
  assert.equal(request.githubTask, url);
  assert.equal(request.projectId, 'storefront');
  assert.match(request.requestId, /^[a-f0-9-]{36}$/);
});

test('a new chat carries the browser binding of the page that made it; a page that cannot tell still sends', async () => {
  // Four profiles share the account (a home with four Spaces): the chat is the third's, its window and tab.
  const bound = await chat({session: null, profileId: 'P3', browserBinding: async binding => ({profileId: binding.browserProfile!.profileId!, browserMode: 'default', windowId: 9, anchorTargetId: 'T9'})});
  bound.store.typed('Start');
  await bound.store.send(false);
  assert.deepEqual(bound.calls, [['sessions.createAndPrompt', {accountId: 4, trigger: {type: 'user', source: 'sidepanel'}, model: FIRST_MODEL, runtimeConfig: {finalConfirm: true}, browserBinding: {profileId: 'P3', browserMode: 'default', windowId: 9, anchorTargetId: 'T9'}, message: [{role: 'user', content: 'Start', timestamp: 5_000}]}]]);

  const unknown = await chat({session: null, browserBinding: async () => Promise.reject(new Error('no tab'))});
  unknown.store.typed('Start');
  await unknown.store.send(false);
  assert.deepEqual(unknown.calls, [['sessions.createAndPrompt', {accountId: 4, trigger: {type: 'user', source: 'sidepanel'}, model: FIRST_MODEL, runtimeConfig: {finalConfirm: true}, message: [{role: 'user', content: 'Start', timestamp: 5_000}]}]]);
});

test('nothing is sent with nothing to send, or with a model the chat no longer has', async () => {
  const empty = await chat();
  await empty.store.send(false);
  empty.store.typed('   ');
  await empty.store.send(false);
  assert.deepEqual([empty.sent, empty.store.canSend()], [[], false]);
  const gone = await chat({session: {model: {...MODEL, modelId: 'retired'}}});
  gone.store.typed('Hello');
  assert.equal(gone.store.canSend(), false);
});

test('with no provider or agent CLI connected nothing is sent, in a new chat or an open one', async () => {
  const none = await chat({session: null, replies: {'models.listAvailable': []}});
  none.store.typed('Hello');
  assert.deepEqual([none.store.models.get(), none.store.canSend()], [[], false]);
  await none.store.send(false);
  assert.deepEqual(none.calls, []);
  // The chat has no model of its own, so only the empty list holds it back.
  const open = await chat({session: {model: undefined}, replies: {'models.listAvailable': []}});
  open.store.typed('Hello');
  await open.store.send(false);
  assert.deepEqual([open.store.canSend(), open.sent], [false, []]);
  const some = await chat({session: null});
  some.store.typed('Hello');
  assert.equal(some.store.canSend(), true);
});

test('what is typed or attached while a new chat is being made stays in the composer; only what was sent leaves it', async () => {
  let made!: (reply: {id: string}) => void;
  const {store} = await chat({session: null, replies: {'sessions.createAndPrompt': () => new Promise(resolve => { made = resolve; })}});
  store.typed('Plan the trip.');
  const sending = store.send(false);
  await settle();
  store.typed('Plan the trip. And book the hotel.');
  await store.attach({id: 'tab:T2', type: 'tab', targetId: 'T2', name: 'Hotels', url: 'https://hotels.example/'});
  made({id: 'new1'});
  await sending;
  assert.deepEqual([store.composer.get().input.text, store.composer.get().attachments.map(attachment => attachment.id)], ['And book the hotel.', ['tab:T2']]);
});

test('a failed send keeps the draft and shows why', async () => {
  const {store} = await chat({session: null, replies: {'sessions.createAndPrompt': new Error('No provider is connected.')}});
  store.typed('Start');
  await store.send(false);
  assert.deepEqual([store.composer.get().input.text, store.composer.get().notice, store.composer.get().sender.phase], ['Start', 'No provider is connected.', 'idle']);
});

test('Stop calls the daemon once, stays busy until the run really ends, and a second press does nothing', async () => {
  const {store, sent, calls, frames} = await chat({session: {status: 'running'}});
  frames(framesOf('r', [{type: 'agent_start'}]));
  await store.stop();
  await store.stop();
  assert.deepEqual([calls, sent, store.composer.get().sender.phase, store.session.get()?.status], [[['sessions.interrupt', {accountId: 4, sessionId: 'chat1'}]], [], 'ending', 'interrupted']);
  frames(framesOf('r', [{type: 'agent_end'}], 2));
  await settle();
  assert.equal(store.composer.get().sender.phase, 'idle');
});

test('a stopped run with a missing terminal frame clears streaming after refetching its stopped status', async () => {
  const {store, timers, frames, setRecord} = await chat({session: {status: 'running'}});
  frames(framesOf('r', [{type: 'agent_start'}]));
  void store.stop();
  await settle();
  assert.deepEqual([store.composer.get().sender.phase, timers.map(timer => timer.ms)], ['ending', [15_000]]);
  setRecord({status: 'interrupted'});
  timers[0]!.run();
  await settle();
  assert.deepEqual([store.composer.get().sender.phase, store.chatState(), store.transcript.get().stream.isStreaming], ['idle', 'interrupted', false]);
});

test('a stop answered after its release changes nothing, and a closed chat takes no more frames', async () => {
  let answer!: () => void;
  const {store, timers, frames} = await chat({session: {status: 'running'}, replies: {'sessions.interrupt': () => new Promise<void>(resolve => (answer = resolve))}});
  frames(framesOf('r', [{type: 'agent_start'}]));
  const stopping = store.stop();
  timers.find(timer => timer.ms === 15_000)!.run();
  await settle();
  assert.equal(store.composer.get().sender.phase, 'idle');
  answer();
  await stopping;
  assert.deepEqual([store.composer.get().sender.phase, store.composer.get().notice], ['idle', '']);
  store.close();
  const before = store.transcript.get();
  frames(framesOf('r', [{type: 'message_start', message: assistant(2, [])}], 2));
  assert.equal(store.transcript.get(), before);
});

test('frames update the transcript; when a run ends the chat is fetched again', async () => {
  const {store, frames, setRecord} = await chat({messages: [user(1, 'Hello')]});
  frames(framesOf('r', [{type: 'agent_start'}, {type: 'message_start', message: assistant(2, [])}, {type: 'message_update', assistantMessageEvent: {type: 'text_start', contentIndex: 0}}, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: 'Hi'}}]));
  assert.deepEqual([store.transcript.get().rows.length, store.chatState()], [2, 'running']);
  setRecord({status: 'idle', title: 'Greeting'});
  frames(framesOf('r', [{type: 'agent_end'}], 5));
  await settle();
  assert.deepEqual([store.session.get()?.title, store.chatState()], ['Greeting', 'idle']);
});

test('the tool call the chat is suspended on shows as waiting once the chat says so', async () => {
  const messages = [user(1, 'Do it'), assistant(2, [{type: 'toolCall', id: 'c1', name: 'bash', arguments: {}}], {stopReason: 'toolUse'})];
  const {store} = await chat({messages, session: {status: 'suspended', suspension: {toolCallId: 'c1', kind: 'approval'}}});
  const run = store.transcript.get().rows[1];
  assert.deepEqual(run?.type === 'assistant-activity' && run.items.flatMap(item => (item.kind === 'steps' ? item.steps.map(step => step.kind === 'tool' && step.state) : [])), ['waiting']);
});

test('a lost connection shows after its grace period, and replay supplies what it missed', async () => {
  let clock = 5_000;
  const {store, connection, frames, timers} = await chat({messages: [user(1, 'Hello')], now: () => clock});
  connection({status: 'reconnecting', since: 5_000, lastError: 'socket closed'});
  // A second failed attempt is the same loss: the row waits for the grace once, and nothing draws it but that wait ending.
  connection({status: 'reconnecting', since: 5_000, lastError: 'socket closed'});
  assert.deepEqual([store.transcript.get().rows.at(-1)?.type, timers.map(timer => timer.ms)], ['user-message', [6_000]]);
  clock = 11_000;
  timers[0]!.run();
  assert.equal(store.transcript.get().rows.at(-1)?.type, 'reconnecting');
  connection({status: 'open', since: 9_000});
  frames([{op: 'event', runId: 'r', seq: 1, event: {type: 'message_end', message: assistant(2, [text('Missed while away')])}}]);
  await settle();
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:1', 'agent-run/assistant:2']);
});

// ---- The queue (9)

const waiting = [user(900, 'first'), user(901, 'second'), user(902, 'third')];

test('the queue lists the user messages waiting, by timestamp', () => {
  assert.deepEqual(queueOf({id: 'c', status: 'running', queuedMessages: [{role: 'user-message-metadata', attachments: [], timestamp: 899}, ...waiting]}), [{timestamp: 900, text: 'first'}, {timestamp: 901, text: 'second'}, {timestamp: 902, text: 'third'}]);
});

test('a delivered startup prompt leaves the visible queue while later repeated text stays queued', () => {
  const first = user(900, 'ready'), later = user(901, 'ready');
  assert.deepEqual(queueOf({id: 'c', status: 'running', queuedMessages: [first, later]}, [first]), [{timestamp: 901, text: 'ready'}]);
});

test('a new pane works before account binding, restores the right draft, and preserves text typed while opening', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const scope = 'mini-popup-account:4:new';
  drafts.write(scope, 'saved account draft', [], true);
  for (const typed of [false, true]) {
    const gate = Promise.withResolvers<Binding>();
    const daemon = {binding: () => gate.promise, query: async () => []} as unknown as Daemon;
    const store = createChat({sessionId: undefined, source: 'mini-popup', daemon, drafts, draftScope: binding => `mini-popup-account:${binding.accountId}:new`,
      openStream: () => ({send: () => '', sendConfirmed: async () => {}, close() {}}), now: () => 0, later: () => undefined, onCreated() {}});
    const opening = store.open();
    assert.equal(store.composer.get().input.text, '');
    if (typed) store.typed('typed before connecting');
    drafts.flushAll();
    assert.equal(drafts.read('new'), undefined);
    gate.resolve({accountId: 4, browserProfile: null});
    await opening;
    const expected = typed ? 'typed before connecting' : 'saved account draft';
    assert.equal(store.composer.get().input.text, expected);
    drafts.flushAll();
    assert.equal(drafts.read(scope)?.text, expected);
    store.close();
  }
});

test('reordering names the message and the one it now sits before; removing names the message; the reply is the chat', async () => {
  const after: Session = {id: 'chat1', status: 'running', queuedMessages: [waiting[2]!, waiting[0]!, waiting[1]!]};
  const {store, calls} = await chat({session: {status: 'running', queuedMessages: waiting}, replies: {'sessions.moveQueuedMessage': after, 'sessions.removeQueuedMessage': {...after, queuedMessages: [waiting[2]!, waiting[1]!]}}});
  await store.moveQueued(902, 900);
  assert.deepEqual([calls[0], queueOf(store.session.get()).map(message => message.timestamp)], [['sessions.moveQueuedMessage', {accountId: 4, sessionId: 'chat1', message: waiting[2], beforeTimestamp: 900}], [902, 900, 901]]);
  await store.removeQueued(900);
  assert.deepEqual([calls[1], queueOf(store.session.get()).length], [['sessions.removeQueuedMessage', {accountId: 4, sessionId: 'chat1', message: waiting[0]}], 2]);
  await store.moveQueued(900, 901);
  assert.equal(calls.length, 2, 'a message that already left the queue cannot reorder some other row');
});

test('queue actions run one at a time', async () => {
  let release!: (value: unknown) => void;
  const {store, calls} = await chat({session: {status: 'running', queuedMessages: waiting}, replies: {'sessions.removeQueuedMessage': () => new Promise(resolve => (release = resolve))}});
  const first = store.removeQueued(900);
  await store.removeQueued(901);
  assert.deepEqual([calls.length, store.composer.get().isQueueActionInFlight], [1, true]);
  release(null);
  await first;
  assert.equal(store.composer.get().isQueueActionInFlight, false);
});

test("editing a queued message sets the user's draft aside, saves the trimmed text, and gives the draft back", async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const {store, calls} = await chat({drafts, session: {status: 'running', queuedMessages: waiting}, replies: {'sessions.updateQueuedMessage': {id: 'chat1', status: 'running', queuedMessages: waiting}}});
  store.typed('my own draft');
  store.editQueued({timestamp: 901, text: 'second'});
  assert.equal(store.composer.get().input.text, 'second');
  store.typed('  second, reworded ');
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text, 'my own draft', 'reopening while editing recovers the ordinary draft');
  await store.saveQueuedEdit();
  assert.deepEqual([calls, store.composer.get().input], [[['sessions.updateQueuedMessage', {accountId: 4, sessionId: 'chat1', message: waiting[1], text: 'second, reworded'}]], {text: 'my own draft', editing: undefined}]);
});

test('an edit ends when its message is delivered; Send now steers with the message; Resume continues the run', async () => {
  const {store, sent, frames, setRecord, answers} = await chat({holdsAnswers: true, session: {status: 'interrupted', queuedMessages: waiting}});
  store.typed('draft');
  store.editQueued({timestamp: 900, text: 'first'});
  setRecord({queuedMessages: waiting.slice(1)});
  frames(framesOf('r', [{type: 'agent_start'}, {type: 'agent_end'}]));
  await settle();
  assert.deepEqual(store.composer.get().input, {text: 'draft', editing: undefined});
  const first = store.sendQueuedNow(901);
  await store.sendQueuedNow(901);
  assert.equal(store.composer.get().isQueueActionInFlight, true);
  assert.equal(answers.length, 1);
  setRecord({queuedMessages: waiting.slice(2)});
  answers[0]!.ack();
  await first;
  assert.deepEqual(store.session.get()?.queuedMessages, waiting.slice(2));
  await store.sendQueuedNow(901);
  const resume = store.resumeQueue();
  assert.equal(store.composer.get().isQueueActionInFlight, true);
  answers[1]!.ack();
  await resume;
  assert.equal(store.composer.get().isQueueActionInFlight, false);
  assert.deepEqual(sent, [{type: 'steer', message: waiting[1], fromQueue: true}, {type: 'continue'}]);
});

test('the model and the access mode are changed on the chat', async () => {
  const {store, calls} = await chat({replies: {'sessions.update': (input: object) => ({id: 'chat1', status: 'idle', ...input})}});
  await store.setAccess('guard', true);
  await store.setModel({...MODEL, modelId: 'm2'});
  assert.deepEqual(calls, [['sessions.update', {accountId: 4, sessionId: 'chat1', permissionMode: 'guard', runtimeConfig: {finalConfirm: true}}], ['sessions.update', {accountId: 4, sessionId: 'chat1', model: {...MODEL, modelId: 'm2'}}]]);
  assert.equal(store.session.get()?.model?.modelId, 'm2');
});

test("editing a sent message looks its row id up by key, replaces the chat, and throws the daemon's refusal", async () => {
  const {store, calls, replies} = await chat({messages: [user(10, 'Helo'), assistant(11, [text('Hi')])], replies: {'sessions.messageRows': [{id: '0', messageKey: 'user:10:0', role: 'user', timestamp: 10}, {id: '57', messageKey: 'assistant:11:1', role: 'assistant', timestamp: 11}], 'sessions.editUserMessage': {session: {id: 'chat1', status: 'running'}}}});
  replies['sessions.messages'] = [user(12, 'Hello')];
  await store.editMessage('user:10', 'Hello');
  assert.deepEqual([calls.at(-1), store.transcript.get().rows.map(row => row.key), store.session.get()?.status], [['sessions.editUserMessage', {accountId: 4, sessionId: 'chat1', messageId: '0', content: 'Hello'}], ['user:12'], 'running']);
  await assert.rejects(store.editMessage('user:999', 'x'), /Failed to edit the message\./);
  replies['sessions.editUserMessage'] = new Error('The chat is running.');
  await assert.rejects(store.editMessage('user:10', 'x'), /The chat is running\./);
});

test('/clear empties the transcript and /compact passes its instructions', async () => {
  const {store, calls, replies} = await chat({messages: [user(1, 'Hello')], replies: {'sessions.clearMessages': null, 'sessions.compact': null}});
  store.typed('/compact keep the plan');
  await store.runCommand('compact', 'keep the plan');
  replies['sessions.messages'] = [];
  await store.runCommand('clear', '');
  assert.deepEqual([calls, store.transcript.get().rows, store.composer.get().input.text], [[['sessions.compact', {accountId: 4, sessionId: 'chat1', instructions: 'keep the plan'}], ['sessions.clearMessages', {accountId: 4, sessionId: 'chat1'}]], [], '']);
});

test('/compact on a chat too short to shorten says so in the page\'s own words', async () => {
  const {store} = await chat({messages: [user(1, 'Hello')], replies: {'sessions.compact': new DaemonError('Nothing to compact (session too small)', 412, 'PRECONDITION_FAILED', 'NOTHING_TO_COMPACT')}});
  store.typed('/compact');
  await store.runCommand('compact', '');
  assert.deepEqual([store.composer.get().notice, store.composer.get().input.text], ['There’s nothing to compact yet.', '/compact']);
});

test('/compact on a chat that was just compacted says so in the page\'s own words', async () => {
  const {store} = await chat({messages: [user(1, 'Hello')], replies: {'sessions.compact': new DaemonError('Already compacted', 412, 'PRECONDITION_FAILED', 'ALREADY_COMPACTED')}});
  store.typed('/compact');
  await store.runCommand('compact', '');
  assert.equal(store.composer.get().notice, 'This chat is already compacted.');
});

test('rewind in a repository: the plan, the chat with its files, then the files; the message comes back and Redo takes both back', async () => {
  const replies = {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: true}, 'chats.rewind': {draft: [{type: 'text', text: 'One'}, {type: 'text', text: 'Two'}], rewind: {messageId: 'm1', steps: 1, turns: 1, files: true}}, 'code.rewind': {rewound: true}, 'chats.undoRewind': {rewind: null}, 'code.undoRewind': {undone: true, staged: null}};
  const {store, calls} = await chat({replies});
  store.typed('What I was writing');
  await store.rewind('k1');
  assert.deepEqual(calls.map(([path]) => path), ['code.status', 'code.rewindPlan', 'chats.rewind', 'code.rewind']);
  assert.deepEqual(calls[2]![1], {accountId: 4, sessionId: 'chat1', messageId: 'm1', files: true});
  assert.deepEqual([store.composer.get().input.text, store.undone.get()], ['One\nTwo', {steps: 1, turns: 1, files: true}]);
  await store.redo();
  assert.deepEqual(calls.slice(4).map(([path]) => path), ['code.undoRewind', 'chats.undoRewind']);
  assert.equal(store.undone.get(), undefined);
  assert.equal(store.composer.get().input.text, 'What I was writing', 'Redo gives back the draft');
});

test('Redo whose files a restart left out of reach brings back the turn alone, with the daemon’s words for why', async () => {
  const reason = 'The files this Undo put back are no longer where Aux kept them, so only the conversation comes back.';
  const replies = {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: true}, 'chats.rewind': {draft: 'One', rewind: {messageId: 'm1', steps: 1, turns: 1, files: true}}, 'code.rewind': {rewound: true}, 'chats.undoRewind': {rewind: null}, 'code.undoRewind': {undone: false, staged: null, reason}};
  const {store, calls} = await chat({replies});
  await store.rewind('k1');
  await store.redo();
  assert.deepEqual(calls.slice(4).map(([path]) => path), ['code.undoRewind', 'chats.undoRewind']);
  assert.deepEqual([store.undone.get(), store.composer.get().notice], [undefined, reason]);
});

test('Undo outside a repository takes the conversation back alone and says why; each Undo is a turn more, each Redo a turn forward', async () => {
  const turns = [user(1, 'First'), assistant(2, [text('A')]), user(3, 'Second'), assistant(4, [text('B')])];
  let staged: string[] = [];
  const view = () => (staged.length ? {messageId: staged.at(-1), steps: staged.length, turns: staged.length, files: false} : null);
  const {store, calls} = await chat({messages: turns, replies: {
    'sessions.messages': () => turns.slice(0, staged.includes('0') ? 0 : staged.includes('5') ? 2 : 4),
    'sessions.messageRows': [{id: '0', messageKey: 'user:1', role: 'user'}, {id: '5', messageKey: 'user:3', role: 'user'}],
    'code.status': {repo: false},
    'chats.rewind': ({messageId}: {messageId: string}) => ((staged = [...staged, messageId]), {draft: messageId === '5' ? 'Second' : 'First', rewind: view()}),
    'chats.undoRewind': () => ((staged = staged.slice(0, -1)), {rewind: view()}),
  }});
  await store.undo();
  assert.deepEqual([store.composer.get().input.text, store.undone.get()], ['Second', {steps: 1, turns: 1, files: false, filesKept: 'This folder isn’t a git repository, so its files stay as they are.'}]);
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:1', 'agent-run/assistant:2'], 'the turn taken back leaves, and the one before is shown once');
  await store.undo();
  assert.deepEqual([store.composer.get().input.text, store.undone.get()?.steps], ['First', 2]);
  assert.deepEqual(calls.filter(([path]) => path === 'chats.rewind').map(([, input]) => input), [{accountId: 4, sessionId: 'chat1', messageId: '5'}, {accountId: 4, sessionId: 'chat1', messageId: '0'}], 'no files asked for');
  await store.redo();
  assert.deepEqual([store.composer.get().input.text, store.undone.get()?.steps], ['Second', 1]);
  await store.redo();
  assert.deepEqual([store.composer.get().input.text, store.undone.get(), calls.some(([path]) => path === 'code.undoRewind')], ['', undefined, false]);
  await store.redo();
  assert.equal(store.composer.get().notice, 'Nothing to redo.');
});

test('a turn with no checkpoint goes back as conversation only, said plainly; Undo with nothing sent says so', async () => {
  const {store, calls} = await chat({messages: [user(1, 'Go'), assistant(2, [text('Done')])], replies: {'sessions.messageRows': [{id: '0', messageKey: 'user:1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: false, checkpoint: false, reason: 'No checkpoint.'}, 'chats.rewind': {draft: 'Go'}}});
  await store.undo();
  assert.deepEqual([calls.map(([path]) => path), store.undone.get()], [['code.status', 'code.rewindPlan', 'chats.rewind'], {steps: 1, turns: 1, files: false, filesKept: 'This turn has no checkpoint, so its files stay as they are.'}]);
  const empty = await chat();
  await empty.store.undo();
  assert.equal(empty.store.composer.get().notice, 'Nothing to undo yet.');
});

test('Esc takes back the latest queued message first, then the latest sent while nothing answered it; an answered one stays', async () => {
  const queued = await chat({session: {status: 'running', queuedMessages: [user(900, 'Queued one')]}, replies: {'sessions.removeQueuedMessage': null}});
  assert.equal(queued.store.canTakeBack(), true);
  assert.equal(await queued.store.takeBack(), true);
  assert.deepEqual([queued.store.composer.get().input.text, queued.calls.at(-1)?.[0]], ['Queued one', 'sessions.removeQueuedMessage']);
  const unanswered = await chat({messages: [user(1, 'Go')], replies: {'sessions.messageRows': [{id: '0', messageKey: 'user:1', role: 'user'}], 'code.status': {repo: false}, 'chats.rewind': {draft: 'Go'}}});
  assert.equal(await unanswered.store.takeBack(), true);
  assert.equal(unanswered.store.composer.get().input.text, 'Go');
  const answered = await chat({messages: [user(1, 'Go'), assistant(2, [text('Hi')])]});
  assert.deepEqual([answered.store.canTakeBack(), await answered.store.takeBack(), answered.calls], [false, false, []]);
});

test('Fork from the person\'s message makes a chat of what came before with the message in its composer; a failure is said', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const {store, calls, replies} = await chat({drafts, messages: [user(1, 'Go'), assistant(2, [text('Hi')])], replies: {'sessions.messageRows': [{id: '0', messageKey: 'user:1', role: 'user'}, {id: '3', messageKey: 'assistant:2', role: 'assistant'}], 'chats.fork': {session: {id: 'fork1'}, draft: 'Go'}}});
  assert.equal(await store.fork('user:1'), 'fork1');
  assert.deepEqual([calls.at(-1), drafts.read('fork1')?.text, store.busy.get()], [['chats.fork', {accountId: 4, sessionId: 'chat1', messageId: '0'}], 'Go', undefined]);
  replies['chats.fork'] = {session: {id: 'fork2'}, draft: null};
  assert.equal(await store.fork(), 'fork2', 'the latest reply when none is named');
  assert.deepEqual(calls.at(-1), ['chats.fork', {accountId: 4, sessionId: 'chat1', messageId: '3'}]);
  replies['chats.fork'] = new Error('Forking took too long.');
  assert.equal(await store.fork('user:1'), undefined);
  assert.equal(store.composer.get().notice, 'Couldn’t fork this chat. Forking took too long.');
});

test('rewind stops at a plan that is not available and shows its reason; a failed file rewind puts the chat back', async () => {
  const stopped = await chat({replies: {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: false, reason: 'Stop the agent before rewinding.'}}});
  await stopped.store.rewind('k1');
  assert.deepEqual([stopped.calls.map(([path]) => path), stopped.store.composer.get().notice], [['code.status', 'code.rewindPlan'], 'Stop the agent before rewinding.']);
  const failed = await chat({replies: {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: true}, 'chats.rewind': {draft: 'x'}, 'code.rewind': new Error('Rewinding took too long.'), 'chats.undoRewind': null}});
  await failed.store.rewind('k1');
  assert.deepEqual([failed.calls.map(([path]) => path).at(-1), failed.store.composer.get().notice, failed.store.undone.get()], ['chats.undoRewind', 'Rewinding took too long.', undefined]);
});

test('a rewind preview counts the turns from the message on and gives each changed file its diff, the plan\'s alone where the diff fails', async () => {
  const rows = [{id: 'm1', messageKey: 'user:1', role: 'user'}, {id: 'm3', messageKey: 'user:3', role: 'user'}];
  const messages = [user(1, 'Go'), assistant(2, [text('Done')]), user(3, 'Again'), assistant(4, [text('Done')])];
  const plan = {available: true, files: [{path: 'a.ts', status: 'modified'}, {path: 'b.ts', status: 'added'}], checkpoint: true, staged: null};
  const {store, calls} = await chat({messages, replies: {'sessions.messageRows': rows, 'code.status': {repo: true}, 'code.rewindPlan': plan,
    'code.diff': {to: 'HEAD', files: [{path: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b'}]}}});
  const preview = await store.previewRewind('user:1');
  assert.deepEqual(preview, {messageKey: 'user:1', messageId: 'm1', turnsToRewind: 2, isRepo: true, canRewindFiles: true,
    files: [{path: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b'}, {path: 'b.ts', status: 'added'}]});
  assert.deepEqual(calls.filter(([path]) => String(path).startsWith('code.')).map(([path, input]) => [path, (input as {messageId?: string; from?: string}).messageId ?? (input as {from?: string}).from]), [['code.status', undefined], ['code.rewindPlan', 'm1'], ['code.diff', 'm1']]);
  const failing = await chat({messages, replies: {'sessions.messageRows': rows, 'code.status': {repo: true}, 'code.rewindPlan': plan, 'code.diff': new Error('No diff.')}});
  assert.deepEqual((await failing.store.previewRewind('user:3')).files, plan.files);
  const missing = await chat({messages, replies: {'sessions.messageRows': rows, 'code.status': {repo: true}, 'code.rewindPlan': {available: false, checkpoint: false, reason: null}}});
  assert.deepEqual(await missing.store.previewRewind('user:3'), {messageKey: 'user:3', messageId: 'm3', turnsToRewind: 1, isRepo: true, canRewindFiles: false, checkpointMissing: true, reason: 'This turn has no checkpoint, so its files stay as they are.', files: []});
  const folder = await chat({messages, replies: {'sessions.messageRows': rows, 'code.status': {repo: false}}});
  assert.deepEqual(await folder.store.previewRewind('user:3'), {messageKey: 'user:3', messageId: 'm3', turnsToRewind: 1, isRepo: false, canRewindFiles: false, files: []});
});

test('rewinding the chat only leaves the folder alone: no plan, no file rewind, and the pill says why', async () => {
  const {store, calls} = await chat({messages: [user(1, 'Go'), assistant(2, [text('Done')])], replies: {'sessions.messageRows': [{id: 'm1', messageKey: 'user:1', role: 'user'}], 'code.status': {repo: true}, 'code.rewindPlan': {available: true}, 'chats.rewind': {draft: 'Go', rewind: {messageId: 'm1', steps: 1, turns: 1, files: false}}, 'code.rewind': {rewound: true}}});
  await store.rewind('user:1', {files: false});
  assert.deepEqual([calls.map(([path]) => path).filter(path => String(path).startsWith('c')), (calls.find(([path]) => path === 'chats.rewind')![1] as {files?: boolean}).files, store.composer.get().input.text, store.undone.get()],
    [['chats.rewind'], undefined, 'Go', {steps: 1, turns: 1, files: false, filesKept: 'Only the conversation went back, as asked: its files stay as they are.'}]);
});

test('a usage-limited chat reads its continuation back from the daemon; Resume at reset arms it, Cancel reads it again, and the continuation\'s run clears it', async () => {
  const resetAt = '2026-11-20T21:00:00.000Z';
  const limited = assistant(2, [], {stopReason: 'error', errorMessage: 'Usage limit reached', provider: 'claude-code', failure: {class: 'usage_limit', retryable: true, resetAt}});
  let armed = true;
  const {store, calls, frames} = await chat({session: {status: 'errored'}, messages: [user(1, 'Go'), limited],
    replies: {'chats.limit': () => ({resetAt, armed}), 'chats.cancelResume': () => ((armed = false), {cancelled: true}), 'chats.resumeAtReset': () => ((armed = true), {resetAt, armed: true})}});
  assert.deepEqual(store.limit.get(), {resetAt, armed: true}, 'armed before the page opened');
  await store.cancelResume();
  assert.deepEqual(store.limit.get(), {resetAt, armed: false});
  await store.resumeAtReset();
  assert.deepEqual([store.limit.get(), calls.map(([path]) => path)], [{resetAt, armed: true}, ['chats.limit', 'chats.cancelResume', 'chats.limit', 'chats.resumeAtReset']]);
  frames(runFrames('r2', [user(3, 'Continue where you left off.'), assistant(4, [text('Done')])]));
  await settle();
  assert.equal(store.limit.get(), null);
  const plain = await chat({messages: [user(1, 'Go'), assistant(2, [text('Done')])], replies: {'chats.limit': {resetAt, armed: false}}});
  assert.deepEqual([plain.store.limit.get(), plain.calls.length], [null, 0], 'a chat not on a usage limit never asks');
  plain.frames(runFrames('r2', [user(3, 'More'), {...limited, timestamp: 4}]));
  await settle();
  assert.deepEqual([plain.store.limit.get(), plain.calls.map(([path]) => path)], [{resetAt, armed: false}, ['chats.limit']], 'a run that ends on one asks');
});

test("a first message left by another page is sent once the chat connects, and released", async () => {
  let released = 0;
  const calls: unknown[] = [];
  const sent: Command[] = [];
  let handlers!: Handlers;
  const reply = (path: string) => async () => (calls.push(path), path === 'sessions.get' ? {id: 'c9', status: 'idle'} : path === 'models.listAvailable' ? MODELS : []);
  const store = createChat({
    sessionId: 'c9',
    source: 'tasks-page',
    daemon: {binding: async () => ({accountId: 4}), query: (path: string) => reply(path)(), mutate: (path: string) => reply(path)()} as unknown as Daemon,
    openStream: (_id, given) => ((handlers = given), {send: command => (sent.push(command), 'cmd'), sendConfirmed: async command => void sent.push(command), close() {}}),
    whileRunning: 'steer',
    now: () => 0,
    later: () => undefined,
    onCreated() {},
    claimFirstMessage: id => (id === 'c9' ? {message: {role: 'user', content: 'Hi', timestamp: 0}, release: () => void released++} : undefined),
  });
  await store.open();
  assert.deepEqual(sent, []);
  handlers.onConnection({status: 'open', since: 0});
  handlers.onConnection({status: 'open', since: 1});
  assert.deepEqual([sent, released, store.session.get()?.status], [[{type: 'prompt', message: {role: 'user', content: 'Hi', timestamp: 0}}], 1, 'running']);
});

test('a new chat left open while the first provider is connected takes the default the daemon then chose', async () => {
  let changed: (event: {name: string; data: Record<string, unknown>}) => void = () => {};
  const settings: Record<string, unknown> = {};
  const {store} = await chat({session: null, replies: {'models.listAvailable': [], 'settings.getAll': () => settings}, subscribe: (_names, listener) => ((changed = listener), () => {})});
  assert.equal(store.defaults.get().model, undefined);
  settings.defaultModel = {provider: MODEL.provider, modelId: MODEL.modelId, thinkingLevel: 'medium', fastMode: false};
  changed({name: 'models:inventory-changed', data: {}});
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.defaults.get().model?.modelId, MODEL.modelId);
});

test('a new chat retries transient models.listAvailable and settings.getAll failures and reloads defaults on reconnect', async () => {
  let modelCalls = 0;
  let settingsCalls = 0;
  let onReconnect: (() => void) | undefined;
  let defaultId = MODEL.modelId;
  const {store, timers} = await chat({
    session: null,
    subscribe: (_names, _listener, reconnected) => ((onReconnect = reconnected), () => {}),
    replies: {
      'models.listAvailable': () => {
        modelCalls++;
        if (modelCalls === 1) throw new TypeError('fetch failed');
        return MODELS;
      },
      'settings.getAll': () => {
        settingsCalls++;
        if (settingsCalls === 1) throw new TypeError('fetch failed');
        return {defaultModel: {provider: MODEL.provider, modelId: defaultId, thinkingLevel: 'high', fastMode: false}};
      },
    },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.models.get(), undefined, 'unreachable initial models read stays pending instead of locking to []');
  assert.ok(timers.length >= 2, 'both failed initial reads scheduled retries');
  while (timers.length) timers.shift()!.run();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.models.get()?.length, 1);
  assert.equal(store.defaults.get().model?.modelId, MODEL.modelId);

  defaultId = 'm-updated';
  onReconnect?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.defaults.get().model?.modelId, 'm-updated', 'event-bus reconnect refreshes defaultModel on new chats');
});

test("a new chat's model and access are the draft's, and go with the first message", async () => {
  const {store, calls} = await chat({session: null});
  await store.setModel(MODEL);
  await store.setAccess('full-access', true);
  store.typed('Go');
  await store.send(false);
  assert.deepEqual(calls, [['sessions.createAndPrompt', {accountId: 4, trigger: {type: 'user', source: 'sidepanel'}, model: MODEL, permissionMode: 'full-access', runtimeConfig: {finalConfirm: true}, message: [{role: 'user', content: 'Go', timestamp: 5_000}]}]]);
});

test('a file added to an open chat is uploaded at once, and Send waits until it is', async () => {
  let finish!: (reply: unknown) => void;
  const {store} = await chat({replies: {'sessions.files.uploadAttachment': () => new Promise(resolve => (finish = resolve))}});
  store.typed('See this');
  const attaching = store.attach({id: 'a1', type: 'file', name: 'n.txt', mimeType: 'text/plain', data: 'aGk='});
  assert.deepEqual([store.composer.get().uploading, store.canSend()], [['a1'], false]);
  finish({id: 'server', type: 'file', name: 'n.txt', mimeType: 'text/plain', path: '/chat/n.txt'});
  await attaching;
  assert.deepEqual([store.composer.get().uploading, store.composer.get().attachments, store.canSend()], [[], [{id: 'a1', type: 'file', name: 'n.txt', mimeType: 'text/plain', path: '/chat/n.txt'}], true]);
});

test("the panel's tab follows a new chat's draft, stays removed once removed for that page, and is the created chat's active tab", async () => {
  const {store, calls} = await chat({session: null});
  const tab = (url: string) => ({id: 'x', type: 'tab', targetId: `T:${url}`, name: url, url});
  store.followTab(tab('https://a.example/'));
  store.followTab(tab('https://b.example/'));
  assert.deepEqual(store.composer.get().attachments.map(each => each.url), ['https://b.example/']);
  store.detach('followed-tab');
  store.followTab(tab('https://b.example/'));
  assert.equal(store.composer.get().attachments.length, 0);
  store.followTab(tab('https://c.example/'));
  store.typed('Summarize');
  await store.send(false);
  assert.equal((calls[0]![1] as {activeTabTargetId?: string}).activeTabTargetId, 'T:https://c.example/');
});

test("a new chat's first send waits for the panel's tab capture still on its way, so that tab goes with the message", async () => {
  let land!: () => void;
  const capture = new Promise<void>(resolve => (land = resolve));
  const {store, calls} = await chat({session: null, followed: () => capture});
  store.typed('What is this?');
  const sending = store.send(false);
  store.followTab({id: 'x', type: 'tab', targetId: 'T:gh', name: 'GitHub', url: 'https://github.com/'});
  land();
  await sending;
  assert.equal((calls[0]![1] as {activeTabTargetId?: string}).activeTabTargetId, 'T:gh');
  // The tab still beside the panel goes with the next message too.
  assert.deepEqual(store.composer.get().attachments.map(attachment => attachment.id), ['followed-tab']);
});

test('Send takes the draft once at Return, even while the panel captures its tab', async () => {
  let finish!: () => void;
  let captures = 0;
  const capture = new Promise<void>(resolve => (finish = resolve));
  const {store, sent} = await chat({followed: () => (captures++, capture)});
  store.typed('First message');
  const sending = store.send(false);
  const pending = store.composer.get().sender.phase;
  store.typed('First message and another thought');
  await store.attach({id: 'later', type: 'directory', path: '/later'});
  const repeated = store.send(false);
  store.followTab({id: 'tab', type: 'tab', targetId: 'T', name: 'Source', url: 'https://example.com', documentCapability: 'cap'});
  finish();
  await Promise.all([sending, repeated]);
  const entries = (sent[0] as {message: Message[]}).message;
  assert.deepEqual([pending, captures, sent.length, entries.at(-1), store.composer.get().input.text],
    ['sending', 1, 1, user(5_000, 'First message'), 'and another thought']);
  assert.deepEqual(entries[0]?.role === 'user-message-metadata' && entries[0].attachments.map(a => a.id), ['followed-tab']);
  assert.deepEqual(store.composer.get().attachments.map(a => a.id), ['followed-tab', 'later']);
});

test('a follow-up sends as a prompt if the previous reply ends during tab capture', async () => {
  let finish!: () => void;
  const capture = new Promise<void>(resolve => (finish = resolve));
  const {store, sent, setRecord, frames} = await chat({session: {status: 'running'}, whileRunning: 'queue', followed: () => capture});
  store.typed('Next question');
  const sending = store.send(false);
  setRecord({status: 'idle'});
  frames(framesOf('r', [{type: 'agent_end'}]));
  await settle();
  finish();
  await sending;
  assert.deepEqual(sent.map(command => command.type), ['prompt']);
});

test('an open chat follows the panel\'s tab for every message, captured again at each send; a removed tab stays removed for that page', async () => {
  let captures = 0;
  const {store, sent} = await chat({followed: async () => void captures++});
  const tab = {id: 'x', type: 'tab', targetId: 'T:gh', name: 'GitHub', url: 'https://github.com/', documentCapability: 'cap'};
  store.followTab(tab);
  assert.deepEqual(store.composer.get().attachments.map(attachment => attachment.id), ['followed-tab']);
  for (const text of ['What is this?', 'And now?']) {
    store.typed(text);
    await store.send(false);
    const message = (sent.at(-1) as {message: Message[]}).message;
    assert.deepEqual((message[0] as unknown as {attachments: {targetId: string; documentCapability: string}[]}).attachments.map(({targetId, documentCapability}) => [targetId, documentCapability]), [['T:gh', 'cap']]);
    assert.deepEqual(store.composer.get().attachments.map(attachment => attachment.id), ['followed-tab']);
  }
  assert.equal(captures, 2);
  store.detach('followed-tab');
  store.followTab(tab);
  assert.deepEqual(store.composer.get().attachments, []);
  store.followTab({...tab, url: 'https://github.com/pulls'});
  assert.deepEqual(store.composer.get().attachments.map(attachment => attachment.url), ['https://github.com/pulls']);
});

test('a mentioned tab with no reference goes as its title and address only, marked, never as a tab to take; the chat\'s own tab goes as it is', async () => {
  const {store, sent} = await chat();
  await store.attach({id: 'tab:T1', type: 'tab', targetId: 'T1', name: 'Settings', url: 'chrome://settings', unreachable: true});
  await store.attach({id: 'tab:T2', type: 'tab', targetId: 'T2', name: 'Agent tab', url: 'https://a.example/', isChatTab: true});
  store.typed('Look');
  await store.send(false);
  const message = (sent.at(-1) as {message: Message[]}).message;
  assert.deepEqual((message[0] as {attachments: object[]}).attachments, [
    {id: 'tab:T1', type: 'tab', name: 'Settings', url: 'chrome://settings', unreachable: true},
    {id: 'tab:T2', type: 'tab', targetId: 'T2', name: 'Agent tab', url: 'https://a.example/', isChatTab: true},
  ]);
});

test('/feedback goes to the agent in the person\'s words, with the command\'s pill, for its submit_feedback tool', async () => {
  const {store, sent} = await chat();
  await store.runFeedback('  I don\'t like the logo ');
  const [metadata, message] = (sent.at(-1) as {message: {attachments?: object[]; content?: string}[]}).message;
  assert.deepEqual([message!.content, metadata!.attachments], ['Send this feedback about Aux to the Aux team: I don\'t like the logo', [{id: 'command:feedback', type: 'command', name: 'feedback'}]]);
  await store.runFeedback('');
  assert.equal(((sent.at(-1) as {message: Message[]}).message[1] as {content: string}).content, 'I want to send feedback about Aux to the Aux team.');
});

test('/goal carries the draft\'s attachments in the goal\'s first message', async () => {
  const {store, calls} = await chat({replies: {'sessions.goal': {id: 'chat1', status: 'running'}}});
  const folder = {id: 'd1', type: 'directory', name: 'src', path: '/repo/src'};
  await store.attach(folder);
  await store.runGoal('ship the release');
  const goal = calls.find(([path]) => path === 'sessions.goal')![1] as {action: string; objective: string; message: Message[]};
  assert.deepEqual([goal.action, goal.objective, (goal.message[0] as {attachments: object[]}).attachments, (goal.message[1] as {content: string}).content], ['set', 'ship the release', [folder], 'ship the release']);
  assert.deepEqual(store.composer.get().attachments, []);
});

test("a draft keeps its attachments with its text, and one of attachments only is kept too; the followed tab is not", async () => {
  const items = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: key => void items.delete(key)}, local: undefined}, {later: () => 0, cancel() {}});
  const folder = {id: 'd1', type: 'directory', name: 'src', path: '/repo/src'};
  const {store} = await chat({drafts, replies: {'sessions.files.uploadAttachment': {id: 'server', type: 'file', name: 'n.txt', mimeType: 'text/plain', path: 'attachments/n.txt'}}});
  await store.attach({id: 'f1', type: 'file', name: 'n.txt', mimeType: 'text/plain', data: 'aGk='});
  await store.attach(folder);
  drafts.flushAll();
  assert.deepEqual(drafts.read('chat1'), {text: '', attachments: [{id: 'f1', type: 'file', name: 'n.txt', mimeType: 'text/plain', path: 'attachments/n.txt'}, folder]});
  store.typed('About these');
  store.detach('f1');
  drafts.flushAll();
  assert.deepEqual(drafts.read('chat1'), {text: 'About these', attachments: [folder]});
  store.close();
  // The chat opened again has them back.
  const {store: reopened} = await chat({drafts});
  assert.deepEqual([reopened.composer.get().input.text, reopened.composer.get().attachments], ['About these', [folder]]);

  // A new chat's: its files wait with their bytes, which the draft does not hold; the tab it follows is the page's.
  const fresh = await chat({session: null, drafts});
  fresh.store.followTab({id: 'tab', type: 'tab', targetId: 'T', name: 'Page', url: 'https://a.example/'});
  await fresh.store.attach({id: 'f2', type: 'file', name: 'b.txt', mimeType: 'text/plain', data: 'aGk='});
  await fresh.store.attach(folder);
  drafts.flushAll();
  assert.deepEqual(drafts.read('new'), {text: '', attachments: [folder]});
});

test('panel drafts keep files and first-message settings per tab, without persisting raw bytes', async () => {
  const records: Record<string, unknown> = {};
  const tabs = panelConversations({
    get: async key => ({[key as string]: records[key as string]}),
    set: async items => void Object.assign(records, structuredClone(items)),
    remove: async () => {},
  }, false);
  const drafts = createDraftStore({sessionFor: tabs.sessionFor, session: {getItem: () => null, setItem() {}, removeItem() {}}, local: undefined}, {later() {}, cancel() {}});
  const binding = {accountId: 4, browserProfile: {profileId: 'P1'}};
  const first = (await tabs.get(1, binding))!.saved.scope;
  const second = (await tabs.get(2, binding))!.saved.scope;
  const open = (draftScope: string) => chat({session: null, drafts, desk: {draftScope}});
  const files = [{id: 'notes', type: 'file', name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8='},
    textFile('あ'.repeat(12_000), 'paste', 'paste.txt')];
  const other = [{...files[0]!, id: 'other', name: 'other.txt'}];
  const tuning = {webSearch: false, temperature: 0, serviceTier: 'priority', reasoningSummary: 'off'} as const;
  const a = await open(first);
  a.store.typed('Read both');
  await a.store.setAgent('review');
  await a.store.setRuntimeOptions(tuning);
  a.store.chooseMcpOff([]);
  for (const file of files) await a.store.attach(file);
  a.store.close();
  const b = await open(second);
  await b.store.attach(other[0]!);
  b.store.chooseMcpOff(['linear']);
  b.store.close();
  drafts.flushAll();
  assert.doesNotMatch(JSON.stringify(records), /aGVsbG8|paste.txt|other.txt/);
  for (const scope of [first, second, first, second]) {
    const {store} = await open(scope);
    assert.deepEqual(store.composer.get().attachments, scope === first ? files : other);
    store.close();
  }
  for (const scope of [first, second]) {
    const {store, calls} = await open(scope);
    assert.equal(await store.send(false), true);
    const request = calls.find(([path]) => path === 'sessions.createAndPrompt')![1] as {message: {attachments?: Attachment[]}[]; runtimeConfig: object};
    assert.deepEqual(request.message[0]?.attachments, scope === first ? files : other);
    assert.deepEqual(request.runtimeConfig, scope === first ? {finalConfirm: true, agent: 'review', mcpOff: [], ...tuning} : {finalConfirm: true, mcpOff: ['linear']});
    assert.equal(drafts.read(scope), undefined);
    store.close();
  }
});

test('an open incognito chat keeps no draft, and one saved before its record said so is removed', async () => {
  const items = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: key => void items.delete(key)}, local: undefined}, {later: () => 0, cancel() {}});
  drafts.write('chat1', 'From before', [{id: 'd1', type: 'directory', name: 'src', path: '/repo/src'}], true);
  const {store} = await chat({drafts, session: {incognito: true}});
  assert.equal(drafts.read('chat1'), undefined);
  store.typed('Not kept');
  await store.attach({id: 't1', type: 'tab', targetId: 'T', name: 'Page', url: 'https://a.example/'});
  drafts.flushAll();
  assert.equal(drafts.read('chat1'), undefined);
});

test("a restored draft's file the chat no longer holds leaves it, and the composer says to attach it again", async () => {
  const items = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: key => void items.delete(key)}, local: undefined}, {later: () => 0, cancel() {}});
  const kept = {id: 'f1', type: 'file', name: 'kept.txt', mimeType: 'text/plain', path: 'attachments/kept.txt'}, gone = {id: 'f2', type: 'file', name: 'gone.pdf', mimeType: 'application/pdf', path: 'attachments/gone.pdf'};
  drafts.write('chat1', 'About these', [kept, gone], true);
  const {store} = await chat({drafts, replies: {'sessions.files.metadata': ({path}: {path: string}) => (path === gone.path ? Promise.reject(new DaemonError('File not found', 404, 'NOT_FOUND')) : {})}});
  await settle();
  assert.deepEqual([store.composer.get().attachments, store.composer.get().notice], [[kept], 'Attach these files again before sending: gone.pdf']);
  drafts.flushAll();
  assert.deepEqual(drafts.read('chat1')?.attachments, [kept]);
});

test("a new chat with a draft store reads its saved draft and choices from its scope", async () => {
  const {createDraftStore} = await import('../composer/draft-store.ts');
  const memory = () => {
    const items = new Map<string, string>();
    return {getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
  };
  const drafts = createDraftStore({session: memory(), local: memory()}, {later: () => 0, cancel() {}});
  drafts.write('project:p1', 'Half a thought', [], true);
  drafts.writeChoices('project:p1', {model: null, permissionMode: 'read-only', finalConfirm: false, projectId: 'p1'});
  const store = createChat({sessionId: undefined, source: 'tasks-page', daemon: {binding: async () => ({accountId: 1}), query: async () => [], mutate: async () => null} as unknown as Daemon, openStream: () => ({send: () => 'c', sendConfirmed: async () => {}, close() {}}), whileRunning: 'steer', now: () => 0, later: () => undefined, onCreated() {}, drafts, draftScope: 'project:p1', preferences: undefined});
  assert.deepEqual([store.composer.get().input.text, store.choices.get().permissionMode, store.choices.get().projectId], ['Half a thought', 'read-only', 'p1']);
});

test('/goal in a new chat clears that new chat\'s draft, so the next new chat starts empty', async () => {
  const {createDraftStore} = await import('../composer/draft-store.ts');
  const memory = () => {
    const items = new Map<string, string>();
    return {getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
  };
  const drafts = createDraftStore({session: memory(), local: memory()}, {later: () => 0, cancel() {}});
  const mutate = async (path: string) => (path === 'sessions.create' ? {id: 'g1', status: 'idle'} : {id: 'g1', status: 'idle'});
  const store = createChat({sessionId: undefined, source: 'tasks-page', daemon: {binding: async () => ({accountId: 1}), query: async () => [], mutate} as unknown as Daemon, openStream: () => ({send: () => 'c', sendConfirmed: async () => {}, close() {}}), whileRunning: 'steer', now: () => 0, later: () => undefined, onCreated() {}, drafts, draftScope: 'project:p1', preferences: undefined});
  store.typed('/goal make the tests pass');
  drafts.write('project:p1', '/goal make the tests pass', [], true);
  await store.runGoal('make the tests pass');
  assert.equal(drafts.read('project:p1')?.text ?? '', '');
});

test("a new chat nobody chose an access for starts with Settings' defaults: the account's access, and asking before acting unless that was turned off", async () => {
  const sentBy = async (given: Parameters<typeof chat>[0]) => {
    const {store, calls} = await chat({session: null, ...given});
    const shown = store.newAccess();
    store.typed('Go');
    await store.send(false);
    const {permissionMode, runtimeConfig} = calls[0]![1] as {permissionMode?: string; runtimeConfig?: unknown};
    return [shown, permissionMode, runtimeConfig];
  };
  // Nothing saved: it asks, and the mode is the daemon's to apply until the account's default is known here.
  assert.deepEqual(await sentBy({}), [{mode: 'guard', finalConfirm: true}, undefined, {finalConfirm: true}]);
  assert.deepEqual(await sentBy({replies: {'settings.getAll': {defaultPermissionMode: 'full-access'}}}), [{mode: 'full-access', finalConfirm: true}, 'full-access', {finalConfirm: true}]);
  assert.deepEqual(await sentBy({preferences: {'aux.last-final-confirm.v2': 'false'}, replies: {'settings.getAll': {defaultPermissionMode: 'full-access'}}}), [{mode: 'full-access', finalConfirm: false}, 'full-access', {finalConfirm: false}]);
  // Read only cannot act, so it never asks.
  assert.deepEqual(await sentBy({replies: {'settings.getAll': {defaultPermissionMode: 'read-only'}}}), [{mode: 'read-only', finalConfirm: false}, 'read-only', {finalConfirm: false}]);
});

test('"Remember last choice": an access picked in a chat is what new chats start with, only while it is on; an access taken from a parent chat is not remembered', async () => {
  const off = await chat({session: null});
  await off.store.setAccess('full-access', false);
  assert.deepEqual([off.calls, off.preferences], [[], {}]);

  const on = await chat({session: null, preferences: {'aux.remember-permission-mode.v1': 'true'}, replies: {'settings.set': {settings: {}}}});
  await on.store.setAccess('full-access', false, false);
  assert.deepEqual(on.calls, []);
  await on.store.setAccess('full-access', false);
  assert.deepEqual([on.calls, on.preferences['aux.last-final-confirm.v2'], on.store.defaults.get().permissionMode], [[['settings.set', {accountId: 4, key: 'defaultPermissionMode', value: 'full-access'}]], 'false', 'full-access']);
  // Read only's actions are locked off, not chosen: they do not become the default for chats that can act.
  on.preferences['aux.last-final-confirm.v2'] = 'true';
  await on.store.setAccess('read-only', false);
  assert.equal(on.preferences['aux.last-final-confirm.v2'], 'true');

  // The next new chat starts with what was picked, on any page: the store resolves it, not the page.
  const next = await chat({session: null, preferences: {...on.preferences, 'aux.last-final-confirm.v2': 'false'}, replies: {'settings.getAll': {defaultPermissionMode: 'full-access'}}});
  assert.deepEqual(next.store.newAccess(), {mode: 'full-access', finalConfirm: false});
  // An open chat's pick is remembered as well.
  const open = await chat({preferences: {'aux.remember-permission-mode.v1': 'true'}, replies: {'sessions.update': {id: 'chat1', status: 'idle'}, 'settings.set': {settings: {}}}});
  await open.store.setAccess('guard', true);
  assert.deepEqual([open.calls.map(call => call[0]), open.preferences['aux.last-final-confirm.v2']], [['sessions.update', 'settings.set'], 'true']);
});

test('the panel’s page selection follows the page while the chat is new: replaced on change, gone when cleared, and one removed stays removed', async () => {
  const {store} = await chat({session: null});
  const selection = (key: string, text: string) => ({id: `selection:5:${key}`, type: 'selection', text, name: text, selectionKind: 'text', sourceKind: 'document', requestKey: key});
  const ids = () => store.composer.get().attachments.map(attachment => attachment.id);
  store.followSelection(selection('a', 'first'));
  store.followSelection(selection('b', 'second'));
  assert.deepEqual(ids(), ['selection:5:b']);
  store.detach('selection:5:b');
  store.followSelection(selection('b', 'second'));
  assert.deepEqual(ids(), [], 'removed stays removed');
  store.followSelection(selection('c', 'third'));
  store.followSelection(undefined);
  assert.deepEqual(ids(), []);
  const open = (await chat()).store;
  open.followSelection(selection('d', 'x'));
  assert.deepEqual(open.composer.get().attachments, [], 'an open chat does not follow');
});

test('the run’s memory update is found by its row', async () => {
  const {store} = await chat({
    messages: [user(10, 'Plan it'), assistant(11, [text('Done')])],
    replies: {
      'sessions.messageRows': [{id: '0', messageKey: 'user:10:0', role: 'user', timestamp: 10}, {id: '57', messageKey: 'assistant:11:1', role: 'assistant', timestamp: 11}],
      'sessions.listRuns': [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 120, finishedAt: '2026-11-13T09:00:00.000Z', filesChanged: [{type: 'created', path: 'artifacts/report.txt'}], memoryExtraction: {summary: 'Remembered the trip dates.', files: ['trips/lisbon.md']}}],
    },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runOf(store.rowIndex.get(), 'assistant:11')?.memoryExtraction?.summary, 'Remembered the trip dates.');
  assert.deepEqual(runOf(store.rowIndex.get(), 'assistant:11')?.filesChanged, [{type: 'created', path: 'artifacts/report.txt'}]);
  assert.equal(runOf(store.rowIndex.get(), 'assistant:999'), undefined);
});

test('retry sends continue on the stream and reads as running at once; nothing while a run is going (9.5a)', async () => {
  const {store, sent} = await chat({session: {status: 'errored'}});
  store.retry();
  assert.deepEqual([sent.at(-1), store.session.get()?.status], [{type: 'continue'}, 'running']);
  const running = await chat({session: {status: 'idle'}});
  running.frames(runFrames('r1', [assistant(20, [text('Working')], {stopReason: 'toolUse'})]).filter(frame => (frame as {event?: {type?: string}}).event?.type !== 'agent_end'));
  const before = running.sent.length;
  running.store.retry();
  assert.equal(running.sent.length, before, 'a run is going');
});

test('a Retry the daemon refuses later reads the chat again, so it no longer reads as running (conformance Chat 2)', async () => {
  const {store, sent, refused} = await chat({session: {status: 'errored'}});
  store.retry();
  assert.equal(store.session.get()?.status, 'running');
  refused('Session is busy', `cmd-${sent.length}`);
  await settle();
  assert.deepEqual([store.session.get()?.status, store.composer.get().notice], ['errored', 'Session is busy']);
});

test('a message the daemon refuses on the stream stays in the composer and its draft, and the chat is read again (8.3 step 5)', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const {store, refuses, setRecord} = await chat({drafts});
  store.typed('A long message I typed');
  refuses('The chat is already running.');
  setRecord({status: 'errored'});
  await store.send(false);
  await settle();
  assert.deepEqual([store.composer.get().input.text, store.composer.get().notice, store.session.get()?.status, store.composer.get().sender.phase],
    ['A long message I typed', 'The chat is already running.', 'errored', 'idle']);
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text, 'A long message I typed', 'the draft was never cleared');
});

test('a run that ended before its message was taken leaves the chat as read, not running', async () => {
  const {store, frames, answers, setRecord} = await chat({holdsAnswers: true});
  store.typed('Hello');
  const sending = store.send(false);
  await settle();
  // The run started and failed at once, its frames ahead of the ack.
  setRecord({status: 'errored'});
  frames(framesOf('r1', [{type: 'agent_start'}, {type: 'agent_error', errorMessage: 'No API key'}, {type: 'agent_end'}]));
  await settle();
  answers[0]!.ack();
  await sending;
  assert.deepEqual([store.session.get()?.status, store.chatState(), store.composer.get().input.text], ['errored', 'idle', '']);
});

test('leaving a chat before its socket opens keeps the entire unsent draft', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const sent: string[] = [];
  const socket: Socket = {send: frame => void sent.push(frame), close() {}, onopen: null, onclose: null, onmessage: null};
  const {store} = await chat({drafts, openStream: (_id, handlers) => openStream({...handlers, connect: async () => socket,
    newId: () => 'command', now: () => 0, later() {}, nextFrame() {}})});
  store.typed('Keep my draft');
  const sending = store.send(false);
  await settle();
  assert.equal(store.composer.get().sender.phase, 'sending');
  store.typed('Keep my draft and this edit');
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text, 'Keep my draft and this edit');
  store.close();
  await sending;
  socket.onopen!();
  drafts.flushAll();
  assert.deepEqual([sent, drafts.read('chat1')?.text], [[], 'Keep my draft and this edit']);
});

test('a chat left before its message was taken leaves the message to the daemon: the draft is not kept', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const {store} = await chat({drafts, holdsAnswers: true});
  store.typed('Deploy it to staging');
  const sending = store.send(false);
  await settle();
  store.close();
  await sending;
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text ?? '', '');
});

test('the kept draft leaves out a message on its way, so a reload offers only what was typed after it; a refusal puts it back', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const {store, answers} = await chat({drafts, holdsAnswers: true});
  store.typed('Deploy it to staging');
  const sending = store.send(false);
  await settle();
  store.typed('Deploy it to staging and then');
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text, 'and then', 'what a reload would offer');
  answers[0]!.refuse('The chat is already running.');
  await sending;
  drafts.flushAll();
  assert.equal(drafts.read('chat1')?.text, 'Deploy it to staging and then');
});

test('while a message is on its way it is not the draft: an edit of a queued message and a rewind keep their own text', async () => {
  const queued = user(900, 'Queued one');
  const {store, answers} = await chat({holdsAnswers: true, session: {status: 'running', queuedMessages: [queued]}, replies: {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: false}, 'chats.rewind': {draft: 'Earlier'}, 'chats.undoRewind': null}});
  store.typed('Steer this');
  const steering = store.send(false);
  await settle();
  store.editQueued({timestamp: 900, text: 'Queued one'});
  answers[0]!.ack();
  await steering;
  assert.deepEqual(store.composer.get().input, {text: 'Queued one', editing: {timestamp: 900, draftSetAside: ''}}, 'still editing, and the sent text is not set aside');
  let isStaged = false;
  const idle = await chat({holdsAnswers: true, replies: {'sessions.messageRows': [{id: 'm1', messageKey: 'k1', role: 'user'}], 'code.status': {repo: false}, 'chats.rewind': () => ((isStaged = true), {draft: 'Earlier'}), 'chats.undoRewind': null,
    'chats.rewindState': () => ({rewind: isStaged ? {messageId: 'm1', steps: 1, turns: 1, files: false} : null})}});
  idle.store.typed('On its way');
  const sending = idle.store.send(false);
  await settle();
  await idle.store.rewind('k1');
  idle.answers[0]!.ack();
  await sending;
  await idle.store.redo();
  assert.equal(idle.store.composer.get().input.text, '', 'Redo does not give back the message that was sent');
});

test('with a shell on offer, a ! message runs there and nothing goes to the agent: the draft empties if it ran and stays if not (8.3 step 1)', async () => {
  const {store, sent} = await chat();
  const ran: string[] = [];
  let answer: 'run' | 'kept' = 'kept';
  const how: unknown[] = [];
  store.offerShell(async (command, options) => (ran.push(command), how.push(options), answer));
  store.typed('!ls -la');
  await store.send(false);
  assert.deepEqual([ran, store.composer.get().input.text, sent.length], [['ls -la'], '!ls -la', 0]);
  answer = 'run';
  await store.send(false);
  assert.deepEqual([ran.length, store.composer.get().input.text, sent.length], [2, '', 0]);
  // A button's own command (a CLI's sign-in on an SSH host) runs there too, with nothing attached to the chat.
  assert.equal(await store.runInTerminal('claude auth login'), 'run');
  assert.deepEqual([ran.at(-1), how.at(-1), how[0]], ['claude auth login', {attaches: false}, undefined]);
  store.offerShell(undefined);
  assert.equal(await store.runInTerminal('claude auth login'), 'none', 'a page with no terminal says so');
  store.typed('!ls');
  await store.send(false);
  const last = sent.at(-1) as {type: string; message: {content: unknown}};
  assert.deepEqual([last.type, last.message.content], ['prompt', '!ls'], 'without a shell, it is a message');
});

test("a new chat shows the account's default model and access until something else is chosen", async () => {
  const {defaultsOf} = await import('../composer/account-settings.ts');
  assert.deepEqual(defaultsOf({defaultModel: {provider: 'aux', modelId: 'gpt-6-luna', thinkingLevel: 'medium', fastMode: false}, defaultPermissionMode: 'full-access'}), {model: {provider: 'aux', modelId: 'gpt-6-luna', thinkingLevel: 'medium', fastMode: false}, permissionMode: 'full-access'});
  assert.deepEqual(defaultsOf({defaultModel: {provider: 'aux'}, defaultPermissionMode: 'everything'}), {});
  assert.deepEqual(defaultsOf(undefined), {});
});

test('a title change cannot restore a checking goal after the verdict', async () => {
  let emit!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  const goal = {id: 'goal-1', objective: 'Run tests', status: 'active', phase: 'checking', round: 1};
  const active: Session = {id: 'chat1', status: 'running', toolState: {goal}};
  const {store} = await chat({session: active, subscribe(_patterns, listener) {
    emit = listener;
    return () => {};
  }});
  const done = {id: goal.id, objective: goal.objective, round: 1, status: 'done'};
  emit({name: 'session:updated', data: {accountId: 4, sessionId: active.id, session: {...active, title: 'Tests', toolState: {goal: done}}}});
  assert.deepEqual(store.goal.get(), done);
  store.close();
});

test('a foreground chat renders its approval as soon as it is stored and clears it when answered', async () => {
  type Subscribe = NonNullable<StoreOptions['subscribe']>;
  let emit!: Parameters<Subscribe>[1], stopped = false, transcripts = 0, records = 0;
  const active: Session = {id: 'chat1', status: 'running'};
  const {store} = await chat({session: active, subscribe(patterns, listener) {
    assert.ok(patterns.includes('session:updated'));
    emit = listener;
    return () => { stopped = true; };
  }, replies: {
    'sessions.messages': () => { transcripts++; return []; },
    'sessions.get': () => { records++; return active; },
  }});
  const update = (session: Session, accountId = 4) => emit({name: 'session:updated', data: {accountId, sessionId: session.id, session}});
  const pending: Session = {...active, status: 'suspended', suspension: {id: 'approval-1', kind: 'approval', toolCallId: 'tool-1', request: {scope: {tool: 'mac_open'}}}};
  const original = store.transcript.get();
  update({...pending, id: 'other'});
  update(pending, 5);
  for (let i = 0; i < 20; i++) update({...active});
  assert.equal(store.transcript.get(), original);
  assert.equal(store.session.get()?.status, 'running');
  update(pending);
  assert.deepEqual(store.session.get()?.suspension, pending.suspension);
  assert.equal(store.session.get()?.status, 'suspended');
  const waiting = store.transcript.get();
  update({...pending});
  assert.equal(store.transcript.get(), waiting);
  update(active);
  assert.equal(store.session.get()?.suspension, undefined);
  assert.equal(store.session.get()?.status, 'running');
  assert.deepEqual([records, transcripts], [1, 1]);
  store.close();
  assert.equal(stopped, true);
  update(pending);
  assert.equal(store.session.get()?.status, 'running');
});

test('a run the daemon gives up on with only agent_error (Build plan failing to start) leaves the chat in its settled status', async () => {
  let emit!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  const {store, frames, setRecord} = await chat({messages: [user(1, 'Plan it'), assistant(2, [text('The plan')])], replies: {'models.providerCliSetPlan': null},
    subscribe: (_patterns, listener) => ((emit = listener), () => {})});
  // Build plan wrote `running` and the page read it; nothing streamed yet.
  setRecord({status: 'running'});
  await store.buildPlan();
  assert.equal(store.chatState(), 'running');
  emit({name: 'session:updated', data: {accountId: 4, sessionId: 'chat1', session: {id: 'chat1', status: 'errored', model: MODEL}}});
  frames([{op: 'event', runId: 'r1', seq: 1, event: {type: 'agent_error', errorMessage: 'The provider could not start.'}}]);
  assert.deepEqual([store.session.get()?.status, store.chatState(), store.transcript.get().rows.at(-1)?.type], ['errored', 'idle', 'error']);
});

test('a chat opened while the daemon is away is read again every 2 s until it answers; any other failure is said once, with Retry, and Send never throws', async () => {
  let down = 2;
  const away = await chat({isAway: true, replies: {'sessions.get': () => (down-- > 0 ? Promise.reject(new TypeError('Failed to fetch')) : {id: 'chat1', status: 'idle', model: MODEL})}});
  assert.deepEqual([away.store.session.get(), away.store.openFailure.get(), away.store.canSend(), away.timers.map(timer => timer.ms)], [undefined, undefined, false, [2_000]]);
  away.timers.shift()!.run();
  await settle();
  away.timers.shift()!.run();
  await settle();
  assert.deepEqual([away.store.session.get()?.id, away.store.openFailure.get(), away.timers.length], ['chat1', undefined, 0]);

  let isRevoked = true;
  const revoked = await chat({replies: {'sessions.get': () => (isRevoked ? Promise.reject(new Error('The account connected to this profile changed or is unavailable. Sign in again.')) : {id: 'chat1', status: 'idle', model: MODEL})}});
  assert.deepEqual([revoked.store.openFailure.get()?.text, revoked.timers.length], ['The account connected to this profile changed or is unavailable. Sign in again.', 0]);
  // Send on a chat that never opened does nothing, where it used to raise "Cannot read properties of undefined (reading 'send')".
  revoked.store.typed('Hello');
  await revoked.store.send(false);
  assert.deepEqual([revoked.store.canSend(), revoked.store.composer.get().notice, revoked.sent], [false, '', []]);
  isRevoked = false;
  revoked.store.openFailure.get()!.retry!();
  await settle();
  assert.deepEqual([revoked.store.openFailure.get(), revoked.store.session.get()?.id, revoked.store.canSend()], [undefined, 'chat1', true]);
});

test('a chat deleted anywhere stops being asked about: its stream and its events end, and the page says it was deleted', async () => {
  const deleted = (accountId: number, sessionId: string) => ({name: 'session:deleted', data: {accountId, sessionId}});
  const gone = {text: 'This chat was deleted.'};
  // Deleted elsewhere: the daemon's event names this chat (another chat's, or another account's, changes nothing).
  let told!: (event: {name: string; data: Record<string, unknown>}) => void;
  let isWatching = false;
  const watched = await chat({subscribe: (_names, listener) => ((told = listener), (isWatching = true), () => void (isWatching = false))});
  told(deleted(4, 'other'));
  told(deleted(5, 'chat1'));
  assert.deepEqual([watched.store.openFailure.get(), watched.streamsClosed(), isWatching], [undefined, 0, true]);
  watched.refused('Session not found: chat1', undefined as unknown as string);
  told(deleted(4, 'chat1'));
  assert.deepEqual([watched.store.openFailure.get(), watched.store.composer.get().notice, watched.store.connection.get().status, watched.streamsClosed(), isWatching, watched.store.canSend()],
    [gone, '', 'closed', 1, false, false]);

  // The stream closed for a chat that no longer exists, or a read of it answered NOT_FOUND: the same, and no more reads.
  const closedStream = await chat();
  closedStream.gone();
  assert.deepEqual([closedStream.store.openFailure.get(), closedStream.streamsClosed()], [gone, 1]);
  let reads = 0, exists = true;
  const read = await chat({replies: {'sessions.get': () => (reads++, exists ? {id: 'chat1', status: 'idle', model: MODEL} : Promise.reject(new DaemonError('Session not found', 404, 'NOT_FOUND')))}});
  exists = false;
  await read.store.refresh();
  read.connection({status: 'reconnecting', since: 5_000});
  read.connection({status: 'open', since: 5_100});
  await read.store.refresh();
  await settle();
  assert.deepEqual([read.store.openFailure.get(), read.store.composer.get().notice, read.streamsClosed(), reads], [gone, '', 1, 2]);

  // Its stream is the account's that read it, whichever the profile moves to after (a reconnect never asks another).
  assert.deepEqual(read.streamAccounts, [4]);
  // An account the daemon can't find is not a deleted chat: said, and nothing is let go.
  const account = await chat({replies: {'sessions.get': () => (reads++ > 2 ? Promise.reject(new DaemonError('Account not found', 404, 'NOT_FOUND')) : {id: 'chat1', status: 'idle', model: MODEL})}});
  await account.store.refresh();
  assert.deepEqual([account.store.openFailure.get(), account.store.composer.get().notice, account.streamsClosed()], [undefined, 'Account not found', 0]);
  // Opened after it was deleted: said so at once, with nothing to retry and no stream.
  const opened = await chat({replies: {'sessions.get': () => Promise.reject(new DaemonError('Session not found.', 404, 'NOT_FOUND'))}});
  assert.deepEqual([opened.store.openFailure.get(), opened.streamAccounts, opened.store.canSend()], [gone, [], false]);
});

test('a new chat compared across models sends its one message to them all, and the page is told the group and what failed', async () => {
  const other = {...MODEL, modelId: 'n'};
  const told: unknown[] = [];
  const {store, calls, created} = await chat({session: null, onCompared: (groupId, failed) => void told.push([groupId, failed]),
    replies: {'sessions.compare': {id: 'cmp_1', chats: [{sessionId: 'a', model: MODEL}, {model: other, error: 'That model is unavailable.'}]}}});
  assert.equal(store.offersCompare(), true);
  store.setCompare([MODEL, other]);
  store.typed('Start');
  await store.send(false);
  const {requestId, ...asked} = calls[0]![1] as {requestId: string};
  assert.deepEqual([calls.length, calls[0]![0], asked], [1, 'sessions.compare', {accountId: 4, trigger: {type: 'user', source: 'sidepanel'}, runtimeConfig: {finalConfirm: true}, models: [MODEL, other], message: [{role: 'user', content: 'Start', timestamp: 5_000}]}]);
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual([told, created, store.composer.get().input.text, store.choices.get().compare, store.chatState()], [[['cmp_1', [{name: 'n', error: 'That model is unavailable.'}]]], [], '', undefined, 'new']);
});

test('with one model chosen, or on a page that shows no group, a new chat is made as before', async () => {
  const {store, calls} = await chat({session: null, onCompared: () => {}});
  store.setCompare([MODEL]);
  store.typed('Start');
  await store.send(false);
  assert.equal(calls[0]?.[0], 'sessions.createAndPrompt');
  assert.equal((await chat({session: null})).store.offersCompare(), false);
});

test('a compared send that failed is sent again as the same request, so the daemon cannot make the group twice', async () => {
  const other = {...MODEL, modelId: 'n'};
  let attempts = 0;
  const {store, calls} = await chat({session: null, onCompared: () => {}, replies: {'sessions.compare': () => (++attempts === 1 ? Promise.reject(new Error('The daemon did not answer.')) : {id: 'cmp_1', chats: []})}});
  store.setCompare([MODEL, other]);
  store.typed('Start');
  await store.send(false);
  assert.equal(store.composer.get().input.text, 'Start');
  await store.send(false);
  assert.deepEqual([calls.length, calls[0]![1], store.composer.get().input.text], [2, calls[1]![1], '']);
});

test('a page handing off its first send keeps the outgoing composer unchanged and saves only follow-up edits for the destination', async () => {
  for (const incognito of [false, true]) {
    const storage = new Map<string, string>();
    const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
    const made = Promise.withResolvers<Session>();
    const {store, created, streamAccounts} = await chat({session: null, handoffOnCreate: true, drafts, replies: {'sessions.createAndPrompt': () => made.promise}});
    if (incognito) store.setIncognito(true);
    store.typed('hey');
    const sending = store.send(false);
    await settle();
    store.typed('hey and more');
    made.resolve({id: 'next', model: MODEL, status: 'running', incognito});
    await sending;
    assert.deepEqual([created, streamAccounts, store.session.get(), store.transcript.get().rows], [['next'], [], undefined, []]);
    assert.equal(store.composer.get().input.text, 'hey and more');
    assert.equal(drafts.read('next')?.text, incognito ? undefined : 'and more');
    store.typed('hey and more edits');
    drafts.flushAll();
    assert.deepEqual([drafts.read('new'), drafts.read('next')?.text], [undefined, incognito ? undefined : 'and more edits']);
    store.close();
  }
});

test('leaving before creation keeps only unsent text and attachments on the new chat, except in incognito', async () => {
  for (const incognito of [false, true]) {
    const storage = new Map<string, string>();
    const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
    const made = Promise.withResolvers<Session>();
    const {store, created} = await chat({session: null, handoffOnCreate: true, drafts, replies: {'sessions.createAndPrompt': () => made.promise}});
    if (incognito) store.setIncognito(true);
    const earlier = {id: 'first', type: 'directory', path: '/first'}, later = {id: 'later', type: 'directory', path: '/later'};
    await store.attach(earlier);
    store.typed('Start');
    const sending = store.send(false);
    await settle();
    store.typed('Start again');
    await store.attach(later);
    drafts.flushAll();
    const remaining = incognito ? undefined : {text: 'again', attachments: [later]};
    assert.deepEqual(drafts.read('new'), remaining);
    store.close();
    made.resolve({id: 'next', model: MODEL, status: 'running', incognito});
    await sending;
    assert.deepEqual([created, drafts.read('new'), drafts.read('next')], [[], undefined, remaining]);
  }
});

test('late creation or refusal never replaces the draft or choices of a reopened composer', async () => {
  for (const refused of [false, true]) {
    const storage = new Map<string, string>();
    const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
    const made = Promise.withResolvers<Session>();
    const first = await chat({session: null, handoffOnCreate: true, drafts, replies: {'sessions.createAndPrompt': () => made.promise}});
    first.store.typed('Go');
    const sending = first.store.send(false);
    await settle();
    first.store.typed('Go further');
    first.store.close();
    const second = await chat({session: null, handoffOnCreate: true, drafts});
    assert.equal(second.store.composer.get().input.text, 'further', 'reopening within the write delay sees the latest edit');
    second.store.typed('Another chat');
    await second.store.setModel(MODEL);
    const choices = drafts.readChoices('new');
    assert.ok(choices);
    if (refused) made.reject(Error('Could not start'));
    else made.resolve({id: 'next', model: MODEL, status: 'running'});
    await sending;
    drafts.flushAll();
    assert.deepEqual([drafts.read('new')?.text, drafts.readChoices('new'), drafts.read('next')?.text], ['Another chat', choices, refused ? undefined : 'further']);
    second.store.close();
  }
});

test('a follow-up delivered before the acknowledgment leaves the composer with its first transcript frame and is cleared only once', async () => {
  const earlier = [user(1), assistant(2, [text('Hi')])];
  const {store, frames, answers} = await chat({messages: earlier, holdsAnswers: true});
  store.typed('Next\nline');
  const sending = store.send(false);
  await settle();
  frames(framesOf('r', [{type: 'agent_start'}]));
  assert.equal(store.composer.get().input.text, 'Next\nline');
  const prompt = user(5_000, 'Next\nline');
  frames(framesOf('r', [{type: 'message_end', message: prompt}], 2));
  assert.deepEqual([store.composer.get().input.text, store.transcript.get().stream.messages], ['', [...earlier, prompt]]);
  store.typed('Next\nline again');
  answers[0]!.ack();
  await sending;
  assert.equal(store.composer.get().input.text, 'Next\nline again');
});

test('a prompt acknowledged before its stream appears once with attachments and leaves subsequent queue entries intact', async () => {
  const earlier = [user(1), assistant(2, [text('Hi')])];
  const {store, frames, setRecord} = await chat({messages: earlier, whileRunning: 'queue'});
  const file = {id: 'f1', type: 'file', name: 'plan.pdf'};
  await store.attach(file);
  store.typed('Next');
  await store.send(false);
  const prompt = {...user(5_000, 'Next'), attachments: [file]};
  assert.deepEqual(store.transcript.get().stream.messages, [...earlier, prompt]);
  assert.equal(store.composer.get().input.text, '');
  frames(framesOf('r', [{type: 'agent_start'}, {type: 'message_end', message: prompt}]));
  assert.deepEqual(store.transcript.get().stream.messages, [...earlier, prompt]);
  const later = user(6_000, 'Later');
  setRecord({status: 'running', queuedMessages: [prompt, later]});
  store.typed('Later');
  await store.send(false);
  assert.deepEqual(queueOf(store.session.get(), store.transcript.get().stream.messages), [{timestamp: 6_000, text: 'Later'}]);
  assert.deepEqual(store.transcript.get().stream.messages, [...earlier, prompt]);
});

test('a chat New Tab handed over draws its first message, its run, its model and access before any read, and keeps the message until the run takes it', async () => {
  const first = user(4_000, 'are you there?');
  const seed = {accountId: '4', session: {id: 'chat1', status: 'running' as const, model: MODEL, permissionMode: 'full-access' as const, queuedMessages: [first]}, messages: [first], models: MODELS, at: 4_000};
  const never = new Promise<never>(() => {});
  const early = createChat({sessionId: 'chat1', source: 'tasks-page', daemon: {binding: () => never} as unknown as Daemon, openStream: () => ({send: () => '', close() {}, sendConfirmed: async () => {}}), now: () => 5_000, later() {}, onCreated() {}, seed});
  assert.deepEqual([early.transcript.get().rows.map(row => row.key), early.transcript.get().stream.isStreaming, early.session.get()?.permissionMode, early.session.get()?.queuedMessages, early.models.get()?.length],
    [['user:4000'], true, 'full-access', [], 1]);
  // The daemon's first read can come before the run has taken the message off the queue: it stays shown.
  const {store, frames} = await chat({session: {status: 'running', queuedMessages: [first]}, messages: [], seed});
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:4000']);
  frames([{op: 'snapshot', rows: [], truncated: false, checkpoint: {runId: 'r', seq: 1, live: null}}]);
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:4000']);
  frames(framesOf('r', [{type: 'message_end', message: first}], 2));
  assert.deepEqual(store.transcript.get().rows.map(row => row.key), ['user:4000']);
  store.close();
});

test('queued message actions no-op cleanly when the message was already delivered', async () => {
  const {store, calls, sent} = await chat({session: {status: 'running', queuedMessages: []}});
  await store.removeQueued(999);
  await store.moveQueued(999, 1000);
  await store.sendQueuedNow(999);
  store.editQueued({timestamp: 999, text: 'stale'});
  await store.saveQueuedEdit();
  assert.deepEqual(calls, [], 'never calls daemon with message: undefined');
  assert.deepEqual(sent, [], 'never steers with message: undefined');
  assert.equal(store.composer.get().input.editing, undefined);
  store.close();
});

test('switching models after an unavailable-model error clears stream error + notice, recovers canSend, projects a coalesced pending handoff divider, and resists stale refetchSession races', async () => {
  const unavailable = {provider: 'meta', modelId: 'muse-ember-1.1', thinkingLevel: 'off', fastMode: false};
  const claude = {provider: 'claude-code', modelId: 'sonnet', thinkingLevel: 'high', fastMode: false};
  const available = [
    ...MODELS,
    {provider: 'claude-code', id: 'sonnet', name: 'Claude Sonnet', shortName: 'Sonnet', availableThinkingLevels: ['low', 'high']},
  ];
  let resolveStaleGet!: (value: unknown) => void;
  let getCount = 0;
  let updatedRecord: Session = {id: 'chat1', status: 'errored', model: unavailable};
  const {store, frames} = await chat({
    session: {status: 'errored', model: unavailable},
    messages: [
      user(1, 'What are the limits?'),
      assistant(2, [text('150 RPM')], {provider: 'meta', model: 'muse-ember-1.1'}),
      user(3, 'How much throughput?'),
    ],
    replies: {
      'models.listAvailable': available,
      'sessions.get': () => (++getCount === 1 ? updatedRecord : new Promise(resolve => { resolveStaleGet = resolve; })),
      'sessions.update': (input: {model?: Session['model']}) => (updatedRecord = {id: 'chat1', status: 'idle', model: input.model, contextWindow: {}}),
    },
  });

  // Trigger an unavailable-model agent_error (also kicks off an in-flight refetchSession).
  frames(framesOf('r1', [{type: 'agent_error', errorMessage: 'Requested model meta/muse-ember-1.1 is unavailable.'}]));
  store.notify('Requested model meta/muse-ember-1.1 is unavailable.');
  store.typed('Try with another model');
  assert.equal(store.canSend(), false, 'unavailable model disables send');
  assert.ok(store.transcript.get().rows.some(row => row.type === 'error'));

  // Switch model while the stale refetchSession from the failed run is still in flight.
  await store.setModel(claude);
  resolveStaleGet({id: 'chat1', status: 'errored', model: unavailable});
  await settle();

  assert.deepEqual(store.session.get()?.model, claude, 'stale refetchSession did not clobber the newly selected model');
  assert.equal(store.session.get()?.status, 'idle');
  assert.equal(store.composer.get().notice, '', 'composer error notice cleared on model switch');
  assert.equal(store.canSend(), true, 'canSend immediately recovers once an available model is chosen');
  assert.equal(store.transcript.get().rows.some(row => row.type === 'error'), false, 'stale stream error box cleared');
  const pending = store.transcript.get().rows.find(row => row.type === 'model-handoff');
  assert.ok(pending && pending.type === 'model-handoff' && pending.pending === true);
  assert.deepEqual([pending.from, pending.to, pending.mode], [{provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'claude-code', modelId: 'sonnet'}, 'context-handoff']);

  // Switching again before sending coalesces in-place (still exactly one pending row).
  await store.setModel(MODEL);
  const afterSecond = store.transcript.get().rows.filter(row => row.type === 'model-handoff');
  assert.equal(afterSecond.length, 1);
  assert.equal(afterSecond[0]?.type === 'model-handoff' && afterSecond[0].to.modelId, MODEL.modelId);
  store.close();
});

test('initial event-bus connection reconciles an approval missed during the subscribe gap without refetching messages (U2)', async () => {
  type Subscribe = NonNullable<StoreOptions['subscribe']>;
  let onConnected: Parameters<Subscribe>[3];
  let onReconnected: Parameters<Subscribe>[2];
  let getCount = 0;
  let msgCount = 0;
  const active: Session = {id: 'chat1', status: 'running', model: MODEL};
  const pending: Session = {...active, status: 'suspended', suspension: {id: 'approval-gap', kind: 'approval', toolCallId: 'tool-gap', request: {scope: {tool: 'bash'}}}};
  let current: Session = active;
  const {store} = await chat({
    session: active,
    subscribe(_patterns, _listener, reconnected, connected) {
      onReconnected = reconnected;
      onConnected = connected;
      return () => {};
    },
    replies: {
      'sessions.get': () => (++getCount, current),
      'sessions.messages': () => (++msgCount, []),
    },
  });
  assert.equal(store.session.get()?.status, 'running');
  assert.deepEqual([getCount, msgCount], [1, 1]);

  // Approval arrives on the daemon between initial sessions.get and the event-bus open.
  current = pending;
  onConnected?.();
  await settle();
  assert.equal(store.session.get()?.status, 'suspended');
  assert.equal(store.session.get()?.suspension?.id, 'approval-gap');
  assert.deepEqual([getCount, msgCount], [2, 1], 'initial onConnected reconciles session only, not messages');

  // Reconnect invokes both onReconnected and onConnected (like event-bus.ts): only one sessions.get is issued.
  onReconnected?.();
  onConnected?.();
  await settle();
  assert.deepEqual([getCount, msgCount], [3, 1]);
  store.close();
});

test('a stale initial sessions.get resolving after onConnected refetch cannot overwrite a newer approval (U2)', async () => {
  type Subscribe = NonNullable<StoreOptions['subscribe']>;
  let onConnected: Parameters<Subscribe>[3];
  let resolveInitialGet!: (value: Session) => void;
  let getCount = 0;
  const active: Session = {id: 'chat1', status: 'running', model: MODEL};
  const pending: Session = {...active, status: 'suspended', suspension: {id: 'approval-race', kind: 'approval', toolCallId: 'tool-race', request: {scope: {tool: 'bash'}}}};
  const {store} = await chat({
    isAway: true,
    session: active,
    subscribe(_patterns, _listener, _reconnected, connected) {
      onConnected = connected;
      return () => {};
    },
    replies: {
      'sessions.get': () => {
        getCount++;
        if (getCount === 1) return new Promise<Session>(resolve => { resolveInitialGet = resolve; });
        return pending;
      },
    },
  });
  await settle();
  assert.equal(getCount, 1);

  // Event-bus connects while the initial sessions.get is still in flight.
  onConnected?.();
  await settle();
  assert.equal(store.session.get()?.status, 'suspended');
  assert.equal(store.session.get()?.suspension?.id, 'approval-race');

  // Now the slower initial sessions.get resolves with stale running status.
  resolveInitialGet(active);
  await settle();
  assert.equal(store.session.get()?.status, 'suspended');
  assert.equal(store.session.get()?.suspension?.id, 'approval-race');
  store.close();
});

test('losing the first reconciliation response still opens the original chat and reconnects', async () => {
  type Subscribe = NonNullable<StoreOptions['subscribe']>;
  let connected: Parameters<Subscribe>[3], reconnected: Parameters<Subscribe>[2];
  const original = Promise.withResolvers<Session>();
  const active: Session = {id: 'chat1', status: 'running', model: MODEL};
  let reads = 0;
  const {store} = await chat({
    isAway: true, session: active,
    subscribe(_patterns, _listener, again, first) {
      connected = first;
      reconnected = again;
      return () => {};
    },
    replies: {'sessions.get': async () => {
      reads++;
      if (reads === 1) return original.promise;
      if (reads === 2) throw new TypeError('Failed to fetch');
      return {...active, status: 'idle'};
    }},
  });
  await settle();
  connected?.();
  await settle();
  original.resolve(active);
  await settle();
  assert.equal(store.session.get()?.status, 'running');
  reconnected?.();
  connected?.();
  await settle();
  assert.equal(store.session.get()?.status, 'idle');
  assert.equal(reads, 3);
  store.close();
});

test('send waits for attachment upload triggered by whileReading instead of aborting silently', async () => {
  const upload = Promise.withResolvers<Attachment>();
  const read = Promise.withResolvers<{attached: Attachment[]}>();
  const file: Attachment = {id: 'f1', type: 'file', name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8='};
  const {store, sent} = await chat({
    replies: {
      'sessions.files.uploadAttachment': () => upload.promise,
    },
  });
  store.typed('Check this file');
  const reading = store.whileReading(read.promise);
  const sending = store.send(false);
  read.resolve({attached: [file]});
  await reading;
  assert.deepEqual(store.composer.get().uploading, ['f1']);
  assert.equal(store.hasPendingWork(), true);
  assert.equal(sent.length, 0, 'send waits while file finishes uploading');
  upload.resolve({id: 'f1', type: 'file', name: 'notes.txt', mimeType: 'text/plain', path: '/uploads/notes.txt'});
  await sending;
  assert.equal(sent.length, 1, 'send proceeds once upload finishes instead of silently aborting');
  assert.equal(store.hasPendingWork(), false);
  store.close();
});

test('a failed upload interrupts a waiting send, and Retry and send submits both files exactly once', async () => {
  const files = ['one', 'two'].map(id => ({id, type: 'file', name: id + '.txt', mimeType: 'text/plain', data: 'YQ=='}));
  const uploads: string[] = [];
  const {store, sent} = await chat({replies: {'sessions.files.uploadAttachment': ({attachment}: {attachment: Attachment}) => {
    uploads.push(attachment.id);
    if (uploads.length === 2) throw new Error('Offline');
    return {type: 'file', name: attachment.name, path: 'attachments/' + attachment.name};
  }}});
  store.typed('Read both');
  const reading = store.whileReading(Promise.resolve({attached: files}));
  const sending = store.send(false);
  await reading;
  assert.equal(await sending, false);
  assert.equal(sent.length, 0);
  assert.equal(store.composer.get().input.text, 'Read both');
  assert.equal(store.composer.get().uploadFailures.get('two'), 'Offline');
  assert.deepEqual(store.composer.get().attachments[1], files[1]);
  assert.equal(store.retryWillSend(), true);
  assert.equal(await store.send(false), false);
  await Promise.all([store.retryUpload('two'), store.retryUpload('two')]);
  assert.deepEqual(uploads, ['one', 'two', 'two']);
  assert.equal(sent.length, 1);
  const command = sent[0] as {message: {attachments?: Attachment[]; content?: string}[]};
  assert.deepEqual(command.message[0]?.attachments?.map(each => each.path), ['attachments/one.txt', 'attachments/two.txt']);
  assert.equal(command.message[1]?.content, 'Read both');
  assert.equal(store.composer.get().uploadFailures.size, 0);
  store.close();
});

test('failed uploads stay retryable after switching away, without writing raw data into either browser store', async () => {
  const memory = () => {
    const items = new Map<string, string>();
    return {items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
  };
  const session = memory(), local = memory();
  const drafts = createDraftStore({session, local}, {later() {}, cancel() {}});
  const first = await chat({drafts, replies: {'sessions.files.uploadAttachment': new Error('Offline')}});
  const file = {type: 'file', name: 'notes.txt', mimeType: 'text/plain', id: 'f', data: 'aGVsbG8='};
  first.store.typed('Review');
  await first.store.attach(file);
  drafts.flushAll();
  first.store.close();
  assert.doesNotMatch([...session.items.values(), ...local.items.values()].join(''), /aGVsbG8/);
  const {store, sent} = await chat({drafts, replies: {'sessions.files.uploadAttachment': {type: 'file', name: file.name, path: 'attachments/notes.txt'}}});
  assert.equal(store.composer.get().uploadFailures.get('f'), 'Offline');
  assert.equal(store.canSend(), false);
  await store.retryUpload('f');
  assert.equal(sent.length, 0);
  assert.equal(await store.send(false), true);
  assert.equal(drafts.read('chat1'), undefined);
  store.close();
});

test('editing the prompt or removing a failed file requires a fresh Send', async () => {
  for (const remove of [true, false]) {
    const {store, sent, replies} = await chat({replies: {'sessions.files.uploadAttachment': new Error('Offline')}});
    const file = {type: 'file', name: 'notes.txt', mimeType: 'text/plain', id: 'f', data: 'YQ=='};
    store.typed('Review');
    const reading = store.whileReading(Promise.resolve({attached: [file]}));
    assert.equal(await store.send(false), false);
    await reading;
    if (remove) store.detach('f');
    else {
      store.typed('Review again');
      assert.equal(store.retryWillSend(), false);
      replies['sessions.files.uploadAttachment'] = {type: 'file', name: file.name, path: 'attachments/notes.txt'};
      await store.retryUpload('f');
    }
    assert.equal(sent.length, 0);
    assert.equal(await store.send(false), true);
    assert.equal(sent.length, 1);
    store.close();
  }
});

test('a read error leaves the draft editable and never sends the text alone', async () => {
  const {store, sent} = await chat();
  store.typed('Read this');
  const reading = store.whileReading(Promise.resolve({attached: [], notice: 'File unavailable'}));
  assert.equal(await store.send(false), false);
  await reading;
  assert.equal(sent.length, 0);
  assert.equal(store.composer.get().input.text, 'Read this');
  store.close();
});

test('/moa preserves prompt on failure, sends attachments, and honors handoffOnCreate', async () => {
  const {store, calls} = await chat({
    replies: {
      'sessions.runMoa': () => { throw new Error('MoA unavailable'); },
    },
  });
  store.typed('/moa Compare approaches');
  await store.runMoa('Compare approaches');
  assert.equal(store.composer.get().input.text, '/moa Compare approaches', 'prompt preserved when /moa fails');
  assert.match(store.composer.get().notice, /MoA unavailable/);
  assert.equal(calls.filter(call => call[0] === 'sessions.runMoa').length, 1);
  store.close();

  // New chat with handoffOnCreate + attachment: creates session, calls onCreated, passes message with attachment.
  const moaInputs: unknown[] = [];
  const {store: newStore, created: newCreated} = await chat({
    session: null,
    handoffOnCreate: true,
    replies: {
      'sessions.create': {id: 'moa-chat', status: 'idle', model: MODEL},
      'sessions.runMoa': (input: unknown) => { moaInputs.push(input); return {}; },
    },
  });
  newStore.typed('/moa Evaluate');
  await newStore.attach({id: 'dir1', type: 'directory', name: 'src', path: '/repo/src'});
  await newStore.runMoa('Evaluate');
  assert.equal(moaInputs.length, 1);
  assert.equal((moaInputs[0] as {sessionId?: string}).sessionId, 'moa-chat');
  assert.ok(Array.isArray((moaInputs[0] as {message?: unknown[]}).message), 'attachments passed with /moa');
  assert.equal(newStore.session.get(), undefined, 'handoffOnCreate does not attach locally');
  assert.deepEqual(newCreated, ['moa-chat']);
  newStore.close();
});

test('session:updated preserves live queuedMessages and contextWindow during active runs without re-rendering transcript', async () => {
  let emit: ((event: {name: string; data: Record<string, unknown>}) => void) | undefined;
  const {store} = await chat({
    session: {status: 'running', queuedMessages: [], contextWindow: {usedTokens: 1000, totalTokens: 100000}},
    subscribe(_patterns, listener) {
      emit = listener;
      return () => {};
    },
  });
  let transcriptTicks = 0;
  const stop = store.transcript.subscribe(() => { transcriptTicks++; });
  const queued = user(9_000, 'Follow up from phone');
  emit!({
    name: 'session:updated',
    data: {
      accountId: 4,
      session: {id: 'chat1', status: 'running', model: MODEL, queuedMessages: [queued], contextWindow: {usedTokens: 2500, totalTokens: 100000}},
    },
  });
  assert.equal(store.session.get()?.queuedMessages?.length, 1);
  assert.equal(store.session.get()?.contextWindow?.usedTokens, 2500);
  assert.equal(transcriptTicks, 0, 'queue and context updates stay off the transcript render path');
  stop();
  store.close();
});

test('setPlan rollback restores only plan without clobbering concurrent toolState updates', async () => {
  const rejectPlan = Promise.withResolvers<unknown>();
  let emit: ((event: {name: string; data: Record<string, unknown>}) => void) | undefined;
  const {store} = await chat({
    session: {status: 'running', toolState: {subagent: {subagents: {}}}},
    subscribe(_patterns, listener) {
      emit = listener;
      return () => {};
    },
    replies: {
      'models.providerCliSetPlan': () => rejectPlan.promise,
    },
  });
  const pending = store.setPlan(true);
  assert.equal(store.plan.get(), true);
  // Concurrent goal/toolState update arrives while setPlan is in flight.
  emit!({
    name: 'session:updated',
    data: {
      accountId: 4,
      session: {id: 'chat1', status: 'running', model: MODEL, toolState: {plan: true, goal: {id: 'g1', objective: 'Ship the launch', status: 'active', round: 1}}},
    },
  });
  rejectPlan.reject(new Error('Plan mode refused'));
  const ok = await pending;
  assert.equal(ok, false);
  assert.equal(store.plan.get(), false);
  const state = store.session.get()?.toolState as {plan?: boolean; goal?: {id: string}} | undefined;
  assert.equal(state?.plan, undefined);
  assert.equal(state?.goal?.id, 'g1', 'concurrent toolState preserved on setPlan rollback');
  store.close();
});

test('store receives live commandOutput frames, tool_execution_update, and telemetry slices', async () => {
  let handlers!: Parameters<StoreOptions['openStream']>[1];
  const subscribed: string[] = [];
  const unsubscribed: (string | undefined)[] = [];
  const {store} = await chat({
    openStream: (_id, given) => {
      handlers = given;
      return {
        send: () => 'cmd',
        sendConfirmed: async () => {},
        subscribeOutput: id => void subscribed.push(id),
        unsubscribeOutput: id => void unsubscribed.push(id),
        close() {},
      };
    },
  });
  store.subscribeOutput('bash-1');
  assert.deepEqual(subscribed, ['bash-1']);
  handlers.onCommandOutput?.({op: 'commandOutput', protocolVersion: 1, sessionId: 'chat1', toolCallId: 'bash-1', mode: 'append', data: 'running tests...\n', totalBytes: 17, truncated: false});
  assert.equal(store.commandOutputs.get()['bash-1']?.data, 'running tests...\n');
  handlers.onFrames([
    {op: 'event', runId: 'r1', seq: 1, event: {type: 'agent_start'}},
    {op: 'event', runId: 'r1', seq: 2, event: {type: 'tool_execution_update', toolCallId: 'mcp-1', toolName: 'mcp_search', partialResult: {details: {mcpProgress: {progress: 2, total: 5, message: 'Indexing'}}}} as never},
    {op: 'event', runId: 'r1', seq: 3, event: {type: 'message_update', assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: 'Hi'}, telemetry: {ttftMs: 420, outputTokens: 12, tokensPerSec: 48.5, costUsd: 0.0012}} as never},
  ]);
  assert.equal(store.toolUpdates.get()['mcp-1']?.progress?.message, 'Indexing');
  assert.deepEqual(store.telemetry.get(), {ttftMs: 420, outputTokens: 12, tokensPerSec: 48.5, costUsd: 0.0012});
  store.unsubscribeOutput('bash-1');
  assert.deepEqual(unsubscribed, ['bash-1']);
  store.close();
});

test('a message pinned or left out is held as the daemon answers, kept through updates that do not carry it, and matched by any of its keys', async () => {
  let emit!: Parameters<NonNullable<StoreOptions['subscribe']>>[1];
  const replies = [{sessionId: 'chat1', messageKey: 'user:1', pinned: true, excluded: false, controls: {pinned: ['user:1'], excluded: []}},
    {sessionId: 'chat1', messageKey: 'assistant:2', pinned: false, excluded: true, controls: {pinned: ['user:1'], excluded: ['assistant:2']}}];
  const {store, calls} = await chat({session: {toolState: {goal: undefined}}, subscribe(_patterns, listener) {
    emit = listener;
    return () => {};
  }, replies: {'sessions.setMessageControl': () => replies.shift()}});
  assert.equal(await store.setMessageControl({messageKey: 'user:1', timestamp: 1, pinned: true}), true);
  assert.equal(await store.setMessageControl({messageKey: 'assistant:2', excluded: true}), true);
  assert.deepEqual(calls, [
    ['sessions.setMessageControl', {accountId: 4, sessionId: 'chat1', messageKey: 'user:1', timestamp: 1, pinned: true}],
    ['sessions.setMessageControl', {accountId: 4, sessionId: 'chat1', messageKey: 'assistant:2', excluded: true}],
  ]);
  const held = {pinned: ['user:1'], excluded: ['assistant:2']};
  assert.deepEqual(messageControlsOf(store.session.get()?.toolState), held);

  emit({name: 'session:updated', data: {accountId: 4, sessionId: 'chat1', session: {id: 'chat1', status: 'idle', model: MODEL, title: 'Renamed', toolState: {}}}});
  assert.deepEqual(messageControlsOf(store.session.get()?.toolState), held, 'an update without controls keeps them');
  emit({name: 'session:updated', data: {accountId: 4, sessionId: 'chat1', session: {id: 'chat1', status: 'idle', model: MODEL, title: 'Renamed', toolState: {messageControls: {pinned: [], excluded: ['ts:2']}}}}});
  assert.deepEqual(messageControlsOf(store.session.get()?.toolState), {pinned: [], excluded: ['ts:2']});

  const refused = await chat({replies: {'sessions.setMessageControl': new Error('Message not found')}});
  assert.equal(await refused.store.setMessageControl({messageKey: 'user:9', pinned: true}), false);
  assert.deepEqual([refused.store.composer.get().notice, refused.store.session.get()?.toolState], ['Message not found', undefined]);
  store.close();
});

test('message controls are matched as the engine matches them', () => {
  assert.equal(messageControlKey({role: 'user', timestamp: 5}), 'user:5');
  assert.equal(messageControlKey({timestamp: 5}), 'ts:5');
  assert.equal(messageControlKey({key: 'm-1', role: 'user', timestamp: 5}), 'm-1');
  const controls = {pinned: ['assistant:7'], excluded: ['ts:5', '9']};
  assert.equal(messageControlStatus(controls, {role: 'assistant', timestamp: 7}), 'pinned');
  assert.equal(messageControlStatus(controls, {role: 'user', timestamp: 5}), 'excluded');
  assert.equal(messageControlStatus(controls, {role: 'user', timestamp: 9}), 'excluded');
  assert.equal(messageControlStatus(controls, {role: 'user', timestamp: 7}), undefined);
  assert.equal(messageControlStatus(undefined, {role: 'user', timestamp: 7}), undefined);
});

test('an idle recording chat acquires a browser binding on its next Side Chat turn and follows its tab across windows', async () => {
  const anchor = {profileId: 'P1', browserMode: 'default' as const, windowId: 9, anchorTargetId: 'T9'};
  for (const browserBinding of [null, {...anchor, windowId: 5}, {...anchor, anchorTargetId: 'T8'}]) {
    const {store, calls, sent} = await chat({session: {browserBinding}, browserBinding: async () => anchor});
    store.typed('Read the page');
    assert.ok(await store.send(false));
    assert.equal(sent[0]?.type, 'prompt');
    assert.deepEqual(calls, [['sessions.update', {accountId: 4, sessionId: 'chat1', browserBinding: anchor}]]);
    assert.deepEqual(store.session.get()?.browserBinding, anchor);
  }
});

test('a Side Chat prompt leaves pinned Spaces, other profiles, private routes and active runs alone', async () => {
  const anchor = {profileId: 'P1', browserMode: 'default' as const, windowId: 9, anchorTargetId: 'T9'};
  for (const session of [
    {browserBinding: anchor}, {browserBinding: {...anchor, profileId: 'other', windowId: 5}},
    {browserBinding: {...anchor, windowId: 5, spaceId: 'CLI'}}, {browserBinding: {...anchor, browserMode: 'incognito', windowId: 5}},
    {status: 'running' as const, browserBinding: null},
  ]) {
    const {store, calls, sent} = await chat({session, browserBinding: async () => anchor});
    store.typed('Follow up');
    assert.ok(await store.send(false));
    assert.equal(sent.length, 1);
    assert.deepEqual(calls, []);
  }
});

test('Desk tabs follow group changes and the first prompt carries only the chat context, with ordinary access', async () => {
  const deskContext = '5904b4d9-4571-45c8-ae11-f1dd6de6a152';
  const old: Attachment = {id: 'desk-tab:4', type: 'tab', targetId: 'p1', name: 'Page', url: 'https://example.org/', documentCapability: 'cap1'};
  const tab: Attachment = {...old, id: 'desk-tab:5', targetId: 'p2', name: 'Another page', url: 'https://example.org/next', documentCapability: 'cap2'};
  let update!: (tabs: Attachment[]) => void, closed = false;
  const {store, calls} = await chat({session: null, desk: {
    deskContext, initialDraft: 'Gather', deskTabs: [old],
    watchDesk(receive) { update = receive; return () => { closed = true; }; },
  }});
  assert.equal(store.composer.get().input.text, 'Gather');
  assert.deepEqual(store.composer.get().attachments, [old]);
  update([tab]);
  assert.deepEqual(store.composer.get().attachments, [tab]);
  await store.send(false);
  const made = calls.find(([name]) => name === 'sessions.createAndPrompt')![1] as {runtimeConfig: unknown; message: {attachments: Attachment[]}[]};
  assert.deepEqual(made.runtimeConfig, {deskContext, finalConfirm: true});
  assert.deepEqual(made.message[0]?.attachments, [tab]);
  store.close();
  assert.ok(closed);
});

test('a parked Desk composer keeps manual attachments and drops stale group pages on reopen', async () => {
  const storage = new Map<string, string>();
  const drafts = createDraftStore({session: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: key => void storage.delete(key)}, local: undefined}, {later() {}, cancel() {}});
  const old = {id: 'desk-tab:23', type: 'tab', name: 'Before', url: 'https://example.org/before'};
  const current = {...old, name: 'After', url: 'https://example.org/after'};
  const own = {...old, id: 'manual'};
  drafts.write('chat1', 'Keep this', [own, old, {...old, id: 'desk-tab:9'}], true);
  const {store} = await chat({drafts, desk: {deskContext: '5904b4d9-4571-45c8-ae11-f1dd6de6a152', deskTabs: [current]}});
  assert.deepEqual(store.composer.get().attachments, [own, current]);
  assert.equal(store.composer.get().input.text, 'Keep this');
  store.close();
});
